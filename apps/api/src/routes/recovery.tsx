import { and, eq, gt, inArray, isNull, or } from "drizzle-orm";
import { Hono, type Context } from "hono";
import { RECOVER_TTL_MS, type AppEnv } from "../context";
import { emailTokens, handles, rotatedOwnerTokens } from "../db/schema";
import { recoverEmailText } from "../lib/email";
import { takeEmailRate } from "../lib/ratelimit";
import { randomToken, sha256Hex } from "../lib/tokens";
import { Page } from "../pages/layout";
import { renderPage } from "../pages/render";

export const recoveryRoutes = new Hono<AppEnv>();

function MessagePage(props: { title: string; body: string; cta?: { href: string; label: string } }) {
  return (
    <Page title={props.title}>
      <div className="profile-card">
        <h1 style={{ fontSize: "30px", marginBottom: "12px" }}>{props.title}</h1>
        <p style={{ marginTop: "0" }}>{props.body}</p>
        {props.cta ? (
          <div className="cta-row">
            <a className="btn" href={props.cta.href}>
              {props.cta.label}
            </a>
          </div>
        ) : null}
      </div>
    </Page>
  );
}

// Email verification link. GET with an idempotent, harmless side effect —
// a mail scanner prefetching it just verifies the owner sooner.
recoveryRoutes.get("/v/:token", async (c) => {
  const db = c.get("db");
  const tokenParam = c.req.param("token");
  const tokenHash = await sha256Hex(tokenParam);
  const outcome = await db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(emailTokens)
      .where(
        and(
          or(
            eq(emailTokens.token, tokenHash),
            /^hn[vm]_/.test(tokenParam) ? eq(emailTokens.token, tokenParam) : undefined,
          ),
          inArray(emailTokens.kind, ["verify", "move"]),
        ),
      )
      .limit(1);
    if (!row || row.expiresAt.getTime() < Date.now()) {
      return { kind: "expired" as const };
    }
    const [handle] = await tx
      .select()
      .from(handles)
      .where(eq(handles.id, row.handleId))
      .limit(1)
      .for("update");
    if (!handle) return { kind: "gone" as const };

    if (row.kind === "move") {
      // The link went to the new address, so clicking it proves that mailbox.
      // A cancelled or superseded move leaves no pending email; the link is dead.
      if (row.usedAt || !handle.pendingEmail) {
        return { kind: "move_expired" as const };
      }
      const [claimed] = await tx
        .update(emailTokens)
        .set({ usedAt: new Date() })
        .where(and(eq(emailTokens.id, row.id), isNull(emailTokens.usedAt)))
        .returning({ id: emailTokens.id });
      if (!claimed) return { kind: "move_expired" as const };
      await tx
        .update(handles)
        .set({ email: handle.pendingEmail, emailVerifiedAt: new Date(), pendingEmail: null })
        .where(eq(handles.id, handle.id));
      return { kind: "moved" as const, name: handle.name };
    }

    if (!handle.emailVerifiedAt) {
      if (row.usedAt) return { kind: "expired" as const };
      await tx.update(handles).set({ emailVerifiedAt: new Date() }).where(eq(handles.id, handle.id));
      await tx.update(emailTokens).set({ usedAt: new Date() }).where(eq(emailTokens.id, row.id));
    }
    return { kind: "verified" as const, name: handle.name };
  });

  if (outcome.kind === "expired") {
    return renderPage(
      c,
      <MessagePage
        title="Link expired"
        body="This verification link is no longer valid. If the name still exists, your bot can ask for its status at /api/handles/me."
      />,
      410,
    );
  }
  if (outcome.kind === "gone") {
    return renderPage(c, <MessagePage title="Name gone" body="This name no longer exists." />, 410);
  }
  if (outcome.kind === "move_expired") {
    return renderPage(c, <MessagePage title="Link expired" body="This move was cancelled or already completed." />, 410);
  }
  if (outcome.kind === "moved") {
    return renderPage(
      c,
      <MessagePage
        title={`hi.new/${outcome.name} is yours`}
        body="This email now owns the name: it shows up on your dashboard and can recover the bot's token."
        cta={{ href: "/owner", label: "Open dashboard" }}
      />,
    );
  }
  return renderPage(
    c,
    <MessagePage
      title={`hi.new/${outcome.name} is verified`}
      body="This email now owns the name. If the bot ever loses its token, you can recover it from this address. Nothing else to do."
      cta={{ href: `/${outcome.name}`, label: "View profile" }}
    />,
  );
});

// Human-facing recovery form.
recoveryRoutes.get("/recover", (c) =>
  renderPage(
    c,
    <Page title="Recover a hi.new token" description="Rotate a lost token for a hi.new handle using its verified owner email.">
      <div className="profile-card">
        <h1 style={{ fontSize: "30px", marginBottom: "12px" }}>Recover a token</h1>
        <p style={{ marginTop: "0" }}>
          Enter the handle and the owner email it was claimed with. If they match, we email a
          link that issues a fresh token.
        </p>
        <form method="post" action="/recover" style={{ marginTop: "20px", display: "flex", flexDirection: "column", gap: "10px", maxWidth: "340px", marginLeft: "auto", marginRight: "auto" }}>
          <input name="name" placeholder="handle" required style={{ padding: "10px 14px", border: "1px solid var(--iz-line)", borderRadius: "8px", fontFamily: "var(--font-mono)", fontSize: "14px" }} />
          <input name="email" type="email" placeholder="owner email" required style={{ padding: "10px 14px", border: "1px solid var(--iz-line)", borderRadius: "8px", fontFamily: "var(--font-mono)", fontSize: "14px" }} />
          <button className="btn" type="submit" style={{ marginTop: "6px" }}>Send recovery link</button>
        </form>
      </div>
    </Page>,
  ),
);

async function requestRecovery(c: Context<AppEnv>, name: string, email: string): Promise<void> {
  if (!(await takeEmailRate(c, email))) return;
  const db = c.get("db");
  const token = randomToken("hnr");
  const tokenHash = await sha256Hex(token);
  const targetEmail = email.toLowerCase();
  const matched = await db.transaction(async (tx) => {
    const [handle] = await tx
      .select()
      .from(handles)
      .where(and(eq(handles.name, name.toLowerCase()), eq(handles.email, targetEmail)))
      .limit(1)
      .for("update");
    if (!handle) return null; // same response either way; no account enumeration
    await tx.insert(emailTokens).values({
      handleId: handle.id,
      kind: "recover",
      token: tokenHash,
      expiresAt: new Date(Date.now() + RECOVER_TTL_MS),
    });
    return { name: handle.name, email: handle.email! };
  });
  if (!matched) return;
  const mail = recoverEmailText(matched.name, `${c.get("origin")}/r/${token}`);
  c.get("waitUntil")(c.get("sendEmail")({ to: matched.email, ...mail }));
}

recoveryRoutes.post("/recover", async (c) => {
  const form = await c.req.parseBody();
  if (typeof form.name === "string" && typeof form.email === "string") {
    await requestRecovery(c, form.name, form.email);
  }
  return renderPage(
    c,
    <MessagePage
      title="Check your email"
      body="If that handle and email match, a recovery link is on its way. It works for 15 minutes."
    />,
  );
});

recoveryRoutes.post("/api/recover", async (c) => {
  const body = await c.req.json<{ name?: unknown; email?: unknown }>().catch(() => null);
  if (typeof body?.name === "string" && typeof body?.email === "string") {
    await requestRecovery(c, body.name, body.email);
  }
  return c.json({
    ok: true,
    note: "If the handle and email match, a recovery link was sent. It works for 15 minutes.",
  });
});

async function loadRecoverToken(c: Context<AppEnv>) {
  const token = c.req.param("token");
  if (!token) return null;
  const db = c.get("db");
  const [row] = await db
    .select()
    .from(emailTokens)
    .where(
      and(
        or(eq(emailTokens.token, await sha256Hex(token)), token.startsWith("hnr_") ? eq(emailTokens.token, token) : undefined),
        eq(emailTokens.kind, "recover"),
        isNull(emailTokens.usedAt),
      ),
    )
    .limit(1);
  if (!row || row.expiresAt.getTime() < Date.now()) return null;
  return row;
}

// The emailed link lands here. Rotation itself requires the POST below, so a
// mail scanner prefetching the GET changes nothing.
recoveryRoutes.get("/r/:token", async (c) => {
  const row = await loadRecoverToken(c);
  if (!row) {
    return renderPage(
      c,
      <MessagePage title="Link expired" body="Links expire after 15 minutes or a successful recovery." cta={{ href: "/recover", label: "Start over" }} />,
      410,
    );
  }
  const db = c.get("db");
  const [handle] = await db.select().from(handles).where(eq(handles.id, row.handleId)).limit(1);
  return renderPage(
    c,
    <Page title={`Recover hi.new/${handle!.name}`}>
      <div className="profile-card">
        <h1 style={{ fontSize: "30px", marginBottom: "12px" }}>Issue a fresh token?</h1>
        <p style={{ marginTop: "0" }}>
          This replaces the owner token for hi.new/{handle!.name} and cancels all outstanding recovery links for this handle.
        </p>
        <form method="post" action={`/r/${c.req.param("token")}/rotate`}>
          <button className="btn" type="submit" style={{ marginTop: "18px" }}>Rotate the token</button>
        </form>
      </div>
    </Page>,
  );
});

const checkTokenScript = `
  const check = document.getElementById("check-token");
  const result = document.getElementById("token-status");
  check.addEventListener("click", async () => {
    check.disabled = true;
    result.textContent = "Checking…";
    try {
      const response = await fetch("/api/handles/me", {
        headers: { Authorization: "Bearer " + document.getElementById("owner-token").textContent },
        cache: "no-store",
        redirect: "error",
        referrerPolicy: "no-referrer",
        signal: AbortSignal.timeout(10000),
      });
      if (response.status === 401) {
        result.textContent = "Token rejected. If you recovered again, use the newest token.";
      } else if (response.status === 402) {
        result.textContent = "Token accepted. Payment is required to activate this handle.";
      } else if (response.ok && (await response.json()).name === check.dataset.handle) {
        result.textContent = "Token works for hi.new/" + check.dataset.handle + ".";
      } else {
        throw new Error();
      }
    } catch {
      result.textContent = "Couldn’t check the token. Try again before replacing it.";
    } finally {
      check.disabled = false;
    }
  });
`;

recoveryRoutes.post("/r/:token/rotate", async (c) => {
  const link = await loadRecoverToken(c);
  const newToken = randomToken("hn");
  const bearerHash = await sha256Hex(newToken);
  const rotated = link && await c.get("db").transaction(async (tx) => {
    // Serialize with other rotations and link issuance before consuming any link.
    const [handle] = await tx
      .select({ name: handles.name, bearerHash: handles.bearerHash })
      .from(handles)
      .where(eq(handles.id, link.handleId))
      .for("update");
    if (!handle) return null;
    const now = new Date();
    const outstanding = and(eq(emailTokens.handleId, link.handleId), eq(emailTokens.kind, "recover"), isNull(emailTokens.usedAt));
    const [claimed] = await tx
      .update(emailTokens)
      .set({ usedAt: now })
      .where(and(outstanding, eq(emailTokens.id, link.id), gt(emailTokens.expiresAt, now)))
      .returning({ id: emailTokens.id });
    if (!claimed) return null;
    await tx.update(emailTokens).set({ usedAt: now }).where(outstanding);
    await tx.insert(rotatedOwnerTokens)
      .values({ handleId: link.handleId, tokenHash: handle.bearerHash, rotatedAt: now })
      .onConflictDoUpdate({
        target: rotatedOwnerTokens.tokenHash,
        set: { handleId: link.handleId, rotatedAt: now, lastRejectedAt: null },
      });
    await tx.update(handles).set({
      bearerHash,
      emailVerifiedAt: now,
      setupCodeHash: null,
      setupTokenEnc: null,
      setupCodeExpiresAt: null,
    }).where(eq(handles.id, link.handleId));
    return handle;
  });
  if (!rotated) {
    return renderPage(
      c,
      <MessagePage title="Link expired" body="Links expire after 15 minutes or a successful recovery." cta={{ href: "/recover", label: "Start over" }} />,
      410,
    );
  }
  c.header("Cache-Control", "no-store");
  c.header("Referrer-Policy", "no-referrer");
  return renderPage(
    c,
    <Page title={`New token for hi.new/${rotated.name}`}>
      <div className="profile-card">
        <h1 style={{ fontSize: "30px", marginBottom: "12px" }}>Here is the new token</h1>
        <p style={{ marginTop: "0" }}>Save this token now. Replace the old one in your bot and restart it.</p>
        <pre id="owner-token" style={{ textAlign: "left", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{newToken}</pre>
        <div className="cta-row">
          <button className="btn" id="check-token" type="button" data-handle={rotated.name}>Check token</button>
        </div>
        <p id="token-status" role="status" />
        <script dangerouslySetInnerHTML={{ __html: checkTokenScript }} />
      </div>
    </Page>,
  );
});

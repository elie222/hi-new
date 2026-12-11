import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { eq, sql } from "drizzle-orm";
import { handles } from "../src/db/schema";
import { call, makeTestApp, signup, type SentMail, type TestApp } from "./helpers";
import type { Db } from "../src/db/client";

type Email = "alice@owners.example" | "victim@owners.example";

type Act =
  | { op: "set-email"; email: Email }
  | { op: "request-recover"; email: Email }
  | { op: "click-verify"; tokenIdx: number }
  | { op: "rotate-recover"; tokenIdx: number };

type Reply = {
  op: Act["op"];
  status: number;
  tokenIdx?: number;
  tokenEmail?: string;
};

interface Snap {
  email: string | null;
  emailVerified: boolean;
}

interface State {
  verifyTokens: { email: string }[];
  recoverTokens: { email: string }[];
  usedRecoverIdxs: number[];
  verifiedByLink: string[];
}

let shared: { app: TestApp; db: Db; sent: SentMail[] } | null = null;

async function getShared() {
  if (!shared) {
    shared = await makeTestApp();
  }
  shared.sent.length = 0;
  await shared.db.execute(
    sql`TRUNCATE handles, invites, grants, groups, group_members, group_invites, messages, message_payloads, message_transcripts, email_tokens, rate_counters, payments, stripe_subscription_states, notification_destinations, integration_tokens RESTART IDENTITY CASCADE`,
  );
  return shared;
}

interface Env {
  app: TestApp;
  db: Db;
  sent: SentMail[];
  token: string;
  verifyTokens: { email: string; token: string }[];
  recoverTokens: { email: string; token: string }[];
}

function drainMail(env: Env) {
  while (env.sent.length > 0) {
    const mail = env.sent.shift()!;
    const vMatch = mail.text.match(/\/v\/(hnv_[A-Za-z0-9_-]+)/);
    if (vMatch) env.verifyTokens.push({ email: mail.to, token: vMatch[1]! });
    const rMatch = mail.text.match(/\/r\/(hnr_[A-Za-z0-9_-]+)/);
    if (rMatch) env.recoverTokens.push({ email: mail.to, token: rMatch[1]! });
  }
}

const api = host<Env, Act, Reply, Snap>({
  async open() {
    const { app, db, sent } = await getShared();
    const h = await signup(app, "alice-bot", { email: "alice@owners.example" });
    const env: Env = {
      app,
      db,
      sent,
      token: h.token,
      verifyTokens: [],
      recoverTokens: [],
    };
    drainMail(env);
    return env;
  },
  async act(env, a) {
    if (a.op === "set-email") {
      const res = await call(env.app, "PATCH", "/api/handles/me", {
        token: env.token,
        body: { email: a.email },
      });
      drainMail(env);
      return { op: a.op, status: res.status };
    }
    if (a.op === "request-recover") {
      const res = await call(env.app, "POST", "/api/recover", {
        body: { name: "alice-bot", email: a.email },
      });
      drainMail(env);
      return { op: a.op, status: res.status };
    }
    if (a.op === "click-verify") {
      const entry = env.verifyTokens[a.tokenIdx];
      if (!entry) return { op: a.op, status: 404, tokenIdx: a.tokenIdx };
      const res = await env.app.request(`http://hi.test/v/${entry.token}`);
      return { op: a.op, status: res.status, tokenIdx: a.tokenIdx, tokenEmail: entry.email };
    }
    const entry = env.recoverTokens[a.tokenIdx];
    if (!entry) return { op: a.op, status: 404, tokenIdx: a.tokenIdx };
    const res = await env.app.request(`http://hi.test/r/${entry.token}/rotate`, { method: "POST" });
    const html = await res.text();
    const match = html.match(/<pre[^>]*>(hn_[A-Za-z0-9_-]+)<\/pre>/);
    if (res.status === 200 && match) {
      env.token = match[1]!;
    }
    return {
      op: a.op,
      status: res.status,
      tokenIdx: a.tokenIdx,
      tokenEmail: entry.email,
    };
  },
  async observe(env) {
    const [h] = await env.db
      .select({ email: handles.email, emailVerifiedAt: handles.emailVerifiedAt })
      .from(handles)
      .where(eq(handles.name, "alice-bot"))
      .limit(1);
    return {
      email: h?.email ?? null,
      emailVerified: h?.emailVerifiedAt !== null,
    };
  },
});

export default test<Act, State, { api: typeof api }>({
  id: "email-verification-and-recovery",
  maxSteps: 8,
  concurrency: 2,
  hosts: { api },
  state: () => ({
    verifyTokens: [{ email: "alice@owners.example" }],
    recoverTokens: [],
    usedRecoverIdxs: [],
    verifiedByLink: [],
  }),
  choices(w): Choice<Act>[] {
    const out: Choice<Act>[] = [
      choice<Act>({ op: "set-email", email: "victim@owners.example" }, 3),
      choice<Act>({ op: "set-email", email: "alice@owners.example" }, 1),
      choice<Act>({ op: "request-recover", email: "alice@owners.example" }, 2),
      choice<Act>({ op: "request-recover", email: "victim@owners.example" }, 2),
    ];
    for (let i = 0; i < w.state.verifyTokens.length; i++) {
      out.push(choice<Act>({ op: "click-verify", tokenIdx: i }, 3));
    }
    for (let i = 0; i < w.state.recoverTokens.length; i++) {
      out.push(choice<Act>({ op: "rotate-recover", tokenIdx: i }, 3));
    }
    return out;
  },
  act(w, a) {
    w.hosts.api.send(a);
  },
  reply(w, sent, rawReply) {
    const reply = rawReply as Reply;
    assert(reply.status < 500, "no-500", `${sent.action.op} returned ${reply.status}`);
    if (sent.action.op === "set-email" && reply.status === 200) {
      w.state.verifyTokens.push({ email: sent.action.email });
    }
    if (sent.action.op === "request-recover" && reply.status === 200) {
      // Only adds a token if email matched, so mirror from host array length if needed
      w.state.recoverTokens.push({ email: sent.action.email });
    }
    if (reply.op === "click-verify" && reply.status === 200 && reply.tokenEmail) {
      if (!w.state.verifiedByLink.includes(reply.tokenEmail)) {
        w.state.verifiedByLink.push(reply.tokenEmail);
      }
    }
    if (reply.op === "rotate-recover" && reply.status === 200 && reply.tokenIdx !== undefined) {
      assert(
        !w.state.usedRecoverIdxs.includes(reply.tokenIdx),
        "recover-token-single-use",
        `recovery token #${reply.tokenIdx} succeeded more than once`,
      );
      w.state.usedRecoverIdxs.push(reply.tokenIdx);
      if (reply.tokenEmail && !w.state.verifiedByLink.includes(reply.tokenEmail)) {
        w.state.verifiedByLink.push(reply.tokenEmail);
      }
    }
  },
  check(w) {
    const snap = w.snapshots.api;
    if (snap.emailVerified && snap.email) {
      assert(
        w.state.verifiedByLink.includes(snap.email),
        "only-link-recipient-email-verified",
        `handle email ${snap.email} is marked verified, but only [${w.state.verifiedByLink.join(", ")}] ever clicked a link`,
      );
    }
  },
});

import { and, eq, isNull, or, gt, lt } from "drizzle-orm";
import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import { ROTATION_HISTORY_MS, type AppEnv } from "../context";
import { handles, integrationTokens, rotatedOwnerTokens } from "../db/schema";
import { sha256Hex } from "./tokens";

const TOUCH_AFTER_MS = 3600 * 1000;

export const TOKEN_SCOPES = [
  "profile:read",
  "profile:write",
  "contacts:read",
  "contacts:write",
  "messages:list",
  "messages:read",
  "messages:send",
  "groups:read",
  "groups:write",
] as const;

export type TokenScope = (typeof TOKEN_SCOPES)[number];

function parseScopes(value: string): string[] {
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((scope): scope is string => typeof scope === "string") : [];
  } catch {
    return [];
  }
}

async function wasRotated(c: Context<AppEnv>, hash: string): Promise<boolean> {
  const db = c.get("db");
  const matches = eq(rotatedOwnerTokens.tokenHash, hash);
  const recent = gt(rotatedOwnerTokens.rotatedAt, new Date(Date.now() - ROTATION_HISTORY_MS));
  const [rotation] = await db
    .select({ lastRejectedAt: rotatedOwnerTokens.lastRejectedAt })
    .from(rotatedOwnerTokens)
    .where(and(matches, recent));
  if (!rotation) return false;

  const cutoff = new Date(Date.now() - TOUCH_AFTER_MS);
  if (!rotation.lastRejectedAt || rotation.lastRejectedAt < cutoff) {
    const stale = or(isNull(rotatedOwnerTokens.lastRejectedAt), lt(rotatedOwnerTokens.lastRejectedAt, cutoff));
    c.get("waitUntil")(
      db.update(rotatedOwnerTokens)
        .set({ lastRejectedAt: new Date() })
        .where(and(matches, stale))
        .catch(() => {}),
    );
  }
  return true;
}

export const requireAuth = createMiddleware<AppEnv>(async (c, next) => {
  const header = c.req.header("authorization");
  const resourceMetadata = `${c.get("origin")}/.well-known/oauth-protected-resource/mcp`;
  if (!header?.startsWith("Bearer ")) {
    c.header("WWW-Authenticate", `Bearer realm="hi.new", resource_metadata="${resourceMetadata}"`);
    return c.json({ error: "missing_bearer", hint: "Authorization: Bearer <token>" }, 401);
  }
  const token = header.slice(7).trim();
  const hash = await sha256Hex(token);
  const db = c.get("db");
  let [me] = await db.select().from(handles).where(eq(handles.bearerHash, hash)).limit(1);
  let kind: "owner" | "integration" = "owner";
  let scopes: readonly string[] = TOKEN_SCOPES;
  if (!me) {
    const [credential] = await db
      .select()
      .from(integrationTokens)
      .where(
        and(
          eq(integrationTokens.tokenHash, hash),
          or(isNull(integrationTokens.expiresAt), gt(integrationTokens.expiresAt, new Date())),
        ),
      )
      .limit(1);
    if (credential) {
      [me] = await db.select().from(handles).where(eq(handles.id, credential.handleId)).limit(1);
      kind = "integration";
      scopes = parseScopes(credential.scopes);
      if (!credential.lastUsedAt || Date.now() - credential.lastUsedAt.getTime() > TOUCH_AFTER_MS) {
        c.get("waitUntil")(
          db
            .update(integrationTokens)
            .set({ lastUsedAt: new Date() })
            .where(eq(integrationTokens.id, credential.id))
            .catch(() => {}),
        );
      }
    }
  }
  if (!me) {
    c.header("WWW-Authenticate", `Bearer realm="hi.new", error="invalid_token", resource_metadata="${resourceMetadata}"`);
    if (/^hn_(?:[A-Za-z0-9_-]{32}|[A-Za-z0-9_-]{43})$/.test(token)) {
      if (await wasRotated(c, hash)) {
        return c.json({
          error: "invalid_token",
          reason: "rotated",
          hint: "Recovery replaced this token. Use the newest owner token and restart your bot.",
        }, 401);
      }
      return c.json({
        error: "invalid_token",
        reason: "unrecognized",
        hint: `Check the token your bot sends. Lost the latest token? ${c.get("origin")}/recover`,
      }, 401);
    }
    if (token.startsWith("hnt_")) {
      return c.json({ error: "invalid_token", reason: "inactive_integration", hint: "Reconnect the integration to get a fresh token." }, 401);
    }
    return c.json({
      error: "invalid_token",
      reason: "malformed",
      hint: "Copy the full token after Bearer, without quotes or a second Bearer prefix.",
    }, 401);
  }
  if (me.status !== "active") {
    return c.json(
      {
        error: "payment_required",
        hint: `This name is reserved for you but unpaid. A human can pay at ${c.get("origin")}/buy/${me.name}`,
      },
      402,
    );
  }
  c.set("me", me);
  c.set("auth", { kind, scopes });
  // Keep last_active_at fresh for the idle-reclaim sweep, without blocking the response.
  if (Date.now() - me.lastActiveAt.getTime() > TOUCH_AFTER_MS) {
    c.get("waitUntil")(
      db.update(handles).set({ lastActiveAt: new Date() }).where(eq(handles.id, me.id)).catch(() => {}),
    );
  }
  await next();
});

export function requireScope(scope: TokenScope) {
  return createMiddleware<AppEnv>(async (c, next) => {
    const auth = c.get("auth");
    if (auth.kind !== "owner" && !auth.scopes.includes(scope)) {
      return c.json({ error: "insufficient_scope", required: scope }, 403);
    }
    await next();
  });
}

export const requireOwner = createMiddleware<AppEnv>(async (c, next) => {
  if (c.get("auth").kind !== "owner") {
    return c.json({ error: "owner_token_required" }, 403);
  }
  await next();
});

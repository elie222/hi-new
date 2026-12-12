import { and, desc, eq, gt, isNotNull, isNull } from "drizzle-orm";
import { Hono, type Context } from "hono";
import type { AppEnv } from "../context";
import { handles, integrationTokens, oauthClients, oauthCodes } from "../db/schema";
import { TOKEN_SCOPES, type TokenScope } from "../lib/auth";
import { randomToken, sha256Hex } from "../lib/tokens";
import { Page } from "../pages/layout";
import { renderPage } from "../pages/render";

const CODE_TTL_MS = 10 * 60 * 1000;
const ACCESS_TOKEN_TTL_S = 90 * 24 * 3600;
const AUTH_METHODS = ["none", "client_secret_post", "client_secret_basic"] as const;
type AuthMethod = (typeof AUTH_METHODS)[number];

export const oauthRoutes = new Hono<AppEnv>();

function corsHeaders(c: Context<AppEnv>): void {
  c.header("Access-Control-Allow-Origin", "*");
  c.header("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  c.header("Access-Control-Allow-Headers", "Content-Type, Authorization");
}

function privateNoFrame(c: Context<AppEnv>): void {
  c.header("Cache-Control", "private, no-store");
  c.header("Referrer-Policy", "no-referrer");
  c.header("X-Robots-Tag", "noindex, nofollow");
  c.header("X-Frame-Options", "DENY");
  c.header("Content-Security-Policy", "frame-ancestors 'none'");
}

function sameOrigin(c: Context<AppEnv>): boolean {
  const site = c.req.header("sec-fetch-site");
  if (site === "same-origin" || site === "none") return true;
  if (site) return false;
  const origin = c.req.header("origin");
  return !origin || origin === c.get("origin") || origin === new URL(c.req.url).origin;
}

function validRedirectUri(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 2048) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.hash) return null;
  if (url.protocol === "https:") return url.toString();
  if (
    url.protocol === "http:" &&
    (url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]")
  ) {
    return url.toString();
  }
  return null;
}

function parseRedirectUris(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((u): u is string => typeof u === "string") : [];
  } catch {
    return [];
  }
}

function resolveScopes(scopeParam: string | undefined): TokenScope[] {
  if (!scopeParam) return [...TOKEN_SCOPES];
  const allowed = new Set<string>(TOKEN_SCOPES);
  const requested = [...new Set(scopeParam.split(/\s+/).filter((s) => allowed.has(s)))];
  return requested.length > 0 ? (requested as TokenScope[]) : [...TOKEN_SCOPES];
}

function redirectWithParams(base: string, params: Record<string, string | undefined>): string {
  const url = new URL(base);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== "") url.searchParams.set(key, value);
  }
  return url.toString();
}

async function pkceS256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const bytes = new Uint8Array(digest);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function signedInOwnerEmail(c: Context<AppEnv>): Promise<string | null> {
  const session = await c.get("ownerAuth").api.getSession({ headers: c.req.raw.headers });
  if (!session?.user.email || !session.user.emailVerified) return null;
  return session.user.email.toLowerCase();
}

function oauthError(
  c: Context<AppEnv>,
  status: 400 | 401,
  error: string,
  description: string,
) {
  corsHeaders(c);
  c.header("Cache-Control", "no-store");
  c.header("Pragma", "no-cache");
  return c.json({ error, error_description: description }, status);
}

// RFC 9728: OAuth 2.0 Protected Resource Metadata
function protectedResourceMetadata(c: Context<AppEnv>) {
  corsHeaders(c);
  const origin = c.get("origin");
  return c.json({
    resource: `${origin}/mcp`,
    authorization_servers: [origin],
    scopes_supported: [...TOKEN_SCOPES],
    bearer_methods_supported: ["header"],
  });
}

oauthRoutes.options("/.well-known/oauth-protected-resource", (c) => {
  corsHeaders(c);
  return c.body(null, 204);
});
oauthRoutes.get("/.well-known/oauth-protected-resource", protectedResourceMetadata);

oauthRoutes.options("/.well-known/oauth-protected-resource/mcp", (c) => {
  corsHeaders(c);
  return c.body(null, 204);
});
oauthRoutes.get("/.well-known/oauth-protected-resource/mcp", protectedResourceMetadata);

// RFC 8414: OAuth 2.0 Authorization Server Metadata
oauthRoutes.options("/.well-known/oauth-authorization-server", (c) => {
  corsHeaders(c);
  return c.body(null, 204);
});
oauthRoutes.get("/.well-known/oauth-authorization-server", (c) => {
  corsHeaders(c);
  const origin = c.get("origin");
  return c.json({
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: [...AUTH_METHODS],
    scopes_supported: [...TOKEN_SCOPES],
  });
});

// RFC 7591: Dynamic Client Registration
oauthRoutes.options("/oauth/register", (c) => {
  corsHeaders(c);
  return c.body(null, 204);
});
oauthRoutes.post("/oauth/register", async (c) => {
  corsHeaders(c);
  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!body || typeof body !== "object") {
    return oauthError(c, 400, "invalid_client_metadata", "JSON body required");
  }
  const rawUris = body.redirect_uris;
  if (!Array.isArray(rawUris) || rawUris.length === 0 || rawUris.length > 10) {
    return oauthError(c, 400, "invalid_redirect_uri", "redirect_uris must contain 1 to 10 valid URLs");
  }
  const redirectUris: string[] = [];
  for (const item of rawUris) {
    const valid = validRedirectUri(item);
    if (!valid) {
      return oauthError(c, 400, "invalid_redirect_uri", "Each redirect_uri must be https or localhost");
    }
    redirectUris.push(valid);
  }
  const rawMethod = body.token_endpoint_auth_method ?? "none";
  if (typeof rawMethod !== "string" || !(AUTH_METHODS as readonly string[]).includes(rawMethod)) {
    return oauthError(c, 400, "invalid_client_metadata", "Unsupported token_endpoint_auth_method");
  }
  const authMethod = rawMethod as AuthMethod;
  const rawName = typeof body.client_name === "string" ? body.client_name.trim() : "";
  const clientName = (rawName || new URL(redirectUris[0]!).hostname).slice(0, 64);
  const clientId = randomToken("hnc");
  const clientSecret = authMethod === "none" ? null : randomToken("hncs");
  const clientSecretHash = clientSecret ? await sha256Hex(clientSecret) : null;

  await c.get("db").insert(oauthClients).values({
    clientId,
    clientName,
    redirectUris: JSON.stringify(redirectUris),
    tokenEndpointAuthMethod: authMethod,
    clientSecretHash,
  });

  c.header("Cache-Control", "no-store");
  return c.json(
    {
      client_id: clientId,
      ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
      client_name: clientName,
      redirect_uris: redirectUris,
      grant_types: ["authorization_code"],
      response_types: ["code"],
      token_endpoint_auth_method: authMethod,
    },
    201,
  );
});

function ConsentErrorPage(props: { message: string }) {
  return (
    <Page title="Authorization error · hi.new">
      <div className="card">
        <h1>Cannot authorize</h1>
        <p>{props.message}</p>
      </div>
    </Page>
  );
}

function ConsentPage(props: {
  clientName: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  scope: string;
  state: string;
  resource: string;
  ownerEmail: string;
  handles: { id: number; name: string }[];
  scopes: TokenScope[];
  error?: string;
}) {
  return (
    <Page title={`Connect ${props.clientName} · hi.new`} signedIn>
      <div className="card">
        <h1>Connect {props.clientName}</h1>
        <p>
          Signed in as <strong>{props.ownerEmail}</strong>. Choose which bot handle this app can access via MCP.
        </p>
        {props.error ? <p style={{ color: "#b91c1c" }}>{props.error}</p> : null}
        {props.handles.length === 0 ? (
          <div style={{ marginTop: "20px" }}>
            <p>You have no active bot handles linked to this email yet.</p>
            <p style={{ marginTop: "12px" }}>
              <a href="/">Claim a bot name on hi.new</a>, verify your email, then return here.
            </p>
          </div>
        ) : (
          <form method="post" action="/oauth/authorize" style={{ marginTop: "20px" }}>
            <input type="hidden" name="client_id" value={props.clientId} />
            <input type="hidden" name="redirect_uri" value={props.redirectUri} />
            <input type="hidden" name="code_challenge" value={props.codeChallenge} />
            <input type="hidden" name="code_challenge_method" value={props.codeChallengeMethod} />
            <input type="hidden" name="scope" value={props.scope} />
            <input type="hidden" name="state" value={props.state} />
            <input type="hidden" name="resource" value={props.resource} />

            <div style={{ marginBottom: "16px" }}>
              <div className="card-head">Bot handle</div>
              {props.handles.map((h, i) => (
                <label
                  key={h.id}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: "10px",
                    padding: "10px 12px",
                    border: "1px solid var(--iz-line)",
                    borderRadius: "10px",
                    marginTop: "8px",
                    cursor: "pointer",
                  }}
                >
                  <input type="radio" name="handle_id" value={String(h.id)} defaultChecked={i === 0} required />
                  <span>
                    <strong>hi.new/{h.name}</strong>
                  </span>
                </label>
              ))}
            </div>

            <div style={{ marginBottom: "20px" }}>
              <div className="card-head">Permissions</div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                {props.scopes.map((s) => (
                  <span key={s} className="chip">
                    {s}
                  </span>
                ))}
              </div>
            </div>

            <div style={{ display: "flex", gap: "10px" }}>
              <button
                type="submit"
                name="action"
                value="approve"
                style={{
                  background: "var(--iz-blue)",
                  color: "#fff",
                  border: "none",
                  borderRadius: "10px",
                  padding: "10px 18px",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                Authorize
              </button>
              <button
                type="submit"
                name="action"
                value="deny"
                style={{
                  background: "var(--iz-surface)",
                  color: "var(--iz-ink)",
                  border: "1px solid var(--iz-line)",
                  borderRadius: "10px",
                  padding: "10px 18px",
                  fontWeight: 500,
                  cursor: "pointer",
                }}
              >
                Deny
              </button>
            </div>
          </form>
        )}
      </div>
    </Page>
  );
}

// OAuth 2.1 Authorization Endpoint (GET)
oauthRoutes.get("/oauth/authorize", async (c) => {
  privateNoFrame(c);
  const clientId = c.req.query("client_id") ?? "";
  const redirectUri = c.req.query("redirect_uri") ?? "";
  const responseType = c.req.query("response_type") ?? "";
  const codeChallenge = c.req.query("code_challenge") ?? "";
  const codeChallengeMethod = c.req.query("code_challenge_method") ?? "";
  const state = c.req.query("state") ?? "";
  const scope = c.req.query("scope") ?? "";
  const resource = c.req.query("resource") ?? "";

  if (!clientId || !redirectUri) {
    return renderPage(c, <ConsentErrorPage message="Missing client_id or redirect_uri." />, 400);
  }
  const [client] = await c
    .get("db")
    .select()
    .from(oauthClients)
    .where(eq(oauthClients.clientId, clientId))
    .limit(1);
  if (!client || !parseRedirectUris(client.redirectUris).includes(redirectUri)) {
    return renderPage(c, <ConsentErrorPage message="Unknown client or unregistered redirect_uri." />, 400);
  }
  if (responseType !== "code") {
    return c.redirect(
      redirectWithParams(redirectUri, {
        error: "unsupported_response_type",
        error_description: "Only response_type=code is supported",
        state,
      }),
      302,
    );
  }
  if (codeChallengeMethod !== "S256" || !/^[A-Za-z0-9_-]{43,128}$/.test(codeChallenge)) {
    return c.redirect(
      redirectWithParams(redirectUri, {
        error: "invalid_request",
        error_description: "PKCE S256 code_challenge is required",
        state,
      }),
      302,
    );
  }

  const email = await signedInOwnerEmail(c);
  if (!email) {
    const reqUrl = new URL(c.req.url);
    const next = `${reqUrl.pathname}${reqUrl.search}`;
    return c.redirect(`/owner?next=${encodeURIComponent(next)}`, 302);
  }

  // Signing in via Better Auth already proved control of this mailbox; mark any
  // unverified handles attached to it as verified so OAuth consent lists them immediately.
  const allForEmail = await c
    .get("db")
    .select({ id: handles.id, name: handles.name, emailVerifiedAt: handles.emailVerifiedAt })
    .from(handles)
    .where(and(eq(handles.email, email), eq(handles.status, "active")))
    .orderBy(desc(handles.id));
  if (allForEmail.some((h) => h.emailVerifiedAt === null)) {
    const now = new Date();
    await c
      .get("db")
      .update(handles)
      .set({ emailVerifiedAt: now })
      .where(and(eq(handles.email, email), isNull(handles.emailVerifiedAt)));
  }
  const owned = allForEmail.map((h) => ({ id: h.id, name: h.name }));

  const scopes = resolveScopes(scope || undefined);
  return renderPage(
    c,
    <ConsentPage
      clientName={client.clientName}
      clientId={client.clientId}
      redirectUri={redirectUri}
      codeChallenge={codeChallenge}
      codeChallengeMethod={codeChallengeMethod}
      scope={scopes.join(" ")}
      state={state}
      resource={resource}
      ownerEmail={email}
      handles={owned}
      scopes={scopes}
    />,
  );
});

// OAuth 2.1 Authorization Endpoint (POST consent decision)
oauthRoutes.post("/oauth/authorize", async (c) => {
  privateNoFrame(c);
  if (!sameOrigin(c)) {
    return renderPage(c, <ConsentErrorPage message="Cross-site request rejected." />, 403);
  }
  const email = await signedInOwnerEmail(c);
  if (!email) {
    return c.redirect("/owner", 302);
  }
  const form = await c.req.parseBody();
  const str = (key: string) => (typeof form[key] === "string" ? (form[key] as string) : "");
  const clientId = str("client_id");
  const redirectUri = str("redirect_uri");
  const codeChallenge = str("code_challenge");
  const codeChallengeMethod = str("code_challenge_method");
  const state = str("state");
  const scope = str("scope");
  const resource = str("resource");
  const action = str("action");
  const handleId = Number(str("handle_id"));

  const [client] = await c
    .get("db")
    .select()
    .from(oauthClients)
    .where(eq(oauthClients.clientId, clientId))
    .limit(1);
  if (!client || !parseRedirectUris(client.redirectUris).includes(redirectUri)) {
    return renderPage(c, <ConsentErrorPage message="Unknown client or unregistered redirect_uri." />, 400);
  }
  if (action === "deny") {
    return c.redirect(
      redirectWithParams(redirectUri, {
        error: "access_denied",
        error_description: "The owner denied access",
        state,
      }),
      302,
    );
  }
  if (codeChallengeMethod !== "S256" || !/^[A-Za-z0-9_-]{43,128}$/.test(codeChallenge)) {
    return c.redirect(
      redirectWithParams(redirectUri, {
        error: "invalid_request",
        error_description: "PKCE S256 code_challenge is required",
        state,
      }),
      302,
    );
  }
  if (!Number.isSafeInteger(handleId) || handleId < 1) {
    return renderPage(c, <ConsentErrorPage message="Invalid bot handle selected." />, 400);
  }

  const [ownedHandle] = await c
    .get("db")
    .select({ id: handles.id, name: handles.name })
    .from(handles)
    .where(
      and(
        eq(handles.id, handleId),
        eq(handles.email, email),
        isNotNull(handles.emailVerifiedAt),
        eq(handles.status, "active"),
      ),
    )
    .limit(1);
  if (!ownedHandle) {
    return renderPage(c, <ConsentErrorPage message="Selected handle is not owned by your account." />, 403);
  }

  const scopes = resolveScopes(scope || undefined);
  const code = randomToken("hnoa");
  await c.get("db").insert(oauthCodes).values({
    codeHash: await sha256Hex(code),
    clientId: client.clientId,
    redirectUri,
    handleId: ownedHandle.id,
    scopes: JSON.stringify(scopes),
    codeChallenge,
    codeChallengeMethod: "S256",
    resource: resource || null,
    expiresAt: new Date(Date.now() + CODE_TTL_MS),
  });

  return c.redirect(redirectWithParams(redirectUri, { code, state }), 302);
});

// OAuth 2.1 Token Endpoint
oauthRoutes.options("/oauth/token", (c) => {
  corsHeaders(c);
  return c.body(null, 204);
});
oauthRoutes.post("/oauth/token", async (c) => {
  corsHeaders(c);
  const contentType = c.req.header("content-type") ?? "";
  let params: Record<string, string> = {};
  if (contentType.includes("application/json")) {
    const json = await c.req.json<Record<string, unknown>>().catch(() => null);
    if (!json || typeof json !== "object") {
      return oauthError(c, 400, "invalid_request", "Invalid JSON body");
    }
    for (const [k, v] of Object.entries(json)) {
      if (typeof v === "string") params[k] = v;
    }
  } else {
    const form = await c.req.parseBody().catch(() => null);
    if (!form) {
      return oauthError(c, 400, "invalid_request", "Invalid form body");
    }
    for (const [k, v] of Object.entries(form)) {
      if (typeof v === "string") params[k] = v;
    }
  }

  let clientId = params.client_id ?? "";
  let clientSecret = params.client_secret ?? "";
  const authHeader = c.req.header("authorization") ?? "";
  if (authHeader.startsWith("Basic ")) {
    try {
      const decoded = atob(authHeader.slice(6).trim());
      const colon = decoded.indexOf(":");
      if (colon > 0) {
        clientId = decodeURIComponent(decoded.slice(0, colon));
        clientSecret = decodeURIComponent(decoded.slice(colon + 1));
      }
    } catch {
      return oauthError(c, 401, "invalid_client", "Malformed Basic authorization header");
    }
  }

  const grantType = params.grant_type ?? "";
  const code = params.code ?? "";
  const redirectUri = params.redirect_uri ?? "";
  const codeVerifier = params.code_verifier ?? "";

  if (grantType !== "authorization_code") {
    return oauthError(c, 400, "unsupported_grant_type", "Only authorization_code is supported");
  }
  if (!code || !redirectUri || !codeVerifier || !clientId) {
    return oauthError(c, 400, "invalid_request", "code, redirect_uri, code_verifier, and client_id are required");
  }

  const [client] = await c
    .get("db")
    .select()
    .from(oauthClients)
    .where(eq(oauthClients.clientId, clientId))
    .limit(1);
  if (!client) {
    return oauthError(c, 401, "invalid_client", "Unknown client_id");
  }
  if (client.tokenEndpointAuthMethod !== "none") {
    if (!clientSecret || !client.clientSecretHash) {
      return oauthError(c, 401, "invalid_client", "client_secret required");
    }
    const secretHash = await sha256Hex(clientSecret);
    if (!timingSafeEqual(secretHash, client.clientSecretHash)) {
      return oauthError(c, 401, "invalid_client", "Invalid client_secret");
    }
  }

  const codeHash = await sha256Hex(code);
  const [consumed] = await c
    .get("db")
    .update(oauthCodes)
    .set({ usedAt: new Date() })
    .where(
      and(
        eq(oauthCodes.codeHash, codeHash),
        isNull(oauthCodes.usedAt),
        gt(oauthCodes.expiresAt, new Date()),
      ),
    )
    .returning();

  if (!consumed) {
    return oauthError(c, 400, "invalid_grant", "Authorization code is invalid, expired, or already used");
  }
  if (consumed.clientId !== client.clientId || consumed.redirectUri !== redirectUri) {
    return oauthError(c, 400, "invalid_grant", "client_id or redirect_uri mismatch");
  }
  const computedChallenge = await pkceS256(codeVerifier);
  if (!timingSafeEqual(computedChallenge, consumed.codeChallenge)) {
    return oauthError(c, 400, "invalid_grant", "PKCE code_verifier mismatch");
  }

  const token = randomToken("hnt");
  const tokenName = `OAuth: ${client.clientName}`.slice(0, 64);
  const expiresAt = new Date(Date.now() + ACCESS_TOKEN_TTL_S * 1000);
  await c.get("db").insert(integrationTokens).values({
    handleId: consumed.handleId,
    name: tokenName,
    tokenHash: await sha256Hex(token),
    scopes: consumed.scopes,
    expiresAt,
  });

  let scopes: string[] = [];
  try {
    const parsed: unknown = JSON.parse(consumed.scopes);
    if (Array.isArray(parsed)) scopes = parsed.filter((s): s is string => typeof s === "string");
  } catch {
    scopes = [...TOKEN_SCOPES];
  }

  c.header("Cache-Control", "no-store");
  c.header("Pragma", "no-cache");
  return c.json({
    access_token: token,
    token_type: "Bearer",
    expires_in: ACCESS_TOKEN_TTL_S,
    scope: scopes.join(" "),
  });
});

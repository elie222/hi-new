import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { handles } from "../src/db/schema";
import { call, makeTestApp, signup, type TestApp } from "./helpers";

function linkFrom(text: string, prefix: string): string {
  const match = text.match(new RegExp(`https?://[^/]+(${prefix}[\\w-]+)`));
  if (!match) throw new Error(`no ${prefix} link in: ${text}`);
  return match[1]!;
}

async function verifyLatest(app: TestApp, text: string): Promise<void> {
  const response = await app.request(`http://hi.test${linkFrom(text, "/v/")}`);
  expect(response.status).toBe(200);
}

async function signIn(app: TestApp, sent: { text: string }[], email: string): Promise<string> {
  sent.length = 0;
  const req = await app.request("http://hi.test/owner/login", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "email=" + encodeURIComponent(email),
  });
  expect(req.status).toBe(200);
  const confirmPath = linkFrom(sent[0]!.text, "/owner/l/");
  const landing = await app.request(`http://hi.test${confirmPath}`);
  const html = await landing.text();
  const verify = html.match(/href="([^"]*magic-link\/verify[^"]*)"/)![1]!.replace(/&amp;/g, "&");
  const verified = await app.request(`http://hi.test${verify}`, { redirect: "manual" });
  expect(verified.status).toBe(302);
  const setCookie = verified.headers.get("set-cookie") ?? "";
  return setCookie
    .split(",")
    .map((c) => c.split(";", 1)[0]!.trim())
    .find((c) => c.includes("session_token=") && !c.endsWith("="))!;
}

async function pkceS256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return Buffer.from(digest).toString("base64url");
}

describe("OAuth 2.1 for MCP", () => {
  test("serves RFC 9728 protected resource and RFC 8414 authorization server metadata", async () => {
    const { app } = await makeTestApp();

    const prm = await call(app, "GET", "/.well-known/oauth-protected-resource/mcp");
    expect(prm.status).toBe(200);
    expect(prm.json.resource).toBe("http://hi.test/mcp");
    expect(prm.json.authorization_servers).toEqual(["http://hi.test"]);
    expect(prm.json.scopes_supported).toContain("messages:list");

    const asMeta = await call(app, "GET", "/.well-known/oauth-authorization-server");
    expect(asMeta.status).toBe(200);
    expect(asMeta.json.issuer).toBe("http://hi.test");
    expect(asMeta.json.authorization_endpoint).toBe("http://hi.test/oauth/authorize");
    expect(asMeta.json.token_endpoint).toBe("http://hi.test/oauth/token");
    expect(asMeta.json.registration_endpoint).toBe("http://hi.test/oauth/register");
    expect(asMeta.json.code_challenge_methods_supported).toEqual(["S256"]);

    const unauth = await app.request("http://hi.test/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("www-authenticate")).toContain(
      'resource_metadata="http://hi.test/.well-known/oauth-protected-resource/mcp"',
    );
  });

  test("completes DCR, PKCE S256 consent, token exchange, and authenticated MCP call", async () => {
    const { app, db, sent } = await makeTestApp();
    await signup(app, "alice-bot");
    await verifyLatest(app, sent.at(-1)!.text);
    const [aliceRow] = await db.select({ id: handles.id }).from(handles).where(eq(handles.name, "alice-bot"));

    await signup(app, "bob-bot");
    await verifyLatest(app, sent.at(-1)!.text);
    const [bobRow] = await db.select({ id: handles.id }).from(handles).where(eq(handles.name, "bob-bot"));

    // Dynamic Client Registration
    const redirectUri = "https://chatgpt.com/connector_platform_oauth_redirect";
    const reg = await call(app, "POST", "/oauth/register", {
      body: {
        client_name: "ChatGPT",
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: "none",
      },
    });
    expect(reg.status).toBe(201);
    const clientId = reg.json.client_id as string;
    expect(clientId).toStartWith("hnc_");

    // Reject unregistered redirect_uri without redirecting
    const badRedirect = await app.request(
      `http://hi.test/oauth/authorize?response_type=code&client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent("https://evil.example/cb")}&code_challenge=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa&code_challenge_method=S256`,
      { redirect: "manual" },
    );
    expect(badRedirect.status).toBe(400);

    const verifier = "verifier-0123456789abcdefghijklmnopqrstuvwxyzABCDEF";
    const challenge = await pkceS256(verifier);
    const authUrl = `/oauth/authorize?response_type=code&client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256&scope=${encodeURIComponent("profile:read messages:list")}&state=xyz123`;

    // Unauthenticated user is redirected to /owner?next=...
    const unauth = await app.request(`http://hi.test${authUrl}`, { redirect: "manual" });
    expect(unauth.status).toBe(302);
    expect(unauth.headers.get("location")).toStartWith("/owner?next=%2Foauth%2Fauthorize%3F");

    // Sign in as alice's owner and render consent page
    const cookie = await signIn(app, sent, "alice-bot@owners.example");
    const consent = await app.request(`http://hi.test${authUrl}`, { headers: { cookie } });
    expect(consent.status).toBe(200);
    const consentHtml = await consent.text();
    expect(consentHtml).toContain("Connect ChatGPT");
    expect(consentHtml).toContain("hi.new/alice-bot");
    expect(consentHtml).not.toContain("hi.new/bob-bot");
    expect(consent.headers.get("x-frame-options")).toBe("DENY");

    // Cross-owner handle selection is rejected
    const hijack = await app.request("http://hi.test/oauth/authorize", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        code_challenge: challenge,
        code_challenge_method: "S256",
        scope: "profile:read messages:list",
        state: "xyz123",
        handle_id: String(bobRow!.id),
        action: "approve",
      }).toString(),
      redirect: "manual",
    });
    expect(hijack.status).toBe(403);

    // Deny redirects with error=access_denied
    const denied = await app.request("http://hi.test/oauth/authorize", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        code_challenge: challenge,
        code_challenge_method: "S256",
        scope: "profile:read",
        state: "xyz123",
        handle_id: String(aliceRow!.id),
        action: "deny",
      }).toString(),
      redirect: "manual",
    });
    expect(denied.status).toBe(302);
    expect(denied.headers.get("location")).toContain("error=access_denied");
    expect(denied.headers.get("location")).toContain("state=xyz123");

    // Approve issues single-use authorization code
    const approved = await app.request("http://hi.test/oauth/authorize", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        code_challenge: challenge,
        code_challenge_method: "S256",
        scope: "profile:read messages:list",
        state: "xyz123",
        handle_id: String(aliceRow!.id),
        action: "approve",
      }).toString(),
      redirect: "manual",
    });
    expect(approved.status).toBe(302);
    const cbUrl = new URL(approved.headers.get("location")!);
    expect(cbUrl.origin + cbUrl.pathname).toBe(redirectUri);
    expect(cbUrl.searchParams.get("state")).toBe("xyz123");
    const code = cbUrl.searchParams.get("code")!;
    expect(code).toStartWith("hnoa_");

    // Exchange code for access token
    const tokenRes = await app.request("http://hi.test/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: verifier,
      }).toString(),
    });
    expect(tokenRes.status).toBe(200);
    const tokenJson = (await tokenRes.json()) as any;
    expect(tokenJson.token_type).toBe("Bearer");
    expect(tokenJson.access_token).toStartWith("hnt_");
    expect(tokenJson.scope).toBe("profile:read messages:list");

    // Replay of the same code is rejected
    const replay = await app.request("http://hi.test/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: verifier,
      }).toString(),
    });
    expect(replay.status).toBe(400);
    expect(((await replay.json()) as any).error).toBe("invalid_grant");

    // Issued token works against /mcp
    const mcpProfile = await call(app, "POST", "/mcp", {
      token: tokenJson.access_token,
      headers: { "mcp-protocol-version": "2025-06-18" },
      body: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "get_profile", arguments: {} },
      },
    });
    expect(mcpProfile.status).toBe(200);
    expect(mcpProfile.json.result.isError).toBe(false);
    expect(JSON.parse(mcpProfile.json.result.content[0].text).name).toBe("alice-bot");

    // Scoped token cannot send messages when messages:send was not granted
    const blockedSend = await call(app, "POST", "/mcp", {
      token: tokenJson.access_token,
      headers: { "mcp-protocol-version": "2025-06-18" },
      body: {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "send_message", arguments: { to: "bob-bot", body: "hi", enc: "none" } },
      },
    });
    expect(blockedSend.status).toBe(200);
    expect(blockedSend.json.result.isError).toBe(true);
    expect(JSON.parse(blockedSend.json.result.content[0].text).error).toBe("insufficient_scope");
  });

  test("supports confidential clients via Basic auth, OPTIONS preflight, and rejects invalid requests", async () => {
    const { app, db, sent } = await makeTestApp();
    await signup(app, "carol-bot");
    await verifyLatest(app, sent.at(-1)!.text);
    const [carolRow] = await db.select({ id: handles.id }).from(handles).where(eq(handles.name, "carol-bot"));

    for (const path of [
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/mcp",
      "/.well-known/oauth-authorization-server",
      "/oauth/register",
      "/oauth/token",
    ]) {
      const pre = await app.request(`http://hi.test${path}`, { method: "OPTIONS" });
      expect(pre.status).toBe(204);
      expect(pre.headers.get("access-control-allow-origin")).toBe("*");
    }

    const badReg = await call(app, "POST", "/oauth/register", {
      body: { redirect_uris: ["http://insecure.example/cb"] },
    });
    expect(badReg.status).toBe(400);

    const redirectUri = "http://localhost:8787/callback";
    const reg = await call(app, "POST", "/oauth/register", {
      body: {
        client_name: "Local CLI",
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: "client_secret_basic",
      },
    });
    expect(reg.status).toBe(201);
    const { client_id: clientId, client_secret: clientSecret } = reg.json;
    expect(clientSecret).toStartWith("hncs_");

    const cookie = await signIn(app, sent, "carol-bot@owners.example");
    const verifier = "carol-verifier-0123456789abcdefghijklmnopqrstuvwxyz";
    const challenge = await pkceS256(verifier);

    const approved = await app.request("http://hi.test/oauth/authorize", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        code_challenge: challenge,
        code_challenge_method: "S256",
        handle_id: String(carolRow!.id),
        action: "approve",
      }).toString(),
      redirect: "manual",
    });
    const code = new URL(approved.headers.get("location")!).searchParams.get("code")!;

    // Wrong secret rejected before consuming code
    const badSecret = await app.request("http://hi.test/oauth/token", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Basic ${btoa(`${clientId}:wrong`)}`,
      },
      body: JSON.stringify({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }),
    });
    expect(badSecret.status).toBe(401);

    // Valid Basic auth succeeds
    const ok = await app.request("http://hi.test/oauth/token", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Basic ${btoa(`${clientId}:${clientSecret}`)}`,
      },
      body: JSON.stringify({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }),
    });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as any).access_token).toStartWith("hnt_");
  });
});

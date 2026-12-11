import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { and, count, eq, sql } from "drizzle-orm";
import { MAX_FREE_HANDLES_PER_EMAIL } from "../src/context";
import { handles } from "../src/db/schema";
import { call, makeTestApp, type TestApp } from "./helpers";
import type { Db } from "../src/db/client";

type Act =
  | { op: "signup"; name: string; email: string | null }
  | { op: "attach-email"; name: string; email: string };

type Reply = {
  op: Act["op"];
  name: string;
  status: number;
  error?: string;
  token?: string;
};

interface Snap {
  freeHandlesForEmail: number;
  allNames: string[];
}

interface State {
  claimed: string[];
}

const TARGET_EMAIL = "shared@owners.example";

let shared: { app: TestApp; db: Db } | null = null;

async function getShared() {
  if (!shared) {
    const { app, db } = await makeTestApp();
    shared = { app, db };
  }
  await shared.db.execute(
    sql`TRUNCATE handles, invites, grants, groups, group_members, group_invites, messages, message_payloads, message_transcripts, email_tokens, rate_counters, payments, stripe_subscription_states, notification_destinations, integration_tokens RESTART IDENTITY CASCADE`,
  );
  return shared;
}

interface Env {
  app: TestApp;
  db: Db;
  tokens: Map<string, string>;
}

const api = host<Env, Act, Reply, Snap>({
  async open() {
    const { app, db } = await getShared();
    // Seed MAX_FREE_HANDLES_PER_EMAIL - 1 handles so the boundary is 1 away.
    const rows = Array.from({ length: MAX_FREE_HANDLES_PER_EMAIL - 1 }, (_, i) => ({
      name: `seed-bot-${i}`,
      bearerHash: `seed-hash-${i}`,
      email: TARGET_EMAIL,
      tier: "free" as const,
      status: "active" as const,
    }));
    await db.insert(handles).values(rows);
    return { app, db, tokens: new Map() };
  },
  async act(env, a) {
    if (a.op === "signup") {
      const res = await call(env.app, "POST", "/api/handles", {
        body: a.email ? { name: a.name, email: a.email } : { name: a.name },
      });
      if (res.status === 201 && res.json?.token) {
        env.tokens.set(a.name, res.json.token);
      }
      return { op: a.op, name: a.name, status: res.status, error: res.json?.error };
    }
    const token = env.tokens.get(a.name);
    if (!token) return { op: a.op, name: a.name, status: 404, error: "no_token" };
    const res = await call(env.app, "PATCH", "/api/handles/me", {
      token,
      body: { email: a.email },
    });
    return { op: a.op, name: a.name, status: res.status, error: res.json?.error };
  },
  async observe(env) {
    const [row] = await env.db
      .select({ n: count() })
      .from(handles)
      .where(and(eq(handles.email, TARGET_EMAIL), eq(handles.tier, "free")));
    const all = await env.db.select({ name: handles.name }).from(handles);
    return {
      freeHandlesForEmail: row?.n ?? 0,
      allNames: all.map((r) => r.name).sort(),
    };
  },
});

export default test<Act, State, { api: typeof api }>({
  id: "handles-email-limit",
  maxSteps: 6,
  concurrency: 2,
  hosts: { api },
  state: () => ({ claimed: [] }),
  choices(w): Choice<Act>[] {
    const out: Choice<Act>[] = [
      choice<Act>({ op: "signup", name: "extra-bot-a", email: TARGET_EMAIL }, 3),
      choice<Act>({ op: "signup", name: "extra-bot-b", email: TARGET_EMAIL }, 3),
      choice<Act>({ op: "signup", name: "extra-bot-c", email: null }, 2),
      choice<Act>({ op: "signup", name: "extra-bot-d", email: null }, 2),
    ];
    for (const name of w.state.claimed) {
      out.push(choice<Act>({ op: "attach-email", name, email: TARGET_EMAIL }, 3));
    }
    return out;
  },
  act(w, a) {
    w.hosts.api.send(a);
  },
  reply(w, sent, rawReply) {
    const reply = rawReply as Reply;
    assert(reply.status < 500, "no-500", `${sent.action.op} returned ${reply.status}: ${reply.error}`);
    if (reply.op === "signup" && reply.status === 201 && !w.state.claimed.includes(reply.name)) {
      w.state.claimed.push(reply.name);
    }
  },
  check(w) {
    assert(
      w.snapshots.api.freeHandlesForEmail <= MAX_FREE_HANDLES_PER_EMAIL,
      "email-free-handle-limit",
      `email holds ${w.snapshots.api.freeHandlesForEmail} free handles, exceeding limit ${MAX_FREE_HANDLES_PER_EMAIL}`,
    );
  },
});

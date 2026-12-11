import { assert, choice, expect, host, test, type Choice } from "@anomaly/tear/mbt";
import { sql } from "drizzle-orm";
import { grants, handles, invites } from "../src/db/schema";
import { call, makeTestApp, signup, type TestApp } from "./helpers";
import type { Db } from "../src/db/client";

type HandleName = "alice-bot" | "bob-bot" | "carol-bot";

type Act =
  | { op: "invite"; from: HandleName }
  | { op: "redeem"; by: HandleName; inviteIdx: number }
  | { op: "revoke"; by: HandleName; peer: HandleName };

type Reply = {
  op: Act["op"];
  status: number;
  error?: string;
  token?: string;
  inviteIdx?: number;
};

interface Snap {
  grantPairs: string[];
  inviteStates: { id: number; creator: string; redeemedBy: string | null }[];
}

interface State {
  invites: { creator: HandleName; token: string }[];
  redeemedInviteIdxs: number[];
}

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
  tokens: Record<HandleName, string>;
  inviteTokens: string[];
}

const api = host<Env, Act, Reply, Snap>({
  async open() {
    const { app, db } = await getShared();
    const alice = await signup(app, "alice-bot");
    const bob = await signup(app, "bob-bot");
    const carol = await signup(app, "carol-bot");
    return {
      app,
      db,
      tokens: { "alice-bot": alice.token, "bob-bot": bob.token, "carol-bot": carol.token },
      inviteTokens: [],
    };
  },
  async act(env, a) {
    if (a.op === "invite") {
      const res = await call(env.app, "POST", "/api/invites", { token: env.tokens[a.from] });
      const token = res.status === 201 ? (res.json.token as string) : undefined;
      if (token) env.inviteTokens.push(token);
      return { op: "invite", status: res.status, error: res.json?.error, token };
    }
    if (a.op === "redeem") {
      const token = env.inviteTokens[a.inviteIdx];
      if (!token) return { op: "redeem", status: 404, error: "missing_local_token", inviteIdx: a.inviteIdx };
      const res = await call(env.app, "POST", `/api/invites/${token}/redeem`, {
        token: env.tokens[a.by],
      });
      return { op: "redeem", status: res.status, error: res.json?.error, inviteIdx: a.inviteIdx };
    }
    const res = await call(env.app, "DELETE", `/api/grants/${a.peer}`, {
      token: env.tokens[a.by],
    });
    return { op: "revoke", status: res.status, error: res.json?.error };
  },
  async observe(env) {
    const allHandles = await env.db.select({ id: handles.id, name: handles.name }).from(handles);
    const idToName = new Map(allHandles.map((h) => [h.id, h.name]));
    const allGrants = await env.db.select().from(grants);
    const grantPairs = allGrants
      .map((g) => `${idToName.get(g.handleId)}->${idToName.get(g.peerId)}`)
      .filter((p) => !p.includes("hi->") && !p.includes("->hi"))
      .sort();
    const allInvites = await env.db.select().from(invites);
    const inviteStates = allInvites
      .map((i) => ({
        id: i.id,
        creator: idToName.get(i.creatorId) ?? "?",
        redeemedBy: i.redeemedById ? (idToName.get(i.redeemedById) ?? "?") : null,
      }))
      .sort((a, b) => a.id - b.id);
    return { grantPairs, inviteStates };
  },
});

export default test<Act, State, { api: typeof api }>({
  id: "grants-invites",
  maxSteps: 12,
  concurrency: 2,
  hosts: { api },
  state: () => ({ invites: [], redeemedInviteIdxs: [] }),
  choices(w): Choice<Act>[] {
    const out: Choice<Act>[] = [
      choice<Act>({ op: "invite", from: "alice-bot" }, 2),
      choice<Act>({ op: "invite", from: "bob-bot" }, 2),
      choice<Act>({ op: "revoke", by: "alice-bot", peer: "bob-bot" }, 2),
      choice<Act>({ op: "revoke", by: "bob-bot", peer: "alice-bot" }, 2),
    ];
    for (let i = 0; i < w.state.invites.length; i++) {
      const inv = w.state.invites[i]!;
      for (const by of ["alice-bot", "bob-bot", "carol-bot"] as const) {
        if (by !== inv.creator) {
          out.push(choice<Act>({ op: "redeem", by, inviteIdx: i }, 3));
        }
      }
    }
    return out;
  },
  act(w, a) {
    w.hosts.api.send(a);
  },
  reply(w, sent, rawReply) {
    const reply = rawReply as Reply;
    assert(reply.status < 500, "no-500", `${sent.action.op} returned ${reply.status}: ${reply.error}`);
    if (reply.op === "invite" && reply.status === 201 && reply.token && sent.action.op === "invite") {
      w.state.invites.push({ creator: sent.action.from, token: reply.token });
    }
    if (reply.op === "redeem" && reply.status === 200 && reply.inviteIdx !== undefined) {
      assert(
        !w.state.redeemedInviteIdxs.includes(reply.inviteIdx),
        "invite-single-use",
        `invite #${reply.inviteIdx} was redeemed more than once`,
      );
      w.state.redeemedInviteIdxs.push(reply.inviteIdx);
    }
  },
  check(w) {
    const pairSet = new Set(w.snapshots.api.grantPairs);
    for (const pair of pairSet) {
      const [a, b] = pair.split("->");
      assert(
        pairSet.has(`${b}->${a}`),
        "grants-mutual",
        `asymmetric grant: ${pair} exists without ${b}->${a} (all: ${[...pairSet].join(", ")})`,
      );
    }
    expect(w.snapshots.api.inviteStates.length, "invite-count").toEqual(w.state.invites.length);
  },
});

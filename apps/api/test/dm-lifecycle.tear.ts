import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { eq, sql } from "drizzle-orm";
import { messagePayloads, messages } from "../src/db/schema";
import { hourlySweep } from "../src/sweeps";
import { call, connect, makeTestApp, signup, type TestApp } from "./helpers";
import type { Db } from "../src/db/client";

type Act =
  | { op: "send"; key: string | null; body: string }
  | { op: "inbox" }
  | { op: "get"; msgIdx: number }
  | { op: "ack"; msgIdx: number }
  | { op: "expire"; msgIdx: number }
  | { op: "sweep" };

type Reply = {
  op: Act["op"];
  status: number;
  error?: string;
  id?: number;
  replayed?: boolean;
  acknowledged?: number;
};

interface Snap {
  messages: {
    id: number;
    idempotencyKey: string | null;
    openedAt: boolean;
    acknowledgedAt: boolean;
    expiredAt: boolean;
    hasPayload: boolean;
  }[];
}

interface State {
  msgIds: number[];
  expiredIds: number[];
  ackedIds: number[];
  idempotencyIds: Record<string, number>;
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
  aliceToken: string;
  bobToken: string;
  msgIds: number[];
}

const api = host<Env, Act, Reply, Snap>({
  async open() {
    const { app, db } = await getShared();
    const alice = await signup(app, "alice-bot");
    const bob = await signup(app, "bob-bot");
    await connect(app, alice, bob);
    return { app, db, aliceToken: alice.token, bobToken: bob.token, msgIds: [] };
  },
  async act(env, a) {
    if (a.op === "send") {
      const res = await call(env.app, "POST", "/api/dm/bob-bot", {
        token: env.aliceToken,
        body: {
          body: a.body,
          enc: "none",
          ...(a.key ? { idempotency_key: a.key } : {}),
        },
      });
      if (res.status === 201 && typeof res.json?.id === "number" && !env.msgIds.includes(res.json.id)) {
        env.msgIds.push(res.json.id);
      }
      return {
        op: a.op,
        status: res.status,
        error: res.json?.error,
        id: res.json?.id,
        replayed: res.json?.replayed,
      };
    }
    if (a.op === "inbox") {
      const res = await call(env.app, "GET", "/api/inbox", { token: env.bobToken });
      return { op: a.op, status: res.status, error: res.json?.error };
    }
    if (a.op === "get") {
      const id = env.msgIds[a.msgIdx];
      if (!id) return { op: a.op, status: 404, error: "no_msg" };
      const res = await call(env.app, "GET", `/api/inbox/${id}`, { token: env.bobToken });
      return { op: a.op, status: res.status, error: res.json?.error, id };
    }
    if (a.op === "ack") {
      const id = env.msgIds[a.msgIdx];
      if (!id) return { op: a.op, status: 404, error: "no_msg" };
      const res = await call(env.app, "POST", "/api/inbox/ack", {
        token: env.bobToken,
        body: { ids: [id] },
      });
      return {
        op: a.op,
        status: res.status,
        error: res.json?.error,
        id,
        acknowledged: res.json?.acknowledged,
      };
    }
    if (a.op === "expire") {
      const id = env.msgIds[a.msgIdx];
      if (!id) return { op: a.op, status: 404, error: "no_msg" };
      // Simulate the message passing its 7-day TTL before hourlySweep runs.
      await env.db
        .update(messages)
        .set({ expiresAt: new Date(Date.now() - 60_000) })
        .where(eq(messages.id, id));
      return { op: a.op, status: 200, id };
    }
    await hourlySweep(env.db, new Date());
    return { op: a.op, status: 200 };
  },
  async observe(env) {
    const rows = await env.db.select().from(messages);
    const payloads = await env.db.select({ id: messagePayloads.messageId }).from(messagePayloads);
    const payloadSet = new Set(payloads.map((p) => p.id));
    return {
      messages: rows
        .filter((r) => r.tag === "granted")
        .map((r) => ({
          id: r.id,
          idempotencyKey: r.idempotencyKey,
          openedAt: r.openedAt !== null,
          acknowledgedAt: r.acknowledgedAt !== null,
          expiredAt: r.expiredAt !== null,
          hasPayload: payloadSet.has(r.id),
        }))
        .sort((a, b) => a.id - b.id),
    };
  },
});

export default test<Act, State, { api: typeof api }>({
  id: "dm-lifecycle",
  maxSteps: 10,
  concurrency: 2,
  hosts: { api },
  state: () => ({ msgIds: [], expiredIds: [], ackedIds: [], idempotencyIds: {} }),
  choices(w): Choice<Act>[] {
    const out: Choice<Act>[] = [
      choice<Act>({ op: "send", key: "k1", body: "hello" }, 3),
      choice<Act>({ op: "send", key: "k1", body: "different" }, 2),
      choice<Act>({ op: "send", key: null, body: "plain" }, 2),
      choice<Act>({ op: "inbox" }, 1),
      choice<Act>({ op: "sweep" }, 2),
    ];
    for (let i = 0; i < w.state.msgIds.length; i++) {
      out.push(choice<Act>({ op: "get", msgIdx: i }, 1));
      out.push(choice<Act>({ op: "ack", msgIdx: i }, 3));
      out.push(choice<Act>({ op: "expire", msgIdx: i }, 2));
    }
    return out;
  },
  act(w, a) {
    w.hosts.api.send(a);
  },
  reply(w, sent, rawReply) {
    const reply = rawReply as Reply;
    assert(reply.status < 500, "no-500", `${sent.action.op} returned ${reply.status}: ${reply.error}`);
    if (reply.op === "send" && reply.status === 201 && reply.id !== undefined) {
      if (!w.state.msgIds.includes(reply.id)) w.state.msgIds.push(reply.id);
      if (sent.action.op === "send" && sent.action.key) {
        const prev = w.state.idempotencyIds[sent.action.key];
        if (prev !== undefined) {
          assert(
            prev === reply.id,
            "idempotency-same-id",
            `key ${sent.action.key} returned id ${reply.id}, expected ${prev}`,
          );
        } else {
          w.state.idempotencyIds[sent.action.key] = reply.id;
        }
      }
    }
    if (reply.op === "expire" && reply.status === 200 && reply.id !== undefined) {
      if (!w.state.expiredIds.includes(reply.id)) w.state.expiredIds.push(reply.id);
    }
    if (reply.op === "ack" && reply.status === 200 && reply.acknowledged && reply.acknowledged > 0 && reply.id !== undefined) {
      assert(
        !w.state.expiredIds.includes(reply.id),
        "expired-message-not-acknowledged",
        `POST /api/inbox/ack acknowledged already-expired message #${reply.id}`,
      );
      if (!w.state.ackedIds.includes(reply.id)) w.state.ackedIds.push(reply.id);
    }
  },
  check(w) {
    for (const m of w.snapshots.api.messages) {
      assert(
        !(m.acknowledgedAt && m.expiredAt),
        "not-both-acked-and-expired",
        `message #${m.id} has both acknowledgedAt and expiredAt set`,
      );
      if (m.acknowledgedAt || m.expiredAt) {
        assert(
          !m.hasPayload,
          "terminal-message-no-payload",
          `message #${m.id} is terminal but still has a live payload`,
        );
      }
    }
  },
});

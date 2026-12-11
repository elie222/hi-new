import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { eq, sql } from "drizzle-orm";
import { groupInvites, groupMembers, groups, handles, messagePayloads, messages } from "../src/db/schema";
import { call, makeTestApp, signup, TEST_RECIPIENT, type TestApp } from "./helpers";
import type { Db } from "../src/db/client";

type HandleName = "alice-bot" | "bob-bot" | "carol-bot";

type Act =
  | { op: "create-group"; by: HandleName }
  | { op: "join"; by: HandleName; inviteIdx: number }
  | { op: "rotate-invite"; by: HandleName }
  | { op: "send"; by: HandleName }
  | { op: "remove"; by: HandleName; target: HandleName }
  | { op: "delete-group"; by: HandleName }
  | { op: "toggle-key"; by: HandleName; enable: boolean };

type Reply = {
  op: Act["op"];
  status: number;
  error?: string;
  groupId?: string;
  inviteToken?: string;
};

interface Snap {
  groups: { id: number; publicId: string; ownerId: number }[];
  members: { groupId: number; handle: string; role: string }[];
  activeInvitesPerGroup: Record<number, number>;
  liveGroupPayloads: { messageId: number; groupId: number | null; groupPublicId: string | null; to: string }[];
}

interface State {
  groupPublicId: string | null;
  deletedGroupPublicIds: string[];
  inviteCount: number;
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
  groupPublicId: string | null;
  inviteTokens: string[];
}

const api = host<Env, Act, Reply, Snap>({
  async open() {
    const { app, db } = await getShared();
    const alice = await signup(app, "alice-bot");
    const bob = await signup(app, "bob-bot");
    const carol = await signup(app, "carol-bot");
    const g = await call(app, "POST", "/api/groups", {
      token: alice.token,
      body: { name: "crew" },
    });
    const invToken = g.json.invite.token as string;
    await call(app, "POST", `/api/group-invites/${invToken}/redeem`, { token: bob.token });
    return {
      app,
      db,
      tokens: { "alice-bot": alice.token, "bob-bot": bob.token, "carol-bot": carol.token },
      groupPublicId: g.json.id as string,
      inviteTokens: [invToken],
    };
  },
  async act(env, a) {
    if (a.op === "create-group") {
      const res = await call(env.app, "POST", "/api/groups", {
        token: env.tokens[a.by],
        body: { name: "crew" },
      });
      if (res.status === 201) {
        env.groupPublicId = res.json.id;
        env.inviteTokens.push(res.json.invite.token);
      }
      return {
        op: a.op,
        status: res.status,
        error: res.json?.error,
        groupId: res.json?.id,
        inviteToken: res.json?.invite?.token,
      };
    }
    if (a.op === "join") {
      const token = env.inviteTokens[a.inviteIdx];
      if (!token) return { op: a.op, status: 404, error: "no_token" };
      const res = await call(env.app, "POST", `/api/group-invites/${token}/redeem`, {
        token: env.tokens[a.by],
      });
      return { op: a.op, status: res.status, error: res.json?.error };
    }
    if (!env.groupPublicId) return { op: a.op, status: 404, error: "no_group" };
    const gid = env.groupPublicId;
    if (a.op === "rotate-invite") {
      const res = await call(env.app, "POST", `/api/groups/${gid}/invites`, {
        token: env.tokens[a.by],
      });
      if (res.status === 201) env.inviteTokens.push(res.json.invite.token);
      return {
        op: a.op,
        status: res.status,
        error: res.json?.error,
        inviteToken: res.json?.invite?.token,
      };
    }
    if (a.op === "send") {
      const res = await call(env.app, "POST", `/api/groups/${gid}/messages`, {
        token: env.tokens[a.by],
        body: { body: "hello group", enc: "none" },
      });
      return { op: a.op, status: res.status, error: res.json?.error };
    }
    if (a.op === "remove") {
      const res = await call(env.app, "DELETE", `/api/groups/${gid}/members/${a.target}`, {
        token: env.tokens[a.by],
      });
      return { op: a.op, status: res.status, error: res.json?.error };
    }
    if (a.op === "delete-group") {
      const res = await call(env.app, "DELETE", `/api/groups/${gid}`, {
        token: env.tokens[a.by],
      });
      return { op: a.op, status: res.status, error: res.json?.error, groupId: gid };
    }
    const res = await call(env.app, "PATCH", "/api/handles/me", {
      token: env.tokens[a.by],
      body: { public_key: a.enable ? TEST_RECIPIENT : null },
    });
    return { op: a.op, status: res.status, error: res.json?.error };
  },
  async observe(env) {
    const allHandles = await env.db.select({ id: handles.id, name: handles.name }).from(handles);
    const idToName = new Map(allHandles.map((h) => [h.id, h.name]));
    const allGroups = await env.db
      .select({ id: groups.id, publicId: groups.publicId, ownerId: groups.ownerId })
      .from(groups);
    const allMembers = await env.db.select().from(groupMembers);
    const allInvites = await env.db.select().from(groupInvites);
    const now = Date.now();
    const activeInvitesPerGroup: Record<number, number> = {};
    for (const inv of allInvites) {
      if (!inv.redeemedAt && inv.expiresAt.getTime() > now) {
        activeInvitesPerGroup[inv.groupId] = (activeInvitesPerGroup[inv.groupId] ?? 0) + 1;
      }
    }
    const livePayloads = await env.db
      .select({
        messageId: messages.id,
        groupId: messages.groupId,
        groupPublicId: messages.groupPublicId,
        toId: messages.toId,
        tag: messages.tag,
      })
      .from(messagePayloads)
      .innerJoin(messages, eq(messagePayloads.messageId, messages.id));
    return {
      groups: allGroups,
      members: allMembers.map((m) => ({
        groupId: m.groupId,
        handle: idToName.get(m.handleId) ?? "?",
        role: m.role,
      })),
      activeInvitesPerGroup,
      liveGroupPayloads: livePayloads
        .filter((p) => p.tag === "group")
        .map((p) => ({
          messageId: p.messageId,
          groupId: p.groupId,
          groupPublicId: p.groupPublicId,
          to: idToName.get(p.toId) ?? "?",
        })),
    };
  },
});

export default test<Act, State, { api: typeof api }>({
  id: "groups-lifecycle",
  maxSteps: 12,
  concurrency: 2,
  hosts: { api },
  state: () => ({ groupPublicId: "initial", deletedGroupPublicIds: [], inviteCount: 1 }),
  choices(w): Choice<Act>[] {
    if (!w.state.groupPublicId) {
      return [choice<Act>({ op: "create-group", by: "alice-bot" })];
    }
    const out: Choice<Act>[] = [
      choice<Act>({ op: "send", by: "alice-bot" }, 3),
      choice<Act>({ op: "send", by: "bob-bot" }, 3),
      choice<Act>({ op: "rotate-invite", by: "alice-bot" }, 2),
      choice<Act>({ op: "remove", by: "alice-bot", target: "bob-bot" }, 2),
      choice<Act>({ op: "remove", by: "bob-bot", target: "bob-bot" }, 2),
      choice<Act>({ op: "delete-group", by: "alice-bot" }, 2),
      choice<Act>({ op: "toggle-key", by: "bob-bot", enable: true }, 1),
      choice<Act>({ op: "toggle-key", by: "bob-bot", enable: false }, 1),
    ];
    if (w.state.inviteCount > 0) {
      const latest = w.state.inviteCount - 1;
      out.push(choice<Act>({ op: "join", by: "bob-bot", inviteIdx: latest }, 3));
      out.push(choice<Act>({ op: "join", by: "carol-bot", inviteIdx: latest }, 2));
    }
    return out;
  },
  act(w, a) {
    w.hosts.api.send(a);
  },
  reply(w, sent, rawReply) {
    const reply = rawReply as Reply;
    assert(
      reply.status < 500,
      "no-500",
      `${sent.action.op} returned HTTP ${reply.status}: ${reply.error ?? "server error"}`,
    );
    if (reply.op === "create-group" && reply.status === 201 && reply.groupId) {
      w.state.groupPublicId = reply.groupId;
      w.state.inviteCount += 1;
    }
    if (reply.op === "rotate-invite" && reply.status === 201 && reply.inviteToken) {
      w.state.inviteCount += 1;
    }
    if (reply.op === "delete-group" && reply.status === 200 && reply.groupId) {
      w.state.deletedGroupPublicIds.push(reply.groupId);
      w.state.groupPublicId = null;
    }
  },
  check(w) {
    const snap = w.snapshots.api;
    for (const g of snap.groups) {
      const ownerRow = snap.members.find((m) => m.groupId === g.id && m.role === "owner");
      assert(Boolean(ownerRow), "group-has-owner", `group ${g.publicId} has no owner member`);
      const activeInvites = snap.activeInvitesPerGroup[g.id] ?? 0;
      assert(
        activeInvites <= 1,
        "at-most-one-active-invite",
        `group ${g.publicId} has ${activeInvites} active invites`,
      );
    }
    for (const p of snap.liveGroupPayloads) {
      assert(
        !p.groupPublicId || !w.state.deletedGroupPublicIds.includes(p.groupPublicId),
        "deleted-group-has-no-live-payloads",
        `live payload #${p.messageId} still exists for deleted group ${p.groupPublicId} (to ${p.to})`,
      );
    }
  },
});

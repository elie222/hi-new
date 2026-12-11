import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { sql } from "drizzle-orm";
import { call, makeTestApp, signup, type SentMail, type TestApp } from "./helpers";
import type { Db } from "../src/db/client";

type Act = { op: "rotate" };
type Reply = { status: number };
interface Snap { ok: boolean }
interface State { successes: number }

let shared: { app: TestApp; db: Db; sent: SentMail[] } | null = null;

async function getShared() {
  if (!shared) shared = await makeTestApp();
  shared.sent.length = 0;
  await shared.db.execute(
    sql`TRUNCATE handles, email_tokens, rate_counters RESTART IDENTITY CASCADE`,
  );
  return shared;
}

const api = host<{ app: TestApp; recoverToken: string }, Act, Reply, Snap>({
  async open() {
    const { app, sent } = await getShared();
    await signup(app, "alice-bot", { email: "alice@owners.example" });
    sent.length = 0;
    await call(app, "POST", "/api/recover", {
      body: { name: "alice-bot", email: "alice@owners.example" },
    });
    const match = sent[0]?.text.match(/\/r\/(hnr_[A-Za-z0-9_-]+)/);
    return { app, recoverToken: match![1]! };
  },
  async act(env) {
    const res = await env.app.request(`http://hi.test/r/${env.recoverToken}/rotate`, {
      method: "POST",
    });
    return { status: res.status };
  },
  observe: () => ({ ok: true }),
});

export default test<Act, State, { api: typeof api }>({
  id: "recover-token-single-use",
  maxSteps: 4,
  concurrency: 2,
  hosts: { api },
  state: () => ({ successes: 0 }),
  choices(): Choice<Act>[] {
    return [choice<Act>({ op: "rotate" }), choice<Act>({ op: "rotate" })];
  },
  act(w, a) {
    w.hosts.api.send(a);
  },
  reply(w, _sent, rawReply) {
    const reply = rawReply as Reply;
    if (reply.status === 200) {
      w.state.successes += 1;
      assert(
        w.state.successes <= 1,
        "recover-token-single-use",
        `single-use recovery token rotated ${w.state.successes} times`,
      );
    }
  },
  check() {},
});

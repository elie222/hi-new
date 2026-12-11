import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { eq, sql } from "drizzle-orm";
import type Stripe from "stripe";
import { handles, payments, stripeSubscriptionStates } from "../src/db/schema";
import { applyStripeEvent } from "../src/lib/billing";
import { recordPayment } from "../src/lib/payments";
import { makeTestDb } from "./helpers";
import type { Db } from "../src/db/client";

type SubId = "sub_1" | "sub_2";
type InvId = "in_1" | "in_2" | "in_3";

const BASE_TIME = Date.UTC(2027, 0, 1);
const DAY_MS = 24 * 3600 * 1000;

type Act =
  | { op: "checkout-completed"; sub: SubId; customer: string | null }
  | { op: "invoice-paid"; inv: InvId; sub: SubId; periodDays: number; customer: string | null }
  | { op: "sub-deleted"; sub: SubId }
  | { op: "mpp-pay"; ref: "pi_1" | "pi_2"; periodDays: number };

type Reply = {
  op: Act["op"];
  kind?: string;
  processed?: boolean;
};

interface Snap {
  status: string;
  tier: string;
  paidUntilMs: number | null;
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
  endedSubs: string[];
  paymentRefs: string[];
}

interface State {
  maxPaidUntilMs: number;
  everHadCustomer: string | null;
}

let sharedDb: Db | null = null;

async function getDb() {
  if (!sharedDb) sharedDb = await makeTestDb();
  await sharedDb.execute(
    sql`TRUNCATE handles, payments, stripe_subscription_states RESTART IDENTITY CASCADE`,
  );
  return sharedDb;
}

interface Env {
  db: Db;
  handleId: number;
}

function makeEvent(type: string, object: unknown): Stripe.Event {
  return { id: "evt_test", type, data: { object } } as unknown as Stripe.Event;
}

const billing = host<Env, Act, Reply, Snap>({
  async open() {
    const db = await getDb();
    const [row] = await db
      .insert(handles)
      .values({
        name: "abc",
        bearerHash: "hash-abc",
        tier: "paid",
        status: "pending",
        email: "owner@example.com",
      })
      .returning({ id: handles.id });
    return { db, handleId: row!.id };
  },
  async act(env, a) {
    if (a.op === "checkout-completed") {
      const res = await applyStripeEvent(
        env.db,
        makeEvent("checkout.session.completed", {
          id: "cs_1",
          subscription: a.sub,
          customer: a.customer,
          metadata: { hi_new_handle_id: String(env.handleId), hi_new_name: "abc" },
        }),
      );
      return { op: a.op, kind: res.kind };
    }
    if (a.op === "invoice-paid") {
      const periodEndSec = Math.floor((BASE_TIME + a.periodDays * DAY_MS) / 1000);
      const res = await applyStripeEvent(
        env.db,
        makeEvent("invoice.paid", {
          id: a.inv,
          amount_paid: 5000,
          customer: a.customer,
          period_end: periodEndSec,
          lines: { data: [{ period: { end: periodEndSec } }] },
          parent: {
            subscription_details: {
              subscription: a.sub,
              metadata: { hi_new_handle_id: String(env.handleId), hi_new_name: "abc" },
            },
          },
        }),
      );
      return {
        op: a.op,
        kind: res.kind,
        processed: res.kind === "invoice" ? res.result?.processed : undefined,
      };
    }
    if (a.op === "sub-deleted") {
      const res = await applyStripeEvent(
        env.db,
        makeEvent("customer.subscription.deleted", {
          id: a.sub,
          metadata: { hi_new_handle_id: String(env.handleId), hi_new_name: "abc" },
        }),
      );
      return { op: a.op, kind: res.kind };
    }
    const res = await recordPayment(env.db, {
      reference: a.ref,
      source: "mpp",
      handleId: env.handleId,
      name: "abc",
      amountCents: 5000,
      paidUntil: new Date(BASE_TIME + a.periodDays * DAY_MS),
    });
    return { op: a.op, processed: res?.processed };
  },
  async observe(env) {
    const [h] = await env.db.select().from(handles).where(eq(handles.id, env.handleId)).limit(1);
    const states = await env.db.select().from(stripeSubscriptionStates);
    const pays = await env.db.select({ ref: payments.reference }).from(payments);
    return {
      status: h!.status,
      tier: h!.tier,
      paidUntilMs: h!.paidUntil ? h!.paidUntil.getTime() : null,
      stripeCustomerId: h!.stripeCustomerId,
      stripeSubscriptionId: h!.stripeSubscriptionId,
      endedSubs: states
        .filter((s) => s.endedAt !== null)
        .map((s) => s.id)
        .sort(),
      paymentRefs: pays.map((p) => p.ref).sort(),
    };
  },
});

export default test<Act, State, { billing: typeof billing }>({
  id: "stripe-billing",
  maxSteps: 12,
  concurrency: 2,
  hosts: { billing },
  state: () => ({ maxPaidUntilMs: 0, everHadCustomer: null }),
  choices(): Choice<Act>[] {
    return [
      choice<Act>({ op: "checkout-completed", sub: "sub_1", customer: "cus_1" }, 2),
      choice<Act>({ op: "checkout-completed", sub: "sub_1", customer: null }, 1),
      choice<Act>({ op: "checkout-completed", sub: "sub_2", customer: "cus_1" }, 1),
      choice<Act>({ op: "invoice-paid", inv: "in_1", sub: "sub_1", periodDays: 365, customer: "cus_1" }, 3),
      choice<Act>({ op: "invoice-paid", inv: "in_2", sub: "sub_1", periodDays: 730, customer: "cus_1" }, 2),
      choice<Act>({ op: "invoice-paid", inv: "in_3", sub: "sub_2", periodDays: 180, customer: "cus_1" }, 2),
      choice<Act>({ op: "sub-deleted", sub: "sub_1" }, 2),
      choice<Act>({ op: "sub-deleted", sub: "sub_2" }, 1),
      choice<Act>({ op: "mpp-pay", ref: "pi_1", periodDays: 400 }, 2),
    ];
  },
  act(w, a) {
    if (a.op === "invoice-paid" && a.customer && !w.state.everHadCustomer) {
      // Track customer assignment from snapshot in reply instead.
    }
    w.hosts.billing.send(a);
  },
  reply(w) {
    const snap = w.snapshots.billing;
    if (snap.paidUntilMs && snap.paidUntilMs > w.state.maxPaidUntilMs) {
      w.state.maxPaidUntilMs = snap.paidUntilMs;
    }
    if (snap.stripeCustomerId && !w.state.everHadCustomer) {
      w.state.everHadCustomer = snap.stripeCustomerId;
    }
  },
  check(w) {
    const snap = w.snapshots.billing;
    if (snap.stripeSubscriptionId) {
      assert(
        !snap.endedSubs.includes(snap.stripeSubscriptionId),
        "ended-sub-not-revived",
        `ended subscription ${snap.stripeSubscriptionId} is still active on handle`,
      );
    }
    if (snap.paidUntilMs !== null) {
      assert(
        snap.paidUntilMs >= w.state.maxPaidUntilMs,
        "paid-until-monotonic",
        `paidUntil moved backwards from ${w.state.maxPaidUntilMs} to ${snap.paidUntilMs}`,
      );
    }
    if (w.state.everHadCustomer) {
      assert(
        snap.stripeCustomerId !== null,
        "stripe-customer-not-wiped",
        `stripeCustomerId was wiped to null after being set to ${w.state.everHadCustomer}`,
      );
    }
  },
});

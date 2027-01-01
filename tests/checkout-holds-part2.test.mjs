import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import plugin from "../dist/plugin.mjs";
import { approvedSave } from "./approval.mjs";
import { assertPlainPrototypes, courier, lines, owner, store, storeCode } from "./store.mjs";

const routes = plugin.routes;
const caps = (ctx, input = {}) => routes["holds/capabilities"].handler(storeCode(input), ctx);
const pin = (ctx, input) => routes["holds/pin"].handler(storeCode(input), ctx);
const releaseHold = (ctx, input) => routes["holds/release"].handler(storeCode(input), ctx);
const ask = (ctx, input) => routes["checkout/answer"].handler(storeCode({ cart: "cart-p2", lines: lines(), ...input }), ctx);
const save = async (ctx, fields) => {
  const done = await approvedSave(ctx, { discount: "percent", percent: "10", ...fields });
  assert.equal(done.saved, true, JSON.stringify(done.problems));
  return done.coupon;
};
const counts = async (ctx, id) => (await routes["tools/get"].handler(owner({ id }), ctx)).coupon;
const deliver = (ctx, items, over = {}) => routes["courier/inbox"].handler(courier({
  op: "deliver", from: "dinkus-commerce", topic: "order.paid", after: null, next: "k-p2", items, ...over,
}), ctx);

const paidItem = (orderId, addon, over = {}) => ({
  id: `${orderId}:paid`,
  at: "2026-12-29T12:00:00.000Z",
  data: {
    orderId,
    number: 1001,
    test: false,
    email: "sam@example.test",
    lines: [],
    total: { currency: "USD", minor: "12600" },
    addons: [addon],
    ...over,
  },
});

const sha256 = value => createHash("sha256").update(value).digest("hex");
const dholdKey = (orderId, kind = "coupon") => `dhold:${sha256(JSON.stringify([kind, orderId]))}`;
const dholdRef = (orderId, generation, kind = "coupon") => `dkh1:${kind}:${generation}:${encodeURIComponent(orderId)}`;

function metered(ctx, cap = 30) {
  let calls = 0;
  const wrap = (name, obj) => new Proxy(obj, {
    get(target, prop) {
      const val = target[prop];
      if (typeof val !== "function") return val;
      return (...args) => {
        calls += 1;
        if (calls > cap) throw new Error(`Bridge cap ${cap} exceeded at ${name}.${String(prop)}`);
        return val.apply(target, args);
      };
    },
  });
  return {
    get calls() { return calls; },
    ctx: {
      ...ctx,
      kv: wrap("kv", ctx.kv),
      storage: Object.fromEntries(Object.entries(ctx.storage).map(([k, v]) => [k, wrap(k, v)])),
    },
  };
}

test("holds/capabilities enforces STORE_ONLY, negotiates D5 schema/versions with 0 storage calls, and rejects skew", async () => {
  const ctx = store();
  await assert.rejects(routes["holds/capabilities"].handler(owner({}), ctx), /^PluginRouteError: STORE_ONLY:/);

  const m = metered(ctx, 30);
  const ack = await caps(m.ctx, {});
  assert.equal(m.calls, 0);
  assert.deepEqual(ack, {
    ok: true,
    schema: "dinkuskit.coupons.checkout-hold-capabilities/v1",
    protocolVersion: 1,
    holdRefVersion: 1,
    holdRefFormat: "dkh1:<kind>:<generation>:<uri_encoded_order_id>",
    notHeldReceiptSchema: "dinkuskit.coupons.checkout-hold-not-held/v1",
    holdReceiptSchema: "dinkuskit.coupons.checkout-hold-receipt/v1",
    capabilities: {
      deterministicHoldRefs: true,
      durableNotHeldFencing: true,
      generationFencing: true,
      atomicConsumptionSerialization: true,
      supersessionGate: "prohibit_unresolved_release",
    },
  });

  // Explicit matching negotiation succeeds
  assert.deepEqual(
    await caps(m.ctx, {
      protocolVersion: 1,
      holdRefVersion: 1,
      notHeldReceiptSchema: "dinkuskit.coupons.checkout-hold-not-held/v1",
    }),
    ack,
  );

  // Version skew fails closed with PROTOCOL_VERSION_MISMATCH
  for (const skewed of [
    { protocolVersion: 2 },
    { holdRefVersion: 2 },
    { notHeldReceiptSchema: "dinkuskit.coupons.legacy/v0" },
  ]) {
    await assert.rejects(() => caps(m.ctx, skewed), /^PluginRouteError: PROTOCOL_VERSION_MISMATCH:/);
  }

  // Unknown fields or non-plain inputs fail with BAD_REQUEST and 0 calls
  for (const bad of [{ extra: true }, [], "bad", Object.assign(Object.create(null), { protocolVersion: 1 })]) {
    await assert.rejects(() => caps(m.ctx, bad), /^PluginRouteError: BAD_REQUEST:/);
  }
  assert.equal(m.calls, 0);
});

test("deterministic hold inputs reject malformed refs, wrong kinds, and mismatches with 0 storage calls", async () => {
  const ctx = store();
  const m = metered(ctx, 30);

  for (const bad of [
    { orderId: "o1", operationKey: "k1", holdRef: "opaque_no_gen" },
    { orderId: "o1", generation: -1, operationKey: "k1" },
    { orderId: "o1", generation: 1.5, operationKey: "k1" },
    { orderId: "o1", generation: 1, kind: "stock", operationKey: "k1" },
    { orderId: "o1", generation: 1, kind: "coupon", holdRef: "dkh1:stock:1:o1", operationKey: "k1" },
    { orderId: "o1", generation: 1, kind: "coupons", holdRef: "dkh1:coupons:1:o1", operationKey: "k1" },
    { orderId: "o1", generation: 1, kind: "coupon", holdRef: "dkh1:coupon:01:o1", operationKey: "k1" },
    { orderId: "o1", generation: 1, kind: "coupon", holdRef: "dkh1:coupon:2:o1", operationKey: "k1" },
    { orderId: "o1", generation: 1, kind: "coupon", holdRef: "dkh1:coupon:1:o2", operationKey: "k1" },
    { orderId: "o1", generation: 1, kind: "coupon", holdRef: "dkh1:coupon:1:order:1", operationKey: "k1" },
    { orderId: "o1", generation: 1, kind: "coupon", operationKey: "k1", extra: true },
  ]) {
    await assert.rejects(() => pin(m.ctx, bad), /^PluginRouteError: BAD_REQUEST:/);
    await assert.rejects(() => releaseHold(m.ctx, bad), /^PluginRouteError: BAD_REQUEST:/);
  }
  assert.equal(m.calls, 0);

  // Kind 'coupons' normalizes to canonical 'coupon' and round-trips special characters in orderId
  const specialOrder = "order:1/a?b#c";
  const pinned = await pin(ctx, { orderId: specialOrder, generation: 4, kind: "coupons", operationKey: "op_sp" });
  assert.equal(pinned.holdKind, "coupon");
  assert.equal(pinned.holdRef, "dkh1:coupon:4:order%3A1%2Fa%3Fb%23c");
  const released = await releaseHold(ctx, { holdRef: pinned.holdRef, operationKey: "rel_sp" });
  assert.equal(released.outcome, "released");
  assert.equal(released.orderId, specialOrder);
  assert.equal(released.generation, 4);
});

test("durable not-held tombstone fences late holds/pin across newer generations and survives sweep", async () => {
  const ctx = store();
  const ref1 = dholdRef("order:nh", 1);

  const firstRel = await releaseHold(ctx, {
    orderId: "order:nh",
    generation: 1,
    kind: "coupon",
    holdRef: ref1,
    operationKey: "rel_nh_1",
    attemptId: "att_1",
  });
  assert.equal(firstRel.ok, true);
  assert.equal(firstRel.outcome, "not-held");
  assert.equal(firstRel.notHeld, true);
  assert.equal(firstRel.alreadyReleased, false);
  assert.equal(firstRel.receipt.schema, "dinkuskit.coupons.checkout-hold-not-held/v1");
  assert.equal(firstRel.receipt.fencedPin, true);
  assertPlainPrototypes(ctx.storage.guesses.rows.get(dholdKey("order:nh"))?.data);

  // Exact retry returns original durable receipt
  const retryRel = await releaseHold(ctx, {
    orderId: "order:nh",
    generation: 1,
    kind: "coupon",
    holdRef: ref1,
    operationKey: "rel_nh_1_retry",
    attemptId: "att_1",
  });
  assert.deepEqual(retryRel, { ...firstRel, alreadyReleased: true });

  // Late pin on generation 1 is permanently fenced
  await assert.rejects(
    () => pin(ctx, { orderId: "order:nh", generation: 1, kind: "coupon", holdRef: ref1, operationKey: "pin_late_1", attemptId: "att_1" }),
    /^PluginRouteError: HOLD_FENCED_NOT_HELD:/,
  );

  // Newer generation 2 pins cleanly, and sweep preserves both records
  const gen2 = await pin(ctx, { orderId: "order:nh", generation: 2, kind: "coupon", operationKey: "pin_2", attemptId: "att_2" });
  assert.equal(gen2.ok, true);
  assert.equal(gen2.generation, 2);

  await plugin.hooks.cron({ name: "sweep" }, ctx);
  assert.ok(ctx.storage.guesses.rows.has(dholdKey("order:nh")));

  // Generation 1 remains fenced not-held even after generation 2 pinned
  await assert.rejects(
    () => pin(ctx, { orderId: "order:nh", generation: 1, kind: "coupon", holdRef: ref1, operationKey: "pin_late_after_2" }),
    /^PluginRouteError: HOLD_FENCED_NOT_HELD:/,
  );
});

test("D9 + Blocker #2: generation fencing, supersession prohibition, STALE_GENERATION, ALREADY_CONSUMED, and courier/inbox consume", async () => {
  const ctx = store();
  await save(ctx, { code: "FENCE10", limit: "5" });

  // Pin generation 1
  const p1 = await pin(ctx, { orderId: "order:fence", generation: 1, kind: "coupon", operationKey: "pin_1", attemptId: "att_1" });
  assert.equal(p1.alreadyPinned, false);
  assert.deepEqual(
    await pin(ctx, { orderId: "order:fence", generation: 1, kind: "coupon", operationKey: "pin_1", attemptId: "att_1" }),
    { ...p1, alreadyPinned: true },
  );

  // Conflicting operationKey on pinned generation 1 rejects HOLD_CONFLICT
  await assert.rejects(
    () => pin(ctx, { orderId: "order:fence", generation: 1, kind: "coupon", operationKey: "pin_other", attemptId: "att_1" }),
    /^PluginRouteError: HOLD_CONFLICT:/,
  );

  // Blocker #2: superseding G=2 while G=1 is still pinned is prohibited
  await assert.rejects(
    () => pin(ctx, { orderId: "order:fence", generation: 2, kind: "coupon", operationKey: "pin_2", attemptId: "att_2" }),
    /^PluginRouteError: UNRESOLVED_RELEASE_OBLIGATION:/,
  );

  // Release(G=2) while G=1 is pinned writes not-held for G=2 without disturbing G=1
  const rel2 = await releaseHold(ctx, { orderId: "order:fence", generation: 2, kind: "coupon", operationKey: "rel_2", attemptId: "att_2" });
  assert.equal(rel2.outcome, "not-held");

  // Release(G=1) succeeds cleanly and idempotently returns original receipt
  const rel1 = await releaseHold(ctx, { orderId: "order:fence", generation: 1, kind: "coupon", operationKey: "rel_1", attemptId: "att_1" });
  assert.equal(rel1.outcome, "released");
  assert.equal(rel1.notHeld, false);
  assert.equal(rel1.alreadyReleased, false);
  assert.deepEqual(
    await releaseHold(ctx, { orderId: "order:fence", generation: 1, kind: "coupon", operationKey: "rel_1_retry", attemptId: "att_1" }),
    { ...rel1, alreadyReleased: true },
  );

  // Late pin(G=1) fails with HOLD_FENCED_RELEASED
  await assert.rejects(
    () => pin(ctx, { orderId: "order:fence", generation: 1, kind: "coupon", operationKey: "pin_1_late", attemptId: "att_1" }),
    /^PluginRouteError: HOLD_FENCED_RELEASED:/,
  );

  // Now that G=1 is released, G=3 supersedes ownership cleanly
  const p3 = await pin(ctx, { orderId: "order:fence", generation: 3, kind: "coupon", operationKey: "pin_3", attemptId: "att_3" });
  assert.equal(p3.ok, true);
  assert.equal(p3.generation, 3);

  // Stale G=1 release rejects with STALE_GENERATION
  await assert.rejects(
    () => releaseHold(ctx, { orderId: "order:fence", generation: 1, kind: "coupon", operationKey: "rel_1_stale", attemptId: "att_1" }),
    /^PluginRouteError: STALE_GENERATION:/,
  );

  // Stale G=1 paid order in courier/inbox quarantines cleanly (owner_mismatch) without consuming G=3
  const stalePaid = await deliver(ctx, [
    paidItem("order:fence", { from: "dinkus-coupons", ref: dholdRef("order:fence", 1), codes: ["FENCE10"] }),
  ], { after: null, next: "k1" });
  assert.equal(stalePaid.quarantined, 1);
  assert.equal(stalePaid.saved, 0);

  // Valid G=3 paid order in courier/inbox settles and marks G=3 consumed
  const settled = await deliver(ctx, [
    paidItem("order:fence", { from: "dinkus-coupons", ref: dholdRef("order:fence", 3), codes: ["FENCE10"] }),
  ], { after: "k1", next: "k2" });
  assert.equal(settled.saved, 1);
  assert.equal(settled.moved, true);

  // Exact retry of pin(G=3) returns original receipt with consumed: true
  const p3Replay = await pin(ctx, { orderId: "order:fence", generation: 3, kind: "coupon", operationKey: "pin_3", attemptId: "att_3" });
  assert.equal(p3Replay.alreadyPinned, true);
  assert.equal(p3Replay.consumed, true);
  assert.deepEqual(p3Replay.receipt, p3.receipt);

  // Release(G=3) and superseding pin(G=4) both reject with ALREADY_CONSUMED (distinct from not-held)
  await assert.rejects(
    () => releaseHold(ctx, { orderId: "order:fence", generation: 3, kind: "coupon", operationKey: "rel_3", attemptId: "att_3" }),
    /^PluginRouteError: ALREADY_CONSUMED:/,
  );
  await assert.rejects(
    () => pin(ctx, { orderId: "order:fence", generation: 4, kind: "coupon", operationKey: "pin_4", attemptId: "att_4" }),
    /^PluginRouteError: ALREADY_CONSUMED:/,
  );
  assertPlainPrototypes(ctx.storage.guesses.rows.get(dholdKey("order:fence"))?.data);
});

test("6-code linked CartEnvelope (h1.) pin, release, and courier/inbox consumption fit strictly within 30 bridge calls", async t => {
  const ctx = store();
  const coupons = [];
  for (let i = 1; i <= 5; i++) {
    coupons.push(await save(ctx, { code: `L6_${i}`, limit: "2", combinesWithOrder: true, combinesWithShipping: true }));
  }
  coupons.push(await save(ctx, { code: "L6_SHIP", discount: "none", freeShipping: true, limit: "2", combinesWithOrder: true, combinesWithShipping: true }));
  const codes = coupons.map(c => c.code);

  // Flow A: pin + release via dkh1:coupon:... linked to 6-code h1. hold
  const heldA = await ask(ctx, { cart: "cart-l6-a", codes, hold: true });
  assert.equal(heldA.answer.codes.length, 6);
  const pinMeter = metered(ctx, 30);
  const pinnedA = await pin(pinMeter.ctx, {
    orderId: "order:l6-a",
    generation: 1,
    kind: "coupon",
    operationKey: "pin_l6_a",
    attemptId: "att_l6_a",
    linkedHoldRef: heldA.answer.ref,
  });
  assert.equal(pinnedA.ok, true);
  assert.equal(pinnedA.couponDeadlineAt, heldA.couponDeadlineAt);
  assert.ok(pinMeter.calls <= 30, `6-code linked pin used ${pinMeter.calls} calls`);

  const relMeter = metered(ctx, 30);
  const releasedA = await releaseHold(relMeter.ctx, {
    orderId: "order:l6-a",
    generation: 1,
    kind: "coupon",
    operationKey: "rel_l6_a",
    attemptId: "att_l6_a",
  });
  assert.equal(releasedA.outcome, "released");
  assert.equal(releasedA.released, 6);
  assert.equal(releasedA.receipt.releasedRowIds.length, 6);
  assert.ok(relMeter.calls <= 30, `6-code linked release used ${relMeter.calls} calls`);
  assert.equal(ctx.storage.holds.rows.size, 0);

  // Flow B: pin + settle via courier/inbox naming original h1. ref -> consumes deterministic hold too
  const heldB = await ask(ctx, { cart: "cart-l6-b", codes, hold: true });
  await pin(ctx, {
    orderId: "order:l6-b",
    generation: 1,
    kind: "coupon",
    operationKey: "pin_l6_b",
    attemptId: "att_l6_b",
    linkedHoldRef: heldB.answer.ref,
  });
  const inboxMeter = metered(ctx, 30);
  const settledB = await deliver(inboxMeter.ctx, [
    paidItem("order:l6-b", { from: "dinkus-coupons", ref: heldB.answer.ref, codes }),
  ], { after: null, next: "k-l6b" });
  assert.equal(settledB.saved, 6);
  assert.equal(settledB.moved, true);
  assert.ok(inboxMeter.calls <= 28, `6-code linked inbox settlement used ${inboxMeter.calls} calls`);
  assert.equal(ctx.storage.holds.rows.size, 0);
  t.diagnostic(`6-code linked hold: pin=${pinMeter.calls}, release=${relMeter.calls}, settlement=${inboxMeter.calls}`);
  assert.equal((await counts(ctx, coupons[0].id)).used, 1);

  await assert.rejects(
    () => releaseHold(ctx, { orderId: "order:l6-b", generation: 1, kind: "coupon", operationKey: "rel_l6_b_late", attemptId: "att_l6_b" }),
    /^PluginRouteError: ALREADY_CONSUMED:/,
  );
  assertPlainPrototypes(ctx.storage.guesses.rows.get(dholdKey("order:l6-b"))?.data);
});

test("pre-upgrade legacy h_ hold integrates with Part 2 deterministic pin, release, and settlement", async () => {
  const ctx = store();
  const c1 = await save(ctx, { code: "LEG_P2", limit: "1" });
  const cartHash = sha256("cart:leg-p2");
  const legRef = `h_${"a".repeat(20)}.${c1.id}`;
  const until = new Date(Date.now() + 45 * 60_000).toISOString();
  await ctx.storage.holds.put(`${cartHash}:${c1.id}`, { coupon: c1.id, cart: cartHash, ref: legRef, until });

  const pinned = await pin(ctx, {
    orderId: "order:leg-p2",
    generation: 1,
    kind: "coupon",
    operationKey: "pin_leg_p2",
    attemptId: "att_leg_p2",
    linkedHoldRef: legRef,
  });
  assert.equal(pinned.ok, true);
  assert.equal(ctx.storage.holds.rows.get(`${cartHash}:${c1.id}`).data.pinned.deterministicRef, pinned.holdRef);

  const settled = await deliver(ctx, [
    paidItem("order:leg-p2", { from: "dinkus-coupons", ref: legRef, codes: ["LEG_P2"] }),
  ]);
  assert.equal(settled.saved, 1);
  assert.equal(ctx.storage.holds.rows.size, 0);

  await assert.rejects(
    () => releaseHold(ctx, { orderId: "order:leg-p2", generation: 1, kind: "coupon", operationKey: "rel_leg_p2", attemptId: "att_leg_p2" }),
    /^PluginRouteError: ALREADY_CONSUMED:/,
  );
});

test("concurrent holds/pin vs holds/release race and pendingLink crash recovery resolve atomically with zero leaked holds", async () => {
  // Unlinked race
  for (let i = 0; i < 6; i++) {
    const ctx = store();
    const orderId = `order:race-unlinked-${i}`;
    const [pinRes, relRes] = await Promise.allSettled([
      pin(ctx, { orderId, generation: 1, kind: "coupon", operationKey: "p", attemptId: "a" }),
      releaseHold(ctx, { orderId, generation: 1, kind: "coupon", operationKey: "r", attemptId: "a" }),
    ]);
    assert.equal(relRes.status, "fulfilled");
    if (pinRes.status === "fulfilled") {
      assert.equal(relRes.value.outcome, "released");
    } else {
      assert.match(pinRes.reason.message, /^HOLD_FENCED_NOT_HELD:/);
      assert.equal(relRes.value.outcome, "not-held");
    }
    assertPlainPrototypes(ctx.storage.guesses.rows.get(dholdKey(orderId))?.data);
  }

  // Linked CartEnvelope race
  for (let i = 0; i < 4; i++) {
    const ctx = store();
    await save(ctx, { code: "RACE2", limit: "1" });
    const held = await ask(ctx, { cart: `cart-race-${i}`, codes: ["RACE2"], hold: true });
    const orderId = `order:race-linked-${i}`;
    const [pinRes, relRes] = await Promise.allSettled([
      pin(ctx, { orderId, generation: 1, kind: "coupon", operationKey: "p", attemptId: "a", linkedHoldRef: held.answer.ref }),
      releaseHold(ctx, { orderId, generation: 1, kind: "coupon", operationKey: "r", attemptId: "a" }),
    ]);
    assert.equal(relRes.status, "fulfilled");
    if (pinRes.status === "fulfilled") {
      assert.equal(relRes.value.outcome, "released");
    } else {
      assert.match(pinRes.reason.message, /^HOLD_FENCED_NOT_HELD:/);
      assert.equal(relRes.value.outcome, "not-held");
    }
    // Verify no leaked PINNED_UNTIL rows remain after release
    for (const row of ctx.storage.holds.rows.values()) {
      assert.notEqual(row.data.until, "9999-12-31T23:59:59.999Z");
    }
  }
});

test("paid order before holds/pin or ref-less settlement marks deterministic hold consumed", async () => {
  const ctx = store();
  await save(ctx, { code: "EARLY10", limit: "2" });

  // Case 1: paid order arrives with dkh1:coupon:... before any holds/pin
  const refEarly = dholdRef("order:early", 1);
  const res1 = await deliver(ctx, [
    paidItem("order:early", { from: "dinkus-coupons", ref: refEarly, codes: ["EARLY10"] }),
  ], { after: null, next: "k-early" });
  assert.equal(res1.saved, 1);
  await assert.rejects(
    () => pin(ctx, { orderId: "order:early", generation: 1, kind: "coupon", holdRef: refEarly, operationKey: "pin_early" }),
    /^PluginRouteError: ALREADY_CONSUMED:/,
  );
  await assert.rejects(
    () => releaseHold(ctx, { orderId: "order:early", generation: 1, kind: "coupon", holdRef: refEarly, operationKey: "rel_early" }),
    /^PluginRouteError: ALREADY_CONSUMED:/,
  );

  // Case 2: holds/pin followed by ref-less order.paid for the same orderId
  await pin(ctx, { orderId: "order:refless-det", generation: 1, kind: "coupon", operationKey: "pin_rl" });
  const res2 = await deliver(ctx, [
    paidItem("order:refless-det", { from: "dinkus-coupons", codes: ["EARLY10"] }),
  ], { after: "k-early", next: "k-rl" });
  assert.equal(res2.saved, 1);
  await assert.rejects(
    () => releaseHold(ctx, { orderId: "order:refless-det", generation: 1, kind: "coupon", operationKey: "rel_rl" }),
    /^PluginRouteError: ALREADY_CONSUMED:/,
  );
});

test("P0 #1a-d regression: crashed pendingLinks blocks G=2 supersession, settles via inbox, survives release crash, and avoids placeholder STALE_GENERATION", async () => {
  // 1a + 1c: crash after pinning CartEnvelope (before final dKey commit), then crash release before final dKey commit
  {
    const ctx = store();
    await save(ctx, { code: "PEND1", limit: "1" });
    const held = await ask(ctx, { cart: "cart-p1a", codes: ["PEND1"], hold: true });
    const orderId = "order:p1a";

    // Inject crash right on the final dKey CAS (after CartEnvelope was pinned)
    const origCas = ctx.storage.guesses.compareAndSet;
    let crashedPin = false;
    ctx.storage.guesses.compareAndSet = async (id, expected, data) => {
      if (!crashedPin && id === dholdKey(orderId) && data.status === "pinned") {
        crashedPin = true;
        throw new Error("simulated worker crash before dhold commit");
      }
      return origCas.call(ctx.storage.guesses, id, expected, data);
    };
    await assert.rejects(
      () => pin(ctx, { orderId, generation: 1, kind: "coupon", operationKey: "pin_1", attemptId: "att_1", linkedHoldRef: held.answer.ref }),
      /simulated worker crash/,
    );
    ctx.storage.guesses.compareAndSet = origCas;

    // 1a: G=2 supersession MUST be rejected with UNRESOLVED_RELEASE_OBLIGATION while G=1 pendingLink is unresolved
    await assert.rejects(
      () => pin(ctx, { orderId, generation: 2, kind: "coupon", operationKey: "pin_2", attemptId: "att_2" }),
      /^PluginRouteError: UNRESOLVED_RELEASE_OBLIGATION:/,
    );

    // 1c: Inject crash in releaseHold after CartEnvelope rows are deleted (on final dKey status='released' CAS)
    let crashedRel = false;
    ctx.storage.guesses.compareAndSet = async (id, expected, data) => {
      if (!crashedRel && id === dholdKey(orderId) && data.status === "released") {
        crashedRel = true;
        throw new Error("simulated crash after deleting CartEnvelope");
      }
      return origCas.call(ctx.storage.guesses, id, expected, data);
    };
    await assert.rejects(
      () => releaseHold(ctx, { orderId, generation: 1, kind: "coupon", operationKey: "rel_1", attemptId: "att_1" }),
      /simulated crash after deleting CartEnvelope/,
    );
    ctx.storage.guesses.compareAndSet = origCas;
    assert.equal(ctx.storage.holds.rows.size, 0);

    // Retry release MUST commit outcome: 'released' (NOT 'not-held'!)
    const retryRel = await releaseHold(ctx, { orderId, generation: 1, kind: "coupon", operationKey: "rel_1", attemptId: "att_1" });
    assert.equal(retryRel.outcome, "released");
    assert.equal(retryRel.notHeld, false);
    assert.deepEqual(
      await releaseHold(ctx, { orderId, generation: 1, kind: "coupon", operationKey: "rel_1_again", attemptId: "att_1" }),
      { ...retryRel, alreadyReleased: true },
    );
    assertPlainPrototypes(ctx.storage.guesses.rows.get(dholdKey(orderId))?.data);
  }

  // 1b: courier/inbox settles crashed pendingLinks (both dkh1: ref and ref-less) and cleans CartEnvelope
  for (const mode of ["dkh1", "refless"]) {
    const ctx = store();
    await save(ctx, { code: "PEND_INB", limit: "1" });
    const held = await ask(ctx, { cart: `cart-p1b-${mode}`, codes: ["PEND_INB"], hold: true });
    const orderId = `order:p1b-${mode}`;
    const origCas = ctx.storage.guesses.compareAndSet;
    let crashedPin = false;
    ctx.storage.guesses.compareAndSet = async (id, expected, data) => {
      if (!crashedPin && id === dholdKey(orderId) && data.status === "pinned") {
        crashedPin = true;
        throw new Error("simulated crash before dhold commit");
      }
      return origCas.call(ctx.storage.guesses, id, expected, data);
    };
    await assert.rejects(
      () => pin(ctx, { orderId, generation: 1, kind: "coupon", operationKey: "pin_1", attemptId: "att_1", linkedHoldRef: held.answer.ref }),
      /simulated crash/,
    );
    ctx.storage.guesses.compareAndSet = origCas;

    const addon = mode === "dkh1"
      ? { from: "dinkus-coupons", ref: dholdRef(orderId, 1), codes: ["PEND_INB"] }
      : { from: "dinkus-coupons", codes: ["PEND_INB"] };
    const settled = await deliver(ctx, [paidItem(orderId, addon)], { after: null, next: `k-${mode}` });
    assert.equal(settled.saved, 1);
    assert.equal(ctx.storage.holds.rows.size, 0, `${mode}: CartEnvelope hold rows must not leak`);
    await assert.rejects(
      () => releaseHold(ctx, { orderId, generation: 1, kind: "coupon", operationKey: "rel_late" }),
      /^PluginRouteError: ALREADY_CONSUMED:/,
    );
  }

  // 1d: crashed G=2 pendingLinks placeholder never causes false STALE_GENERATION on G=1 pin or owner_mismatch on G=1 order.paid
  {
    const ctx = store();
    const c = await save(ctx, { code: "PEND_G2", limit: "2" });
    const heldG2 = await ask(ctx, { cart: "cart-g2-crash", codes: ["PEND_G2"], hold: true });
    const orderId = "order:p1d";
    // Simulate a crashed G=2 pendingLink placeholder (currentGeneration: -1, slots: [])
    await ctx.storage.guesses.put(dholdKey(orderId), {
      kind: "dhold",
      orderId,
      holdKind: "coupon",
      currentGeneration: -1,
      holdRef: dholdRef(orderId, 2),
      attemptId: "att_2",
      operationKey: "pin_2",
      linkedHoldRef: null,
      status: "not_held",
      releaseObligated: false,
      version: 0,
      updatedAt: new Date().toISOString(),
      slots: [],
      pendingLinks: [{
        generation: 2,
        holdRef: dholdRef(orderId, 2),
        linkedHoldRef: heldG2.answer.ref,
        attemptId: "att_2",
        operationKey: "pin_2",
      }],
      until: "9999-12-31T23:59:59.999Z",
    });

    // Valid G=1 order.paid must NOT falsely quarantine as owner_mismatch!
    const settled = await deliver(ctx, [
      paidItem(orderId, { from: "dinkus-coupons", ref: dholdRef(orderId, 1), codes: ["PEND_G2"] }),
    ]);
    assert.equal(settled.saved, 1);
    assert.equal((await counts(ctx, c.id)).used, 1);

    // And G=1 pin on a fresh order with crashed G=2 placeholder succeeds without false STALE_GENERATION
    const orderId2 = "order:p1d-pin";
    await ctx.storage.guesses.put(dholdKey(orderId2), {
      kind: "dhold",
      orderId: orderId2,
      holdKind: "coupon",
      currentGeneration: -1,
      holdRef: dholdRef(orderId2, 2),
      attemptId: "att_2",
      operationKey: "pin_2",
      linkedHoldRef: null,
      status: "not_held",
      releaseObligated: false,
      version: 0,
      updatedAt: new Date().toISOString(),
      slots: [],
      pendingLinks: [{
        generation: 2,
        holdRef: dholdRef(orderId2, 2),
        linkedHoldRef: heldG2.answer.ref,
        attemptId: "att_2",
        operationKey: "pin_2",
      }],
      until: "9999-12-31T23:59:59.999Z",
    });
    const g1 = await pin(ctx, { orderId: orderId2, generation: 1, kind: "coupon", operationKey: "pin_1", attemptId: "att_1" });
    assert.equal(g1.ok, true);
    assert.equal(g1.generation, 1);
  }
});

test("P0 #2 regression: legacy h_ hold released via Part 2 without attemptId deletes PINNED_UNTIL rows and reports deleted releasedRowIds", async () => {
  const ctx = store();
  const c1 = await save(ctx, { code: "LEG_NOATT", limit: "1" });
  const cartHash = sha256("cart:leg-noatt");
  const legRef = `h_${"b".repeat(20)}.${c1.id}`;
  const rowId = `${cartHash}:${c1.id}`;
  await ctx.storage.holds.put(rowId, {
    coupon: c1.id, cart: cartHash, ref: legRef, until: new Date(Date.now() + 30 * 60_000).toISOString(),
  });

  await pin(ctx, {
    orderId: "order:leg-noatt",
    generation: 1,
    kind: "coupon",
    operationKey: "pin_leg_noatt",
    attemptId: "att_2",
    linkedHoldRef: legRef,
  });
  assert.equal(ctx.storage.holds.rows.get(rowId).data.until, "9999-12-31T23:59:59.999Z");

  // Release without attemptId MUST delete the PINNED_UNTIL row and report it in releasedRowIds
  const released = await releaseHold(ctx, {
    orderId: "order:leg-noatt",
    generation: 1,
    kind: "coupon",
    operationKey: "rel_leg_noatt",
  });
  assert.equal(released.outcome, "released");
  assert.equal(released.released, 1);
  assert.deepEqual(released.receipt.releasedRowIds, [rowId]);
  assert.equal(ctx.storage.holds.rows.size, 0);
});

test("P1 #3 regression: replay of released holds/release after late order.paid returns original durable released receipt", async () => {
  const ctx = store();
  await save(ctx, { code: "LATE_REL", limit: "2" });
  const held = await ask(ctx, { cart: "cart-late-rel", codes: ["LATE_REL"], hold: true });
  const orderId = "order:late-rel";

  await pin(ctx, {
    orderId, generation: 1, kind: "coupon", operationKey: "pin_lr", attemptId: "att_lr", linkedHoldRef: held.answer.ref,
  });
  const rel1 = await releaseHold(ctx, {
    orderId, generation: 1, kind: "coupon", operationKey: "rel_lr", attemptId: "att_lr",
  });
  assert.equal(rel1.outcome, "released");

  // Late order.paid arrives via snap:<h1Ref>
  const latePaid = await deliver(ctx, [
    paidItem(orderId, { from: "dinkus-coupons", ref: held.answer.ref, codes: ["LATE_REL"] }),
  ]);
  assert.equal(latePaid.saved, 1);

  // Idempotent replay of holds/release MUST return the original durable 'released' receipt (NOT ALREADY_CONSUMED)
  const relReplay = await releaseHold(ctx, {
    orderId, generation: 1, kind: "coupon", operationKey: "rel_lr", attemptId: "att_lr",
  });
  assert.deepEqual(relReplay, { ...rel1, released: 0, alreadyReleased: true });
});

test("P1 #4 & #5 regressions: unlinked/Part-1-linked dkh1 marks consumed on h1/h_ settlement, and dKey contention preserves PARTIAL", async () => {
  // P1 #4a: Unlinked dkh1 pin + h1. order.paid -> ALREADY_CONSUMED
  {
    const ctx = store();
    await save(ctx, { code: "UNLINK1", limit: "2" });
    const held = await ask(ctx, { cart: "cart-unlinked", codes: ["UNLINK1"], hold: true });
    const orderId = "order:unlinked-h1";
    await pin(ctx, { orderId, generation: 1, kind: "coupon", operationKey: "pin_u1" });
    await deliver(ctx, [paidItem(orderId, { from: "dinkus-coupons", ref: held.answer.ref, codes: ["UNLINK1"] })]);
    await assert.rejects(
      () => releaseHold(ctx, { orderId, generation: 1, kind: "coupon", operationKey: "rel_u1" }),
      /^PluginRouteError: ALREADY_CONSUMED:/,
    );
  }

  // P1 #4b: Part 1 already-pinned h1. hold linked by Part 2 dkh1 -> alreadyPinned attaches deterministicRef -> consumed on h1. paid
  {
    const ctx = store();
    await save(ctx, { code: "PART1LINK", limit: "2" });
    const held = await ask(ctx, { cart: "cart-p1link", codes: ["PART1LINK"], hold: true });
    const orderId = "order:p1-then-p2";
    await pin(ctx, { orderId, attemptId: "att_p1", operationKey: "op_p1", holdRef: held.answer.ref });
    const linked = await pin(ctx, {
      orderId, generation: 1, kind: "coupon", operationKey: "op_p1", attemptId: "att_p1", linkedHoldRef: held.answer.ref,
    });
    assert.equal(linked.ok, true);
    await deliver(ctx, [paidItem(orderId, { from: "dinkus-coupons", ref: held.answer.ref, codes: ["PART1LINK"] })]);
    await assert.rejects(
      () => releaseHold(ctx, { orderId, generation: 1, kind: "coupon", operationKey: "rel_p2", attemptId: "att_p1" }),
      /^PluginRouteError: ALREADY_CONSUMED:/,
    );
  }

  // P1 #5: dKey CAS contention during courier/inbox pauses cleanly and writes PARTIAL without throwing 409
  {
    const ctx = store();
    await save(ctx, { code: "CONT_INB", limit: "2" });
    const orderId = "order:cont-inb";
    await pin(ctx, { orderId, generation: 1, kind: "coupon", operationKey: "pin_ci" });
    const origCas = ctx.storage.guesses.compareAndSet;
    let contendCount = 0;
    ctx.storage.guesses.compareAndSet = async (id, expected, data) => {
      if (id === dholdKey(orderId) && contendCount < 5) {
        contendCount++;
        return { applied: false };
      }
      return origCas.call(ctx.storage.guesses, id, expected, data);
    };
    const paused = await deliver(ctx, [
      paidItem(orderId, { from: "dinkus-coupons", ref: dholdRef(orderId, 1), codes: ["CONT_INB"] }),
    ], { after: null, next: "k-ci" });
    assert.equal(paused.moved, false);
    assert.ok(await ctx.kv.get("courier:after:dinkus-commerce:order.paid:partial"));
    ctx.storage.guesses.compareAndSet = origCas;

    const resumed = await deliver(ctx, [
      paidItem(orderId, { from: "dinkus-coupons", ref: dholdRef(orderId, 1), codes: ["CONT_INB"] }),
    ], { after: null, next: "k-ci" });
    assert.equal(resumed.moved, true);
    await assert.rejects(
      () => releaseHold(ctx, { orderId, generation: 1, kind: "coupon", operationKey: "rel_ci" }),
      /^PluginRouteError: ALREADY_CONSUMED:/,
    );
  }
});

test("P1 #6 regression: 6-code legacy h_ linked pin failure on coupon #6 rolls back cleanly <= 30 bridge calls with zero dangling state", async t => {
  const ctx = store();
  const coupons = [];
  for (let i = 1; i <= 5; i++) {
    coupons.push(await save(ctx, { code: `L6F_${i}`, limit: "2", combinesWithOrder: true, combinesWithShipping: true }));
  }
  coupons.push(await save(ctx, { code: "L6F_SHIP", discount: "none", freeShipping: true, limit: "2", combinesWithOrder: true, combinesWithShipping: true }));
  const cartHash = sha256("cart:l6f");
  const legRef = `h_${"c".repeat(20)}.${coupons.map(c => c.id).join(".")}`;
  const futureUntil = new Date(Date.now() + 45 * 60_000).toISOString();
  for (const c of coupons) {
    await ctx.storage.holds.put(`${cartHash}:${c.id}`, { coupon: c.id, cart: cartHash, ref: legRef, until: futureUntil });
  }

  // Simulate row #6 expiring / failing CAS right when pinLegacyHold reads row #6 for pinning
  const sixthId = `${cartHash}:${coupons[5].id}`;
  const origGetV = ctx.storage.holds.getVersioned;
  ctx.storage.holds.getVersioned = async id => {
    const res = await origGetV.call(ctx.storage.holds, id);
    if (id === sixthId && res) {
      return { ...res, value: { ...res.value, until: "2020-01-01T00:00:00.000Z" } };
    }
    return res;
  };

  const m = metered(ctx, 30);
  await assert.rejects(
    () => pin(m.ctx, {
      orderId: "order:l6f",
      generation: 1,
      kind: "coupon",
      operationKey: "pin_l6f",
      attemptId: "att_l6f",
      linkedHoldRef: legRef,
    }),
    /^PluginRouteError: HOLD_CONFLICT:/,
  );
  ctx.storage.holds.getVersioned = origGetV;
  assert.ok(m.calls <= 30, `6-code legacy rollback used ${m.calls} calls`);
  t.diagnostic(`6-code legacy rollback: ${m.calls} calls`);
  assert.equal(ctx.storage.guesses.rows.has(dholdKey("order:l6f")), false, "pendingLink placeholder must be cleaned up");
  for (const row of ctx.storage.holds.rows.values()) {
    assert.equal(row.data.pinned, undefined, "all 5 frozen legacy rows must be rolled back");
    assert.equal(row.data.until, futureUntil);
  }
});

test("markPendingPinned CAS contention retries before deleting CartEnvelope and never returns false not-held", async () => {
  const ctx = store();
  await save(ctx, { code: "RACE_PEND", limit: "1" });
  const held = await ask(ctx, { cart: "cart-race-pend", codes: ["RACE_PEND"], hold: true });
  const orderId = "order:race-pend";

  // Simulate crash right after CartEnvelope was pinned (leaving pendingLinks[G=1])
  const origCas = ctx.storage.guesses.compareAndSet;
  let crashedPin = false;
  ctx.storage.guesses.compareAndSet = async (id, expected, data) => {
    if (!crashedPin && id === dholdKey(orderId) && data.status === "pinned") {
      crashedPin = true;
      throw new Error("simulated crash before dhold commit");
    }
    return origCas.call(ctx.storage.guesses, id, expected, data);
  };
  await assert.rejects(
    () => pin(ctx, { orderId, generation: 1, kind: "coupon", operationKey: "pin_rp", attemptId: "att_1", linkedHoldRef: held.answer.ref }),
    /simulated crash/,
  );

  // Inject concurrent dKey revision bump (e.g. release(G=2) writing not-held for G=2) right before markPendingPinned's CAS
  let injected = false;
  ctx.storage.guesses.compareAndSet = async (id, expected, data) => {
    if (!injected && id === dholdKey(orderId) && data.pendingLinks?.some(l => l.generation === 1 && l.wasPinned === true)) {
      injected = true;
      await releaseHold(ctx, { orderId, generation: 2, kind: "coupon", operationKey: "rel_g2", attemptId: "att_2" });
    }
    return origCas.call(ctx.storage.guesses, id, expected, data);
  };

  const rel1 = await releaseHold(ctx, { orderId, generation: 1, kind: "coupon", operationKey: "rel_rp_1", attemptId: "att_1" });
  ctx.storage.guesses.compareAndSet = origCas;
  assert.equal(injected, true);
  assert.equal(rel1.outcome, "released");
  assert.equal(rel1.notHeld, false);
  assert.equal(rel1.released, 1);
  assert.equal(ctx.storage.holds.rows.size, 0);
  // G=2 not-held tombstone stays preserved alongside G=1 released
  await assert.rejects(
    () => pin(ctx, { orderId, generation: 2, kind: "coupon", operationKey: "pin_g2_late", attemptId: "att_2" }),
    /^PluginRouteError: HOLD_FENCED_NOT_HELD:/,
  );
  assertPlainPrototypes(ctx.storage.guesses.rows.get(dholdKey(orderId))?.data);
});

test("interrupted dkh1 courier/inbox settlement after completed receipt finalizes matching CartEnvelope generation on replay without touching newer generations", async () => {
  // Case A: new completed receipt with linkedHoldRef -> replay finalizes settling -> idle within 30 bridge calls
  {
    const ctx = store();
    await save(ctx, { code: "CS_P1A", limit: "2" });
    const held = await ask(ctx, { cart: "cart-csp1a", codes: ["CS_P1A"], hold: true });
    const cartKey = `cart:${sha256("cart:cart-csp1a")}`;
    const orderId = "order:csp1a";
    const pinned = await pin(ctx, {
      orderId,
      generation: 1,
      kind: "coupon",
      operationKey: "pin_csp1a",
      attemptId: "att_csp1a",
      linkedHoldRef: held.answer.ref,
    });

    // Interrupt right after completed ReceiptRecord write, before final CartEnvelope settling -> idle CAS
    const origCas = ctx.storage.guesses.compareAndSet;
    let interrupted = false;
    ctx.storage.guesses.compareAndSet = async (id, expected, data) => {
      if (!interrupted && id === cartKey && data.phase === "idle") {
        interrupted = true;
        throw new Error("simulated crash before final CartEnvelope idle CAS");
      }
      return origCas.call(ctx.storage.guesses, id, expected, data);
    };
    await assert.rejects(
      () => deliver(ctx, [paidItem(orderId, { from: "dinkus-coupons", ref: pinned.holdRef, codes: ["CS_P1A"] })], { after: null, next: "k-csp1a" }),
      /simulated crash before final CartEnvelope idle CAS/,
    );
    ctx.storage.guesses.compareAndSet = origCas;
    assert.equal(interrupted, true);
    assert.equal(ctx.storage.guesses.rows.get(cartKey)?.data.phase, "settling");

    const rKey = `receipt:${sha256(`${orderId}${String.fromCharCode(0)}${pinned.holdRef}`)}`;
    const receiptDoc = ctx.storage.guesses.rows.get(rKey)?.data;
    assert.equal(receiptDoc?.completed, true);
    assert.equal(receiptDoc?.linkedHoldRef, held.answer.ref);
    assertPlainPrototypes(receiptDoc);

    // Replay completes within 30 calls and finalizes CartEnvelope to idle
    const m = metered(ctx, 30);
    const replayed = await deliver(m.ctx, [
      paidItem(orderId, { from: "dinkus-coupons", ref: pinned.holdRef, codes: ["CS_P1A"] }),
    ], { after: null, next: "k-csp1a" });
    assert.equal(replayed.moved, true);
    assert.equal(replayed.saved, 0);
    assert.ok(m.calls <= 30, `replay used ${m.calls} calls`);
    assert.equal(ctx.storage.guesses.rows.get(cartKey)?.data.phase, "idle");
    assertPlainPrototypes(ctx.storage.guesses.rows.get(cartKey)?.data);
  }

  // Case B: backwards-compatible completed receipt without linkedHoldRef still resolves via dKey and does not touch a different generation
  {
    const ctx = store();
    await save(ctx, { code: "CS_P1B", limit: "2" });
    const held = await ask(ctx, { cart: "cart-csp1b", codes: ["CS_P1B"], hold: true });
    const cartKey = `cart:${sha256("cart:cart-csp1b")}`;
    const orderId = "order:csp1b";
    const pinned = await pin(ctx, {
      orderId,
      generation: 1,
      kind: "coupon",
      operationKey: "pin_csp1b",
      attemptId: "att_csp1b",
      linkedHoldRef: held.answer.ref,
    });

    const origCas = ctx.storage.guesses.compareAndSet;
    let interrupted = false;
    ctx.storage.guesses.compareAndSet = async (id, expected, data) => {
      if (!interrupted && id === cartKey && data.phase === "idle") {
        interrupted = true;
        throw new Error("simulated crash before idle CAS");
      }
      return origCas.call(ctx.storage.guesses, id, expected, data);
    };
    await assert.rejects(
      () => deliver(ctx, [paidItem(orderId, { from: "dinkus-coupons", ref: pinned.holdRef, codes: ["CS_P1B"] })], { after: null, next: "k-csp1b" }),
      /simulated crash before idle CAS/,
    );
    ctx.storage.guesses.compareAndSet = origCas;

    // Strip linkedHoldRef from persisted receipt to exercise dKey fallback
    const rKey = `receipt:${sha256(`${orderId}${String.fromCharCode(0)}${pinned.holdRef}`)}`;
    const legacyReceipt = { ...ctx.storage.guesses.rows.get(rKey).data };
    delete legacyReceipt.linkedHoldRef;
    await ctx.storage.guesses.put(rKey, legacyReceipt);

    // If CartEnvelope belongs to a DIFFERENT generation, replay must NOT touch it
    const envBefore = ctx.storage.guesses.rows.get(cartKey).data;
    await ctx.storage.guesses.put(cartKey, { ...envBefore, generation: envBefore.generation + 1 });
    const replayOtherGen = await deliver(ctx, [
      paidItem(orderId, { from: "dinkus-coupons", ref: pinned.holdRef, codes: ["CS_P1B"] }),
    ], { after: null, next: "k-csp1b-1" });
    assert.equal(replayOtherGen.moved, true);
    assert.equal(ctx.storage.guesses.rows.get(cartKey).data.phase, "settling");
    assert.equal(ctx.storage.guesses.rows.get(cartKey).data.generation, envBefore.generation + 1);

    // Restore matching generation -> replay via dKey fallback finalizes settling -> idle
    await ctx.storage.guesses.put(cartKey, envBefore);
    const m = metered(ctx, 30);
    const replayMatch = await deliver(m.ctx, [
      paidItem(orderId, { from: "dinkus-coupons", ref: pinned.holdRef, codes: ["CS_P1B"] }),
    ], { after: "k-csp1b-1", next: "k-csp1b-2" });
    assert.equal(replayMatch.moved, true);
    assert.ok(m.calls <= 30, `fallback replay used ${m.calls} calls`);
    assert.equal(ctx.storage.guesses.rows.get(cartKey).data.phase, "idle");
  }
});

test("interrupted linked pin in pinning state preserves pendingLink on HOLD_PIN_IN_PROGRESS retry and releases frozen rows", async () => {
  const ctx = store();
  await save(ctx, { code: "CS_P2_PIN", limit: "1" });
  const held = await ask(ctx, { cart: "cart-csp2-pin", codes: ["CS_P2_PIN"], hold: true });
  const cartKey = `cart:${sha256("cart:cart-csp2-pin")}`;
  const orderId = "order:csp2-pin";

  // Simulate worker crash right after freezing the capacity row to PINNED_UNTIL while CartEnvelope is still in pinning
  const origQuery = ctx.storage.holds.query;
  const origCartCas = ctx.storage.guesses.compareAndSet;
  let crashed = false;
  ctx.storage.holds.query = async (...args) => {
    if (!crashed && args[0]?.where?.ref === held.answer.ref) {
      crashed = true;
      throw new Error("simulated hard worker death after freezing row");
    }
    return origQuery.apply(ctx.storage.holds, args);
  };
  // Prevent abortPinningIfOwner from running (modeling sudden worker kill before catch cleanup can run)
  ctx.storage.guesses.compareAndSet = async (id, expected, data) => {
    if (crashed && id === cartKey && data.phase === "aborting") {
      throw new Error("worker already dead");
    }
    return origCartCas.call(ctx.storage.guesses, id, expected, data);
  };

  await assert.rejects(
    () => pin(ctx, {
      orderId,
      generation: 1,
      kind: "coupon",
      operationKey: "pin_csp2",
      attemptId: "att_csp2",
      linkedHoldRef: held.answer.ref,
    }),
    /simulated hard worker death/,
  );
  ctx.storage.holds.query = origQuery;
  ctx.storage.guesses.compareAndSet = origCartCas;

  // Verify interrupted state: CartEnvelope in pinning, capacity row frozen to PINNED_UNTIL, pendingLink recorded
  assert.equal(ctx.storage.guesses.rows.get(cartKey)?.data.phase, "pinning");
  assert.equal(ctx.storage.holds.rows.size, 1);
  for (const row of ctx.storage.holds.rows.values()) {
    assert.equal(row.data.until, "9999-12-31T23:59:59.999Z");
  }
  assert.equal(ctx.storage.guesses.rows.get(dholdKey(orderId))?.data.pendingLinks?.length, 1);

  // Immediate identical retry hits active pinning lease -> throws HOLD_PIN_IN_PROGRESS AND preserves pendingLink
  await assert.rejects(
    () => pin(ctx, {
      orderId,
      generation: 1,
      kind: "coupon",
      operationKey: "pin_csp2",
      attemptId: "att_csp2",
      linkedHoldRef: held.answer.ref,
    }),
    /^PluginRouteError: HOLD_PIN_IN_PROGRESS:/,
  );
  assert.equal(
    ctx.storage.guesses.rows.get(dholdKey(orderId))?.data.pendingLinks?.length,
    1,
    "pendingLink must be preserved on HOLD_PIN_IN_PROGRESS",
  );

  // Subsequent holds/release frees frozen rows and returns outcome: 'released' (NOT 'not-held')
  const rel = await releaseHold(ctx, {
    orderId,
    generation: 1,
    kind: "coupon",
    operationKey: "rel_csp2",
    attemptId: "att_csp2",
  });
  assert.equal(rel.outcome, "released");
  assert.equal(rel.notHeld, false);
  assert.equal(rel.released, 1);
  assert.equal(rel.receipt.releasedRowIds.length, 1);
  assert.equal(ctx.storage.holds.rows.size, 0);
  assert.equal(ctx.storage.guesses.rows.get(cartKey)?.data.phase, "idle");
  assertPlainPrototypes(ctx.storage.guesses.rows.get(dholdKey(orderId))?.data);

  // Idempotent replay returns original durable 'released' receipt
  const relReplay = await releaseHold(ctx, {
    orderId,
    generation: 1,
    kind: "coupon",
    operationKey: "rel_csp2",
    attemptId: "att_csp2",
  });
  assert.deepEqual(relReplay, { ...rel, released: 0, alreadyReleased: true });
});

test("emitted deterministic holdRef enforces 512-char encoded limit across pin, replay, release, and courier/inbox", async () => {
  const ctx = store();
  await save(ctx, { code: "CS_LEN10", limit: "5" });

  // Over-limit encoded refs (614 chars for ':'.repeat(200), 513 chars for ':'.repeat(166) + 'a') rejected upfront with 0 calls
  const m = metered(ctx, 30);
  for (const overOrderId of [":".repeat(200), `${":".repeat(166)}a`]) {
    await assert.rejects(
      () => pin(m.ctx, { orderId: overOrderId, generation: 1, kind: "coupon", operationKey: "op_over" }),
      /^PluginRouteError: BAD_REQUEST:/,
    );
    await assert.rejects(
      () => releaseHold(m.ctx, { orderId: overOrderId, generation: 1, kind: "coupon", operationKey: "rel_over" }),
      /^PluginRouteError: BAD_REQUEST:/,
    );
  }
  await assert.rejects(
    () => pin(m.ctx, { holdRef: dholdRef(":".repeat(200), 1), operationKey: "op_over_ref" }),
    /^PluginRouteError: BAD_REQUEST:/,
  );
  assert.equal(m.calls, 0);

  // Exact 512-char encoded deterministic ref: 'dkh1:coupon:1:' (14) + '%3A'.repeat(166) (498) = 512
  const maxOrderRel = ":".repeat(166);
  const pinned1 = await pin(ctx, { orderId: maxOrderRel, generation: 1, kind: "coupon", operationKey: "op_max1" });
  assert.equal(pinned1.holdRef.length, 512);
  const replayed1 = await pin(ctx, {
    orderId: maxOrderRel,
    generation: 1,
    kind: "coupon",
    holdRef: pinned1.holdRef,
    operationKey: "op_max1",
  });
  assert.equal(replayed1.alreadyPinned, true);
  assert.deepEqual(replayed1.receipt, pinned1.receipt);
  const released1 = await releaseHold(ctx, {
    holdRef: pinned1.holdRef,
    operationKey: "rel_max1",
  });
  assert.equal(released1.outcome, "released");
  assert.equal(released1.orderId, maxOrderRel);
  assert.equal(released1.generation, 1);

  // Exact 512-char encoded ref also settles via courier/inbox with full generation validation intact
  const maxOrderPay = ";".repeat(166);
  const pinned2 = await pin(ctx, { orderId: maxOrderPay, generation: 1, kind: "coupon", operationKey: "op_max2" });
  assert.equal(pinned2.holdRef.length, 512);
  // Stale/wrong generation 512-char ref is NOT silently dropped to ref-less settlement; it quarantines as owner_mismatch
  const wrongGenRef = `dkh1:coupon:2:${"%3B".repeat(166)}`;
  assert.equal(wrongGenRef.length, 512);
  const quarantined = await deliver(ctx, [
    paidItem(maxOrderPay, { from: "dinkus-coupons", ref: wrongGenRef, codes: ["CS_LEN10"] }),
  ], { after: null, next: "k-len-1" });
  assert.equal(quarantined.quarantined, 1);
  assert.equal(quarantined.saved, 0);

  // Matching 512-char ref settles cleanly and consumes generation 1
  const settled = await deliver(ctx, [
    paidItem(maxOrderPay, { from: "dinkus-coupons", ref: pinned2.holdRef, codes: ["CS_LEN10"] }),
  ], { after: "k-len-1", next: "k-len-2" });
  assert.equal(settled.saved, 1);
  assert.equal(settled.moved, true);
  await assert.rejects(
    () => releaseHold(ctx, { holdRef: pinned2.holdRef, operationKey: "rel_max2_late" }),
    /^PluginRouteError: ALREADY_CONSUMED:/,
  );
  assertPlainPrototypes(ctx.storage.guesses.rows.get(dholdKey(maxOrderPay))?.data);
});

test("unlinked same-generation holds/pin rejects HOLD_CONFLICT when a linked pendingLink exists and preserves linked release", async () => {
  const ctx = store();
  await save(ctx, { code: "CS_UNLINK", limit: "1" });
  const held = await ask(ctx, { cart: "cart-pending-unlinked", codes: ["CS_UNLINK"], hold: true });
  const cartKey = `cart:${sha256("cart:cart-pending-unlinked")}`;
  const orderId = "order:pending-unlinked";

  // Interrupt linked holds/pin right after CartEnvelope pins and before final dKey commit.
  const origCas = ctx.storage.guesses.compareAndSet;
  let dKeyWrites = 0;
  ctx.storage.guesses.compareAndSet = async (id, expected, value) => {
    if (id === dholdKey(orderId)) {
      dKeyWrites += 1;
      if (dKeyWrites === 2) throw new Error("simulated crash before final dKey commit");
    }
    return origCas.call(ctx.storage.guesses, id, expected, value);
  };
  await assert.rejects(
    () => pin(ctx, {
      orderId,
      generation: 1,
      kind: "coupon",
      operationKey: "pin_unlinked_1",
      attemptId: "att_unlinked_1",
      linkedHoldRef: held.answer.ref,
    }),
    /simulated crash before final dKey commit/,
  );
  ctx.storage.guesses.compareAndSet = origCas;
  assert.equal(ctx.storage.guesses.rows.get(dholdKey(orderId))?.data.pendingLinks?.length, 1);

  // An unlinked holds/pin for the same order and generation must reject HOLD_CONFLICT
  // and must NOT strip pendingLinks[1] or create an unlinked slot.
  const m = metered(ctx, 30);
  await assert.rejects(
    () => pin(m.ctx, {
      orderId,
      generation: 1,
      kind: "coupon",
      operationKey: "pin_unlinked_1",
      attemptId: "att_unlinked_1",
    }),
    /^PluginRouteError: HOLD_CONFLICT:/,
  );
  assert.ok(m.calls <= 30, `unlinked conflict check used ${m.calls} calls`);
  assert.equal(ctx.storage.guesses.rows.get(dholdKey(orderId))?.data.pendingLinks?.length, 1);
  assert.equal(ctx.storage.guesses.rows.get(dholdKey(orderId))?.data.slots?.length, 0);

  // Subsequent deterministic release still discovers pendingLinks[1], frees pinned rows, and returns released.
  const rel = await releaseHold(ctx, {
    orderId,
    generation: 1,
    kind: "coupon",
    operationKey: "rel_unlinked_1",
    attemptId: "att_unlinked_1",
  });
  assert.equal(rel.outcome, "released");
  assert.equal(rel.notHeld, false);
  assert.equal(rel.released, 1);
  assert.equal(ctx.storage.holds.rows.size, 0);
  assert.equal(ctx.storage.guesses.rows.get(cartKey)?.data.phase, "idle");
  assertPlainPrototypes(ctx.storage.guesses.rows.get(dholdKey(orderId))?.data);
});

test("late order.paid naming a released G=1 linked holdRef does not consume a newer pinned G=2 linked hold", async () => {
  const ctx = store();
  await save(ctx, { code: "CS_LATE", limit: "5" });
  const orderId = "order:late-retry";

  // Pin generation 1 against h1 reference A, then release generation 1.
  const heldA = await ask(ctx, { cart: "cart-late-a", codes: ["CS_LATE"], hold: true });
  const pin1 = await pin(ctx, {
    orderId,
    generation: 1,
    kind: "coupon",
    operationKey: "pin_late_1",
    attemptId: "att_late_1",
    linkedHoldRef: heldA.answer.ref,
  });
  assert.equal(pin1.outcome, "pinned");
  const rel1 = await releaseHold(ctx, {
    orderId,
    generation: 1,
    kind: "coupon",
    operationKey: "rel_late_1",
    attemptId: "att_late_1",
  });
  assert.equal(rel1.outcome, "released");

  // Pin generation 2 against h1 reference B.
  const heldB = await ask(ctx, { cart: "cart-late-b", codes: ["CS_LATE"], hold: true });
  const cartKeyB = `cart:${sha256("cart:cart-late-b")}`;
  const pin2 = await pin(ctx, {
    orderId,
    generation: 2,
    kind: "coupon",
    operationKey: "pin_late_2",
    attemptId: "att_late_2",
    linkedHoldRef: heldB.answer.ref,
  });
  assert.equal(pin2.outcome, "pinned");
  assert.equal(ctx.storage.holds.rows.size, 1);

  // Deliver a late order.paid naming A (snapshot path: generation=null, linkedHoldRef=A).
  const m = metered(ctx, 30);
  const settled = await deliver(m.ctx, [
    paidItem(orderId, { from: "dinkus-coupons", ref: heldA.answer.ref, codes: ["CS_LATE"] }),
  ], { after: null, next: "k-late-1" });
  assert.equal(settled.saved, 1);
  assert.equal(settled.moved, true);
  assert.ok(m.calls <= 30, `late order.paid used ${m.calls} calls`);

  // Generation 2 (reference B) must remain pinned — NOT marked consumed — so holds/release(G=2) frees B cleanly.
  const dRec = ctx.storage.guesses.rows.get(dholdKey(orderId))?.data;
  assert.equal(dRec.currentGeneration, 2);
  assert.equal(dRec.status, "pinned");
  assert.equal(dRec.slots.find(s => s.generation === 2)?.status, "pinned");

  const rel2 = await releaseHold(ctx, {
    orderId,
    generation: 2,
    kind: "coupon",
    operationKey: "rel_late_2",
    attemptId: "att_late_2",
  });
  assert.equal(rel2.outcome, "released");
  assert.equal(rel2.released, 1);
  assert.equal(ctx.storage.holds.rows.size, 0);
  assert.equal(ctx.storage.guesses.rows.get(cartKeyB)?.data.phase, "idle");
  assertPlainPrototypes(ctx.storage.guesses.rows.get(dholdKey(orderId))?.data);
});

import assert from "node:assert/strict";
import test from "node:test";
import plugin from "../dist/plugin.mjs";
import { courier, lines, owner, store, storeCode } from "./store.mjs";

const routes = plugin.routes;
const save = async (ctx, fields) => {
  const done = await routes["tools/save"].handler(owner({ discount: "percent", percent: "10", ...fields }), ctx);
  assert.equal(done.saved, true, JSON.stringify(done.problems));
  return done.coupon;
};
const ask = (ctx, input) => routes["checkout/answer"].handler(storeCode({ cart: "cart-1", lines: lines(), ...input }), ctx);
const pin = (ctx, input) => routes["holds/pin"].handler(storeCode(input), ctx);
const releaseHold = (ctx, input) => routes["holds/release"].handler(storeCode(input), ctx);
const counts = async (ctx, id) => (await routes["tools/get"].handler(owner({ id }), ctx)).coupon;
const deliver = (ctx, orderId, answer, over = {}) => routes["courier/inbox"].handler(courier({
  op: "deliver", from: "dinkus-commerce", topic: "order.paid", after: null, next: `${orderId}-k`,
  items: [{
    id: `${orderId}:paid`, at: "2026-12-28T13:00:00.000Z",
    data: { orderId, number: 1001, test: false, email: "sam@example.test", lines: [], total: { currency: "USD", minor: "12600" },
      addons: [{ from: "dinkus-coupons", ref: answer.ref, codes: answer.codes }], ...over },
  }],
}), ctx);

function metered(ctx) {
  let calls = 0;
  const wrap = obj => new Proxy(obj, {
    get(target, prop) {
      const val = target[prop];
      if (typeof val !== "function") return val;
      return (...args) => { calls++; return val.apply(target, args); };
    },
  });
  return {
    get calls() { return calls; },
    ctx: {
      ...ctx,
      kv: wrap(ctx.kv),
      storage: Object.fromEntries(Object.entries(ctx.storage).map(([k, v]) => [k, wrap(v)])),
    },
  };
}

async function withFakeNow(nowMs, fn) {
  const real = Date.now;
  let current = nowMs;
  Date.now = () => current;
  try {
    return await fn(ms => { current = ms; }, () => current);
  } finally {
    Date.now = real;
  }
}

test("holds/pin and holds/release enforce storeOnly and strict request shapes", async () => {
  const ctx = store();
  const payload = { orderId: "order:1", attemptId: "att_1", operationKey: "op_1", holdRef: "h_ref" };
  await assert.rejects(routes["holds/pin"].handler(owner(payload), ctx), /^PluginRouteError: STORE_ONLY/);
  await assert.rejects(routes["holds/release"].handler(owner(payload), ctx), /^PluginRouteError: STORE_ONLY/);
  for (const bad of [
    {},
    { ...payload, extra: true },
    { ...payload, orderId: "" },
    { ...payload, holdRef: "x".repeat(201) },
  ]) {
    await assert.rejects(pin(ctx, bad), /BAD_REQUEST/);
    await assert.rejects(releaseHold(ctx, bad), /BAD_REQUEST/);
  }
});

test("pinned hold stays counted past expiry, resists sweep/legacy release/code swap, and releases cleanly with marker", async () => {
  await withFakeNow(Date.parse("2026-12-28T12:00:00.000Z"), async setNow => {
    const ctx = store();
    const one = await save(ctx, { code: "ONE", limit: "1" });
    await save(ctx, { code: "TWO", limit: "1" });
    const held = await ask(ctx, { codes: ["ONE"], hold: true });
    const holdRef = held.answer.ref;
    assert.equal(held.couponDeadlineAt, Math.floor(Date.parse("2026-12-28T13:00:00.000Z") / 1000));
    // Commerce add-ons answer shape must stay exact (couponDeadlineAt lives on the top-level response).
    assert.equal("couponDeadlineAt" in held.answer, false);

    // Pin the hold and verify idempotency for the same (orderId, attemptId, operationKey).
    const pinMeter = metered(ctx);
    const pinned = await pin(pinMeter.ctx, { orderId: "order:1", attemptId: "att_1", operationKey: "start_1", holdRef });
    assert.deepEqual(pinned, {
      ok: true, holdRef, pinned: true,
      couponDeadlineAt: held.couponDeadlineAt, alreadyPinned: false,
    });
    assert.ok(pinMeter.calls <= 30, `holds/pin used ${pinMeter.calls} calls`);
    const repin = await pin(ctx, { orderId: "order:1", attemptId: "att_1", operationKey: "start_1", holdRef });
    assert.equal(repin.alreadyPinned, true);
    assert.equal(repin.couponDeadlineAt, held.couponDeadlineAt);

    // Mismatched pin identity fails closed.
    await assert.rejects(pin(ctx, { orderId: "order:2", attemptId: "att_1", operationKey: "start_1", holdRef }), /HOLD_PIN_FAILED/);
    await assert.rejects(pin(ctx, { orderId: "order:1", attemptId: "att_2", operationKey: "start_1", holdRef }), /HOLD_PIN_FAILED/);
    await assert.rejects(pin(ctx, { orderId: "order:1", attemptId: "att_1", operationKey: "start_2", holdRef }), /HOLD_PIN_FAILED/);

    // Advance 3 hours past the original 60m hold expiry: pinned hold stays alive and counted.
    setNow(Date.parse("2026-12-28T15:00:00.000Z"));
    await plugin.hooks.cron({ name: "sweep" }, ctx);
    assert.equal(ctx.storage.holds.rows.size, 1);
    assert.equal((await counts(ctx, one.id)).held, 1);
    assert.equal((await ask(ctx, { cart: "cart-2", codes: ["ONE"], hold: true })).codes[0].reason, "used_up");

    // checkout/release refuses when pinned (D11) and leaves pinned holds untouched.
    await assert.rejects(routes["checkout/release"].handler(storeCode({ cart: "cart-1" }), ctx), /HOLD_PINNED/);
    assert.equal(ctx.storage.holds.rows.size, 1);

    // Same-cart retry with identical codes keeps the pinned ref and original deadline (no fresh epoch).
    const retry = await ask(ctx, { codes: ["ONE"], hold: true });
    assert.equal(retry.answer.ref, holdRef);
    assert.equal(retry.couponDeadlineAt, held.couponDeadlineAt);

    // Attempting to swap codes while pinned fails closed without dropping the hold.
    await assert.rejects(ask(ctx, { codes: ["TWO"], hold: true }), /HOLD_PINNED/);
    assert.equal(ctx.storage.holds.rows.size, 1);

    // Mismatched release identity fails closed.
    await assert.rejects(releaseHold(ctx, { orderId: "order:2", attemptId: "att_1", operationKey: "cancel_1", holdRef }), /HOLD_RELEASE_FAILED/);
    await assert.rejects(releaseHold(ctx, { orderId: "order:1", attemptId: "att_2", operationKey: "cancel_1", holdRef }), /HOLD_RELEASE_FAILED/);

    // Release with a new cancel operationKey succeeds and clears capacity; delayed pin fails closed.
    const relMeter = metered(ctx);
    const released = await releaseHold(relMeter.ctx, { orderId: "order:1", attemptId: "att_1", operationKey: "cancel_1", holdRef });
    assert.deepEqual(released, { ok: true, holdRef, released: 1, alreadyReleased: false });
    assert.ok(relMeter.calls <= 30, `holds/release used ${relMeter.calls} calls`);
    assert.equal(ctx.storage.holds.rows.size, 0);
    assert.equal((await counts(ctx, one.id)).held, 0);
    assert.equal((await ask(ctx, { cart: "cart-2", codes: ["ONE"], hold: true })).codes[0].ok, true);

    // Repeated release is idempotent (both same opKey and recovery opKey).
    assert.deepEqual(await releaseHold(ctx, { orderId: "order:1", attemptId: "att_1", operationKey: "cancel_1", holdRef }),
      { ok: true, holdRef, released: 0, alreadyReleased: true });
    assert.deepEqual(await releaseHold(ctx, { orderId: "order:1", attemptId: "att_1", operationKey: "cancel_2", holdRef }),
      { ok: true, holdRef, released: 0, alreadyReleased: true });

    // Delayed pin retry after release MUST NOT resurrect the hold.
    await assert.rejects(pin(ctx, { orderId: "order:1", attemptId: "att_1", operationKey: "start_1", holdRef }), /HOLD_PIN_FAILED/);
    assert.equal([...ctx.storage.holds.rows.values()].some(row => row.data.ref === holdRef), false);
  });
});

test("order.paid settles a pinned hold and fences delayed holds/pin while holds/release stays idempotent", async () => {
  const ctx = store();
  const one = await save(ctx, { code: "PAIDONE", limit: "1" });
  const held = await ask(ctx, { codes: ["PAIDONE"], hold: true });
  const holdRef = held.answer.ref;
  await pin(ctx, { orderId: "order:paid", attemptId: "att_paid", operationKey: "start_paid", holdRef });

  const delivered = await deliver(ctx, "order:paid", held.answer);
  assert.equal(delivered.saved, 1);
  assert.equal(ctx.storage.holds.rows.size, 0);
  assert.equal((await counts(ctx, one.id)).used, 1);
  assert.equal((await counts(ctx, one.id)).held, 0);

  await assert.rejects(pin(ctx, { orderId: "order:paid", attemptId: "att_paid", operationKey: "start_paid", holdRef }), /HOLD_PIN_FAILED/);
  assert.deepEqual(await releaseHold(ctx, { orderId: "order:paid", attemptId: "att_paid", operationKey: "cancel_paid", holdRef }),
    { ok: true, holdRef, released: 0, alreadyReleased: true, settled: true });
});

test("holds/pin refuses missing or expired unpinned holds", async () => {
  const ctx = store();
  await save(ctx, { code: "EXP", limit: "1" });
  await assert.rejects(pin(ctx, { orderId: "o", attemptId: "a", operationKey: "op", holdRef: "h_missing.c_missing" }), /HOLD_PIN_FAILED/);

  const held = await ask(ctx, { codes: ["EXP"], hold: true });
  for (const row of ctx.storage.holds.rows.values()) row.data.until = "2020-01-01T00:00:00.000Z";
  await assert.rejects(pin(ctx, { orderId: "o", attemptId: "a", operationKey: "op", holdRef: held.answer.ref }), /HOLD_PIN_FAILED/);
});

test("60-minute coupon lineage deadline never slides across 10 release/reclaim cycles or rename, then resets competitively", async () => {
  const t0 = Date.parse("2026-12-28T12:00:00.000Z");
  const expectedDeadline = Math.floor((t0 + 60 * 60_000) / 1000);
  await withFakeNow(t0, async setNow => {
    const ctx = store();
    const coupon = await save(ctx, { code: "EPOCH", limit: "1" });

    // First claim sets the fixed 60-minute deadline.
    const first = await ask(ctx, { codes: ["EPOCH"], hold: true });
    assert.equal(first.couponDeadlineAt, expectedDeadline);

    // 10 release + reclaim cycles over 50 minutes never advance couponDeadlineAt or hold.until.
    for (let i = 1; i <= 10; i++) {
      await routes["checkout/release"].handler(storeCode({ cart: "cart-1" }), ctx);
      setNow(t0 + i * 5 * 60_000);
      const code = i === 5 ? "EPOCH2" : (i > 5 ? "EPOCH2" : "EPOCH");
      if (i === 5) {
        const renamed = await routes["tools/save"].handler(owner({ id: coupon.id, version: coupon.version, code: "EPOCH2", limit: "1" }), ctx);
        assert.equal(renamed.saved, true);
      }
      const next = await ask(ctx, { codes: [code], hold: true });
      assert.equal(next.couponDeadlineAt, expectedDeadline, `cycle ${i} must keep original deadline`);
      const [row] = ctx.storage.holds.rows.values();
      assert.equal(Date.parse(row.data.until), expectedDeadline * 1000, `cycle ${i} hold must cap at lineage deadline`);
    }

    // Release leaves zero priority: another cart can immediately take the last use.
    await routes["checkout/release"].handler(storeCode({ cart: "cart-1" }), ctx);
    const rival = await ask(ctx, { cart: "cart-rival", codes: ["EPOCH2"], hold: true });
    assert.equal(rival.codes[0].ok, true);
    assert.equal((await ask(ctx, { cart: "cart-1", codes: ["EPOCH2"], hold: true })).codes[0].reason, "used_up");
    await routes["checkout/release"].handler(storeCode({ cart: "cart-rival" }), ctx);

    // Once the 60-minute epoch expires, a fresh claim starts a new 60-minute epoch with no extra cooldown.
    const t1 = t0 + 60 * 60_000;
    setNow(t1);
    const fresh = await ask(ctx, { cart: "cart-1", codes: ["EPOCH2"], hold: true });
    assert.equal(fresh.codes[0].ok, true);
    assert.equal(fresh.couponDeadlineAt, Math.floor((t1 + 60 * 60_000) / 1000));
  });
});

test("holds/pin and holds/release stay within the 30-call bridge budget for 6 stacked coupons", async () => {
  const ctx = store();
  const codes = ["A1", "A2", "A3", "A4", "A5", "SH1"];
  for (const code of codes) {
    await save(ctx, {
      code, limit: "2", combinesWithOrder: true, combinesWithShipping: true,
      ...(code === "SH1" ? { discount: "none", freeShipping: true } : { discount: "percent", percent: "1" }),
    });
  }
  const held = await ask(ctx, { codes, hold: true });
  assert.equal(held.answer.codes.length, 6);
  const holdRef = held.answer.ref;

  const pinMeter = metered(ctx);
  const pinned = await pin(pinMeter.ctx, { orderId: "order:6", attemptId: "att_6", operationKey: "op_6_pin", holdRef });
  assert.equal(pinned.ok, true);
  assert.ok(pinMeter.calls <= 30, `6-code holds/pin used ${pinMeter.calls} calls`);

  const relMeter = metered(ctx);
  const released = await releaseHold(relMeter.ctx, { orderId: "order:6", attemptId: "att_6", operationKey: "op_6_rel", holdRef });
  assert.equal(released.released, 6);
  assert.ok(relMeter.calls <= 30, `6-code holds/release used ${relMeter.calls} calls`);
});

test("holds/release resumes deleting leftover rows after a deleteMany failure following releasing CAS", async () => {
  const ctx = store();
  const one = await save(ctx, { code: "RESUME", limit: "1" });
  const held = await ask(ctx, { codes: ["RESUME"], hold: true });
  const holdRef = held.answer.ref;
  await pin(ctx, { orderId: "order:r", attemptId: "att_r", operationKey: "op_pin", holdRef });

  const realDeleteMany = ctx.storage.holds.deleteMany;
  ctx.storage.holds.deleteMany = async () => { throw new Error("storage blip"); };
  await assert.rejects(
    releaseHold(ctx, { orderId: "order:r", attemptId: "att_r", operationKey: "op_rel_1", holdRef }),
    /storage blip/,
  );
  // CartEnvelope is in releasing while the hold row still exists; delayed pin fails closed.
  assert.equal(ctx.storage.holds.rows.size, 1);
  await assert.rejects(pin(ctx, { orderId: "order:r", attemptId: "att_r", operationKey: "op_pin", holdRef }), /HOLD_PIN_FAILED/);

  // Releasing CartEnvelope has an active 30s lease, then expires and sweep cleans both row and envelope.
  // Retry releaseHold (with either the same or a new operationKey) finishes row cleanup and frees capacity.
  ctx.storage.holds.deleteMany = realDeleteMany;
  const envRow = [...ctx.storage.guesses.rows.values()].find(r => r.data.kind === "cart");
  envRow.data.leaseUntil = "2020-01-01T00:00:00.000Z";
  envRow.data.until = "2020-01-01T00:00:00.000Z";
  const resumed = await releaseHold(ctx, { orderId: "order:r", attemptId: "att_r", operationKey: "op_rel_2", holdRef });
  assert.deepEqual(resumed, { ok: true, holdRef, released: 1, alreadyReleased: false });
  assert.equal(ctx.storage.holds.rows.size, 0);
  assert.equal((await counts(ctx, one.id)).held, 0);
  assert.deepEqual(
    await releaseHold(ctx, { orderId: "order:r", attemptId: "att_r", operationKey: "op_rel_2", holdRef }),
    { ok: true, holdRef, released: 0, alreadyReleased: true },
  );
});

test("holds/pin refuses a hold reference missing any 1:1 frozen capacity row and fences abort to idle", async () => {
  const t0 = Date.parse("2026-12-28T12:00:00.000Z");
  await withFakeNow(t0, async setNow => {
    const ctx = store();
    await save(ctx, { code: "PARTA", limit: "1", combinesWithOrder: true });
    await save(ctx, { code: "PARTB", limit: "1", combinesWithOrder: true });

    await ask(ctx, { codes: ["PARTA"], hold: true });
    setNow(t0 + 30 * 60_000);
    const pair = await ask(ctx, { codes: ["PARTA", "PARTB"], hold: true });
    assert.equal(pair.answer.codes.length, 2);

    // Delete A's capacity row while B remains live under the same hold reference.
    const expiredId = [...ctx.storage.holds.rows.entries()].find(([, row]) => Date.parse(row.data.until) === (t0 + 60 * 60_000))?.[0];
    assert.ok(expiredId);
    await ctx.storage.holds.delete(expiredId);
    assert.equal(ctx.storage.holds.rows.size, 1);

    await assert.rejects(
      pin(ctx, { orderId: "order:ab", attemptId: "att_ab", operationKey: "op_ab", holdRef: pair.answer.ref }),
      /HOLD_PIN_FAILED/,
    );
    // Fenced abort transitioned CartEnvelope to idle and deleted the remaining row (no half-frozen open state).
    assert.equal(ctx.storage.holds.rows.size, 0);
    const env = [...ctx.storage.guesses.rows.values()].find(r => r.data.kind === "cart")?.data;
    assert.equal(env?.phase, "idle");
  });
});

test("CartEnvelope persists fixed 60-minute lineage across release/reclaim and pin/release", async () => {
  const t0 = Date.parse("2026-12-28T12:00:00.000Z");
  const expectedDeadline = Math.floor((t0 + 60 * 60_000) / 1000);
  await withFakeNow(t0, async setNow => {
    const ctx = store();
    await save(ctx, { code: "LINEAGE", limit: "1" });
    const first = await ask(ctx, { codes: ["LINEAGE"], hold: true });
    assert.equal(first.couponDeadlineAt, expectedDeadline);

    setNow(t0 + 10 * 60_000);
    await routes["checkout/release"].handler(storeCode({ cart: "cart-1" }), ctx);
    setNow(t0 + 15 * 60_000);
    const reclaimed = await ask(ctx, { codes: ["LINEAGE"], hold: true });
    assert.equal(reclaimed.couponDeadlineAt, expectedDeadline);
    const [reclaimedRow] = ctx.storage.holds.rows.values();
    assert.equal(Date.parse(reclaimedRow.data.until), expectedDeadline * 1000);

    const pinned = await pin(ctx, { orderId: "order:leg", attemptId: "att_leg", operationKey: "op_leg_pin", holdRef: reclaimed.answer.ref });
    assert.equal(pinned.couponDeadlineAt, expectedDeadline);
    assert.deepEqual(
      await releaseHold(ctx, { orderId: "order:leg", attemptId: "att_leg", operationKey: "op_leg_rel", holdRef: reclaimed.answer.ref }),
      { ok: true, holdRef: reclaimed.answer.ref, released: 1, alreadyReleased: false },
    );
  });
});

test("checkout/release refuses when pinned after query, and holds/release deletes exact generation rows", async () => {
  const ctx = store();
  await save(ctx, { code: "RACEPIN", limit: "1" });
  const held = await ask(ctx, { codes: ["RACEPIN"], hold: true });
  const holdRef = held.answer.ref;

  // Simulate holds/pin winning right after checkout/release reads CartEnvelope.
  const realGetVersioned = ctx.storage.guesses.getVersioned;
  let injected = false;
  ctx.storage.guesses.getVersioned = async (...args) => {
    const res = await realGetVersioned(...args);
    if (!injected && args[0]?.startsWith("cart:")) {
      injected = true;
      await pin(ctx, { orderId: "order:race", attemptId: "att_race", operationKey: "op_race_pin", holdRef });
    }
    return res;
  };
  await assert.rejects(
    routes["checkout/release"].handler(storeCode({ cart: "cart-1" }), ctx),
    /HOLD_RELEASE_FAILED|HOLD_PINNED|CONTENTION/,
  );
  ctx.storage.guesses.getVersioned = realGetVersioned;
  assert.equal(ctx.storage.holds.rows.size, 1);

  const released = await releaseHold(ctx, { orderId: "order:race", attemptId: "att_race", operationKey: "op_race_rel", holdRef });
  assert.deepEqual(released, { ok: true, holdRef, released: 1, alreadyReleased: false });
  assert.equal(ctx.storage.holds.rows.size, 0);
});

test("checkout/answer replacement refuses when holds/pin wins before replacing CAS", async () => {
  const ctx = store();
  await save(ctx, { code: "SWAP1", limit: "1" });
  await save(ctx, { code: "SWAP2", limit: "1" });
  const held = await ask(ctx, { codes: ["SWAP1"], hold: true });
  const holdRef = held.answer.ref;

  const realGetVersioned = ctx.storage.guesses.getVersioned;
  let injected = false;
  ctx.storage.guesses.getVersioned = async (...args) => {
    const res = await realGetVersioned(...args);
    if (!injected && args[0]?.startsWith("cart:") && res?.value?.phase === "open") {
      injected = true;
      await pin(ctx, { orderId: "order:swap", attemptId: "att_swap", operationKey: "op_swap_pin", holdRef });
    }
    return res;
  };
  await assert.rejects(ask(ctx, { codes: ["SWAP2"], hold: true }), /CONTENTION|HOLD_PINNED/);
  ctx.storage.guesses.getVersioned = realGetVersioned;
  const env = [...ctx.storage.guesses.rows.values()].find(r => r.data.kind === "cart")?.data;
  assert.equal(env?.phase, "pinned");
  assert.equal(env?.currentRef, holdRef);
  assert.equal(ctx.storage.holds.rows.size, 1);
});

test("sweep deletes expired idle CartEnvelope and connection rows while preserving pinned envelopes and receipts", async () => {
  const ctx = store();
  await save(ctx, { code: "SWP1", limit: "1" });
  await save(ctx, { code: "SWP2", limit: "1" });

  // Create one released hold + receipt + one pinned hold.
  const first = await ask(ctx, { cart: "done-cart", codes: ["SWP1"], hold: true });
  await pin(ctx, { orderId: "order:done", attemptId: "att_done", operationKey: "op_done_p", holdRef: first.answer.ref });
  await releaseHold(ctx, { orderId: "order:done", attemptId: "att_done", operationKey: "op_done_r", holdRef: first.answer.ref });

  const live = await ask(ctx, { cart: "pin-cart", codes: ["SWP2"], hold: true });
  await pin(ctx, { orderId: "order:pin", attemptId: "att_pin", operationKey: "op_pin_p", holdRef: live.answer.ref });

  // Expire the idle cart envelope.
  for (const [, row] of ctx.storage.guesses.rows.entries()) {
    if (row.data.phase === "idle") {
      row.data.lineage = {};
      row.data.until = "2020-01-01T00:00:00.000Z";
    }
  }
  const cartRows = () => [...ctx.storage.guesses.rows.entries()].filter(([k]) => k.startsWith("cart:"));
  const snapRows = () => [...ctx.storage.guesses.rows.entries()].filter(([k]) => k.startsWith("snap:"));
  assert.equal(cartRows().length, 2);
  assert.equal(snapRows().length, 2);
  await plugin.hooks.cron({ name: "sweep" }, ctx);
  assert.equal(cartRows().length, 1);
  assert.equal(snapRows().length, 2, "immutable per-ref snapshots survive sweep");
  const [, remaining] = cartRows()[0];
  assert.equal(remaining.data.phase, "pinned");
  assert.equal(await ctx.kv.get(`lineage:${first.answer.ref}`), null);
});

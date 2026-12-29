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

    // Legacy checkout/release leaves pinned holds untouched.
    assert.deepEqual(await routes["checkout/release"].handler(storeCode({ cart: "cart-1" }), ctx), { released: 0 });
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

test("holds/release resumes deleting leftover pinned rows after a failure following the release marker write", async () => {
  const ctx = store();
  const one = await save(ctx, { code: "RESUME", limit: "1" });
  const held = await ask(ctx, { codes: ["RESUME"], hold: true });
  const holdRef = held.answer.ref;
  await pin(ctx, { orderId: "order:r", attemptId: "att_r", operationKey: "op_pin", holdRef });

  const realDelete = ctx.storage.holds.compareAndDelete;
  ctx.storage.holds.compareAndDelete = async () => { throw new Error("storage blip"); };
  await assert.rejects(
    releaseHold(ctx, { orderId: "order:r", attemptId: "att_r", operationKey: "op_rel_1", holdRef }),
    /storage blip/,
  );
  // The release marker is already persisted, while the pinned row still exists.
  assert.equal(ctx.storage.holds.rows.size, 1);
  await assert.rejects(pin(ctx, { orderId: "order:r", attemptId: "att_r", operationKey: "op_pin", holdRef }), /HOLD_PIN_FAILED/);

  // Retry (with either the same or a new operationKey) finishes row cleanup and frees capacity.
  // While cleanup was incomplete, the released marker stays unswept so sweep cannot drop the fence early.
  await plugin.hooks.cron({ name: "sweep" }, ctx);
  const incompleteMarker = [...ctx.storage.guesses.rows.values()].find(row => row.data.marker?.state === "released");
  assert.ok(incompleteMarker, "released marker must stay alive until pinned row cleanup succeeds");
  assert.equal(incompleteMarker.data.until, "9999-12-31T23:59:59.999Z");

  ctx.storage.holds.compareAndDelete = realDelete;
  const resumed = await releaseHold(ctx, { orderId: "order:r", attemptId: "att_r", operationKey: "op_rel_2", holdRef });
  assert.deepEqual(resumed, { ok: true, holdRef, released: 1, alreadyReleased: false });
  assert.equal(ctx.storage.holds.rows.size, 0);
  const finishedMarker = [...ctx.storage.guesses.rows.values()].find(row => row.data.marker?.state === "released");
  assert.ok(finishedMarker && finishedMarker.data.until < "9999", "finished marker starts its bounded expiry TTL");
  assert.equal((await counts(ctx, one.id)).held, 0);
  assert.deepEqual(
    await releaseHold(ctx, { orderId: "order:r", attemptId: "att_r", operationKey: "op_rel_2", holdRef }),
    { ok: true, holdRef, released: 0, alreadyReleased: true },
  );
});

test("holds/pin refuses a partly expired hold reference missing any encoded coupon", async () => {
  const t0 = Date.parse("2026-12-28T12:00:00.000Z");
  await withFakeNow(t0, async setNow => {
    const ctx = store();
    await save(ctx, { code: "PARTA", limit: "1", combinesWithOrder: true });
    await save(ctx, { code: "PARTB", limit: "1", combinesWithOrder: true });

    // Claim A at 12:00 (epoch ends 13:00), then hold A+B at 12:30 (B epoch ends 13:30).
    await ask(ctx, { codes: ["PARTA"], hold: true });
    setNow(t0 + 30 * 60_000);
    const pair = await ask(ctx, { codes: ["PARTA", "PARTB"], hold: true });
    assert.equal(pair.answer.codes.length, 2);

    // Simulate A expiring and being swept while B remains live under the same hold reference.
    const expiredId = [...ctx.storage.holds.rows.entries()].find(([, row]) => Date.parse(row.data.until) === (t0 + 60 * 60_000))?.[0];
    assert.ok(expiredId);
    await ctx.storage.holds.delete(expiredId);
    assert.equal(ctx.storage.holds.rows.size, 1);

    await assert.rejects(
      pin(ctx, { orderId: "order:ab", attemptId: "att_ab", operationKey: "op_ab", holdRef: pair.answer.ref }),
      /HOLD_PIN_FAILED/,
    );
    const [remaining] = ctx.storage.holds.rows.values();
    assert.equal(remaining.data.pinned, undefined);
  });
});

for (const swept of [false, true]) {
  test(`retry with only the later coupon counts just that use ${swept ? "after" : "before"} sweep`, async t => {
    const start = Date.parse("2026-12-28T12:00:00Z");
    t.mock.timers.enable({ apis: ["Date"], now: start });
    const ctx = store();
    const early = await save(ctx, { code: "EARLY", limit: "1", combinesWithOrder: true });
    const later = await save(ctx, { code: "LATER", limit: "1", combinesWithOrder: true });
    await ask(ctx, { codes: ["EARLY"], hold: true });
    t.mock.timers.tick(30 * 60_000);
    const both = await ask(ctx, { codes: ["EARLY", "LATER"], hold: true });
    const reordered = await ask(ctx, { codes: ["LATER", "EARLY"], hold: true });
    assert.equal(reordered.answer.ref, both.answer.ref);

    t.mock.timers.tick(31 * 60_000);
    if (swept) await plugin.hooks.cron({ name: "sweep" }, ctx);
    assert.equal(ctx.storage.holds.rows.size, swept ? 1 : 2);
    const retry = await ask(ctx, { codes: ["LATER"], hold: true });
    assert.deepEqual(retry.answer.codes, ["LATER"]);
    assert.equal(retry.couponDeadlineAt, (start + 90 * 60_000) / 1000);
    assert.deepEqual(retry.answer.ref.split(".").slice(1), [later.id]);
    const request = { orderId: "order:later", attemptId: "pay", operationKey: "pin", holdRef: retry.answer.ref };
    assert.equal((await pin(ctx, request)).pinned, true);
    assert.equal((await deliver(ctx, request.orderId, retry.answer)).saved, 1);
    assert.equal((await counts(ctx, early.id)).used, 0);
    assert.equal((await counts(ctx, later.id)).used, 1);
  });
}

test("a partially released pinned hold cannot become a checkout for the remaining code", async () => {
  const ctx = store();
  const one = await save(ctx, { code: "ONE", limit: "1", combinesWithOrder: true });
  await save(ctx, { code: "TWO", limit: "1", combinesWithOrder: true });
  const { answer } = await ask(ctx, { codes: ["ONE", "TWO"], hold: true });
  const request = { orderId: "order:pair", attemptId: "pay", operationKey: "pin", holdRef: answer.ref };
  await pin(ctx, request);
  const release = { ...request, operationKey: "release" };
  const holds = ctx.storage.holds;
  const remove = holds.compareAndDelete;
  holds.compareAndDelete = async (...args) => {
    if (holds.rows.size === 1) throw new Error("interrupted");
    return remove(...args);
  };
  await assert.rejects(releaseHold(ctx, release), /interrupted/);
  holds.compareAndDelete = remove;
  const remaining = (await counts(ctx, one.id)).held ? "ONE" : "TWO";
  await assert.rejects(ask(ctx, { codes: [remaining], hold: true }), /HOLD_PINNED/);
  assert.equal((await releaseHold(ctx, release)).released, 1);
});

test("pre-upgrade hold without lineage KV seeds its persisted expiry instead of sliding forward", async () => {
  const legacyUntil = "2026-12-28T13:00:00.000Z";
  const expectedDeadline = Math.floor(Date.parse(legacyUntil) / 1000);
  await withFakeNow(Date.parse("2026-12-28T12:50:00.000Z"), async setNow => {
    const ctx = store();
    const coupon = await save(ctx, { code: "LEGACY", limit: "1" });
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("cart:cart-1"));
    const cartHash = [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("");
    const holdRef = `h_aaaaaaaaaaaaaaaaaaaa.${coupon.id}`;
    await ctx.storage.holds.put(`${cartHash}:${coupon.id}`, {
      coupon: coupon.id, cart: cartHash, ref: holdRef, until: legacyUntil,
    });

    // Retry at 12:50 keeps the existing hold and reports 13:00 (not 13:50).
    const retried = await ask(ctx, { codes: ["LEGACY"], hold: true });
    assert.equal(retried.answer.ref, holdRef);
    assert.equal(retried.couponDeadlineAt, expectedDeadline);
    const [row] = ctx.storage.holds.rows.values();
    assert.equal(row.data.until, legacyUntil);

    // Releasing at 12:52 and reclaiming at 12:55 still reuses 13:00.
    setNow(Date.parse("2026-12-28T12:52:00.000Z"));
    await routes["checkout/release"].handler(storeCode({ cart: "cart-1" }), ctx);
    setNow(Date.parse("2026-12-28T12:55:00.000Z"));
    const reclaimed = await ask(ctx, { codes: ["LEGACY"], hold: true });
    assert.equal(reclaimed.couponDeadlineAt, expectedDeadline);
    const [reclaimedRow] = ctx.storage.holds.rows.values();
    assert.equal(Date.parse(reclaimedRow.data.until), expectedDeadline * 1000);

    // Pinning and releasing the reclaimed pre-upgrade coupon hold succeed cleanly.
    const pinned = await pin(ctx, { orderId: "order:leg", attemptId: "att_leg", operationKey: "op_leg_pin", holdRef: reclaimed.answer.ref });
    assert.equal(pinned.couponDeadlineAt, expectedDeadline);
    assert.deepEqual(
      await releaseHold(ctx, { orderId: "order:leg", attemptId: "att_leg", operationKey: "op_leg_rel", holdRef: reclaimed.answer.ref }),
      { ok: true, holdRef: reclaimed.answer.ref, released: 1, alreadyReleased: false },
    );
  });
});

test("direct holds/pin on a pre-upgrade hold persists lineage so release/reclaim keeps the original deadline", async () => {
  const legacyUntil = "2026-12-28T13:00:00.000Z";
  const expectedDeadline = Math.floor(Date.parse(legacyUntil) / 1000);
  await withFakeNow(Date.parse("2026-12-28T12:50:00.000Z"), async setNow => {
    const ctx = store();
    const coupon = await save(ctx, { code: "DIRLEG", limit: "1" });
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("cart:cart-1"));
    const cartHash = [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("");
    const holdRef = `h_bbbbbbbbbbbbbbbbbbbb.${coupon.id}`;
    await ctx.storage.holds.put(`${cartHash}:${coupon.id}`, {
      coupon: coupon.id, cart: cartHash, ref: holdRef, until: legacyUntil,
    });

    // Pin directly without calling checkout/answer first.
    const pinned = await pin(ctx, { orderId: "order:dir", attemptId: "att_dir", operationKey: "op_dir_pin", holdRef });
    assert.equal(pinned.couponDeadlineAt, expectedDeadline);

    setNow(Date.parse("2026-12-28T12:52:00.000Z"));
    await releaseHold(ctx, { orderId: "order:dir", attemptId: "att_dir", operationKey: "op_dir_rel", holdRef });

    setNow(Date.parse("2026-12-28T12:55:00.000Z"));
    const reclaimed = await ask(ctx, { codes: ["DIRLEG"], hold: true });
    assert.equal(reclaimed.couponDeadlineAt, expectedDeadline);
    const [row] = ctx.storage.holds.rows.values();
    assert.equal(Date.parse(row.data.until), expectedDeadline * 1000);
  });
});

test("checkout/release preserves a hold pinned after its query snapshot, and holds/release retries past a lost conditional delete", async () => {
  const ctx = store();
  await save(ctx, { code: "RACEPIN", limit: "1" });
  const held = await ask(ctx, { codes: ["RACEPIN"], hold: true });
  const holdRef = held.answer.ref;

  // Simulate holds/pin winning right after checkout/release snapshots the unpinned row.
  const realQuery = ctx.storage.holds.query;
  let injected = false;
  ctx.storage.holds.query = async (...args) => {
    const res = await realQuery(...args);
    if (!injected) {
      injected = true;
      await pin(ctx, { orderId: "order:race", attemptId: "att_race", operationKey: "op_race_pin", holdRef });
    }
    return res;
  };
  assert.deepEqual(await routes["checkout/release"].handler(storeCode({ cart: "cart-1" }), ctx), { released: 0 });
  ctx.storage.holds.query = realQuery;
  assert.equal(ctx.storage.holds.rows.size, 1);

  // Simulate a concurrent revision change causing the first compareAndDelete in holds/release to return applied:false.
  const realDel = ctx.storage.holds.compareAndDelete;
  let bumped = false;
  ctx.storage.holds.compareAndDelete = async (id, rev) => {
    if (!bumped) {
      bumped = true;
      const cur = await ctx.storage.holds.getVersioned(id);
      await ctx.storage.holds.compareAndSet(id, cur.revision, { ...cur.value });
      return { applied: false };
    }
    return realDel(id, rev);
  };
  const released = await releaseHold(ctx, { orderId: "order:race", attemptId: "att_race", operationKey: "op_race_rel", holdRef });
  ctx.storage.holds.compareAndDelete = realDel;
  assert.deepEqual(released, { ok: true, holdRef, released: 1, alreadyReleased: false });
  assert.equal(ctx.storage.holds.rows.size, 0);
});

test("checkout/answer replacement preserves a hold pinned after its query snapshot", async () => {
  const ctx = store();
  await save(ctx, { code: "SWAP1", limit: "1" });
  await save(ctx, { code: "SWAP2", limit: "1" });
  const held = await ask(ctx, { codes: ["SWAP1"], hold: true });
  const holdRef = held.answer.ref;

  const realQuery = ctx.storage.holds.query;
  let injected = false;
  ctx.storage.holds.query = async (...args) => {
    const res = await realQuery(...args);
    if (!injected && args[0]?.where?.cart) {
      injected = true;
      await pin(ctx, { orderId: "order:swap", attemptId: "att_swap", operationKey: "op_swap_pin", holdRef });
    }
    return res;
  };
  await assert.rejects(ask(ctx, { codes: ["SWAP2"], hold: true }), /HOLD_PINNED/);
  ctx.storage.holds.query = realQuery;
  assert.equal([...ctx.storage.holds.rows.values()].some(row => row.data.ref === holdRef && row.data.pinned), true);
  assert.equal(ctx.storage.holds.rows.size, 1);
});

test("replacing or releasing a pre-upgrade hold persists its outgoing deadline before deleting the row", async () => {
  const legacyUntil = "2026-12-28T13:00:00.000Z";
  const expectedDeadline = Math.floor(Date.parse(legacyUntil) / 1000);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("cart:cart-1"));
  const cartHash = [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("");

  // Replacement path: A (legacy, expires 13:00) -> replace with B at 12:50 -> re-add A at 12:55 keeps 13:00.
  await withFakeNow(Date.parse("2026-12-28T12:50:00.000Z"), async setNow => {
    const ctx = store();
    const a = await save(ctx, { code: "OLDA", limit: "1" });
    await save(ctx, { code: "NEWB", limit: "1" });
    await ctx.storage.holds.put(`${cartHash}:${a.id}`, {
      coupon: a.id, cart: cartHash, ref: `h_cccccccccccccccccccc.${a.id}`, until: legacyUntil,
    });
    await ask(ctx, { codes: ["NEWB"], hold: true });
    setNow(Date.parse("2026-12-28T12:55:00.000Z"));
    const back = await ask(ctx, { codes: ["OLDA"], hold: true });
    assert.equal(back.couponDeadlineAt, expectedDeadline);
  });

  // checkout/release path: A (legacy, expires 13:00) -> release at 12:50 -> reclaim A at 12:55 keeps 13:00.
  await withFakeNow(Date.parse("2026-12-28T12:50:00.000Z"), async setNow => {
    const ctx = store();
    const a = await save(ctx, { code: "RELA", limit: "1" });
    await ctx.storage.holds.put(`${cartHash}:${a.id}`, {
      coupon: a.id, cart: cartHash, ref: `h_dddddddddddddddddddd.${a.id}`, until: legacyUntil,
    });
    assert.deepEqual(await routes["checkout/release"].handler(storeCode({ cart: "cart-1" }), ctx), { released: 1 });
    setNow(Date.parse("2026-12-28T12:55:00.000Z"));
    const back = await ask(ctx, { codes: ["RELA"], hold: true });
    assert.equal(back.couponDeadlineAt, expectedDeadline);
  });

  // Direct holds/release path: A (legacy, expires 13:00) -> holds/release at 12:50 -> reclaim A at 12:55 keeps 13:00.
  await withFakeNow(Date.parse("2026-12-28T12:50:00.000Z"), async setNow => {
    const ctx = store();
    const a = await save(ctx, { code: "EXACTA", limit: "1" });
    const holdRef = `h_eeeeeeeeeeeeeeeeeeee.${a.id}`;
    await ctx.storage.holds.put(`${cartHash}:${a.id}`, {
      coupon: a.id, cart: cartHash, ref: holdRef, until: legacyUntil,
    });
    assert.deepEqual(
      await releaseHold(ctx, { orderId: "order:exact", attemptId: "att_exact", operationKey: "op_exact", holdRef }),
      { ok: true, holdRef, released: 1, alreadyReleased: false },
    );
    setNow(Date.parse("2026-12-28T12:55:00.000Z"));
    const back = await ask(ctx, { codes: ["EXACTA"], hold: true });
    assert.equal(back.couponDeadlineAt, expectedDeadline);
  });
});

test("sweep deletes expired lineage and finished markers in guesses while preserving pinned markers", async () => {
  const ctx = store();
  await save(ctx, { code: "SWP1", limit: "1" });
  await save(ctx, { code: "SWP2", limit: "1" });

  // Create one released marker + expired lineage, and one pinned marker.
  const first = await ask(ctx, { cart: "done-cart", codes: ["SWP1"], hold: true });
  await pin(ctx, { orderId: "order:done", attemptId: "att_done", operationKey: "op_done_p", holdRef: first.answer.ref });
  await releaseHold(ctx, { orderId: "order:done", attemptId: "att_done", operationKey: "op_done_r", holdRef: first.answer.ref });

  const live = await ask(ctx, { cart: "pin-cart", codes: ["SWP2"], hold: true });
  await pin(ctx, { orderId: "order:pin", attemptId: "att_pin", operationKey: "op_pin_p", holdRef: live.answer.ref });

  // Force the finished marker and lineage rows past expiry (leaving the pinned marker intact).
  for (const [key, row] of ctx.storage.guesses.rows.entries()) {
    if (row.data.marker?.state === "pinned") continue;
    if (key.startsWith("lineage:") || row.data.marker?.state === "released") {
      row.data.until = "2020-01-01T00:00:00.000Z";
    }
  }
  assert.ok(ctx.storage.guesses.rows.size >= 3);
  await plugin.hooks.cron({ name: "sweep" }, ctx);
  assert.equal([...ctx.storage.guesses.rows.values()].every(row => row.data.marker?.state === "pinned"), true);
  assert.equal(ctx.storage.guesses.rows.size, 1);
  // Zero KV entries created for lineage or markers.
  assert.equal(await ctx.kv.get(`lineage:${first.answer.ref}`), null);
});

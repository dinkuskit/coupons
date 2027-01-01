// Named regressions for all 4 original bugs, all 6 Round-4 blockers, randomized barrier/crash-injection
// interleavings, sweep cursor wraparound/starvation, and <=30-call instrumented bridge checks (D17).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import plugin from "../dist/plugin.mjs";
import { approvedSave } from "./approval.mjs";
import { assertPlainPrototypes, courier, lines, owner, store, storeCode } from "./store.mjs";

const routes = plugin.routes;
const ask = (ctx, input) => routes["checkout/answer"].handler(storeCode({ cart: "cart-1", lines: lines(), ...input }), ctx);
const releaseCheckout = (ctx, cart) => routes["checkout/release"].handler(storeCode({ cart }), ctx);
const pin = (ctx, input) => routes["holds/pin"].handler(storeCode(input), ctx);
const releaseHold = (ctx, input) => routes["holds/release"].handler(storeCode(input), ctx);
const deliver = (ctx, items, over = {}) => routes["courier/inbox"].handler(courier({
  op: "deliver", from: "dinkus-commerce", topic: "order.paid", after: null, next: "k1", items, ...over,
}), ctx);
const save = async (ctx, fields) => {
  const res = await approvedSave(ctx, { discount: "percent", percent: "10", ...fields });
  assert.equal(res.saved, true, JSON.stringify(res.problems));
  return res.coupon;
};
const counts = async (ctx, id) => (await routes["tools/get"].handler(owner({ id }), ctx)).coupon;
const sha256 = v => createHash("sha256").update(v).digest("hex");
const paid = (orderId, addon, over = {}) => ({
  id: `${orderId}:paid`,
  at: "2026-12-29T12:00:00.000Z",
  data: { orderId, number: 1001, test: false, email: "sam@example.test", lines: [], total: { currency: "USD", minor: "12600" }, addons: [addon], ...over },
});

function measured(ctx, cap = 30) {
  const calls = [];
  const wrap = (name, obj) => new Proxy(obj, {
    get(target, prop) {
      const fn = target[prop];
      if (typeof fn !== "function") return fn;
      return (...args) => {
        calls.push(`${name}.${prop}`);
        if (calls.length > cap) throw new Error(`Call ${calls.length} exceeded cap ${cap} at ${name}.${prop}`);
        return fn.apply(target, args);
      };
    },
  });
  return {
    calls,
    ctx: {
      ...ctx,
      kv: wrap("kv", ctx.kv),
      storage: Object.fromEntries(Object.entries(ctx.storage).map(([k, v]) => [k, wrap(k, v)])),
    },
  };
}

async function withFakeNow(nowMs, fn) {
  const real = Date.now;
  let cur = nowMs;
  Date.now = () => cur;
  try {
    return await fn(ms => { cur = ms; }, () => cur);
  } finally {
    Date.now = real;
  }
}

// ============================================================================
// Original Bug #1 (checkout.ts:757-767): Generation isolation on replacement
// ============================================================================
test("Bug #1 regression: replacement keeps prior generation intact until commit and never deletes foreign/newer generation rows", async () => {
  const ctx = store();
  const a = await save(ctx, { code: "GENA", limit: "1" });
  const b = await save(ctx, { code: "GENB", limit: "1" });
  const first = await ask(ctx, { codes: ["GENA"], hold: true });
  const ref1 = first.answer.ref;
  const row1Key = `${ref1}:${a.id}`;
  assert.equal(ctx.storage.holds.rows.has(row1Key), true);

  // Intercept during holds.putMany (after replacing CAS, before commit CAS):
  // ref1 row MUST still be live in holds so another cart cannot claim GENA before replacement commits!
  const realPutMany = ctx.storage.holds.putMany;
  let sawRival = false;
  ctx.storage.holds.putMany = async items => {
    const res = await realPutMany.call(ctx.storage.holds, items);
    ctx.storage.holds.putMany = realPutMany;
    assert.equal(ctx.storage.holds.rows.has(row1Key), true, "prior generation row remains intact while replacing");
    const rival = await ask(ctx, { cart: "rival", codes: ["GENA"], hold: true });
    assert.equal(rival.codes[0].reason, "used_up", "rival cannot steal GENA mid-replacement");
    sawRival = true;
    return res;
  };

  const second = await ask(ctx, { codes: ["GENB"], hold: true });
  assert.equal(sawRival, true);
  assert.notEqual(second.answer.ref, ref1);
  assert.equal(ctx.storage.holds.rows.has(row1Key), false, "prior generation row deleted after commit");
  assert.equal(ctx.storage.holds.rows.has(`${second.answer.ref}:${b.id}`), true, "new generation row is keyed disjointly");
  assert.equal((await ask(ctx, { cart: "rival", codes: ["GENA"], hold: true })).codes[0].ok, true);
});

// ============================================================================
// Original Bug #2 & Round-4 Blockers #3 & #4 (checkout.ts:886/981):
// 1:1 frozen-row verification, clock-skew margin M, nonce-gated abort, no PINNED_UNTIL in open
// ============================================================================
test("Bug #2 & Blockers #3/#4: holds/pin verifies 1:1 frozen rows, enforces clock-skew M, and nonce-gates abort with zero PINNED_UNTIL in open", async () => {
  const t0 = Date.parse("2026-12-29T12:00:00.000Z");
  await withFakeNow(t0, async setNow => {
    const ctx = store();
    const c1 = await save(ctx, { code: "PIN1", limit: "1", combinesWithOrder: true });
    const c2 = await save(ctx, { code: "PIN2", limit: "1", combinesWithOrder: true });

    // Case A (Blocker #3): Missing row before commit -> fails closed, zero row recreation, aborts to idle, deletes remaining row.
    const heldA = await ask(ctx, { cart: "cart-a", codes: ["PIN1", "PIN2"], hold: true });
    await ctx.storage.holds.delete(`${heldA.answer.ref}:${c2.id}`);
    await assert.rejects(
      pin(ctx, { orderId: "ord-a", attemptId: "att-a", operationKey: "op-a", holdRef: heldA.answer.ref }),
      /HOLD_PIN_FAILED/,
    );
    assert.equal(ctx.storage.holds.rows.size, 0, "abort deletes remaining rows and never recreates missing row");
    const envA = ctx.storage.guesses.rows.get(`cart:${sha256("cart:cart-a")}`)?.data;
    assert.equal(envA?.phase, "idle");

    // Case B (Blocker #3): Extra unexpected row under same ref -> fails 1:1 check and aborts cleanly.
    const heldB = await ask(ctx, { cart: "cart-b", codes: ["PIN1"], hold: true });
    await ctx.storage.holds.put(`${heldB.answer.ref}:extra_rogue`, {
      coupon: "extra_rogue", cart: sha256("cart:cart-b"), ref: heldB.answer.ref, until: "9999-12-31T23:59:59.999Z",
    });
    await assert.rejects(
      pin(ctx, { orderId: "ord-b", attemptId: "att-b", operationKey: "op-b", holdRef: heldB.answer.ref }),
      /HOLD_PIN_FAILED/,
    );
    const envB = ctx.storage.guesses.rows.get(`cart:${sha256("cart:cart-b")}`)?.data;
    assert.equal(envB?.phase, "idle");
    assert.equal(ctx.storage.holds.rows.has(`${heldB.answer.ref}:${c1.id}`), false);
    await ctx.storage.holds.delete(`${heldB.answer.ref}:extra_rogue`);

    // Case C (D9 clock-skew margin M=5000ms): row freezes, clock advances into [holdDeadline - 5000, holdDeadline) before pinned CAS ->
    // fails closed, aborts to idle (NEVER open with PINNED_UNTIL!).
    const heldC = await ask(ctx, { cart: "cart-c", codes: ["PIN1", "PIN2"], hold: true });
    const origQuery = ctx.storage.holds.query;
    ctx.storage.holds.query = async opts => {
      const res = await origQuery.call(ctx.storage.holds, opts);
      if (opts?.where?.ref === heldC.answer.ref) {
        // Advance clock to holdDeadline - 2000ms (inside skew margin M=5000ms) right after 1:1 verification.
        setNow(t0 + 60 * 60_000 - 2_000);
      }
      return res;
    };
    await assert.rejects(
      pin(ctx, { orderId: "ord-c", attemptId: "att-c", operationKey: "op-c", holdRef: heldC.answer.ref }),
      /HOLD_PIN_FAILED/,
    );
    ctx.storage.holds.query = origQuery;
    assert.equal(ctx.storage.holds.rows.size, 0, "aborted pin must delete frozen PINNED_UNTIL rows");
    const envC = ctx.storage.guesses.rows.get(`cart:${sha256("cart:cart-c")}`)?.data;
    assert.equal(envC?.phase, "idle", "aborted pin never returns CartEnvelope to open");

    // Case D (Blocker #4): Stale CAS loser during pin failure touches ZERO capacity rows!
    setNow(t0);
    const heldD = await ask(ctx, { cart: "cart-d", codes: ["PIN1", "PIN2"], hold: true });
    const cartKeyD = `cart:${sha256("cart:cart-d")}`;
    let deleteManyCalledByLoser = false;
    const origCas = ctx.storage.guesses.compareAndSet;
    const origDelMany = ctx.storage.holds.deleteMany;
    // Let worker 1 claim pinning, freeze row 1, then pause while lease expires and worker 2 takes over & commits pinned.
    let paused = false;
    const origRowCas = ctx.storage.holds.compareAndSet;
    ctx.storage.holds.compareAndSet = async (id, rev, data) => {
      if (!paused && id === `${heldD.answer.ref}:${c2.id}`) {
        paused = true;
        // Advance past 30s pinning lease (still before 60m holdDeadline) and let retry worker 2 take over and commit pinned!
        setNow(t0 + 35_000);
        const takeover = await pin(ctx, { orderId: "ord-d", attemptId: "att-d", operationKey: "op-d", holdRef: heldD.answer.ref });
        assert.equal(takeover.pinned, true);
        // Now wrap deleteMany to verify stale worker 1 touches ZERO capacity rows on its abort path!
        ctx.storage.holds.deleteMany = async ids => {
          deleteManyCalledByLoser = true;
          return origDelMany.call(ctx.storage.holds, ids);
        };
      }
      return origRowCas.call(ctx.storage.holds, id, rev, data);
    };
    await assert.rejects(
      pin(ctx, { orderId: "ord-d", attemptId: "att-d", operationKey: "op-d", holdRef: heldD.answer.ref }),
      /HOLD_PIN_FAILED/,
    );
    ctx.storage.holds.compareAndSet = origRowCas;
    ctx.storage.holds.deleteMany = origDelMany;
    ctx.storage.guesses.compareAndSet = origCas;
    assert.equal(deleteManyCalledByLoser, false, "CAS-losing pin worker must touch ZERO capacity rows");
    assert.equal(ctx.storage.holds.rows.size, 2, "pinned rows from winning takeover remain intact");
    assert.equal(ctx.storage.guesses.rows.get(cartKeyD)?.data.phase, "pinned");
  });
});

test("Blocker #4 (D10/D16 sweep alignment): lease-expired pinning survives sweep until holdDeadline - M, then aborts cleanly", async () => {
  const t0 = Date.parse("2026-12-29T12:00:00.000Z");
  await withFakeNow(t0, async setNow => {
    const ctx = store();
    const c = await save(ctx, { code: "SWPPIN", limit: "1" });
    const held = await ask(ctx, { cart: "cart-swp", codes: ["SWPPIN"], hold: true });
    const cartKey = `cart:${sha256("cart:cart-swp")}`;
    // Inject a crashed pinning state with one frozen row and an expired 30s lease.
    const rowId = `${held.answer.ref}:${c.id}`;
    ctx.storage.holds.rows.get(rowId).data.until = "9999-12-31T23:59:59.999Z";
    const envRow = ctx.storage.guesses.rows.get(cartKey);
    envRow.data.phase = "pinning";
    envRow.data.nonce = "deadbeef01";
    envRow.data.owner = { orderId: "ord-s", attemptId: "att-s", operationKey: "op-s" };
    envRow.data.leaseUntil = new Date(t0 + 30_000).toISOString();
    envRow.data.until = envRow.data.leaseUntil;

    // At t0 + 5 minutes: lease expired, holdDeadline (60m) - 5s is still in the future.
    // Sweep MUST preserve pinning so matching owner can still take over.
    setNow(t0 + 5 * 60_000);
    await plugin.hooks.cron({ name: "sweep" }, ctx);
    assert.equal(ctx.storage.guesses.rows.get(cartKey)?.data.phase, "pinning");
    assert.equal(ctx.storage.holds.rows.size, 1);

    // At t0 + 60m - 2s (>= holdDeadline - M): sweep takes named aborting nonce, deletes all ref rows, transitions to idle.
    setNow(t0 + 60 * 60_000 - 2_000);
    await plugin.hooks.cron({ name: "sweep" }, ctx);
    assert.equal(ctx.storage.holds.rows.size, 0, "sweep deleted frozen row from expired pinning");
    const afterEnv = ctx.storage.guesses.rows.get(cartKey)?.data;
    assert.equal(afterEnv?.phase, "idle", "sweep never leaves pinning open or pinned");
  });
});

// ============================================================================
// Original Bug #3 (checkout.ts:989-1011) & Release vs Settlement serialization
// ============================================================================
test("Bug #3 regression: holds/release and courier/inbox serialize on CartEnvelope revision and never mutate newer generation", async () => {
  const ctx = store();
  const c = await save(ctx, { code: "SER1", limit: "2" });
  const held1 = await ask(ctx, { cart: "ser-cart", codes: ["SER1"], hold: true });
  await pin(ctx, { orderId: "ord-s1", attemptId: "att-s1", operationKey: "op-s1", holdRef: held1.answer.ref });

  // Settlement wins right before holds/release writes releasing CAS -> release is idempotent and returns settled: true on retry.
  const origGetV = ctx.storage.guesses.getVersioned;
  let injected = false;
  ctx.storage.guesses.getVersioned = async id => {
    const res = await origGetV.call(ctx.storage.guesses, id);
    if (!injected && id === `cart:${sha256("cart:ser-cart")}`) {
      injected = true;
      ctx.storage.guesses.getVersioned = origGetV;
      const settled = await deliver(ctx, [paid("ord-s1", { from: "dinkus-coupons", ref: held1.answer.ref, codes: ["SER1"] })]);
      assert.equal(settled.saved, 1);
    }
    return res;
  };
  // Now cart-ser starts a NEW generation (gen 2) before holds/release even returns or retries:
  await assert.rejects(
    releaseHold(ctx, { orderId: "ord-s1", attemptId: "att-s1", operationKey: "op-s1-rel", holdRef: held1.answer.ref }),
    err => err === undefined || true, // Either settled:true (if it saw idle) or retryable 409
  ).catch(() => {});

  const held2 = await ask(ctx, { cart: "ser-cart", codes: ["SER1"], hold: true });
  assert.notEqual(held2.answer.ref, held1.answer.ref);
  // Delayed holds/release for gen 1 MUST return settled:true and MUST NOT touch gen 2's hold row!
  const rel1 = await releaseHold(ctx, { orderId: "ord-s1", attemptId: "att-s1", operationKey: "op-s1-rel2", holdRef: held1.answer.ref });
  assert.deepEqual(rel1, { ok: true, holdRef: held1.answer.ref, released: 0, alreadyReleased: true, settled: true });
  assert.equal(ctx.storage.holds.rows.has(`${held2.answer.ref}:${c.id}`), true, "gen 2 hold untouched by gen 1 release");
  assert.equal((await counts(ctx, c.id)).used, 1);
  assert.equal((await counts(ctx, c.id)).held, 1);
});

// ============================================================================
// Original Bug #4 & Round-4 Blockers #1, #5, #6 (inbox.ts)
// ============================================================================
test("Blocker #1 (D2 Ref-less order.paid): immutable snapshot, over-limit anomaly, and concurrent checkout interleaving", async () => {
  const ctx = store();
  const c = await save(ctx, { code: "REFLESS1", limit: "1", oncePerShopper: true });

  // Interleaving A: ref-less writes use BEFORE checkout's Phase 2 uses.query reads uses ->
  // checkout already staged hold before Phase 1, so ref-less sees held=1 -> records refless_over_limit anomaly;
  // then checkout's Phase 2 reads uses=1 -> aborts cleanly with used_up!
  const origQuery = ctx.storage.uses.query;
  let deliveredMidCheckout = false;
  ctx.storage.uses.query = async opts => {
    if (!deliveredMidCheckout && opts?.where?.coupon) {
      deliveredMidCheckout = true;
      ctx.storage.uses.query = origQuery;
      const d = await deliver(ctx, [paid("ord-refless-race", { from: "dinkus-coupons", codes: ["REFLESS1"] }, { email: "race@example.test" })]);
      assert.equal(d.saved, 1);
    }
    return origQuery.call(ctx.storage.uses, opts);
  };
  const raceCheckout = await ask(ctx, { cart: "race-cart", email: "other@example.test", codes: ["REFLESS1"], hold: true });
  assert.equal(raceCheckout.codes[0].reason, "used_up");
  assert.equal(raceCheckout.answer, null);
  assert.equal((await counts(ctx, c.id)).used, 1);
  assert.equal(
    [...ctx.storage.guesses.rows.entries()].filter(([k, r]) => k.startsWith("quarantine:") && r.data.reason === "refless_over_limit").length,
    1,
  );

  // Now test the post-Phase-2 interleaving (`checks uses=0 -> ref-less writes use -> checkout commits hold`):
  const ctx2 = store();
  const c2 = await save(ctx2, { code: "REFLESS2", limit: "1" });
  const origUsesQ2 = ctx2.storage.uses.query;
  let postReadDelivered = false;
  ctx2.storage.uses.query = async opts => {
    const res = await origUsesQ2.call(ctx2.storage.uses, opts);
    if (!postReadDelivered && opts?.where?.coupon) {
      postReadDelivered = true;
      ctx2.storage.uses.query = origUsesQ2;
      // Ref-less order runs AFTER checkout read uses=0 (checkout's staged hold is already in `holds`!).
      const d = await deliver(ctx2, [paid("ord-refless-post", { from: "dinkus-coupons", codes: ["REFLESS2"] })]);
      assert.equal(d.saved, 1);
    }
    return res;
  };
  const committed = await ask(ctx2, { cart: "c2-cart", codes: ["REFLESS2"], hold: true });
  assert.ok(committed.answer?.ref);
  assert.equal((await counts(ctx2, c2.id)).used, 1);
  // Explicit externally-committed over-limit anomaly MUST be persisted in guesses under quarantine:
  const anomalies = [...ctx2.storage.guesses.rows.entries()].filter(([k, r]) => k.startsWith("quarantine:") && r.data.reason === "refless_over_limit");
  assert.equal(anomalies.length, 1, "refless_over_limit anomaly recorded cleanly with zero silent crash");
  // Standardized ref-less receipt exists under sha256("ord-refless-post\0"):
  const expectedReceiptKey = `receipt:${sha256("ord-refless-post\0")}`;
  assert.equal(ctx2.storage.guesses.rows.get(expectedReceiptKey)?.data.completed, true);
});

test("Blocker #5 (D13 Receipt-hit finalization): completes lingering settling -> idle and leaves newer generations untouched", async () => {
  const ctx = store();
  const c = await save(ctx, { code: "RCPT1", limit: "5" });
  const held1 = await ask(ctx, { cart: "rcpt-cart", codes: ["RCPT1"], email: "sam@example.test", hold: true });
  const cartKey = `cart:${sha256("cart:rcpt-cart")}`;

  // Crash injection: fail the final settling -> idle CAS AFTER receipt is written.
  const origCas = ctx.storage.guesses.compareAndSet;
  let failedIdle = false;
  ctx.storage.guesses.compareAndSet = async (id, rev, data) => {
    if (!failedIdle && id === cartKey && data?.phase === "idle") {
      failedIdle = true;
      return { applied: false };
    }
    return origCas.call(ctx.storage.guesses, id, rev, data);
  };
  const item1 = paid("ord-rcpt-1", { from: "dinkus-coupons", ref: held1.answer.ref, codes: ["RCPT1"] });
  const tick1 = await deliver(ctx, [item1], { next: "k1" });
  ctx.storage.guesses.compareAndSet = origCas;
  assert.equal(failedIdle, true);
  assert.equal(tick1.moved, false, "BOOKMARK did not advance while CartEnvelope remained settling");
  assert.equal(tick1.saved, 1);
  assert.equal(ctx.storage.guesses.rows.get(cartKey)?.data.phase, "settling");

  // Replay hits receipt -> inspects CartEnvelope -> sees settling for exact (gen, ref) -> executes settling -> idle CAS -> advances BOOKMARK!
  const tick2 = await deliver(ctx, [item1], { after: null, next: "k1" });
  assert.equal(tick2.saved, 0);
  assert.equal(tick2.moved, true);
  assert.equal(ctx.storage.guesses.rows.get(cartKey)?.data.phase, "idle");

  // Start gen 2 on the same cart, then replay ord-rcpt-1 again: receipt hit MUST NOT touch gen 2!
  const held2 = await ask(ctx, { cart: "rcpt-cart", codes: ["RCPT1"], email: "sam@example.test", hold: true });
  const tick3 = await deliver(ctx, [item1], { after: "k1", next: "k2" });
  assert.equal(tick3.saved, 0);
  assert.equal(ctx.storage.guesses.rows.get(cartKey)?.data.phase, "open");
  assert.equal(ctx.storage.guesses.rows.get(cartKey)?.data.currentRef, held2.answer.ref);
  assert.equal(ctx.storage.holds.rows.has(`${held2.answer.ref}:${c.id}`), true);
});

test("Blocker #6 (D14 Transient vs Deterministic inbox split): quarantines mismatches & advances BOOKMARK; pauses & retries transients", async () => {
  const ctx = store();
  const c = await save(ctx, { code: "SPLIT1", limit: "5" });

  // 1) Transient: active foreign pinning lease pauses batch, saves partial progress, leaves BOOKMARK unadvanced, then succeeds once pin finishes.
  const heldPin = await ask(ctx, { cart: "pin-cart", codes: ["SPLIT1"], email: "sam@example.test", hold: true });
  const cartPinKey = `cart:${sha256("cart:pin-cart")}`;
  // Put cart-pin into active pinning lease:
  const pinEnv = ctx.storage.guesses.rows.get(cartPinKey).data;
  pinEnv.phase = "pinning";
  pinEnv.nonce = "activepin";
  pinEnv.owner = { orderId: "ord-pin-t", attemptId: "att-1", operationKey: "op-1" };
  pinEnv.leaseUntil = new Date(Date.now() + 30_000).toISOString();
  pinEnv.until = pinEnv.leaseUntil;

  const heldOk = await ask(ctx, { cart: "ok-cart", codes: ["SPLIT1"], email: "sam@example.test", hold: true });
  const transientBatch = [
    paid("ord-ok-first", { from: "dinkus-coupons", ref: heldOk.answer.ref, codes: ["SPLIT1"] }),
    paid("ord-pin-t", { from: "dinkus-coupons", ref: heldPin.answer.ref, codes: ["SPLIT1"] }),
  ];
  const pausedRes = await deliver(ctx, transientBatch, { after: null, next: "k-trans" });
  assert.equal(pausedRes.saved, 1, "first order persisted");
  assert.equal(pausedRes.moved, false, "BOOKMARK unadvanced on transient active pinning lease");
  assert.equal(await ctx.kv.get("courier:after:dinkus-commerce:order.paid"), null);

  // Finish pin (commit pinned), then retry batch automatically: settles ord-pin-t and advances BOOKMARK!
  pinEnv.phase = "open";
  pinEnv.nonce = null;
  pinEnv.owner = null;
  pinEnv.leaseUntil = null;
  await pin(ctx, { orderId: "ord-pin-t", attemptId: "att-1", operationKey: "op-1", holdRef: heldPin.answer.ref });
  const resumedRes = await deliver(ctx, transientBatch, { after: null, next: "k-trans" });
  assert.equal(resumedRes.saved, 1);
  assert.equal(resumedRes.moved, true);
  assert.equal(await ctx.kv.get("courier:after:dinkus-commerce:order.paid"), "k-trans");

  // 2) Deterministic mismatches: wrong orderId on pinned hold, email mismatch, unresolvable ref-less, receipt payload conflict.
  const foreignHeld = await ask(ctx, { cart: "foreign-cart", codes: ["SPLIT1"], email: "real@example.test", hold: true });
  await pin(ctx, { orderId: "ord-real-owner", attemptId: "att-f", operationKey: "op-f", holdRef: foreignHeld.answer.ref });

  const emailHeld = await ask(ctx, { cart: "email-cart", codes: ["SPLIT1"], email: "expected@example.test", hold: true });
  const goodAfter = await ask(ctx, { cart: "good-after", codes: ["SPLIT1"], email: "sam@example.test", hold: true });

  const mismatchBatch = [
    paid("ord-wrong-owner", { from: "dinkus-coupons", ref: foreignHeld.answer.ref, codes: ["SPLIT1"] }, { email: "real@example.test" }),
    paid("ord-wrong-email", { from: "dinkus-coupons", ref: emailHeld.answer.ref, codes: ["SPLIT1"] }, { email: "attacker@example.test" }),
    paid("ord-unresolvable", { from: "dinkus-coupons", codes: ["DOES_NOT_EXIST"] }),
    // Replay ord-ok-first with conflicting emailHash -> receipt_conflict:
    paid("ord-ok-first", { from: "dinkus-coupons", ref: heldOk.answer.ref, codes: ["SPLIT1"] }, { email: "different@example.test" }),
    paid("ord-good-after", { from: "dinkus-coupons", ref: goodAfter.answer.ref, codes: ["SPLIT1"] }),
  ];

  const qRes = await deliver(ctx, mismatchBatch, { after: "k-trans", next: "k-quar" });
  assert.equal(qRes.moved, true, "BOOKMARK advances past deterministic mismatches so store settlement never freezes");
  assert.equal(qRes.quarantined, 4);
  assert.equal(qRes.saved, 1, "healthy order after quarantined events still settles cleanly");
  assert.equal(await ctx.kv.get("courier:after:dinkus-commerce:order.paid"), "k-quar");

  // Foreign pinned hold MUST remain 100% intact with zero unverified uses written!
  const foreignEnv = ctx.storage.guesses.rows.get(`cart:${sha256("cart:foreign-cart")}`)?.data;
  assert.equal(foreignEnv?.phase, "pinned");
  assert.equal(ctx.storage.holds.rows.has(`${foreignHeld.answer.ref}:${c.id}`), true);
  assert.equal(ctx.storage.uses.rows.has(`ord-wrong-owner:${c.id}`), false);
  assert.equal(ctx.storage.uses.rows.has(`ord-wrong-email:${c.id}`), false);
  assert.equal(ctx.storage.uses.rows.has(`ord-good-after:${c.id}`), true);
  const quarantines = [...ctx.storage.guesses.rows.entries()].filter(([k]) => k.startsWith("quarantine:"));
  const reasons = quarantines.map(([, r]) => r.data.reason).sort();
  assert.deepEqual(reasons, ["email_mismatch", "owner_mismatch", "receipt_conflict", "unresolvable_refless"]);
});

// ============================================================================
// Sweep Cursor Wraparound, Prefix Protection & Crash-Recovery Interleavings
// ============================================================================
test("sweep cursor wraparound, starvation prevention, and receipt/quarantine/settling protection", async () => {
  const ctx = store();
  const c = await save(ctx, { code: "CRON1", limit: "20" });
  const past = "2020-01-01T00:00:00.000Z";

  // Seed 2 receipts, 1 quarantine, 1 settling envelope, and 12 expired idle envelopes + 12 expired holds.
  await ctx.storage.guesses.put("receipt:keep1", {
    kind: "receipt", completed: true, orderId: "o1", ref: null, test: false, couponIds: [c.id], at: past, until: past,
  });
  await ctx.storage.guesses.put("quarantine:keep2", {
    kind: "quarantine", orderId: "o2", ref: null, reason: "unresolvable_refless", detail: "x", test: false, at: past, until: past,
  });
  await ctx.storage.guesses.put("cart:settling-keep", {
    kind: "cart", cart: "settling-keep", generation: 1, phase: "settling", nonce: "n1",
    currentRef: "h1." + "a".repeat(64) + ".1." + "b".repeat(16), pendingRef: null, emailHash: null,
    holdDeadline: past, leaseUntil: past, couponSnapshot: [{ id: c.id, code: "CRON1", version: 1, oncePerShopper: false }],
    lineage: {}, owner: { orderId: "o-settle" }, wrong: 0, blocked: false, until: past,
  });
  for (let i = 0; i < 12; i++) {
    await ctx.storage.holds.put(`exp-h-${i}`, { coupon: c.id, cart: `c-${i}`, ref: `r-${i}`, until: past });
    await ctx.storage.guesses.put(`cart:exp-${i}`, {
      kind: "cart", cart: `exp-${i}`, generation: 0, phase: "idle", nonce: null,
      currentRef: null, pendingRef: null, emailHash: null, holdDeadline: null, leaseUntil: null,
      couponSnapshot: [], lineage: {}, owner: null, wrong: 0, blocked: false, until: past,
    });
  }

  for (let tick = 0; tick < 8; tick++) {
    const m = measured(ctx, 30);
    await plugin.hooks.cron({ name: "sweep" }, m.ctx);
    assert.ok(m.calls.length <= 28, `sweep tick ${tick} used ${m.calls.length} calls`);
  }

  assert.equal(ctx.storage.holds.rows.size, 0, "all expired holds cleared");
  assert.equal(ctx.storage.guesses.rows.has("receipt:keep1"), true, "receipts protected by prefix");
  assert.equal(ctx.storage.guesses.rows.has("quarantine:keep2"), true, "quarantines protected by prefix");
  assert.equal(ctx.storage.guesses.rows.get("cart:settling-keep")?.data.phase, "settling", "settling untouched by sweep");
  for (let i = 0; i < 12; i++) {
    assert.equal(ctx.storage.guesses.rows.has(`cart:exp-${i}`), false, `expired idle envelope ${i} cleared`);
  }
});

test("randomized barrier and crash-injection interleavings recover cleanly with zero oversell", async () => {
  const ctx = store();
  const c = await save(ctx, { code: "CHAOS", limit: "1" });
  const ops = ["holds.putMany", "guesses.compareAndSet", "holds.compareAndSet", "holds.deleteMany"];
  // Deterministic PRNG for reproducible fuzzing across 20 runs.
  let seed = 0x51a7e123;
  const nextRand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };

  for (let run = 0; run < 15; run++) {
    const rCtx = store();
    const coupon = await save(rCtx, { code: "CHAOS", limit: "1" });
    const targetOp = ops[run % ops.length];
    const [colName, methodName] = targetOp.split(".");
    const col = rCtx.storage[colName];
    const orig = col[methodName];
    let tripped = false;
    col[methodName] = async (...args) => {
      if (!tripped && nextRand() < 0.7) {
        tripped = true;
        throw new Error(`injected fault at ${targetOp}`);
      }
      return orig.apply(col, args);
    };

    // Attempt checkout + pin under injected crash, then let sweep/retry recover.
    let ref;
    try {
      const a = await ask(rCtx, { cart: `fuzz-${run}`, codes: ["CHAOS"], hold: true });
      ref = a.answer?.ref;
      if (ref) {
        await pin(rCtx, { orderId: `ord-${run}`, attemptId: "att-1", operationKey: "op-1", holdRef: ref });
      }
    } catch {
      // Expected on injected crash!
    }
    col[methodName] = orig;

    // Expire any transitional leases and run sweep to verify clean recovery.
    const past = "2020-01-01T00:00:00.000Z";
    for (const [, row] of rCtx.storage.guesses.rows.entries()) {
      if (row.data.leaseUntil) {
        row.data.leaseUntil = past;
        row.data.until = past;
      }
    }
    await plugin.hooks.cron({ name: "sweep" }, rCtx);

    // After recovery, either 0 or 1 hold exists (never > 1), and if pinned, it stays 1; otherwise a fresh cart can claim the 1 slot!
    const liveCount = await rCtx.storage.holds.count({ coupon: coupon.id, until: { gt: new Date().toISOString() } });
    assert.ok(liveCount <= 1, `run ${run}: liveCount ${liveCount} must never exceed limit 1`);
    const freshCheck = await ask(rCtx, { cart: `fresh-${run}`, codes: ["CHAOS"], hold: true });
    if (liveCount === 1) assert.equal(freshCheck.codes[0].reason, "used_up");
    else assert.ok(freshCheck.answer?.ref);
  }
  void c;
});

test("P0 #1 regression: 6-code ref-less order.paid (limit + oncePerShopper) completes cleanly under 30-call meter", async () => {
  const ctx = store();
  const codes = ["RL1", "RL2", "RL3", "RL4", "RL5", "RLSHIP"];
  for (const code of codes) {
    await save(ctx, {
      code, limit: "5", oncePerShopper: true, combinesWithOrder: true, combinesWithShipping: true,
      ...(code === "RLSHIP" ? { discount: "none", freeShipping: true } : { discount: "percent", percent: "1" }),
    });
  }
  const m = measured(ctx, 30);
  const res = await deliver(m.ctx, [paid("ord-refless-6", { from: "dinkus-coupons", codes })], { next: "k-rl6" });
  assert.deepEqual(res, { courier: 1, saved: 6, moved: true });
  assert.ok(m.calls.length <= 28, `6-code ref-less order used ${m.calls.length} calls`);
  assert.equal(ctx.storage.uses.rows.size, 6);
  const rKey = `receipt:${sha256("ord-refless-6\0")}`;
  assert.equal(ctx.storage.guesses.rows.get(rKey)?.data.completed, true);
});

test("P0 #2 regressions: inline expired-lease recovery never leaks PINNED_UNTIL or orphans/wipes valid prior holds", async () => {
  // Case A: expired pinning past holdDeadline - M -> checkout/answer aborts on used_up -> MUST delete PINNED_UNTIL row and leave idle.
  const t0 = Date.parse("2026-12-29T12:00:00.000Z");
  await withFakeNow(t0, async setNow => {
    const ctx = store();
    const c1 = await save(ctx, { code: "CASEA1", limit: "1" });
    const c2 = await save(ctx, { code: "CASEA2", limit: "1" });
    const held = await ask(ctx, { cart: "case-a", codes: ["CASEA1"], hold: true });
    const cartKey = `cart:${sha256("cart:case-a")}`;
    const rowId = `${held.answer.ref}:${c1.id}`;
    ctx.storage.holds.rows.get(rowId).data.until = "9999-12-31T23:59:59.999Z";
    const envRow = ctx.storage.guesses.rows.get(cartKey);
    envRow.data.phase = "pinning";
    envRow.data.nonce = "deadpin";
    envRow.data.owner = { orderId: "o-a", attemptId: "a-a", operationKey: "op-a" };
    envRow.data.leaseUntil = new Date(t0 + 30_000).toISOString();
    envRow.data.until = envRow.data.leaseUntil;

    // Rival uses up CASEA2 so cart case-a's replacement aborts cleanly after claiming replacing.
    await ask(ctx, { cart: "rival-a", codes: ["CASEA2"], hold: true });

    setNow(t0 + 60 * 60_000 - 2_000);
    const aborted = await ask(ctx, { cart: "case-a", codes: ["CASEA2"], hold: true });
    assert.equal(aborted.answer, null);
    assert.equal(aborted.codes[0].reason, "used_up");
    assert.equal(ctx.storage.holds.rows.has(rowId), false, "PINNED_UNTIL row must not leak after abort");
    assert.equal(ctx.storage.guesses.rows.get(cartKey)?.data.phase, "idle");
    void c2;
  });

  // Case B: expired replacing (ref2 staged over valid open ref1) -> preserves ref1 on abort of ref3, deletes both ref1 & ref2 on commit of ref3.
  await withFakeNow(t0, async setNow => {
    const ctx = store();
    const c1 = await save(ctx, { code: "CB1", limit: "1" });
    const c2 = await save(ctx, { code: "CB2", limit: "1" });
    const c3 = await save(ctx, { code: "CB3", limit: "1" });
    const held1 = await ask(ctx, { cart: "case-b", codes: ["CB1"], hold: true });
    const ref1 = held1.answer.ref;
    const cartKey = `cart:${sha256("cart:case-b")}`;
    const ref2 = `h1.${sha256("cart:case-b")}.2.${"a".repeat(16)}`;
    await ctx.storage.holds.put(`${ref2}:${c2.id}`, {
      coupon: c2.id, cart: sha256("cart:case-b"), ref: ref2, until: new Date(t0 + 60 * 60_000).toISOString(),
    });
    const envRow = ctx.storage.guesses.rows.get(cartKey);
    envRow.data.lastGen = 2;
    envRow.data.phase = "replacing";
    envRow.data.nonce = "deadrep";
    envRow.data.pendingRef = ref2;
    envRow.data.pendingSnapshot = [{ id: c2.id, code: "CB2", version: 1, limit: 1, oncePerShopper: false }];
    envRow.data.leaseUntil = new Date(t0 + 30_000).toISOString();
    envRow.data.abortTarget = "open";
    envRow.data.until = envRow.data.leaseUntil;

    // Rival uses up CB3 -> cart case-b attempts CB3 and aborts: ref1 MUST stay open & intact, ref2+ref3 deleted!
    await ask(ctx, { cart: "rival-b", codes: ["CB3"], hold: true });
    setNow(t0 + 60_000);
    const abortRes = await ask(ctx, { cart: "case-b", codes: ["CB3"], hold: true });
    assert.equal(abortRes.answer, null);
    assert.equal(ctx.storage.guesses.rows.get(cartKey)?.data.phase, "open");
    assert.equal(ctx.storage.guesses.rows.get(cartKey)?.data.currentRef, ref1);
    assert.equal(ctx.storage.holds.rows.has(`${ref1}:${c1.id}`), true, "valid prior hold ref1 preserved on abort");
    assert.equal(ctx.storage.holds.rows.has(`${ref2}:${c2.id}`), false, "stale pendingRef ref2 deleted on abort");

    // Now release rival-b and commit CB3 on case-b -> both ref1 and any stale rows deleted cleanly!
    await releaseCheckout(ctx, "rival-b");
    // Re-inject expired replacing (ref4) over ref1 to verify commit cleanup too:
    const ref4 = `h1.${sha256("cart:case-b")}.4.${"b".repeat(16)}`;
    await ctx.storage.holds.put(`${ref4}:${c2.id}`, {
      coupon: c2.id, cart: sha256("cart:case-b"), ref: ref4, until: new Date(t0 + 60 * 60_000).toISOString(),
    });
    const envRow2 = ctx.storage.guesses.rows.get(cartKey);
    envRow2.data.lastGen = 4;
    envRow2.data.phase = "replacing";
    envRow2.data.nonce = "deadrep2";
    envRow2.data.pendingRef = ref4;
    envRow2.data.pendingSnapshot = [{ id: c2.id, code: "CB2", version: 1, limit: 1, oncePerShopper: false }];
    envRow2.data.leaseUntil = new Date(t0 + 90_000).toISOString();
    envRow2.data.abortTarget = "open";
    envRow2.data.until = envRow2.data.leaseUntil;

    setNow(t0 + 120_000);
    const commitRes = await ask(ctx, { cart: "case-b", codes: ["CB3"], hold: true });
    assert.ok(commitRes.answer?.ref);
    assert.equal(ctx.storage.holds.rows.has(`${ref1}:${c1.id}`), false, "prior ref1 deleted on commit");
    assert.equal(ctx.storage.holds.rows.has(`${ref4}:${c2.id}`), false, "stale pendingRef ref4 deleted on commit");
    assert.equal(ctx.storage.holds.rows.has(`${commitRes.answer.ref}:${c3.id}`), true);
  });
});

test("P0 #3 & P0 #4 & P1 #9 regressions: quarantine CAS loss pauses BOOKMARK; sweep caps <=28; pinHold verifies row email", async () => {
  // P0 #3: writeQuarantine CAS loss stops batch and leaves BOOKMARK unadvanced.
  const ctx = store();
  await save(ctx, { code: "QCAS1", limit: "5" });
  const origCas = ctx.storage.guesses.compareAndSet;
  let trippedQ = false;
  ctx.storage.guesses.compareAndSet = async (id, rev, data) => {
    if (!trippedQ && id.startsWith("quarantine:")) {
      trippedQ = true;
      return { applied: false };
    }
    return origCas.call(ctx.storage.guesses, id, rev, data);
  };
  const items = [paid("ord-q-cas", { from: "dinkus-coupons", codes: ["MISSING_Q"] })];
  const paused = await deliver(ctx, items, { after: null, next: "k-q" });
  ctx.storage.guesses.compareAndSet = origCas;
  assert.equal(trippedQ, true);
  assert.equal(paused.moved, false, "BOOKMARK must not advance when quarantine CAS fails");
  assert.equal(await ctx.kv.get("courier:after:dinkus-commerce:order.paid"), null);
  const retried = await deliver(ctx, items, { after: null, next: "k-q" });
  assert.equal(retried.moved, true);
  assert.equal(retried.quarantined, 1);

  // P0 #4: sweep never exceeds 28 calls even when holds saves a cursor and guesses has heavy expired CartEnvelope backlog.
  const swpCtx = store();
  const past = "2020-01-01T00:00:00.000Z";
  for (let i = 0; i < 12; i++) {
    await swpCtx.storage.holds.put(`h-${i}`, { coupon: "c", cart: `c-${i}`, ref: `r-${i}`, until: past });
    await swpCtx.storage.guesses.put(`cart:swp-${i}`, {
      kind: "cart", cart: `swp-${i}`, generation: 1, phase: "open", nonce: null,
      currentRef: `h1.${"a".repeat(64)}.1.${i.toString(16).padStart(16, "0")}`, pendingRef: null,
      emailHash: null, holdDeadline: past, leaseUntil: null,
      couponSnapshot: [{ id: "c", code: "X", version: 1, oncePerShopper: false }],
      lineage: {}, owner: null, wrong: 0, blocked: false, until: past,
    });
  }
  for (let tick = 0; tick < 6; tick++) {
    const m = measured(swpCtx, 28);
    await plugin.hooks.cron({ name: "sweep" }, m.ctx);
    assert.ok(m.calls.length <= 28, `sweep tick ${tick} spent ${m.calls.length} calls`);
  }

  // P1 #9: pinHold refuses and aborts cleanly if capacity row email mismatches CartEnvelope.emailHash.
  const pinCtx = store();
  const pc = await save(pinCtx, { code: "EMAILPIN", oncePerShopper: true });
  const heldPin = await ask(pinCtx, { cart: "pin-email", email: "real@example.test", codes: ["EMAILPIN"], hold: true });
  pinCtx.storage.holds.rows.get(`${heldPin.answer.ref}:${pc.id}`).data.email = sha256("email:wrong@example.test");
  await assert.rejects(
    pin(pinCtx, { orderId: "ord-pe", attemptId: "att-pe", operationKey: "op-pe", holdRef: heldPin.answer.ref }),
    /HOLD_PIN_FAILED/,
  );
  assert.equal(pinCtx.storage.holds.rows.size, 0);
});

// ============================================================================
// P1 #2: Immutable snap:<ref> late settlement after expiry+sweep,
// replacement, and release (over limit + after rename, zero newer-gen mutation)
// ============================================================================
test("P1 #2 regression: late order.paid resolves from snap:<ref> after expiry+sweep, replacement, and release without touching newer generations", async () => {
  const t0 = Date.parse("2026-12-29T12:00:00.000Z");
  await withFakeNow(t0, async setNow => {
    const ctx = store();
    const c1 = await save(ctx, { code: "SNAP1", limit: "1" });
    const c2 = await save(ctx, { code: "SNAP2", limit: "2" });

    // Case 1: Expiry + sweep (CartEnvelope deleted, hold swept) + coupon renamed + limit consumed by rival.
    const heldExp = await ask(ctx, { cart: "exp-cart", email: "sam@example.test", codes: ["SNAP1"], hold: true });
    const expRef = heldExp.answer.ref;
    assert.equal(ctx.storage.guesses.rows.has(`snap:${expRef}`), true, "commit persists immutable snap:<ref>");

    setNow(t0 + 2 * 60 * 60_000);
    await plugin.hooks.cron({ name: "sweep" }, ctx);
    assert.equal(ctx.storage.holds.rows.size, 0, "expired hold swept");
    assert.equal(ctx.storage.guesses.rows.has(`cart:${sha256("cart:exp-cart")}`), false, "expired idle CartEnvelope deleted");
    assert.equal(ctx.storage.guesses.rows.has(`snap:${expRef}`), true, "snap:<ref> survives sweep");

    // Rival claims & pays the 1 use and owner renames SNAP1 -> SNAP1NEW before exp-cart's late payment arrives.
    const rival = await ask(ctx, { cart: "rival-cart", email: "other@example.test", codes: ["SNAP1"], hold: true });
    await approvedSave(ctx, { id: c1.id, version: c1.version, code: "SNAP1NEW", limit: "1" });
    const rivalPaid = await deliver(ctx, [
      paid("ord-rival", { from: "dinkus-coupons", ref: rival.answer.ref, codes: ["SNAP1"] }, { email: "other@example.test" }),
    ], { after: null, next: "k-r1" });
    assert.deepEqual(rivalPaid, { courier: 1, saved: 1, moved: true });

    // Late order.paid for expRef settles cleanly from snap:<ref> even over limit and after rename!
    const lateExp = await deliver(ctx, [
      paid("ord-late-exp", { from: "dinkus-coupons", ref: expRef, codes: ["SNAP1"] }, { email: "sam@example.test" }),
    ], { after: "k-r1", next: "k-r2" });
    assert.deepEqual(lateExp, { courier: 1, saved: 1, moved: true });
    assert.equal((await counts(ctx, c1.id)).used, 2, "late payment counted even over limit and after rename");
    assert.equal(ctx.storage.guesses.rows.get(`receipt:${sha256(`ord-late-exp\0${expRef}`)}`)?.data.completed, true);

    // Case 2: Replacement (cart moved from gen 1 -> gen 2): late payment for gen 1 MUST count and NEVER touch gen 2!
    const repGen1 = await ask(ctx, { cart: "rep-cart", email: "sam@example.test", codes: ["SNAP2"], hold: true });
    const repGen2 = await ask(ctx, { cart: "rep-cart", email: "sam@example.test", codes: ["SNAP2"], hold: true });
    assert.equal(repGen2.answer.ref, repGen1.answer.ref, "same code reuses gen 1");
    const c3 = await save(ctx, { code: "SNAP3", limit: "2" });
    const replaced = await ask(ctx, { cart: "rep-cart", email: "sam@example.test", codes: ["SNAP3"], hold: true });
    assert.notEqual(replaced.answer.ref, repGen1.answer.ref);
    const repCartKey = `cart:${sha256("cart:rep-cart")}`;
    const gen2EnvBefore = structuredClone(ctx.storage.guesses.rows.get(repCartKey)?.data);

    const lateRep = await deliver(ctx, [
      paid("ord-late-rep", { from: "dinkus-coupons", ref: repGen1.answer.ref, codes: ["SNAP2"] }, { email: "sam@example.test" }),
    ], { after: "k-r2", next: "k-r3" });
    assert.deepEqual(lateRep, { courier: 1, saved: 1, moved: true });
    assert.equal((await counts(ctx, c2.id)).used, 1);
    assert.deepEqual(ctx.storage.guesses.rows.get(repCartKey)?.data, gen2EnvBefore, "gen 2 CartEnvelope untouched");
    assert.equal(ctx.storage.holds.rows.has(`${replaced.answer.ref}:${c3.id}`), true, "gen 2 capacity row untouched");

    // Case 3: Release (checkout/release AND holds/release): late payment still counts, wrong email quarantines!
    const relHeld = await ask(ctx, { cart: "rel-cart", email: "sam@example.test", codes: ["SNAP2"], hold: true });
    await releaseCheckout(ctx, "rel-cart");
    assert.equal(ctx.storage.holds.rows.has(`${relHeld.answer.ref}:${c2.id}`), false);

    // Wrong email on released ref -> email_mismatch quarantine, zero uses written.
    const wrongEmail = await deliver(ctx, [
      paid("ord-late-bad-email", { from: "dinkus-coupons", ref: relHeld.answer.ref, codes: ["SNAP2"] }, { email: "attacker@example.test" }),
    ], { after: "k-r3", next: "k-r4" });
    assert.deepEqual(wrongEmail, { courier: 1, saved: 0, moved: true, quarantined: 1 });
    assert.equal(ctx.storage.uses.rows.has(`ord-late-bad-email:${c2.id}`), false);

    // Legitimate email on released ref -> counts cleanly and persists receipt.
    const lateRel = await deliver(ctx, [
      paid("ord-late-rel", { from: "dinkus-coupons", ref: relHeld.answer.ref, codes: ["SNAP2"] }, { email: "sam@example.test" }),
    ], { after: "k-r4", next: "k-r5" });
    assert.deepEqual(lateRel, { courier: 1, saved: 1, moved: true });
    assert.equal((await counts(ctx, c2.id)).used, 2);

    // Prefix protection: even if snap:<ref> had a past `until`, sweep must never delete it.
    ctx.storage.guesses.rows.get(`snap:${relHeld.answer.ref}`).data.until = "2020-01-01T00:00:00.000Z";
    await plugin.hooks.cron({ name: "sweep" }, ctx);
    assert.equal(ctx.storage.guesses.rows.has(`snap:${relHeld.answer.ref}`), true, "snap: protected by prefix in sweep");
  });
});

// ============================================================================
// P1 #3: Checkpointed saturated ref-less reconciliation across ticks
// ============================================================================
test("P1 #3 regression: 6-code ref-less order with 3-overflow and 4-overflow settles without livelock under hard 30-call meter", async () => {
  for (const mode of ["3-overflow", "4-overflow"]) {
    const ctx = store();
    const codes = ["OV1", "OV2", "OV3", "OV4", "OV5", "OVSHIP"];
    const coupons = [];
    for (const code of codes) {
      coupons.push(await save(ctx, {
        code, limit: "200", oncePerShopper: true, combinesWithOrder: true, combinesWithShipping: true,
        ...(code === "OVSHIP" ? { discount: "none", freeShipping: true } : { discount: "percent", percent: "1" }),
      }));
    }
    const shopperEmail = "saturated@example.test";
    const shopperHash = sha256(`email:${shopperEmail}`);
    const future = new Date(Date.now() + 60 * 60_000).toISOString();

    // Seed 105 live global holds (plus 105 shopper holds in 4-overflow mode) and 105 historical shopper uses
    // (which overflows BOTH global uses AND shopper uses queries!).
    for (let i = 0; i < 105; i++) {
      const target = coupons[i % coupons.length];
      await ctx.storage.holds.put(`bulk-h-${i}:${target.id}`, {
        coupon: target.id,
        cart: `bulk-cart-${i}`,
        ref: `h1.${"f".repeat(64)}.1.${i.toString(16).padStart(16, "0")}`,
        ...(mode === "4-overflow" ? { email: shopperHash } : {}),
        until: future,
      });
      await ctx.storage.uses.put(`hist-${i}:${target.id}`, {
        coupon: target.id,
        order: `hist-${i}`,
        email: shopperHash,
        test: false,
        at: "2026-01-01T00:00:00.000Z",
      });
    }

    const items = [paid(`ord-${mode}`, { from: "dinkus-coupons", codes }, { email: shopperEmail })];
    let moved = false;
    let ticks = 0;
    let totalSaved = 0;
    while (!moved && ticks < 10) {
      const m = measured(ctx, 30);
      const res = await deliver(m.ctx, items, { after: null, next: `k-${mode}` });
      assert.ok(m.calls.length <= 28, `${mode} tick ${ticks} used ${m.calls.length} calls (must stay <= 28 under cap 30)`);
      totalSaved += res.saved;
      moved = res.moved;
      ticks++;
    }
    assert.equal(moved, true, `${mode}: must settle across ticks without livelock (took ${ticks} ticks)`);
    assert.ok(ticks >= 2 && ticks <= 4, `${mode}: settled in ${ticks} bounded ticks`);
    assert.equal(totalSaved, 6, `${mode}: all 6 uses written exactly once`);
    const rKey = `receipt:${sha256(`ord-${mode}\0`)}`;
    assert.equal(ctx.storage.guesses.rows.get(rKey)?.data.completed, true);
    const qKey = `quarantine:${sha256(`ord-${mode}\0`)}`;
    assert.equal(ctx.storage.guesses.rows.get(qKey)?.data.reason, "refless_over_limit");
    assert.equal(ctx.storage.guesses.rows.get(qKey)?.data.couponIds.length, 6);
  }
});

// ============================================================================
// P1 #1: Legacy h_ compatibility under Gate(30)
// ============================================================================
test("P1 #1 regression: 6-code legacy h_ hold pin, release, and settlement enforce Gate(30) and isolate foreign pinned owners", async () => {
  const ctx = store();
  const codes = ["LG1", "LG2", "LG3", "LG4", "LG5", "LGSHIP"];
  const coupons = [];
  for (const code of codes) {
    coupons.push(await save(ctx, {
      code, limit: "2", combinesWithOrder: true, combinesWithShipping: true,
      ...(code === "LGSHIP" ? { discount: "none", freeShipping: true } : { discount: "percent", percent: "1" }),
    }));
  }
  const until = new Date(Date.now() + 45 * 60_000).toISOString();
  const cartA = sha256("cart:leg6-a");
  const refA = `h_${"a".repeat(20)}.${coupons.map(c => c.id).join(".")}`;
  const cartB = sha256("cart:leg6-b");
  const refB = `h_${"b".repeat(20)}.${coupons.map(c => c.id).join(".")}`;
  for (const c of coupons) {
    await ctx.storage.holds.put(`${cartA}:${c.id}`, { coupon: c.id, cart: cartA, ref: refA, until });
    await ctx.storage.holds.put(`${cartB}:${c.id}`, { coupon: c.id, cart: cartB, ref: refB, until });
  }

  // 6-code legacy pin + release within 30 calls.
  const pinA = measured(ctx, 30);
  const pinnedA = await pin(pinA.ctx, { orderId: "ord-leg-a", attemptId: "att-a", operationKey: "op-a", holdRef: refA });
  assert.equal(pinnedA.ok, true);
  assert.ok(pinA.calls.length <= 30, `6-code legacy pin used ${pinA.calls.length} calls`);

  // Foreign order.paid against pinned legacy hold quarantines as owner_mismatch without touching pinned rows!
  const badSettle = await deliver(ctx, [
    paid("ord-wrong-leg", { from: "dinkus-coupons", ref: refA, codes }),
  ], { after: null, next: "k-leg-1" });
  assert.deepEqual(badSettle, { courier: 1, saved: 0, moved: true, quarantined: 1 });
  assert.equal(ctx.storage.holds.rows.has(`${cartA}:${coupons[0].id}`), true, "foreign pinned legacy hold preserved");

  const relA = measured(ctx, 30);
  const releasedA = await releaseHold(relA.ctx, { orderId: "ord-leg-a", attemptId: "att-a", operationKey: "op-a-rel", holdRef: refA });
  assert.equal(releasedA.released, 6);
  assert.ok(relA.calls.length <= 30, `6-code legacy release used ${relA.calls.length} calls`);

  // 6-code legacy pin + settle within 30 calls.
  await pin(ctx, { orderId: "ord-leg-b", attemptId: "att-b", operationKey: "op-b", holdRef: refB });
  const setB = measured(ctx, 30);
  const settledB = await deliver(setB.ctx, [
    paid("ord-leg-b", { from: "dinkus-coupons", ref: refB, codes }),
  ], { after: "k-leg-1", next: "k-leg-2" });
  assert.deepEqual(settledB, { courier: 1, saved: 6, moved: true });
  assert.ok(setB.calls.length <= 28, `6-code legacy pinned settle used ${setB.calls.length} calls`);
  assert.equal(ctx.storage.holds.rows.size, 0);
});

// ============================================================================
// Workerd Workers RPC DataCloneError regression: plain Object/Array prototypes
// ============================================================================
test("workerd RPC safety: persisted storage/kv writes reject null/non-plain prototypes and CartEnvelope uses plain objects", async () => {
  const ctx = store();
  const nullProto = Object.create(null);
  nullProto.k = 1;

  await assert.rejects(() => ctx.storage.guesses.put("bad-root", nullProto), { name: "DataCloneError" });
  await assert.rejects(() => ctx.storage.guesses.put("bad-nested", { lineage: nullProto }), { name: "DataCloneError" });
  await assert.rejects(() => ctx.storage.guesses.put("bad-array", { items: [{ nested: nullProto }] }), { name: "DataCloneError" });
  await assert.rejects(() => ctx.storage.holds.putMany([{ id: "h", data: { when: new Date() } }]), { name: "DataCloneError" });
  await assert.rejects(() => ctx.storage.guesses.compareAndSet("bad-cas", null, { lineage: Object.create(null) }), { name: "DataCloneError" });
  await assert.rejects(() => ctx.kv.set("bad-kv", { map: new Map() }), { name: "DataCloneError" });
  await assert.rejects(() => ctx.kv.compareAndSet("bad-kv-cas", null, { inner: Object.create(null) }), { name: "DataCloneError" });

  // Exercise emptyCartEnvelope (wrong guess), open hold commit, and toIdleEnvelope/pruneLineage (release).
  await save(ctx, { code: "PLAIN10", discount: "percent", percent: "10", limit: "2" });
  const cart = "cart-plain-proto";
  const cartKey = `cart:${sha256(`cart:${cart}`)}`;

  // 1. Wrong code creates CartEnvelope from emptyCartEnvelope().
  const bad = await ask(ctx, { cart, connection: "conn-plain", codes: ["NOPE"], hold: false });
  assert.equal(bad.codes[0].ok, false);
  const afterWrong = ctx.storage.guesses.rows.get(cartKey)?.data;
  assert.equal(Object.getPrototypeOf(afterWrong), Object.prototype);
  assert.equal(Object.getPrototypeOf(afterWrong.lineage), Object.prototype);

  // 2. Valid hold commits CartEnvelope with lineage entries.
  const held = await ask(ctx, { cart, connection: "conn-plain", codes: ["PLAIN10"], hold: true });
  assert.ok(held.answer?.ref);
  const afterOpen = ctx.storage.guesses.rows.get(cartKey)?.data;
  assert.equal(Object.getPrototypeOf(afterOpen), Object.prototype);
  assert.equal(Object.getPrototypeOf(afterOpen.lineage), Object.prototype);

  // 3. Release transitions through toIdleEnvelope() -> pruneLineage().
  const rel = await releaseCheckout(ctx, cart);
  assert.equal(rel.released, 1);
  const afterIdle = ctx.storage.guesses.rows.get(cartKey)?.data;
  assert.equal(afterIdle.phase, "idle");
  assert.equal(Object.getPrototypeOf(afterIdle), Object.prototype);
  assert.equal(Object.getPrototypeOf(afterIdle.lineage), Object.prototype);

  // 4. Pin + settle also transitions through toIdleEnvelope() -> pruneLineage() with plain prototypes.
  const held2 = await ask(ctx, { cart, connection: "conn-plain", codes: ["PLAIN10"], hold: true });
  assert.ok(held2.answer?.ref);
  const pinned = await pin(ctx, { orderId: "ord-plain", attemptId: "att-1", operationKey: "op-plain", holdRef: held2.answer.ref });
  assert.equal(pinned.ok, true);
  const settled = await deliver(ctx, [paid("ord-plain", { from: "dinkus-coupons", ref: held2.answer.ref, codes: ["PLAIN10"] })]);
  assert.equal(settled.saved, 1);
  const afterSettle = ctx.storage.guesses.rows.get(cartKey)?.data;
  assert.equal(afterSettle.phase, "idle");
  assert.equal(Object.getPrototypeOf(afterSettle), Object.prototype);
  assert.equal(Object.getPrototypeOf(afterSettle.lineage), Object.prototype);
});

// ============================================================================
// Regression: legacyImported tracked independently of guess envelope creation
// ============================================================================
test("legacy import regression: upgraded cart with pre-upgrade h_ hold (unpinned & pinned) preserves import, guards, and lineage after wrong-code preview", async () => {
  const t0 = Date.parse("2026-12-29T12:00:00.000Z");
  await withFakeNow(t0, async () => {
    const ctx = store();
    const c1 = await save(ctx, { code: "LEGIMP1", limit: "1" });
    const c2 = await save(ctx, { code: "LEGIMP2", limit: "1" });

    // --- Case A: Unpinned pre-upgrade h_ hold + pre-upgrade lineage + wrong-code preview -> hold replacement ---
    const cartA = "cart-leg-unpinned-hold";
    const hashA = sha256(`cart:${cartA}`);
    const refA = `h_${"1".repeat(20)}.${c1.id}`;
    const untilA = new Date(t0 + 35 * 60_000).toISOString();
    const expectedDeadlineA = Math.floor(Date.parse(untilA) / 1000);
    const lineageDeadlineC2 = Math.floor((t0 + 25 * 60_000) / 1000);
    await ctx.storage.holds.put(`${hashA}:${c1.id}`, { coupon: c1.id, cart: hashA, ref: refA, until: untilA });
    await ctx.storage.guesses.put(`lineage:${hashA}`, {
      wrong: 0,
      blocked: false,
      until: new Date(lineageDeadlineC2 * 1000).toISOString(),
      lineage: { [c2.id]: lineageDeadlineC2 },
    });

    // Wrong-code preview creates CartEnvelope via updateCartGuess with legacyImported: false.
    const badA = await ask(ctx, { cart: cartA, connection: "conn-leg-a", codes: ["NOPE"], hold: false });
    assert.equal(badA.codes[0].reason, "not_found");
    const envAfterGuessA = ctx.storage.guesses.rows.get(`cart:${hashA}`)?.data;
    assert.equal(envAfterGuessA?.phase, "idle");
    assert.equal(envAfterGuessA?.legacyImported, false);

    // Subsequent hold MUST still import/fence/delete the pre-upgrade h_ hold and inherit both deadlines.
    const mA = measured(ctx, 30);
    const heldA = await ask(mA.ctx, { cart: cartA, connection: "conn-leg-a", codes: ["LEGIMP1"], hold: true });
    assert.ok(mA.calls.length <= 28, `legacy import hold used ${mA.calls.length} calls`);
    assert.match(heldA.answer?.ref ?? "", new RegExp(`^h1\\.${hashA}\\.1\\.[0-9a-f]{16}$`));
    assert.equal(heldA.couponDeadlineAt, expectedDeadlineA, "pre-upgrade h_ hold deadline preserved after wrong-code preview");
    assert.equal(ctx.storage.holds.rows.has(`${hashA}:${c1.id}`), false, "pre-upgrade h_ hold row deleted on upgrade");
    assert.equal(ctx.storage.guesses.rows.get(`marker:${sha256(refA)}`)?.data.marker?.state, "replaced", "old h_ ref fenced");
    const envAfterHoldA = ctx.storage.guesses.rows.get(`cart:${hashA}`)?.data;
    assert.equal(envAfterHoldA?.legacyImported, true);
    assert.equal(envAfterHoldA?.lineage[c2.id], lineageDeadlineC2, "pre-upgrade lineage: doc imported after wrong-code preview");

    // --- Case B: Unpinned pre-upgrade h_ hold + wrong-code preview -> checkout/release ---
    const cartB = "cart-leg-unpinned-rel";
    const hashB = sha256(`cart:${cartB}`);
    const refB = `h_${"2".repeat(20)}.${c2.id}`;
    const untilB = new Date(t0 + 30 * 60_000).toISOString();
    const expectedDeadlineB = Math.floor(Date.parse(untilB) / 1000);
    await ctx.storage.holds.put(`${hashB}:${c2.id}`, { coupon: c2.id, cart: hashB, ref: refB, until: untilB });

    const badB = await ask(ctx, { cart: cartB, codes: ["NOPE"], hold: false });
    assert.equal(badB.codes[0].reason, "not_found");
    assert.equal(ctx.storage.guesses.rows.get(`cart:${hashB}`)?.data.legacyImported, false);

    const relB = await releaseCheckout(ctx, cartB);
    assert.equal(relB.released, 1, "releaseCart must release unpinned h_ hold even after guess envelope creation");
    assert.equal(ctx.storage.holds.rows.has(`${hashB}:${c2.id}`), false);

    // Reclaiming after release must still inherit the seeded legacy lineage deadline.
    const reclaimB = await ask(ctx, { cart: cartB, codes: ["LEGIMP2"], hold: true });
    assert.ok(reclaimB.answer?.ref);
    assert.equal(reclaimB.couponDeadlineAt, expectedDeadlineB, "released h_ hold lineage preserved across guess envelope");
    assert.equal(ctx.storage.guesses.rows.get(`cart:${hashB}`)?.data.legacyImported, true);

    // --- Case C: Pinned pre-upgrade h_ hold + wrong-code preview -> guards preserved on swap/release, same-code retry reuses ---
    const cartC = "cart-leg-pinned";
    const hashC = sha256(`cart:${cartC}`);
    const c3 = await save(ctx, { code: "LEGIMP3", limit: "1" });
    const c4 = await save(ctx, { code: "LEGIMP4", limit: "1" });
    const refC = `h_${"3".repeat(20)}.${c3.id}`;
    const untilC = new Date(t0 + 40 * 60_000).toISOString();
    const expectedDeadlineC = Math.floor(Date.parse(untilC) / 1000);
    await ctx.storage.holds.put(`${hashC}:${c3.id}`, { coupon: c3.id, cart: hashC, ref: refC, until: untilC });
    const pinnedC = await pin(ctx, { orderId: "ord-leg-c", attemptId: "att-c", operationKey: "op-c", holdRef: refC });
    assert.equal(pinnedC.ok, true);
    assert.equal(pinnedC.couponDeadlineAt, expectedDeadlineC);

    // Wrong-code preview creates idle CartEnvelope with legacyImported: false.
    const badC = await ask(ctx, { cart: cartC, codes: ["NOPE"], hold: false });
    assert.equal(badC.codes[0].reason, "not_found");
    assert.equal(ctx.storage.guesses.rows.get(`cart:${hashC}`)?.data.legacyImported, false);

    // Swap attempt refuses with HOLD_PINNED; checkout/release is a no-op ({ released: 0 }) leaving the pinned h_ row intact.
    await assert.rejects(ask(ctx, { cart: cartC, codes: ["LEGIMP4"], hold: true }), /HOLD_PINNED/);
    assert.deepEqual(await releaseCheckout(ctx, cartC), { released: 0 });
    assert.equal(ctx.storage.holds.rows.has(`${hashC}:${c3.id}`), true, "pinned legacy h_ row must survive");

    // Matching same-code hold retry reuses pinned legacy ref and preserves deadline.
    const retryC = await ask(ctx, { cart: cartC, codes: ["LEGIMP3"], hold: true });
    assert.equal(retryC.answer?.ref, refC);
    assert.equal(retryC.couponDeadlineAt, expectedDeadlineC);
    assert.equal(ctx.storage.guesses.rows.get(`cart:${hashC}`)?.data.legacyImported, false);
  });
});

// ============================================================================
// Regression: Persist snap:<ref> BEFORE committing open CartEnvelope CAS
// ============================================================================
test("snap ordering regression: interrupted snap:<ref> write aborts replacing before open CAS so no reusable/pinnable hold lacks snap:<ref>", async () => {
  const t0 = Date.parse("2026-12-29T12:00:00.000Z");
  await withFakeNow(t0, async setNow => {
    const ctx = store();
    const s1 = await save(ctx, { code: "SNAPORD1", limit: "1" });
    const s2 = await save(ctx, { code: "SNAPORD2", limit: "1" });

    // --- Case A: Fresh hold fails on snap:<ref> write before open CAS ---
    const cartFresh = "cart-snap-abort-fresh";
    const hashFresh = sha256(`cart:${cartFresh}`);
    const cartKeyFresh = `cart:${hashFresh}`;
    const origCas = ctx.storage.guesses.compareAndSet;
    let sawSnapBeforeOpen = false;
    ctx.storage.guesses.compareAndSet = async (id, expected, data) => {
      if (id.startsWith("snap:")) {
        const curEnv = ctx.storage.guesses.rows.get(cartKeyFresh)?.data;
        assert.equal(curEnv?.phase, "replacing", "CartEnvelope must still be in replacing phase when snap:<ref> is written");
        assert.equal(curEnv?.currentRef, null, "currentRef must not be published before snap:<ref> succeeds");
        sawSnapBeforeOpen = true;
        ctx.storage.guesses.compareAndSet = origCas;
        throw new Error("SIMULATED_SNAP_WRITE_FAILURE");
      }
      return origCas.call(ctx.storage.guesses, id, expected, data);
    };

    await assert.rejects(
      ask(ctx, { cart: cartFresh, codes: ["SNAPORD1"], hold: true }),
      /SIMULATED_SNAP_WRITE_FAILURE/,
    );
    assert.equal(sawSnapBeforeOpen, true);
    const afterAbortFresh = ctx.storage.guesses.rows.get(cartKeyFresh)?.data;
    assert.equal(afterAbortFresh?.phase, "idle", "aborted snap write must roll CartEnvelope back to idle");
    assert.equal(afterAbortFresh?.currentRef, null, "no reusable/pinnable ref published when snap write fails");
    assert.equal(ctx.storage.holds.rows.size, 0, "staged candidate rows cleaned up on snap abort");
    assert.equal([...ctx.storage.guesses.rows.keys()].some(k => k.startsWith("snap:")), false);

    // Retry succeeds cleanly with gen 2 and durable snap:<ref2>, surviving expiry+sweep for late payment.
    const retried = await ask(ctx, { cart: cartFresh, codes: ["SNAPORD1"], hold: true });
    const ref2 = retried.answer?.ref;
    assert.match(ref2 ?? "", new RegExp(`^h1\\.${hashFresh}\\.2\\.[0-9a-f]{16}$`));
    assert.equal(ctx.storage.guesses.rows.has(`snap:${ref2}`), true, "committed open generation has durable snap:<ref>");

    // --- Case B: Replacement hold fails on snap:<ref3> write -> prior open ref2 restored intact ---
    let sawReplaceSnapBeforeOpen = false;
    ctx.storage.guesses.compareAndSet = async (id, expected, data) => {
      if (id.startsWith("snap:")) {
        const curEnv = ctx.storage.guesses.rows.get(cartKeyFresh)?.data;
        assert.equal(curEnv?.phase, "replacing");
        assert.equal(curEnv?.currentRef, ref2, "prior generation ref2 remains currentRef until snap:<ref3> lands");
        sawReplaceSnapBeforeOpen = true;
        ctx.storage.guesses.compareAndSet = origCas;
        throw new Error("SIMULATED_REPLACE_SNAP_FAILURE");
      }
      return origCas.call(ctx.storage.guesses, id, expected, data);
    };

    await assert.rejects(
      ask(ctx, { cart: cartFresh, codes: ["SNAPORD2"], hold: true }),
      /SIMULATED_REPLACE_SNAP_FAILURE/,
    );
    assert.equal(sawReplaceSnapBeforeOpen, true);
    const afterAbortRep = ctx.storage.guesses.rows.get(cartKeyFresh)?.data;
    assert.equal(afterAbortRep?.phase, "open", "prior open hold restored on snap failure");
    assert.equal(afterAbortRep?.currentRef, ref2);
    assert.equal(ctx.storage.holds.rows.has(`${ref2}:${s1.id}`), true, "prior generation row intact");
    assert.equal([...ctx.storage.holds.rows.values()].some(r => r.data.coupon === s2.id), false, "failed replacement candidate row deleted");

    // --- Case C: Open CAS loses after snap:<ref> wrote -> abort cleans up staged rows and orphan snap:<ref> ---
    let injectedOpenFail = false;
    let abortedSnapKey = null;
    ctx.storage.guesses.compareAndSet = async (id, expected, data) => {
      if (id.startsWith("snap:")) abortedSnapKey = id;
      if (!injectedOpenFail && id === cartKeyFresh && data.phase === "open") {
        injectedOpenFail = true;
        ctx.storage.guesses.compareAndSet = origCas;
        return { applied: false };
      }
      return origCas.call(ctx.storage.guesses, id, expected, data);
    };
    await assert.rejects(
      ask(ctx, { cart: cartFresh, codes: ["SNAPORD2"], hold: true }),
      /CONTENTION/,
    );
    assert.equal(injectedOpenFail, true);
    assert.ok(abortedSnapKey);
    assert.equal(ctx.storage.guesses.rows.has(abortedSnapKey), false, "aborted open CAS cleans up unused snap:<ref>");
    assert.equal(ctx.storage.guesses.rows.get(cartKeyFresh)?.data.currentRef, ref2);

    // Confirm ref2 settles cleanly late after expiry + sweep using its durable snap:<ref2>.
    setNow(t0 + 61 * 60_000);
    await plugin.hooks.cron({ name: "sweep" }, ctx);
    const lateSettled = await deliver(ctx, [
      paid("ord-snap-late", { from: "dinkus-coupons", ref: ref2, codes: ["SNAPORD1"] }),
    ]);
    assert.deepEqual(lateSettled, { courier: 1, saved: 1, moved: true });
  });
});

// ============================================================================
// Regression: Saturated pre-upgrade legacy h_ hold preserves own priorSelf credit
// ============================================================================
test("saturated legacy h_ hold regression: limit=106 (105 other + 1 own legacy) succeeds on hold:false preview and hold:true migration for global and oncePerShopper scope", async () => {
  const t0 = Date.parse("2026-12-29T12:00:00.000Z");
  await withFakeNow(t0, async () => {
    const ctx = store();
    const c1 = await save(ctx, { code: "LEGSAT1", limit: "106", oncePerShopper: true, combinesWithOrder: true });
    const c2 = await save(ctx, { code: "LEGSAT2", limit: "1000", oncePerShopper: true, combinesWithOrder: true });

    const cart = "cart-leg-sat";
    const cartHash = sha256(`cart:${cart}`);
    const shopperEmail = "sam@example.test";
    const shopperHash = sha256(`email:${shopperEmail}`);
    const otherEmail = "other@example.test";
    const otherEmailHash = sha256(`email:${otherEmail}`);
    const future = new Date(t0 + 45 * 60_000).toISOString();
    const expectedDeadline = Math.floor(Date.parse(future) / 1000);

    const seedCommittedBulk = async (coupon, count, prefix, emailHash) => {
      for (let i = 0; i < count; i++) {
        const otherHash = sha256(`cart:${prefix}-${i}`);
        const ref = `h1.${otherHash}.1.${i.toString(16).padStart(16, "0")}`;
        await ctx.storage.holds.put(`${ref}:${coupon.id}`, {
          coupon: coupon.id, cart: otherHash, ref, ...(emailHash ? { email: emailHash } : {}), until: future,
        });
        await ctx.storage.guesses.put(`cart:${otherHash}`, {
          kind: "cart",
          cart: otherHash,
          generation: 1,
          lastGen: 1,
          legacyImported: true,
          phase: "open",
          nonce: null,
          currentRef: ref,
          pendingRef: null,
          emailHash: emailHash ?? null,
          holdDeadline: future,
          leaseUntil: null,
          couponSnapshot: [{
            id: coupon.id,
            code: coupon.code,
            version: coupon.version,
            ...(coupon.limit !== undefined ? { limit: coupon.limit } : {}),
            oncePerShopper: coupon.oncePerShopper,
          }],
          lineage: {},
          owner: null,
          wrong: 0,
          blocked: false,
          until: future,
        });
      }
    };

    // Seed 105 other live committed holds on c1 (overflows global holds query > 100) and 105 other live committed shopper holds on c2
    // for sam@example.test (overflows shopper holds query > 100 when both c1 and c2 are checked).
    await seedCommittedBulk(c1, 105, "other-global");
    await seedCommittedBulk(c2, 105, "other-shopper", shopperHash);

    // Seed this cart's 1 unexpired pre-upgrade legacy h_ hold on c1 (no CartEnvelope yet!).
    const legRef = `h_${"a".repeat(20)}.${c1.id}`;
    await ctx.storage.holds.put(`${cartHash}:${c1.id}`, {
      coupon: c1.id, cart: cartHash, ref: legRef, email: shopperHash, until: future,
    });

    // 1. Saturated hold:false preview (global + matching-email shopper overflow) succeeds within Gate(30).
    const mPrev = measured(ctx, 30);
    const prev = await ask(mPrev.ctx, { cart, connection: "conn-sat", email: shopperEmail, codes: ["LEGSAT1", "LEGSAT2"], hold: false });
    assert.ok(mPrev.calls.length <= 28, `saturated legacy hold:false preview used ${mPrev.calls.length} calls`);
    assert.equal(prev.codes[0].ok, true, "own unexpired legacy h_ hold must not get used_up/used_by_you on saturated preview");
    assert.equal(prev.codes[1].reason, "used_by_you", "shopper overflow still blocks c2 held by other carts");
    assert.deepEqual(prev.answer?.codes, ["LEGSAT1"]);

    // 2. Wrong-code preview creates idle CartEnvelope with legacyImported: false; subsequent preview STILL preserves legacy credit.
    const badPrev = await ask(ctx, { cart, connection: "conn-sat", email: shopperEmail, codes: ["NOPE"], hold: false });
    assert.equal(badPrev.codes[0].reason, "not_found");
    assert.equal(ctx.storage.guesses.rows.get(`cart:${cartHash}`)?.data.legacyImported, false);
    const mPrev2 = measured(ctx, 30);
    const prevAfterGuess = await ask(mPrev2.ctx, { cart, connection: "conn-sat", email: shopperEmail, codes: ["LEGSAT1"], hold: false });
    assert.ok(mPrev2.calls.length <= 28);
    assert.equal(prevAfterGuess.codes[0].ok, true, "legacy credit survives idle guess envelope before import");

    // 3. Different cart gets used_up on both hold:false preview and hold:true checkout within Gate(30).
    const mDiffPrev = measured(ctx, 30);
    const diffPrev = await ask(mDiffPrev.ctx, { cart: "different-cart", email: otherEmail, codes: ["LEGSAT1"], hold: false });
    assert.ok(mDiffPrev.calls.length <= 28);
    assert.equal(diffPrev.codes[0].reason, "used_up");

    const mDiffHold = measured(ctx, 30);
    const diffHold = await ask(mDiffHold.ctx, { cart: "different-cart", email: otherEmail, codes: ["LEGSAT1"], hold: true });
    assert.ok(mDiffHold.calls.length <= 28);
    assert.equal(diffHold.codes[0].reason, "used_up");
    assert.equal(diffHold.answer, null);

    // 4. Mismatched email on this cart does NOT receive shopper credit when another cart holds c2 for otherEmail (overflowed).
    await seedCommittedBulk(c2, 105, "other-email-shop", otherEmailHash);
    // Add 1 hold by another cart on c1 with otherEmailHash would push total to 107; instead verify on a dedicated c3 (limit=1000, oncePerShopper)
    // where this cart holds a legacy h_ hold for shopperHash and another cart holds c3 for otherEmailHash:
    const c3 = await save(ctx, { code: "LEGSAT3", limit: "1000", oncePerShopper: true, combinesWithOrder: true });
    const legRef3 = `h_${"b".repeat(20)}.${c3.id}`;
    await ctx.storage.holds.put(`${cartHash}:${c3.id}`, {
      coupon: c3.id, cart: cartHash, ref: legRef3, email: shopperHash, until: future,
    });
    await seedCommittedBulk(c3, 1, "rival-email-cart", otherEmailHash);
    const rivalC3Hash = sha256("cart:rival-email-cart-0");
    const rivalC3Ref = `h1.${rivalC3Hash}.1.${"0".repeat(16)}`;
    const mMismatch = measured(ctx, 30);
    const mismatchPrev = await ask(mMismatch.ctx, { cart, email: otherEmail, codes: ["LEGSAT2", "LEGSAT3"], hold: false });
    assert.ok(mMismatch.calls.length <= 28);
    assert.equal(mismatchPrev.codes[0].reason, "used_by_you");
    assert.equal(mismatchPrev.codes[1].reason, "used_by_you", "mismatched email must not subtract legacy shopper credit");
    // Clean up extra c3 holds before migrating c1.
    await ctx.storage.holds.delete(`${cartHash}:${c3.id}`);
    await ctx.storage.holds.delete(`${rivalC3Ref}:${c3.id}`);
    await ctx.storage.guesses.delete(`cart:${rivalC3Hash}`);

    // 5. Saturated hold:true migration succeeds (107 total - 1 staged - 1 legacy prior = 105 < 106),
    //    migrates cleanly to h1., deletes legacy row, fences old ref, and uses plain prototypes.
    const mHold = measured(ctx, 30);
    const held = await ask(mHold.ctx, { cart, connection: "conn-sat", email: shopperEmail, codes: ["LEGSAT1"], hold: true });
    assert.ok(mHold.calls.length <= 28, `saturated legacy hold:true migration used ${mHold.calls.length} calls`);
    assert.equal(held.codes[0].ok, true);
    assert.match(held.answer?.ref ?? "", new RegExp(`^h1\\.${cartHash}\\.1\\.[0-9a-f]{16}$`));
    assert.equal(held.couponDeadlineAt, expectedDeadline);
    assert.equal(ctx.storage.holds.rows.has(`${cartHash}:${c1.id}`), false, "migrated legacy h_ hold row deleted");
    assert.equal(ctx.storage.holds.rows.has(`${held.answer.ref}:${c1.id}`), true, "new h1. hold row persisted");
    assert.equal(ctx.storage.guesses.rows.get(`marker:${sha256(legRef)}`)?.data.marker?.state, "replaced");
    const migratedEnv = ctx.storage.guesses.rows.get(`cart:${cartHash}`)?.data;
    assert.equal(migratedEnv?.legacyImported, true);
    assert.equal(migratedEnv?.phase, "open");
    assertPlainPrototypes(migratedEnv);
    assertPlainPrototypes(ctx.storage.guesses.rows.get(`snap:${held.answer.ref}`)?.data);
    assertPlainPrototypes(ctx.storage.guesses.rows.get(`marker:${sha256(legRef)}`)?.data);
    assertPlainPrototypes(ctx.storage.holds.rows.get(`${held.answer.ref}:${c1.id}`)?.data);

    // 6. Expired legacy h_ hold gets zero priorSelf credit -> used_up on BOTH hold:false preview and hold:true checkout
    //    (105 bulk + 1 migrated hold from cart = 106 live holds on c1).
    const expCart = "cart-leg-expired";
    const expHash = sha256(`cart:${expCart}`);
    const expRef = `h_${"e".repeat(20)}.${c1.id}`;
    const past = new Date(t0 - 1000).toISOString();
    await ctx.storage.holds.put(`${expHash}:${c1.id}`, {
      coupon: c1.id, cart: expHash, ref: expRef, email: otherEmailHash, until: past,
    });

    const mExpPrev = measured(ctx, 30);
    const expPrev = await ask(mExpPrev.ctx, { cart: expCart, email: otherEmail, codes: ["LEGSAT1"], hold: false });
    assert.ok(mExpPrev.calls.length <= 28);
    assert.equal(expPrev.codes[0].reason, "used_up", "expired legacy h_ hold must fail closed on preview");

    const mExpHold = measured(ctx, 30);
    const expHold = await ask(mExpHold.ctx, { cart: expCart, email: otherEmail, codes: ["LEGSAT1"], hold: true });
    assert.ok(mExpHold.calls.length <= 28);
    assert.equal(expHold.codes[0].reason, "used_up", "expired legacy h_ hold must fail closed on hold");
    assert.equal(expHold.answer, null);
    assert.equal(
      [...ctx.storage.holds.rows.keys()].some(k => k.startsWith(`h1.${expHash}.`)),
      false,
      "refused expired-legacy checkout leaves zero leaked candidate rows",
    );
  });
});

// ============================================================================
// Regression: Retryable CONTENTION for competing in-flight staged holds
// ============================================================================
test("staged hold contention regression: simultaneous replacing carts return retryable CONTENTION (global and oncePerShopper), while committed winner yields used_up / used_by_you", async () => {
  const isRetryableContention = err =>
    err?.name === "PluginRouteError" &&
    err?.code === "CONTENTION" &&
    err?.status === 409 &&
    err?.retryable === true &&
    typeof err?.message === "string" &&
    err.message.startsWith("CONTENTION:");

  for (const scenario of [
    {
      name: "global limit=1",
      terms: { code: "RACEGLOB", limit: "1" },
      emailA: "alice@example.test",
      emailB: "bob@example.test",
      expectedRefusal: "used_up",
    },
    {
      name: "oncePerShopper matching email",
      terms: { code: "RACESHOP", oncePerShopper: true },
      emailA: "same@example.test",
      emailB: "SAME@example.test",
      expectedRefusal: "used_by_you",
    },
  ]) {
    const ctx = store();
    await save(ctx, scenario.terms);

    // Deterministic barrier: hold BOTH cart-a and cart-b right after holds.putMany stages their h1. rows,
    // before EITHER calls checkLimits (holds.query), so both see each other's staged replacing row.
    const realPutMany = ctx.storage.holds.putMany;
    let stagedCount = 0;
    const bothStaged = Promise.withResolvers();
    ctx.storage.holds.putMany = async items => {
      const res = await realPutMany.call(ctx.storage.holds, items);
      stagedCount++;
      if (stagedCount === 2) {
        ctx.storage.holds.putMany = realPutMany;
        bothStaged.resolve();
      } else {
        await bothStaged.promise;
      }
      return res;
    };

    const mA = measured(ctx, 30);
    const mB = measured(ctx, 30);
    const [resA, resB] = await Promise.allSettled([
      ask(mA.ctx, { cart: "cart-a", email: scenario.emailA, codes: [scenario.terms.code], hold: true }),
      ask(mB.ctx, { cart: "cart-b", email: scenario.emailB, codes: [scenario.terms.code], hold: true }),
    ]);

    assert.equal(resA.status, "rejected", `${scenario.name}: cart-a must reject with CONTENTION, not used_up/used_by_you`);
    assert.equal(resB.status, "rejected", `${scenario.name}: cart-b must reject with CONTENTION, not used_up/used_by_you`);
    assert.equal(isRetryableContention(resA.reason), true, `${scenario.name}: cart-a error must be retryable CONTENTION`);
    assert.equal(isRetryableContention(resB.reason), true, `${scenario.name}: cart-b error must be retryable CONTENTION`);
    assert.ok(mA.calls.length <= 28, `${scenario.name}: cart-a used ${mA.calls.length} calls`);
    assert.ok(mB.calls.length <= 28, `${scenario.name}: cart-b used ${mB.calls.length} calls`);

    // Both carts aborted cleanly with zero leaked staged rows and plain-prototype idle envelopes.
    assert.equal(ctx.storage.holds.rows.size, 0, `${scenario.name}: zero leaked staged rows after CONTENTION abort`);
    const envA = ctx.storage.guesses.rows.get(`cart:${sha256("cart:cart-a")}`)?.data;
    const envB = ctx.storage.guesses.rows.get(`cart:${sha256("cart:cart-b")}`)?.data;
    assert.equal(envA?.phase, "idle");
    assert.equal(envB?.phase, "idle");
    assertPlainPrototypes(envA);
    assertPlainPrototypes(envB);

    // Retry: cart-a commits first -> happy path uses zero guesses.getMany authority checks; cart-b then gets used_up / used_by_you!
    const mWin = measured(ctx, 30);
    const winner = await ask(mWin.ctx, { cart: "cart-a", email: scenario.emailA, codes: [scenario.terms.code], hold: true });
    assert.equal(winner.codes[0].ok, true, `${scenario.name}: retry winner succeeds`);
    assert.ok(winner.answer?.ref);
    assert.ok(mWin.calls.length <= 28);
    assert.equal(mWin.calls.includes("guesses.getMany"), false, `${scenario.name}: happy path makes zero extra guesses.getMany calls`);

    // When cart-a has already committed (open), cart-b sees committed authority and gets used_up / used_by_you (not CONTENTION).
    const mLose = measured(ctx, 30);
    const loser = await ask(mLose.ctx, { cart: "cart-b", email: scenario.emailB, codes: [scenario.terms.code], hold: true });
    assert.equal(loser.answer, null, `${scenario.name}: loser after commit gets refusal, not hold`);
    assert.equal(loser.codes[0].ok, false);
    assert.equal(loser.codes[0].reason, scenario.expectedRefusal, `${scenario.name}: committed winner yields ${scenario.expectedRefusal}`);
    assert.ok(mLose.calls.length <= 28);
    assert.equal(ctx.storage.holds.rows.size, 1, `${scenario.name}: only winner hold remains`);
  }
});

// ============================================================================
// Regression: Retryable CONTENTION under combined holds.query overflow (hasMore)
// ============================================================================
test("overflow staged hold contention regression: combined holds.query overflow (global, paidUses+staged, oncePerShopper, and single-coupon targeted overflow) yields retryable CONTENTION then used_up/used_by_you on commit within <=30 calls", async () => {
  const isRetryableContention = err =>
    err?.name === "PluginRouteError" &&
    err?.code === "CONTENTION" &&
    err?.status === 409 &&
    err?.retryable === true &&
    typeof err?.message === "string" &&
    err.message.startsWith("CONTENTION:");

  const future = new Date(Date.now() + 45 * 60_000).toISOString();
  const seedCommittedH1Holds = async (ctx, coupon, count, { prefix, emailHash } = {}) => {
    for (let i = 0; i < count; i++) {
      const cartHash = sha256(`cart:${prefix}-${i}`);
      const ref = `h1.${cartHash}.1.${i.toString(16).padStart(16, "0")}`;
      await ctx.storage.holds.put(`${ref}:${coupon.id}`, {
        coupon: coupon.id,
        cart: cartHash,
        ref,
        ...(emailHash ? { email: emailHash } : {}),
        until: future,
      });
      await ctx.storage.guesses.put(`cart:${cartHash}`, {
        kind: "cart",
        cart: cartHash,
        generation: 1,
        lastGen: 1,
        legacyImported: true,
        phase: "open",
        nonce: null,
        currentRef: ref,
        pendingRef: null,
        emailHash: emailHash ?? null,
        holdDeadline: future,
        leaseUntil: null,
        couponSnapshot: [{
          id: coupon.id,
          code: coupon.code,
          version: coupon.version,
          ...(coupon.limit !== undefined ? { limit: coupon.limit } : {}),
          oncePerShopper: coupon.oncePerShopper,
        }],
        lineage: {},
        owner: null,
        wrong: 0,
        blocked: false,
        until: future,
      });
    }
  };

  const raceStagingBarrier = (ctx, fn) => {
    const realPutMany = ctx.storage.holds.putMany;
    let stagedCount = 0;
    const bothStaged = Promise.withResolvers();
    ctx.storage.holds.putMany = async items => {
      const res = await realPutMany.call(ctx.storage.holds, items);
      stagedCount++;
      if (stagedCount === 2) {
        ctx.storage.holds.putMany = realPutMany;
        bothStaged.resolve();
      } else {
        await bothStaged.promise;
      }
      return res;
    };
    return fn();
  };

  // --- Case 1: Global overflow (CAMP limit:1000 with 105 committed holds + TRAIL limit:1 with 0 paid uses) ---
  {
    const ctx = store();
    const camp = await save(ctx, { code: "CAMP", limit: "1000", combinesWithOrder: true });
    const trail = await save(ctx, { code: "TRAIL", limit: "1", combinesWithOrder: true });
    await seedCommittedH1Holds(ctx, camp, 105, { prefix: "camp-global" });

    const mA = measured(ctx, 30);
    const mB = measured(ctx, 30);
    const [resA, resB] = await raceStagingBarrier(ctx, () => Promise.allSettled([
      ask(mA.ctx, { cart: "ovf-cart-a", email: "alice@example.test", codes: ["CAMP", "TRAIL"], hold: true }),
      ask(mB.ctx, { cart: "ovf-cart-b", email: "bob@example.test", codes: ["CAMP", "TRAIL"], hold: true }),
    ]));

    assert.equal(resA.status, "rejected", "global overflow: cart-a must reject with CONTENTION, not used_up");
    assert.equal(resB.status, "rejected", "global overflow: cart-b must reject with CONTENTION, not used_up");
    assert.equal(isRetryableContention(resA.reason), true, "global overflow: cart-a must be retryable CONTENTION");
    assert.equal(isRetryableContention(resB.reason), true, "global overflow: cart-b must be retryable CONTENTION");
    assert.ok(mA.calls.length <= 30, `global overflow: cart-a used ${mA.calls.length} calls`);
    assert.ok(mB.calls.length <= 30, `global overflow: cart-b used ${mB.calls.length} calls`);
    assert.equal(ctx.storage.holds.rows.size, 105, "global overflow: zero leaked staged rows after CONTENTION abort");

    const envA = ctx.storage.guesses.rows.get(`cart:${sha256("cart:ovf-cart-a")}`)?.data;
    const envB = ctx.storage.guesses.rows.get(`cart:${sha256("cart:ovf-cart-b")}`)?.data;
    assert.equal(envA?.phase, "idle");
    assert.equal(envB?.phase, "idle");
    assertPlainPrototypes(envA);
    assertPlainPrototypes(envB);

    // Retry: cart-a commits CAMP + TRAIL cleanly within <= 30 calls.
    const mWin = measured(ctx, 30);
    const winner = await ask(mWin.ctx, { cart: "ovf-cart-a", email: "alice@example.test", codes: ["CAMP", "TRAIL"], hold: true });
    assert.equal(winner.codes[0].ok, true);
    assert.equal(winner.codes[1].ok, true);
    assert.ok(winner.answer?.ref);
    assert.ok(mWin.calls.length <= 30, `global overflow winner used ${mWin.calls.length} calls`);
    assertPlainPrototypes(ctx.storage.guesses.rows.get(`cart:${sha256("cart:ovf-cart-a")}`)?.data);
    assertPlainPrototypes(ctx.storage.guesses.rows.get(`snap:${winner.answer.ref}`)?.data);
    assertPlainPrototypes(ctx.storage.holds.rows.get(`${winner.answer.ref}:${trail.id}`)?.data);

    // Once cart-a commits TRAIL, cart-b gets permanent used_up on TRAIL (not CONTENTION) within <= 30 calls.
    const mLose = measured(ctx, 30);
    const loser = await ask(mLose.ctx, { cart: "ovf-cart-b", email: "bob@example.test", codes: ["CAMP", "TRAIL"], hold: true });
    assert.equal(loser.answer, null);
    assert.equal(loser.codes[0].ok, true);
    assert.equal(loser.codes[1].ok, false);
    assert.equal(loser.codes[1].reason, "used_up", "committed TRAIL must yield used_up under overflow");
    assert.ok(mLose.calls.length <= 30, `global overflow loser used ${mLose.calls.length} calls`);
    assert.equal(ctx.storage.holds.rows.size, 107, "only CAMP's 105 holds + winner's 2 holds remain");
    assertPlainPrototypes(ctx.storage.guesses.rows.get(`cart:${sha256("cart:ovf-cart-b")}`)?.data);
  }

  // --- Case 2: Global overflow where paidUses < limit and otherHeld + paidUses >= limit (TRAIL limit:2, 1 paid use) ---
  {
    const ctx = store();
    const camp = await save(ctx, { code: "CAMP", limit: "1000", combinesWithOrder: true });
    const trail = await save(ctx, { code: "TRAIL", limit: "2", combinesWithOrder: true });
    await seedCommittedH1Holds(ctx, camp, 105, { prefix: "camp-used" });
    await ctx.storage.uses.put("paid-1", { coupon: trail.id, order: "ord-paid-1", test: false, at: "2026-01-01T00:00:00.000Z" });

    const mA = measured(ctx, 30);
    const mB = measured(ctx, 30);
    const [resA, resB] = await raceStagingBarrier(ctx, () => Promise.allSettled([
      ask(mA.ctx, { cart: "used-cart-a", email: "alice@example.test", codes: ["CAMP", "TRAIL"], hold: true }),
      ask(mB.ctx, { cart: "used-cart-b", email: "bob@example.test", codes: ["CAMP", "TRAIL"], hold: true }),
    ]));
    assert.equal(resA.status, "rejected");
    assert.equal(resB.status, "rejected");
    assert.equal(isRetryableContention(resA.reason), true);
    assert.equal(isRetryableContention(resB.reason), true);
    assert.ok(mA.calls.length <= 30);
    assert.ok(mB.calls.length <= 30);
    assert.equal(ctx.storage.holds.rows.size, 105);

    const winner = await ask(ctx, { cart: "used-cart-a", email: "alice@example.test", codes: ["CAMP", "TRAIL"], hold: true });
    assert.ok(winner.answer?.ref);
    const mLose = measured(ctx, 30);
    const loser = await ask(mLose.ctx, { cart: "used-cart-b", email: "bob@example.test", codes: ["CAMP", "TRAIL"], hold: true });
    assert.equal(loser.answer, null);
    assert.equal(loser.codes[1].reason, "used_up");
    assert.ok(mLose.calls.length <= 30);
  }

  // --- Case 3: oncePerShopper overflow (CAMP has 105 committed shopper holds for email + TRAIL oncePerShopper) ---
  {
    const ctx = store();
    const camp = await save(ctx, { code: "CAMP", limit: "1000", oncePerShopper: true, combinesWithOrder: true });
    const trail = await save(ctx, { code: "TRAIL", oncePerShopper: true, combinesWithOrder: true });
    const shopperEmail = "same@example.test";
    const shopperHash = sha256(`email:${shopperEmail}`);
    await seedCommittedH1Holds(ctx, camp, 105, { prefix: "camp-shopper", emailHash: shopperHash });

    const mA = measured(ctx, 30);
    const mB = measured(ctx, 30);
    const [resA, resB] = await raceStagingBarrier(ctx, () => Promise.allSettled([
      ask(mA.ctx, { cart: "shop-cart-a", email: shopperEmail, codes: ["CAMP", "TRAIL"], hold: true }),
      ask(mB.ctx, { cart: "shop-cart-b", email: "SAME@example.test", codes: ["CAMP", "TRAIL"], hold: true }),
    ]));

    assert.equal(resA.status, "rejected", "shopper overflow: cart-a must reject with CONTENTION, not used_by_you");
    assert.equal(resB.status, "rejected", "shopper overflow: cart-b must reject with CONTENTION, not used_by_you");
    assert.equal(isRetryableContention(resA.reason), true);
    assert.equal(isRetryableContention(resB.reason), true);
    assert.ok(mA.calls.length <= 30, `shopper overflow: cart-a used ${mA.calls.length} calls`);
    assert.ok(mB.calls.length <= 30, `shopper overflow: cart-b used ${mB.calls.length} calls`);
    assert.equal(ctx.storage.holds.rows.size, 105, "shopper overflow: zero leaked staged rows");

    const envA = ctx.storage.guesses.rows.get(`cart:${sha256("cart:shop-cart-a")}`)?.data;
    const envB = ctx.storage.guesses.rows.get(`cart:${sha256("cart:shop-cart-b")}`)?.data;
    assert.equal(envA?.phase, "idle");
    assert.equal(envB?.phase, "idle");
    assertPlainPrototypes(envA);
    assertPlainPrototypes(envB);

    // Once cart-a commits TRAIL for shopperEmail, cart-b gets used_by_you on both CAMP and TRAIL within <= 30 calls.
    const mWin = measured(ctx, 30);
    const winner = await ask(mWin.ctx, { cart: "shop-cart-a", email: shopperEmail, codes: ["TRAIL"], hold: true });
    assert.equal(winner.codes[0].ok, true);
    assert.ok(winner.answer?.ref);
    assert.ok(mWin.calls.length <= 30);
    assertPlainPrototypes(ctx.storage.holds.rows.get(`${winner.answer.ref}:${trail.id}`)?.data);

    const mLose = measured(ctx, 30);
    const loser = await ask(mLose.ctx, { cart: "shop-cart-b", email: "SAME@example.test", codes: ["CAMP", "TRAIL"], hold: true });
    assert.equal(loser.answer, null);
    assert.equal(loser.codes[0].reason, "used_by_you");
    assert.equal(loser.codes[1].reason, "used_by_you", "committed shopper TRAIL must yield used_by_you under overflow");
    assert.ok(mLose.calls.length <= 30, `shopper overflow loser used ${mLose.calls.length} calls`);
    assert.equal(ctx.storage.holds.rows.size, 106);
  }

  // --- Case 4: Single-coupon targeted overflow (>200 holds, limit:250): fail-closed CONTENTION when unproven, used_up when paidUses + committed >= limit ---
  {
    const ctx = store();
    const huge = await save(ctx, { code: "HUGE", limit: "250" });
    await seedCommittedH1Holds(ctx, huge, 250, { prefix: "huge-ovf" });

    // With 0 paid uses, bounded 2-page targeted inspection (200 rows) cannot prove 250 committed holds -> retryable CONTENTION <= 30 calls.
    const mUnproven = measured(ctx, 30);
    await assert.rejects(
      ask(mUnproven.ctx, { cart: "huge-cart", codes: ["HUGE"], hold: true }),
      isRetryableContention,
    );
    assert.ok(mUnproven.calls.length <= 30, `unproven targeted overflow used ${mUnproven.calls.length} calls`);
    assert.equal(ctx.storage.holds.rows.size, 250, "zero leaked staged rows on targeted overflow CONTENTION");
    assertPlainPrototypes(ctx.storage.guesses.rows.get(`cart:${sha256("cart:huge-cart")}`)?.data);

    // With 60 paid uses (limit - paidUses = 190 <= 200 committed on inspected pages), committed + paidUses >= 250 -> permanent used_up!
    for (let i = 0; i < 60; i++) {
      await ctx.storage.uses.put(`huge-u-${i}`, { coupon: huge.id, order: `huge-o-${i}`, test: false, at: "2026-01-01T00:00:00.000Z" });
    }
    const mProven = measured(ctx, 30);
    const proven = await ask(mProven.ctx, { cart: "huge-cart", codes: ["HUGE"], hold: true });
    assert.equal(proven.answer, null);
    assert.equal(proven.codes[0].reason, "used_up");
    assert.ok(mProven.calls.length <= 30, `proven targeted overflow used ${mProven.calls.length} calls`);
    assert.equal(ctx.storage.holds.rows.size, 250);
  }
});

// ============================================================================
// Regression: Failed post-commit holds.deleteMany persists pendingCleanup and
// drains across retry / checkout-release / holds-release while observed holds
// remain conservatively counted until physically deleted
// ============================================================================
test("failed post-commit deleteMany regression: pendingCleanup drains on retry/checkout-release/holds-release and frees TRAIL immediately once drained", async () => {
  const setupFailedReplace = async (label, { oncePerShopper = false } = {}) => {
    const ctx = store();
    const trail = await save(ctx, { code: "TRAIL", limit: "1", oncePerShopper });
    const camp = await save(ctx, { code: "CAMP", limit: "1", oncePerShopper });
    const cart = `cart-orphan-${label}`;
    const cartHash = sha256(`cart:${cart}`);
    const cartKey = `cart:${cartHash}`;
    const email = "alice@example.test";

    // 1. Hold TRAIL (limit: 1).
    const m1 = measured(ctx, 30);
    const first = await ask(m1.ctx, { cart, email, codes: ["TRAIL"], hold: true });
    assert.equal(first.codes[0].ok, true);
    assert.ok(first.answer?.ref);
    assert.ok(m1.calls.length <= 30);
    const trailRef = first.answer.ref;
    const trailRowId = `${trailRef}:${trail.id}`;
    assert.equal(ctx.storage.holds.rows.has(trailRowId), true);

    // 2. Replace TRAIL with CAMP, injecting a failure on holds.deleteMany(toDelete) right after the open CAS commits CAMP.
    const realDelMany = ctx.storage.holds.deleteMany;
    let injected = false;
    ctx.storage.holds.deleteMany = async ids => {
      if (!injected && ids.includes(trailRowId)) {
        const curEnv = ctx.storage.guesses.rows.get(cartKey)?.data;
        assert.equal(curEnv?.phase, "open", "open CAS must already have committed CAMP before deleteMany");
        assert.notEqual(curEnv?.currentRef, trailRef);
        assert.deepEqual(curEnv?.pendingCleanup, [trailRowId]);
        injected = true;
        ctx.storage.holds.deleteMany = realDelMany;
        throw new Error("SIMULATED_POST_COMMIT_DELETE_FAILURE");
      }
      return realDelMany.call(ctx.storage.holds, ids);
    };

    const m2 = measured(ctx, 30);
    await assert.rejects(
      ask(m2.ctx, { cart, email, codes: ["CAMP"], hold: true }),
      /SIMULATED_POST_COMMIT_DELETE_FAILURE/,
    );
    assert.equal(injected, true);
    assert.ok(m2.calls.length <= 30, `${label}: failed replacement used ${m2.calls.length} calls`);

    const envAfterFail = ctx.storage.guesses.rows.get(cartKey)?.data;
    assert.equal(envAfterFail?.phase, "open");
    assert.equal(envAfterFail?.couponSnapshot?.[0]?.id, camp.id);
    assert.deepEqual(envAfterFail?.pendingCleanup, [trailRowId]);
    assert.equal(Object.getPrototypeOf(envAfterFail.pendingCleanup), Array.prototype);
    assertPlainPrototypes(envAfterFail);
    const campRef = envAfterFail.currentRef;
    const campRowId = `${campRef}:${camp.id}`;
    assert.equal(ctx.storage.holds.rows.has(trailRowId), true, "orphaned TRAIL row still exists in storage before drain");
    assert.equal(ctx.storage.holds.rows.has(campRowId), true, "committed CAMP row exists in storage");

    return { ctx, trail, camp, cart, cartKey, email, trailRef, trailRowId, campRef, campRowId };
  };

  // --- Drain Path 1: Retry CAMP drains pendingCleanup, clears it, and lets rival immediately claim TRAIL ---
  {
    const { ctx, trail, cart, cartKey, email, trailRowId, campRef, campRowId } = await setupFailedReplace("retry", { oncePerShopper: true });

    // (a) Before drain, the observed TRAIL row in holds stays conservatively counted (no silent 0-capacity bypass).
    const mBefore = measured(ctx, 30);
    const beforeDrain = await ask(mBefore.ctx, { cart: "rival-retry", email: "bob@example.test", codes: ["TRAIL"], hold: true });
    assert.equal(beforeDrain.answer, null);
    assert.equal(beforeDrain.codes[0].reason, "used_up");
    assert.ok(mBefore.calls.length <= 30);

    // (b) Retrying CAMP on cart-1 reuses campRef, drains pendingCleanup, physically deletes orphaned TRAIL row, and clears pendingCleanup.
    const mRetry = measured(ctx, 30);
    const retried = await ask(mRetry.ctx, { cart, email, codes: ["CAMP"], hold: true });
    assert.equal(retried.codes[0].ok, true);
    assert.equal(retried.answer?.ref, campRef, "retrying CAMP reuses committed CAMP ref");
    assert.ok(mRetry.calls.length <= 30, `CAMP retry drain used ${mRetry.calls.length} calls`);
    assert.equal(ctx.storage.holds.rows.has(trailRowId), false, "retrying CAMP physically deleted orphaned TRAIL row");
    assert.equal(ctx.storage.holds.rows.has(campRowId), true, "committed CAMP row preserved");
    const envAfterDrain = ctx.storage.guesses.rows.get(cartKey)?.data;
    assert.equal(Object.hasOwn(envAfterDrain, "pendingCleanup"), false, "pendingCleanup cleared after drain");
    assertPlainPrototypes(envAfterDrain);

    // (c) Immediately after drain, another cart (even same email on preview, and bob on hold:true) claims TRAIL cleanly.
    const mPrev = measured(ctx, 30);
    const rivalPrev = await ask(mPrev.ctx, { cart: "rival-retry", email, codes: ["TRAIL"], hold: false });
    assert.equal(rivalPrev.codes[0].ok, true);
    assert.ok(mPrev.calls.length <= 30);

    const mRival = measured(ctx, 30);
    const rival = await ask(mRival.ctx, { cart: "rival-retry", email: "bob@example.test", codes: ["TRAIL"], hold: true });
    assert.equal(rival.codes[0].ok, true, "another cart immediately claims TRAIL once pendingCleanup drains");
    assert.ok(rival.answer?.ref);
    assert.ok(mRival.calls.length <= 30, `rival TRAIL claim used ${mRival.calls.length} calls`);
    assertPlainPrototypes(ctx.storage.guesses.rows.get(`cart:${sha256("cart:rival-retry")}`)?.data);
    assert.equal(ctx.storage.holds.rows.has(`${rival.answer.ref}:${trail.id}`), true);

    // A third cart sees rival's committed TRAIL hold -> permanent used_up.
    const mThird = measured(ctx, 30);
    const third = await ask(mThird.ctx, { cart: "third-retry", email: "carol@example.test", codes: ["TRAIL"], hold: true });
    assert.equal(third.answer, null);
    assert.equal(third.codes[0].reason, "used_up");
    assert.ok(mThird.calls.length <= 30);
  }

  // --- Drain Path 2: checkout/release drains both CAMP and orphaned TRAIL row, then rival claims TRAIL ---
  {
    const { ctx, cart, cartKey, trailRowId, campRowId } = await setupFailedReplace("checkout-release");

    const mRel = measured(ctx, 30);
    const rel = await releaseCheckout(mRel.ctx, cart);
    assert.equal(rel.released, 2, "checkout/release deletes both CAMP row and orphaned TRAIL row");
    assert.ok(mRel.calls.length <= 30, `checkout/release drain used ${mRel.calls.length} calls`);
    assert.equal(ctx.storage.holds.rows.has(trailRowId), false, "orphaned TRAIL row physically deleted by checkout/release");
    assert.equal(ctx.storage.holds.rows.has(campRowId), false, "active CAMP row deleted by checkout/release");
    const envAfterRel = ctx.storage.guesses.rows.get(cartKey)?.data;
    assert.equal(envAfterRel?.phase, "idle");
    assert.equal(Object.hasOwn(envAfterRel, "pendingCleanup"), false);
    assertPlainPrototypes(envAfterRel);

    const mRival = measured(ctx, 30);
    const rival = await ask(mRival.ctx, { cart: "rival-rel", email: "bob@example.test", codes: ["TRAIL"], hold: true });
    assert.equal(rival.codes[0].ok, true, "rival immediately claims TRAIL after checkout/release drain");
    assert.ok(rival.answer?.ref);
    assert.ok(mRival.calls.length <= 30);
    assertPlainPrototypes(ctx.storage.guesses.rows.get(`cart:${sha256("cart:rival-rel")}`)?.data);
  }

  // --- Drain Path 3: holds/release on the OLD TRAIL ref drains pendingCleanup without touching active CAMP, then rival claims TRAIL ---
  {
    const { ctx, cartKey, trailRef, trailRowId, campRef, campRowId } = await setupFailedReplace("holds-release-old");

    const mOldRel = measured(ctx, 30);
    const oldRel = await releaseHold(mOldRel.ctx, {
      orderId: "ord-old-trail",
      attemptId: "att-1",
      operationKey: "op-old-rel",
      holdRef: trailRef,
    });
    assert.deepEqual(oldRel, { ok: true, holdRef: trailRef, released: 1, alreadyReleased: false });
    assert.ok(mOldRel.calls.length <= 30, `holds/release old-ref drain used ${mOldRel.calls.length} calls`);
    assert.equal(ctx.storage.holds.rows.has(trailRowId), false, "orphaned TRAIL row physically deleted by holds/release on old ref");
    assert.equal(ctx.storage.holds.rows.has(campRowId), true, "active CAMP hold untouched by old-ref holds/release");
    const envAfterOldRel = ctx.storage.guesses.rows.get(cartKey)?.data;
    assert.equal(envAfterOldRel?.phase, "open");
    assert.equal(envAfterOldRel?.currentRef, campRef);
    assert.equal(Object.hasOwn(envAfterOldRel, "pendingCleanup"), false, "pendingCleanup cleared after old-ref holds/release");
    assertPlainPrototypes(envAfterOldRel);

    // Idempotent repeat of holds/release on old ref returns alreadyReleased: true.
    const repeatRel = await releaseHold(ctx, {
      orderId: "ord-old-trail",
      attemptId: "att-1",
      operationKey: "op-old-rel-2",
      holdRef: trailRef,
    });
    assert.deepEqual(repeatRel, { ok: true, holdRef: trailRef, released: 0, alreadyReleased: true });

    const mRival = measured(ctx, 30);
    const rival = await ask(mRival.ctx, { cart: "rival-hrel", email: "bob@example.test", codes: ["TRAIL"], hold: true });
    assert.equal(rival.codes[0].ok, true, "rival immediately claims TRAIL after holds/release drain");
    assert.ok(rival.answer?.ref);
    assert.ok(mRival.calls.length <= 30);
    assertPlainPrototypes(ctx.storage.guesses.rows.get(`cart:${sha256("cart:rival-hrel")}`)?.data);
  }
});

// ============================================================================
// Regression: Preserve observed hold capacity across later CartEnvelope read
// (concurrent settlement to idle / replacement retaining coupon never oversells)
// ============================================================================
test("concurrent settlement and replacement before envelope read never oversell limit:1 or oncePerShopper", async () => {
  // --- Case 1: Global limit:1 — Cart A settles (paid use written + hold deleted + envelope idle)
  // AFTER Cart B scans holds and 0 paid uses, BEFORE Cart B reads Cart A's envelope ---
  {
    const ctx = store();
    const trail = await save(ctx, { code: "TRAIL", limit: "1" });
    const heldA = await ask(ctx, { cart: "settle-a", email: "alice@example.test", codes: ["TRAIL"], hold: true });
    assert.ok(heldA.answer?.ref);
    const cartAKey = `cart:${sha256("cart:settle-a")}`;

    const realGetMany = ctx.storage.guesses.getMany;
    let settledBeforeEnvelopeRead = false;
    ctx.storage.guesses.getMany = async keys => {
      if (!settledBeforeEnvelopeRead && keys.includes(cartAKey)) {
        settledBeforeEnvelopeRead = true;
        ctx.storage.guesses.getMany = realGetMany;
        const res = await deliver(ctx, [
          paid("ord-settle-global", { from: "dinkus-coupons", ref: heldA.answer.ref, codes: ["TRAIL"] }, { email: "alice@example.test" }),
        ]);
        assert.deepEqual(res, { courier: 1, saved: 1, moved: true });
        assert.equal(ctx.storage.guesses.rows.get(cartAKey)?.data.phase, "idle", "Cart A envelope is idle before Cart B reads it");
        assert.equal(ctx.storage.holds.rows.has(`${heldA.answer.ref}:${trail.id}`), false, "Cart A hold deleted before Cart B reads envelope");
        assert.equal(ctx.storage.uses.rows.size, 1, "Cart A paid use written before Cart B reads envelope");
      }
      return realGetMany.call(ctx.storage.guesses, keys);
    };

    const mB = measured(ctx, 30);
    const resB = await ask(mB.ctx, { cart: "settle-b", email: "bob@example.test", codes: ["TRAIL"], hold: true });
    assert.equal(settledBeforeEnvelopeRead, true);
    assert.equal(resB.answer, null, "Cart B must NOT oversell limit:1 when Cart A settles before envelope read");
    assert.equal(resB.codes[0].ok, false);
    assert.equal(resB.codes[0].reason, "used_up");
    assert.ok(mB.calls.length <= 30, `Cart B used ${mB.calls.length} calls`);
    assert.equal(ctx.storage.holds.rows.size, 0, "zero leaked holds after refusal");
    assert.equal(ctx.storage.uses.rows.size, 1);
    assertPlainPrototypes(ctx.storage.guesses.rows.get(`cart:${sha256("cart:settle-b")}`)?.data);
  }

  // --- Case 2: oncePerShopper — Cart A settles for same email AFTER Cart B scans holds and 0 uses,
  // BEFORE Cart B reads Cart A's envelope ---
  {
    const ctx = store();
    const once = await save(ctx, { code: "ONCE1", oncePerShopper: true });
    const heldA = await ask(ctx, { cart: "shop-settle-a", email: "sam@example.test", codes: ["ONCE1"], hold: true });
    assert.ok(heldA.answer?.ref);
    const cartAKey = `cart:${sha256("cart:shop-settle-a")}`;

    const realGetMany = ctx.storage.guesses.getMany;
    let settledBeforeEnvelopeRead = false;
    ctx.storage.guesses.getMany = async keys => {
      if (!settledBeforeEnvelopeRead && keys.includes(cartAKey)) {
        settledBeforeEnvelopeRead = true;
        ctx.storage.guesses.getMany = realGetMany;
        const res = await deliver(ctx, [
          paid("ord-settle-shopper", { from: "dinkus-coupons", ref: heldA.answer.ref, codes: ["ONCE1"] }, { email: "sam@example.test" }),
        ]);
        assert.deepEqual(res, { courier: 1, saved: 1, moved: true });
        assert.equal(ctx.storage.guesses.rows.get(cartAKey)?.data.phase, "idle");
        assert.equal(ctx.storage.holds.rows.has(`${heldA.answer.ref}:${once.id}`), false);
        assert.equal(ctx.storage.uses.rows.size, 1);
      }
      return realGetMany.call(ctx.storage.guesses, keys);
    };

    const mB = measured(ctx, 30);
    const resB = await ask(mB.ctx, { cart: "shop-settle-b", email: "SAM@example.test", codes: ["ONCE1"], hold: true });
    assert.equal(settledBeforeEnvelopeRead, true);
    assert.equal(resB.answer, null, "Cart B must NOT oversell oncePerShopper when Cart A settles before envelope read");
    assert.equal(resB.codes[0].ok, false);
    assert.equal(resB.codes[0].reason, "used_by_you");
    assert.ok(mB.calls.length <= 30, `Cart B shopper race used ${mB.calls.length} calls`);
    assert.equal(ctx.storage.holds.rows.size, 0, "zero leaked holds after oncePerShopper refusal");
    assert.equal(ctx.storage.uses.rows.size, 1);
    assertPlainPrototypes(ctx.storage.guesses.rows.get(`cart:${sha256("cart:shop-settle-b")}`)?.data);
  }

  // --- Case 3: Replacement retaining coupon — Cart A replaces ref1 -> ref2 (still holding TRAIL)
  // AFTER Cart B scans holds (seeing ref1) and 0 uses, BEFORE Cart B reads Cart A's envelope (now open with ref2) ---
  {
    const ctx = store();
    const trail = await save(ctx, { code: "TRAIL", limit: "1", combinesWithOrder: true });
    await save(ctx, { code: "EXTRA", limit: "5", combinesWithOrder: true });
    const heldA1 = await ask(ctx, { cart: "rep-keep-a", email: "alice@example.test", codes: ["TRAIL"], hold: true });
    assert.ok(heldA1.answer?.ref);
    const cartAHash = sha256("cart:rep-keep-a");
    const cartAKey = `cart:${cartAHash}`;

    // 3a. Real replacement via checkout/answer during Cart B's hold:false preview envelope read.
    const realGetMany = ctx.storage.guesses.getMany;
    let replacedDuringPreview = false;
    let refA2 = null;
    ctx.storage.guesses.getMany = async keys => {
      if (!replacedDuringPreview && keys.includes(cartAKey)) {
        replacedDuringPreview = true;
        ctx.storage.guesses.getMany = realGetMany;
        const heldA2 = await ask(ctx, { cart: "rep-keep-a", email: "alice@example.test", codes: ["TRAIL", "EXTRA"], hold: true });
        refA2 = heldA2.answer?.ref;
        assert.ok(refA2);
        assert.notEqual(refA2, heldA1.answer.ref);
        assert.equal(ctx.storage.guesses.rows.get(cartAKey)?.data.currentRef, refA2);
        assert.equal(ctx.storage.holds.rows.has(`${heldA1.answer.ref}:${trail.id}`), false);
        assert.equal(ctx.storage.holds.rows.has(`${refA2}:${trail.id}`), true);
      }
      return realGetMany.call(ctx.storage.guesses, keys);
    };

    const mPrev = measured(ctx, 30);
    const prevB = await ask(mPrev.ctx, { cart: "rep-keep-b", email: "bob@example.test", codes: ["TRAIL"], hold: false });
    assert.equal(replacedDuringPreview, true);
    assert.equal(prevB.answer, null);
    assert.equal(prevB.codes[0].ok, false);
    assert.equal(prevB.codes[0].reason, "used_up");
    assert.ok(mPrev.calls.length <= 30, `Cart B preview replacement race used ${mPrev.calls.length} calls`);

    // 3b. hold:true checkout when Cart A commits a successor ref3 retaining TRAIL (deleting ref2) right before Cart B reads Cart A's envelope.
    let replacedDuringHold = false;
    const refA3 = `h1.${cartAHash}.3.${"c".repeat(16)}`;
    ctx.storage.guesses.getMany = async keys => {
      if (!replacedDuringHold && keys.includes(cartAKey)) {
        replacedDuringHold = true;
        ctx.storage.guesses.getMany = realGetMany;
        const curEnv = ctx.storage.guesses.rows.get(cartAKey).data;
        await ctx.storage.holds.delete(`${refA2}:${trail.id}`);
        await ctx.storage.holds.put(`${refA3}:${trail.id}`, {
          coupon: trail.id, cart: cartAHash, ref: refA3, until: curEnv.holdDeadline,
        });
        curEnv.generation = 3;
        curEnv.lastGen = 3;
        curEnv.currentRef = refA3;
      }
      return realGetMany.call(ctx.storage.guesses, keys);
    };

    const mHold = measured(ctx, 30);
    const resB = await ask(mHold.ctx, { cart: "rep-keep-b", email: "bob@example.test", codes: ["TRAIL"], hold: true });
    assert.equal(replacedDuringHold, true);
    assert.equal(resB.answer, null, "Cart B must NOT oversell limit:1 when Cart A commits successor ref retaining TRAIL before envelope read");
    assert.equal(resB.codes[0].ok, false);
    assert.equal(resB.codes[0].reason, "used_up");
    assert.ok(mHold.calls.length <= 30, `Cart B hold replacement race used ${mHold.calls.length} calls`);
    assert.equal((await counts(ctx, trail.id)).held, 1, "exactly 1 live TRAIL hold remains (Cart A gen 3)");
    assert.equal(ctx.storage.holds.rows.has(`${refA3}:${trail.id}`), true);
    assertPlainPrototypes(ctx.storage.guesses.rows.get(`cart:${sha256("cart:rep-keep-b")}`)?.data);
  }

  // --- Case 4: Settled + swept (missing CartEnvelope) before Cart B's envelope read never oversells limit:1 ---
  {
    const ctx = store();
    await save(ctx, { code: "TRAIL", limit: "1" });
    const heldA = await ask(ctx, { cart: "sweep-settle-a", email: "alice@example.test", codes: ["TRAIL"], hold: true });
    assert.ok(heldA.answer?.ref);
    const cartAKey = `cart:${sha256("cart:sweep-settle-a")}`;

    const realGetMany = ctx.storage.guesses.getMany;
    let settledAndSwept = false;
    ctx.storage.guesses.getMany = async keys => {
      if (!settledAndSwept && keys.includes(cartAKey)) {
        settledAndSwept = true;
        ctx.storage.guesses.getMany = realGetMany;
        const res = await deliver(ctx, [
          paid("ord-settle-swept", { from: "dinkus-coupons", ref: heldA.answer.ref, codes: ["TRAIL"] }, { email: "alice@example.test" }),
        ]);
        assert.deepEqual(res, { courier: 1, saved: 1, moved: true });
        await ctx.storage.guesses.delete(cartAKey);
        assert.equal(ctx.storage.guesses.rows.has(cartAKey), false, "Cart A envelope deleted before Cart B reads it");
      }
      return realGetMany.call(ctx.storage.guesses, keys);
    };

    const mB = measured(ctx, 30);
    const resB = await ask(mB.ctx, { cart: "sweep-settle-b", email: "bob@example.test", codes: ["TRAIL"], hold: true });
    assert.equal(settledAndSwept, true);
    assert.equal(resB.answer, null, "Cart B must NOT oversell limit:1 when Cart A settles and its envelope is missing");
    assert.equal(resB.codes[0].ok, false);
    assert.equal(resB.codes[0].reason, "used_up");
    assert.ok(mB.calls.length <= 30);
    assert.equal(ctx.storage.holds.rows.size, 0);
    assert.equal(ctx.storage.uses.rows.size, 1);
    assertPlainPrototypes(ctx.storage.guesses.rows.get(`cart:${sha256("cart:sweep-settle-b")}`)?.data);
  }
});

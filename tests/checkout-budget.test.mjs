import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import plugin from "../dist/plugin.mjs";
import { owner, store, storeCode } from "./store.mjs";

const money = ["TRAIL", "CAMP", "LAKE", "PINE", "PASS"];
const shipping = "FREIGHT";
const stack = [...money, shipping];
const replacement = [...money.slice(0, -1), "RIDGE", shipping];
const multiReplacement = ["SWAP1", "SWAP2", "SWAP3", "SWAP4", "SWAP5", "SWAPSHIP"];
const lines = [{ item: "daypack", price: "10000", quantity: 1 }];
const email = "shopper@example.test";
const route = (ctx, name, input) => plugin.routes[name].handler(input, ctx);
const ask = (ctx, overrides = {}) => route(ctx, "checkout/answer", storeCode({
  cart: "original-cart", connection: "shopper-connection", email, codes: stack, lines, hold: true, ...overrides,
}));

const claimIds = ctx => [...ctx.storage.holds.rows.keys()].filter(id => id.startsWith("claim:"));
const markerEntries = ctx => [...ctx.storage.guesses.rows.entries()].filter(([id]) => id.startsWith("marker:"));
const lineageEntries = ctx => [...ctx.storage.guesses.rows.entries()]
  .filter(([id]) => id.startsWith("lineage:"))
  .map(([id, row]) => [id, structuredClone(row.data)]);
const isBudgetExceeded = err =>
  err?.name === "PluginRouteError" &&
  err?.code === "CHECKOUT_BUDGET_EXCEEDED" &&
  err?.status === 409 &&
  err?.retryable === false &&
  typeof err?.message === "string" &&
  err.message.startsWith("CHECKOUT_BUDGET_EXCEEDED:");
const isContention = err =>
  err?.name === "PluginRouteError" &&
  err?.code === "CONTENTION" &&
  err?.status === 409 &&
  typeof err?.message === "string" &&
  err.message.startsWith("CONTENTION:");

async function setup(limit = "1", extraCodes = []) {
  const ctx = store();
  const ids = new Map();
  for (const code of [...money, "RIDGE", shipping, ...extraCodes]) {
    const isShip = code === shipping || code.endsWith("SHIP");
    const result = await route(ctx, "tools/save", owner({
      code, limit, oncePerShopper: true, combinesWithOrder: true, combinesWithShipping: true,
      ...(isShip ? { discount: "none", freeShipping: true } : { discount: "percent", percent: "1" }),
    }));
    assert.equal(result.saved, true);
    ids.set(code, result.coupon.id);
  }
  return { ctx, ids };
}

function measured(ctx, budget = 30) {
  const calls = [];
  const wrap = (name, obj) => new Proxy(obj, { get(target, method) {
    const fn = target[method];
    if (typeof fn !== "function") return fn;
    return (...args) => {
      calls.push(`${name}.${method}`);
      if (calls.length > budget) throw new Error(`Exceeded ${budget} checkout storage+kv calls at ${name}.${method}`);
      return fn.apply(target, args);
    };
  } });
  return { calls, ctx: {
    ...ctx,
    kv: wrap("kv", ctx.kv),
    storage: Object.fromEntries(Object.entries(ctx.storage).map(([name, collection]) => [name, wrap(name, collection)])),
  } };
}

async function seedBulkHolds(ctx, couponIds, count, { email: holdEmail, prefix = "bulk-h" } = {}) {
  const until = new Date(Date.now() + 60 * 60_000).toISOString();
  for (let i = 0; i < count; i++) {
    const coupon = couponIds[i % couponIds.length];
    await ctx.storage.holds.put(`${prefix}-${i}`, {
      coupon, cart: `${prefix}-c-${i}`, ref: `h_${prefix}_${i}`, until, ...(holdEmail ? { email: holdEmail } : {}),
    });
  }
}

async function seedBulkUses(ctx, couponIds, count, { email: useEmail, prefix = "bulk-u" } = {}) {
  for (let i = 0; i < count; i++) {
    const coupon = couponIds[i % couponIds.length];
    await ctx.storage.uses.put(`${prefix}-${i}`, {
      coupon, order: `${prefix}-o-${i}`, test: false, at: "2026-01-01T00:00:00.000Z", ...(useEmail ? { email: useEmail } : {}),
    });
  }
}

async function checkout(ctx, label, codes, budget = 30, target = 28) {
  const meter = measured(ctx, budget);
  const { answer } = await ask(meter.ctx, { codes });
  assert.deepEqual(answer?.codes, codes);
  assert.equal(answer.ship, "free");
  assert.deepEqual(answer.lines, [{ item: "daypack", price: "10000", qty: 1, off: "500" }]);
  assert.ok(answer.ref);
  assert.ok(meter.calls.length <= target, `${label} used ${meter.calls.length} calls (target <= ${target})`);
  return { label, ref: answer.ref, calls: meter.calls.length };
}

test("five limited money codes and free shipping fit the 30-call bridge budget, even with competing holds and multi-code replacement", async t => {
  await t.test("start checkout and same-cart retry", async () => {
    const { ctx } = await setup("2");
    // Seed a competing cart holding all 6 codes so otherHeld > 0 on every code.
    await ask(ctx, { cart: "competing-cart", email: "other@example.test", codes: stack });
    const fresh = await checkout(ctx, "first hold", stack, 30, 20);
    assert.equal(fresh.calls, 20);
    t.diagnostic(`${fresh.label}: ${fresh.calls} storage calls`);
    const again = await checkout(ctx, "same-cart retry", stack, 30, 18);
    assert.equal(again.calls, 18);
    assert.equal(again.ref, fresh.ref);
    t.diagnostic(`${again.label}: ${again.calls} storage calls`);
  });
  await t.test("replace one code while the previous checkout is held", async () => {
    const { ctx, ids } = await setup();
    const prior = await checkout(ctx, "prior checkout", stack, 30, 20);
    assert.equal(prior.calls, 20);
    t.diagnostic(`${prior.label}: ${prior.calls} storage calls`);
    const next = await checkout(ctx, "replacement", replacement, 30, 22);
    assert.equal(next.calls, 22);
    assert.notEqual(next.ref, prior.ref);
    assert.equal(ctx.storage.holds.rows.size, 6);
    assert.equal([...ctx.storage.holds.rows.values()].some(row => row.data.coupon === ids.get("PASS")), false);
    const other = await ask(ctx, { cart: "other-cart", email: "other@example.test", codes: ["PASS"], hold: false });
    assert.equal(other.codes[0].ok, true);
    t.diagnostic(`${next.label}: ${next.calls} storage calls`);
  });
  await t.test("replace all six held codes at once while the previous checkout is held", async () => {
    const { ctx, ids } = await setup("1", multiReplacement);
    const prior = await checkout(ctx, "prior 6-code hold", stack, 30, 20);
    const next = await checkout(ctx, "full 6-code replacement", multiReplacement, 30, 22);
    assert.equal(next.calls, 22);
    assert.notEqual(next.ref, prior.ref);
    assert.equal(ctx.storage.holds.rows.size, 6);
    for (const code of stack) {
      assert.equal([...ctx.storage.holds.rows.values()].some(row => row.data.coupon === ids.get(code)), false);
      const other = await ask(ctx, { cart: "other-cart", email: "other@example.test", codes: [code], hold: false });
      assert.equal(other.codes[0].ok, true);
    }
    t.diagnostic(`${next.label}: ${next.calls} storage calls`);
  });
});

test("six invalid codes fit well inside the 30-call bridge budget and preserve exact CART_TRIES and CONNECTION_TRIES lockouts", async t => {
  const { ctx } = await setup();
  const sixInvalid = ["BAD1", "BAD2", "BAD3", "BAD4", "BAD5", "BAD6"];
  const m1 = measured(ctx, 30);
  const first = await ask(m1.ctx, { codes: sixInvalid });
  assert.equal(first.answer, null);
  assert.deepEqual(first.codes.map(c => c.reason), Array(6).fill("not_found"));
  assert.ok(m1.calls.length <= 28, `6 invalid codes used ${m1.calls.length} calls`);
  t.diagnostic(`6 invalid codes: ${m1.calls.length} storage calls`);

  // 6 wrong so far; 3 more leaves 9; the next batch of ["BAD10", "TRAIL"] hits CART_TRIES on BAD10 and blocks TRAIL.
  const m2 = measured(ctx, 30);
  const nine = await ask(m2.ctx, { codes: ["BAD7", "BAD8", "BAD9"] });
  assert.deepEqual(nine.codes.map(c => c.reason), ["not_found", "not_found", "not_found"]);
  const m3 = measured(ctx, 30);
  const tenth = await ask(m3.ctx, { codes: ["BAD10", "TRAIL"] });
  assert.deepEqual(tenth.codes.map(c => c.reason), ["not_found", "try_later"]);
  assert.equal(tenth.answer, null);

  // Subsequent cart on the same connection still works until CONNECTION_TRIES (50) is reached across carts.
  for (let c = 2; c <= 8; c++) {
    const res = await ask(ctx, { cart: `conn-cart-${c}`, codes: ["W1", "W2", "W3", "W4", "W5"] });
    assert.deepEqual(res.codes.map(x => x.reason), Array(5).fill("not_found"));
  }
  // 10 (cart 1) + 35 (carts 2..8) = 45 tries on connection; 6 invalid codes lock out on the 5th and refuse the 6th.
  const m4 = measured(ctx, 30);
  const boundary = await ask(m4.ctx, { cart: "conn-cart-9", codes: ["C46", "C47", "C48", "C49", "C50", "TRAIL"] });
  assert.deepEqual(boundary.codes.map(c => c.reason), ["not_found", "not_found", "not_found", "not_found", "not_found", "try_later"]);
  assert.ok(m4.calls.length <= 28);
});

test("exact 100 vs 101 pagination boundaries across holds and uses", async t => {
  await t.test("100 active holds + 100 paid uses stays on batched path (20 fresh, 22 replace)", async () => {
    const { ctx, ids } = await setup("1000");
    await seedBulkHolds(ctx, [ids.get("TRAIL")], 100);
    await seedBulkUses(ctx, [ids.get("TRAIL")], 100);
    const fresh = await checkout(ctx, "100/100 fresh", stack, 30, 20);
    assert.equal(fresh.calls, 20);

    // Replace with exactly 100 total active holds (94 other-cart + 6 own holds = 100) and 100 paid uses.
    const { ctx: rCtx, ids: rIds } = await setup("1000");
    await checkout(rCtx, "seed 6 holds", stack, 30, 20);
    await seedBulkHolds(rCtx, [rIds.get("TRAIL")], 94);
    await seedBulkUses(rCtx, [rIds.get("TRAIL")], 100);
    const replaced = await checkout(rCtx, "100/100 replace", replacement, 30, 22);
    assert.equal(replaced.calls, 22);
    t.diagnostic(`boundary 100/100: fresh=${fresh.calls}, replace=${replaced.calls}`);
  });

  await t.test("101 active holds + 100 paid uses triggers holds.hasMore only (27 fresh, 29 replace)", async () => {
    const { ctx, ids } = await setup("1000");
    await seedBulkHolds(ctx, [ids.get("TRAIL")], 101);
    await seedBulkUses(ctx, [ids.get("TRAIL")], 100);
    const fresh = await checkout(ctx, "101/100 fresh", stack, 30, 27);
    assert.equal(fresh.calls, 27);
    const replaced = await checkout(ctx, "101/100 replace", replacement, 30, 29);
    assert.equal(replaced.calls, 29);
    t.diagnostic(`boundary 101/100: fresh=${fresh.calls}, replace=${replaced.calls}`);
  });

  await t.test("100 active holds + 101 paid uses triggers uses.hasMore only (27 fresh, 29 replace)", async () => {
    const { ctx, ids } = await setup("1000");
    await seedBulkHolds(ctx, [ids.get("TRAIL")], 100);
    await seedBulkUses(ctx, [ids.get("TRAIL")], 101);
    const fresh = await checkout(ctx, "100/101 fresh", stack, 30, 27);
    assert.equal(fresh.calls, 27);

    // Replace with exactly 100 total active holds (94 other-cart + 6 own = 100) + 101 paid uses.
    const { ctx: rCtx, ids: rIds } = await setup("1000");
    await checkout(rCtx, "seed 6 holds", stack, 30, 20);
    await seedBulkHolds(rCtx, [rIds.get("TRAIL")], 94);
    await seedBulkUses(rCtx, [rIds.get("TRAIL")], 101);
    const replaced = await checkout(rCtx, "100/101 replace", replacement, 30, 29);
    assert.equal(replaced.calls, 29);
    t.diagnostic(`boundary 100/101: fresh=${fresh.calls}, replace=${replaced.calls}`);
  });

  await t.test("101 active holds + 101 paid uses triggers double overflow (preview 19, fresh/replace CHECKOUT_BUDGET_EXCEEDED <= 30)", async () => {
    const { ctx, ids } = await setup("1000");
    await seedBulkHolds(ctx, [ids.get("TRAIL")], 101);
    await seedBulkUses(ctx, [ids.get("TRAIL")], 101);

    const mPrev = measured(ctx, 30);
    const preview = await ask(mPrev.ctx, { codes: stack, hold: false });
    assert.deepEqual(preview.answer?.codes, stack);
    assert.equal(mPrev.calls.length, 19);

    const mFresh = measured(ctx, 30);
    await assert.rejects(ask(mFresh.ctx, { codes: stack, hold: true }), isBudgetExceeded);
    assert.ok(mFresh.calls.length <= 30);
    assert.deepEqual(claimIds(ctx), []);
    assert.equal(ctx.storage.holds.rows.size, 101);
    assert.deepEqual(lineageEntries(ctx), []);
    t.diagnostic(`boundary 101/101: preview=${mPrev.calls.length}, fresh=${mFresh.calls.length} (CHECKOUT_BUDGET_EXCEEDED)`);
  });
});

test("hasMore fallback in checkLimits stays under 30 calls across uses.hasMore, holds.hasMore, mixed unlimited oncePerShopper, and shopper-filtered overflow", async t => {
  await t.test("uses.hasMore on 6 limited oncePerShopper codes stays within 29 calls (fresh and replace)", async () => {
    const { ctx, ids } = await setup("150");
    await seedBulkUses(ctx, [ids.get("TRAIL")], 105);
    const fresh = await checkout(ctx, "uses.hasMore fresh", stack, 30, 27);
    assert.equal(fresh.calls, 27);
    t.diagnostic(`uses.hasMore fresh: ${fresh.calls} storage calls`);
    const replaced = await checkout(ctx, "uses.hasMore replace", replacement, 30, 29);
    assert.equal(replaced.calls, 29);
    t.diagnostic(`uses.hasMore replace: ${replaced.calls} storage calls`);
  });

  await t.test("holds.hasMore on 6 limited oncePerShopper codes stays within 29 calls and computes exact used_up", async () => {
    const { ctx, ids } = await setup("150");
    await seedBulkHolds(ctx, [ids.get("TRAIL")], 105);
    const fresh = await checkout(ctx, "holds.hasMore fresh", stack, 30, 27);
    assert.equal(fresh.calls, 27);
    t.diagnostic(`holds.hasMore fresh: ${fresh.calls} storage calls`);
    const replaced = await checkout(ctx, "holds.hasMore replace", replacement, 30, 29);
    assert.equal(replaced.calls, 29);
    t.diagnostic(`holds.hasMore replace: ${replaced.calls} storage calls`);

    await seedBulkUses(ctx, [ids.get("TRAIL")], 50);
    const over = await ask(ctx, { codes: ["TRAIL"], hold: false });
    assert.equal(over.codes[0].reason, "used_up");
  });

  await t.test("replacing 6 holds with 6 distinct oldRefs stays within 29 calls without overflow, and fails closed under single overflow", async () => {
    const { ctx, ids } = await setup("1000", multiReplacement);
    const until = new Date(Date.now() + 60 * 60_000).toISOString();
    const prior = await checkout(ctx, "seed 6-code hold", stack);
    const ownCart = [...ctx.storage.holds.rows.values()].find(row => row.data.ref === prior.ref).data.cart;
    let idx = 0;
    for (const [id, row] of ctx.storage.holds.rows.entries()) {
      if (row.data.cart === ownCart) {
        idx++;
        await ctx.storage.holds.put(id, { ...row.data, ref: `h_distinct_${idx}.${row.data.coupon}`, until });
      }
    }
    assert.equal(idx, 6);
    const replaced = await checkout(ctx, "6 distinct oldRefs replace", multiReplacement, 30, 27);
    assert.equal(replaced.calls, 27);
    assert.equal(ctx.storage.holds.rows.size, 6);
    for (const code of stack) {
      assert.equal([...ctx.storage.holds.rows.values()].some(row => row.data.coupon === ids.get(code)), false);
    }
    t.diagnostic(`6 distinct oldRefs replace (normal): ${replaced.calls} storage calls`);

    // Now seed 6 distinct refs again + single overflow (>100 paid uses): replacement exceeds 30 calls and must abort cleanly.
    idx = 0;
    for (const [id, row] of ctx.storage.holds.rows.entries()) {
      if (row.data.cart === ownCart) {
        idx++;
        await ctx.storage.holds.put(id, { ...row.data, ref: `h_distinct_b_${idx}.${row.data.coupon}`, until });
      }
    }
    const priorRows = [...ctx.storage.holds.rows.entries()].map(([id, row]) => [id, structuredClone(row.data)]);
    const priorMarkers = markerEntries(ctx).length;
    const priorLineage = lineageEntries(ctx);
    await seedBulkUses(ctx, [ids.get("TRAIL")], 105);

    const meter = measured(ctx, 30);
    await assert.rejects(ask(meter.ctx, { codes: stack, hold: true }), isBudgetExceeded);
    assert.ok(meter.calls.length <= 30, `single-overflow 6-distinct-ref replace used ${meter.calls.length} calls`);
    assert.equal(meter.calls.includes("holds.deleteMany"), false);
    assert.equal(meter.calls.includes("holds.putMany"), false);
    assert.deepEqual(claimIds(ctx), []);
    assert.equal(markerEntries(ctx).length, priorMarkers, "no new fence markers written on rejected replacement");
    assert.deepEqual(lineageEntries(ctx), priorLineage, "lineage must not be mutated on rejected replacement");
    for (const [id, data] of priorRows) {
      assert.deepEqual(ctx.storage.holds.rows.get(id)?.data, data);
    }
    t.diagnostic(`6 distinct oldRefs replace (uses.hasMore): ${meter.calls.length} storage calls (CHECKOUT_BUDGET_EXCEEDED)`);
  });

  await t.test("unlimited oncePerShopper coupon with >100 paid uses and >100 active holds does not poison 5 limited codes", async () => {
    const { ctx } = await setup("10");
    const welcome = await route(ctx, "tools/save", owner({
      code: "WELCOME", oncePerShopper: true, combinesWithOrder: true, combinesWithShipping: true,
      discount: "percent", percent: "1",
    }));
    assert.equal(welcome.saved, true);
    const welcomeId = welcome.coupon.id;
    await seedBulkUses(ctx, [welcomeId], 105, { email: "other-shopper-hash", prefix: "w-u" });
    await seedBulkHolds(ctx, [welcomeId], 105, { email: "other-shopper-hash", prefix: "w-h" });
    const mixed = [...money.slice(0, 4), "WELCOME", shipping];
    const fresh = await checkout(ctx, "mixed unlimited+limited fresh", mixed, 30, 24);
    t.diagnostic(`mixed unlimited+limited (>100 uses + >100 holds) fresh: ${fresh.calls} storage calls`);
    const replaced = await checkout(ctx, "mixed unlimited+limited replace", [...money.slice(0, 5), shipping], 30, 24);
    t.diagnostic(`mixed unlimited+limited (>100 uses + >100 holds) replace: ${replaced.calls} storage calls`);
  });

  await t.test("shopper-filtered overflow (>100 active holds and >100 uses for same shopper) stays exact and within 30 calls", async () => {
    const { ctx, ids } = await setup("1000");
    // Capture the exact hashed email used by checkout for shopper@example.test.
    const probe = await ask(ctx, { cart: "probe-cart", codes: ["TRAIL"], hold: true });
    assert.ok(probe.answer?.ref);
    const hashedEmail = [...ctx.storage.holds.rows.values()].find(row => row.data.ref === probe.answer.ref).data.email;
    await route(ctx, "checkout/release", storeCode({ cart: "probe-cart" }));

    const welcome = await route(ctx, "tools/save", owner({
      code: "WELCOME", oncePerShopper: true, combinesWithOrder: true, combinesWithShipping: true,
      discount: "percent", percent: "1",
    }));
    assert.equal(welcome.saved, true);
    await seedBulkHolds(ctx, [ids.get("TRAIL")], 105, { email: hashedEmail, prefix: "sh-h" });
    await seedBulkUses(ctx, [welcome.coupon.id], 105, { email: hashedEmail, prefix: "sh-u" });

    const m1 = measured(ctx, 30);
    const res = await ask(m1.ctx, { codes: ["TRAIL", "WELCOME"], hold: true });
    assert.equal(res.answer, null);
    assert.deepEqual(res.codes.map(c => c.reason), ["used_by_you", "used_by_you"]);
    assert.ok(m1.calls.length <= 30, `shopper-filtered overflow used ${m1.calls.length} calls`);
    assert.deepEqual(claimIds(ctx), []);
    t.diagnostic(`shopper-filtered overflow (2 codes): ${m1.calls.length} storage calls`);
  });
});

test("1..6 limited codes matrix across no overflow, single overflow, and simultaneous double overflow (concentrated and distributed)", async t => {
  const codeSets = [
    ["TRAIL"],
    ["TRAIL", "CAMP"],
    ["TRAIL", "CAMP", "LAKE"],
    ["TRAIL", "CAMP", "LAKE", "PINE"],
    ["TRAIL", "CAMP", "LAKE", "PINE", "FREIGHT"],
    stack,
  ];
  const replaceSets = [
    ["RIDGE"],
    ["TRAIL", "RIDGE"],
    ["TRAIL", "CAMP", "RIDGE"],
    ["TRAIL", "CAMP", "LAKE", "RIDGE"],
    ["TRAIL", "CAMP", "LAKE", "PINE", "RIDGE"],
    replacement,
  ];

  await t.test("1..6 limited codes under no overflow and single overflow (holds.hasMore / uses.hasMore)", async () => {
    for (const mode of ["none", "holds", "uses"]) {
      for (let count = 1; count <= 6; count++) {
        const codes = codeSets[count - 1];
        const nextCodes = replaceSets[count - 1];
        const { ctx, ids } = await setup("1000");
        if (mode === "holds") await seedBulkHolds(ctx, [ids.get(codes[0])], 105);
        if (mode === "uses") await seedBulkUses(ctx, [ids.get(codes[0])], 105);

        const mFresh = measured(ctx, 30);
        const fresh = await ask(mFresh.ctx, { codes, hold: true });
        assert.deepEqual(fresh.answer?.codes, codes);
        assert.ok(fresh.answer?.ref);
        assert.ok(mFresh.calls.length <= 27);
        assert.deepEqual(claimIds(ctx), []);

        const mRetry = measured(ctx, 30);
        const retry = await ask(mRetry.ctx, { codes, hold: true });
        assert.equal(retry.answer?.ref, fresh.answer.ref);
        assert.ok(mRetry.calls.length <= 25);
        assert.deepEqual(claimIds(ctx), []);

        // Ensure replacement itself exercises the exact same overflow mode.
        if (mode === "holds" && count === 1) await seedBulkHolds(ctx, [ids.get(nextCodes[0])], 105, { prefix: "rep-h" });
        if (mode === "uses" && count === 1) await seedBulkUses(ctx, [ids.get(nextCodes[0])], 105, { prefix: "rep-u" });
        const mRep = measured(ctx, 30);
        const rep = await ask(mRep.ctx, { codes: nextCodes, hold: true });
        assert.deepEqual(rep.answer?.codes, nextCodes);
        assert.notEqual(rep.answer?.ref, fresh.answer.ref);
        assert.ok(mRep.calls.length <= 29);
        assert.deepEqual(claimIds(ctx), []);
      }
    }
  });

  await t.test("1..6 limited codes under simultaneous double overflow: preview, fresh hold, same-cart retry, and replacement", async () => {
    for (const distribution of ["concentrated", "distributed"]) {
      for (let count = 1; count <= 6; count++) {
        const codes = codeSets[count - 1];
        const nextCodes = replaceSets[count - 1];

        // 1) Preview + fresh hold + same-cart retry on fresh cart
        const { ctx, ids } = await setup("1000");
        const targetIds = distribution === "concentrated" ? [ids.get("TRAIL")] : codes.map(c => ids.get(c));
        await seedBulkHolds(ctx, targetIds, 105);
        await seedBulkUses(ctx, targetIds, 105);

        const mPrev = measured(ctx, 30);
        const prev = await ask(mPrev.ctx, { codes, hold: false });
        assert.deepEqual(prev.answer?.codes, codes);
        assert.ok(mPrev.calls.length <= 30);
        if (count === 6) assert.equal(mPrev.calls.length, 19);

        const mFresh = measured(ctx, 30);
        let freshOutcome;
        if (count <= 5) {
          const fresh = await ask(mFresh.ctx, { codes, hold: true });
          assert.deepEqual(fresh.answer?.codes, codes);
          assert.ok(fresh.answer?.ref);
          assert.ok(mFresh.calls.length <= 30);
          assert.deepEqual(claimIds(ctx), []);
          freshOutcome = `ok(${mFresh.calls.length})`;

          // Same-cart retry under double overflow
          const mRetry = measured(ctx, 30);
          const retry = await ask(mRetry.ctx, { codes, hold: true });
          assert.equal(retry.answer?.ref, fresh.answer.ref);
          assert.ok(mRetry.calls.length <= 30);
          assert.deepEqual(claimIds(ctx), []);
          freshOutcome += ` retry=ok(${mRetry.calls.length})`;
        } else {
          await assert.rejects(ask(mFresh.ctx, { codes, hold: true }), isBudgetExceeded);
          assert.ok(mFresh.calls.length <= 30);
          assert.deepEqual(claimIds(ctx), []);
          assert.equal(ctx.storage.holds.rows.size, 105, "no holds written on fresh double-overflow rejection");
          assert.deepEqual(lineageEntries(ctx), [], "no lineage written on fresh double-overflow rejection");
          freshOutcome = `CHECKOUT_BUDGET_EXCEEDED(${mFresh.calls.length})`;
        }

        // 2) Replacement from an existing held checkout (seeded prior to overflow)
        const { ctx: rCtx, ids: rIds } = await setup("1000");
        const prior = await ask(rCtx, { codes, hold: true });
        assert.ok(prior.answer?.ref);
        const priorRows = [...rCtx.storage.holds.rows.entries()].map(([id, row]) => [id, structuredClone(row.data)]);
        const priorLineage = lineageEntries(rCtx);
        const priorMarkers = markerEntries(rCtx).length;

        const rTargetIds = distribution === "concentrated" ? [rIds.get(nextCodes[0])] : nextCodes.map(c => rIds.get(c));
        await seedBulkHolds(rCtx, rTargetIds, 105);
        await seedBulkUses(rCtx, rTargetIds, 105);

        const mRep = measured(rCtx, 30);
        let repOutcome;
        if (count <= 4) {
          const rep = await ask(mRep.ctx, { codes: nextCodes, hold: true });
          assert.deepEqual(rep.answer?.codes, nextCodes);
          assert.notEqual(rep.answer?.ref, prior.answer.ref);
          assert.ok(mRep.calls.length <= 30);
          assert.deepEqual(claimIds(rCtx), []);
          repOutcome = `ok(${mRep.calls.length})`;
        } else {
          await assert.rejects(ask(mRep.ctx, { codes: nextCodes, hold: true }), isBudgetExceeded);
          assert.ok(mRep.calls.length <= 30);
          if (count === 5) assert.equal(mRep.calls.length, 27);
          assert.equal(mRep.calls.includes("holds.deleteMany"), false);
          assert.equal(mRep.calls.includes("holds.putMany"), false);
          assert.deepEqual(claimIds(rCtx), []);
          assert.equal(markerEntries(rCtx).length, priorMarkers, "no fence markers written on rejected replacement");
          assert.deepEqual(lineageEntries(rCtx), priorLineage, "lineage must remain unchanged on rejected replacement");
          assert.equal(rCtx.storage.holds.rows.size, 105 + priorRows.length);
          for (const [id, data] of priorRows) {
            assert.deepEqual(rCtx.storage.holds.rows.get(id)?.data, data);
          }
          repOutcome = `CHECKOUT_BUDGET_EXCEEDED(${mRep.calls.length})`;
        }

        t.diagnostic(`double-overflow [${distribution}] ${count} codes: preview=${mPrev.calls.length}, fresh=${freshOutcome}, replace=${repOutcome}`);
      }
    }
  });

  await t.test("6-code same-cart retry under double overflow rejects cleanly within 30 calls and leaves prior hold intact", async () => {
    const { ctx, ids } = await setup("1000");
    const prior = await checkout(ctx, "seed 6-code hold", stack);
    const priorRows = [...ctx.storage.holds.rows.entries()].map(([id, row]) => [id, structuredClone(row.data)]);
    const priorLineage = lineageEntries(ctx);
    await seedBulkHolds(ctx, [ids.get("TRAIL")], 105);
    await seedBulkUses(ctx, [ids.get("TRAIL")], 105);

    const meter = measured(ctx, 30);
    await assert.rejects(ask(meter.ctx, { codes: stack, hold: true }), isBudgetExceeded);
    assert.ok(meter.calls.length <= 30);
    assert.deepEqual(claimIds(ctx), []);
    assert.deepEqual(lineageEntries(ctx), priorLineage);
    for (const [id, data] of priorRows) {
      assert.deepEqual(ctx.storage.holds.rows.get(id)?.data, data);
    }
    t.diagnostic(`double-overflow 6-code same-cart retry: ${meter.calls.length} calls (CHECKOUT_BUDGET_EXCEEDED)`);
  });
});

test("budget exhaustion at claim acquisition and each pre-mutation admission point rejects with CHECKOUT_BUDGET_EXCEEDED and zero mutations", async t => {
  await t.test("claim acquisition exhaustion releases already-acquired claims and preserves prior holds", async () => {
    const { ctx, ids } = await setup("1000");
    const big = await route(ctx, "tools/save", owner({
      code: "BIG", limit: "1", oncePerShopper: true, combinesWithOrder: true, combinesWithShipping: true,
      discount: "percent", percent: "50", appliesTo: "products", ids: ["daypack"],
    }));
    const small = await route(ctx, "tools/save", owner({
      code: "SMALL", limit: "1000", oncePerShopper: true, combinesWithOrder: true, combinesWithShipping: true,
      discount: "percent", percent: "10", appliesTo: "products", ids: ["daypack"],
    }));
    assert.equal(big.saved && small.saved, true);
    // Use up BIG via a paid use so pass 1 refuses BIG in Phase 2 (after all 5 Phase 1 + Phase 2 counts) and revives SMALL on pass 2.
    await ctx.storage.uses.put("big-paid-use", {
      coupon: big.coupon.id, order: "big-order", test: false, at: "2026-01-01T00:00:00.000Z",
    });
    // Seed 21 expired own holds so ownCache.hasMore triggers during pass 1, leaving insufficient
    // budget for pass 2 claim acquisition on SMALL while keeping all 5 pass-1 claim releases reserved.
    const probe = await ask(ctx, { cart: "original-cart", codes: ["TRAIL"], hold: true });
    assert.ok(probe.answer?.ref);
    const ownCartHash = [...ctx.storage.holds.rows.values()].find(row => row.data.ref === probe.answer.ref).data.cart;
    await route(ctx, "checkout/release", storeCode({ cart: "original-cart" }));
    for (let i = 0; i < 21; i++) {
      await ctx.storage.holds.put(`exp-own-${i}`, {
        coupon: ids.get("TRAIL"), cart: ownCartHash, ref: `h_exp_${i}`, until: "2000-01-01T00:00:00.000Z",
      });
    }
    await seedBulkHolds(ctx, [ids.get("CAMP"), ids.get("LAKE")], 105);
    await seedBulkUses(ctx, [ids.get("CAMP")], 105);

    const meter = measured(ctx, 30);
    await assert.rejects(
      ask(meter.ctx, { codes: ["BIG", "SMALL", "CAMP", "LAKE", "PINE", "FREIGHT"], hold: true }),
      isBudgetExceeded,
    );
    assert.ok(meter.calls.length <= 30, `claim exhaustion used ${meter.calls.length} calls`);
    // Verify pass-2 claim loop was reached (5 claims acquired in pass 1, 5 released in finally, 0 for SMALL).
    const casCount = meter.calls.filter(c => c === "holds.compareAndSet").length;
    const delCount = meter.calls.filter(c => c === "holds.compareAndDelete").length;
    assert.equal(casCount, 5, `expected 5 pass-1 claims before pass-2 claim exhaustion, saw ${casCount}`);
    assert.equal(delCount, 5, `expected all 5 claims released in finally, saw ${delCount}`);
    assert.deepEqual(claimIds(ctx), [], "all acquired claims must be released");
    assert.equal(markerEntries(ctx).length, 0, "no markers written");
    t.diagnostic(`pass-2 claim acquisition exhaustion: ${meter.calls.length} storage calls (CHECKOUT_BUDGET_EXCEEDED)`);
  });

  await t.test("pre-fence admission guard aborts before writing any fence marker when lineage is already clean", async () => {
    const { ctx, ids } = await setup("1000");
    const fiveCodes = [...money.slice(0, 4), shipping];
    const fiveReplacement = [...money.slice(0, 3), "RIDGE", shipping];
    // Pre-seed live lineage for RIDGE on original-cart by holding RIDGE first, then replacing with fiveCodes.
    const seed = await ask(ctx, { codes: ["RIDGE"], hold: true });
    assert.ok(seed.answer?.ref);
    const prior = await ask(ctx, { codes: fiveCodes, hold: true });
    assert.ok(prior.answer?.ref);
    const priorRows = [...ctx.storage.holds.rows.entries()].map(([id, row]) => [id, structuredClone(row.data)]);
    const priorMarkers = markerEntries(ctx).length;
    const priorLineage = lineageEntries(ctx);

    await seedBulkHolds(ctx, [ids.get("TRAIL")], 105);
    await seedBulkUses(ctx, [ids.get("TRAIL")], 105);

    // Now all 5 incoming codes already have live lineage, so ensureLineage is clean, and hold() hits the pre-fence guard.
    const meter = measured(ctx, 30);
    await assert.rejects(ask(meter.ctx, { codes: fiveReplacement, hold: true }), isBudgetExceeded);
    assert.ok(meter.calls.length <= 30, `pre-fence guard used ${meter.calls.length} calls`);
    assert.equal(meter.calls.includes("holds.deleteMany"), false);
    assert.equal(meter.calls.includes("holds.putMany"), false);
    assert.equal(markerEntries(ctx).length, priorMarkers, "no fence marker may be written when replacement cannot fit");
    assert.deepEqual(lineageEntries(ctx), priorLineage);
    assert.deepEqual(claimIds(ctx), []);
    for (const [id, data] of priorRows) {
      assert.deepEqual(ctx.storage.holds.rows.get(id)?.data, data);
    }
    t.diagnostic(`pre-fence guard (clean lineage, 5-code replace): ${meter.calls.length} storage calls (CHECKOUT_BUDGET_EXCEEDED)`);
  });

  await t.test("genuine CAS collision still returns CONTENTION (not CHECKOUT_BUDGET_EXCEEDED) and preserves successor claims", async () => {
    const { ctx, ids } = await setup("1000");
    // Seed an active foreign claim on TRAIL.
    const trailClaimId = `claim:${ids.get("TRAIL")}`;
    const foreignUntil = new Date(Date.now() + 60_000).toISOString();
    await ctx.storage.holds.put(trailClaimId, { coupon: "", cart: "", ref: "", until: foreignUntil });

    const meter = measured(ctx, 30);
    await assert.rejects(ask(meter.ctx, { codes: stack, hold: true }), isContention);
    assert.ok(meter.calls.length <= 30);
    // Foreign claim must still be intact; any other claims acquired by this request must be released.
    assert.deepEqual(claimIds(ctx), [trailClaimId]);
    assert.equal(ctx.storage.holds.rows.get(trailClaimId)?.data.until, foreignUntil);

    // Also verify revision-checked release during budget exhaustion never deletes a successor claim.
    await ctx.storage.holds.delete(trailClaimId);
    await seedBulkHolds(ctx, [ids.get("TRAIL")], 105);
    await seedBulkUses(ctx, [ids.get("TRAIL")], 105);
    const origDelete = ctx.storage.holds.compareAndDelete;
    const successorUntil = "2099-01-01T00:00:00.000Z";
    ctx.storage.holds.compareAndDelete = async (id, revision) => {
      if (id === trailClaimId) {
        // Simulate a successor replacing the claim right before our finally release runs.
        await ctx.storage.holds.put(id, { coupon: "", cart: "", ref: "", until: successorUntil });
      }
      return origDelete.call(ctx.storage.holds, id, revision);
    };
    const m2 = measured(ctx, 30);
    await assert.rejects(ask(m2.ctx, { codes: stack, hold: true }), isBudgetExceeded);
    ctx.storage.holds.compareAndDelete = origDelete;
    assert.ok(m2.calls.length <= 30);
    assert.equal(ctx.storage.holds.rows.get(trailClaimId)?.data.until, successorUntil, "revision-checked release must protect successor claim");
    assert.deepEqual(claimIds(ctx), [trailClaimId], "all other claims released");
  });
});

test("availability ignores only this cart's live holds, and paid and TEST uses keep their meaning", async () => {
  const { ctx, ids } = await setup("2");
  const mail = "different@example.test";
  const byOther = await ask(ctx, { cart: "other-cart", email: mail, codes: ["TRAIL"] });
  const original = await ask(ctx, { codes: ["TRAIL"] });
  assert.ok(byOther.answer.ref && original.answer.ref);

  // A checkout using a different email cannot subtract this cart's hold from that email's count.
  const refused = await ask(ctx, { email: mail, codes: ["TRAIL"] });
  assert.equal(refused.codes[0].reason, "used_by_you");
  assert.equal(refused.answer, null);
  const noEmail = await ask(ctx, { email: undefined, codes: ["TRAIL"] });
  assert.equal(noEmail.codes[0].reason, "needs_email");
  const full = await ask(ctx, { cart: "third-cart", email: undefined, codes: ["TRAIL"] });
  assert.equal(full.codes[0].reason, "used_up", "total use refusal still comes before the missing-email refusal");
  const retry = await ask(ctx, { codes: ["TRAIL"] });
  assert.equal(retry.answer.ref, original.answer.ref);

  // Expired own holds are not a credit against a valid hold and a paid use on another cart.
  const ownRow = [...ctx.storage.holds.rows.values()].find(row => row.data.ref === original.answer.ref);
  const heldEmail = ownRow.data.email;
  ownRow.data.until = "2000-01-01T00:00:00.000Z";
  const use = { coupon: ids.get("TRAIL"), email: heldEmail, at: "2026-01-01T00:00:00.000Z" };
  await ctx.storage.uses.put("fixture-test", { ...use, order: "fixture-test", test: true });
  const preview = await ask(ctx, { codes: ["TRAIL"], hold: false });
  assert.equal(preview.codes[0].ok, true);
  await ctx.storage.uses.put("fixture-paid", { ...use, order: "fixture-paid", test: false });
  const usedUp = await ask(ctx, { codes: ["TRAIL"], hold: false });
  assert.equal(usedUp.codes[0].reason, "used_up");
  await route(ctx, "checkout/release", storeCode({ cart: "other-cart" }));
  const usedByShopper = await ask(ctx, { codes: ["TRAIL"], hold: false });
  assert.equal(usedByShopper.codes[0].reason, "used_by_you");
});

test("an extra stored hold on this cart still uses the exact counts", async () => {
  const { ctx } = await setup("2");
  const original = await ask(ctx, { codes: ["TRAIL"] });
  const own = [...ctx.storage.holds.rows.values()].find(row => row.data.ref === original.answer.ref);
  await ctx.storage.holds.put("extra-own-row", own.data);
  const mine = await ask(ctx, { codes: ["TRAIL"], hold: false });
  assert.equal(mine.codes[0].ok, true);
  const other = await ask(ctx, { cart: "third-cart", codes: ["TRAIL"], hold: false });
  assert.equal(other.codes[0].reason, "used_up");
});

test("holds.hasMore fallback still completes every hold read before any uses read so a mid-fallback settlement never undercounts", async () => {
  const { ctx, ids } = await setup("105");
  const trailId = ids.get("TRAIL");
  await seedBulkHolds(ctx, [trailId], 105);

  // Intercept holds.count: right before the fallback counts holds, simulate the courier settling bulk-h-0
  // in inbox.ts order (write paid use FIRST, then delete the hold). Because Phase 2 uses reads must not start
  // until Phase 1 hold fallbacks finish, checkout MUST still observe 104 holds + 1 paid use = 105 -> used_up.
  const origCount = ctx.storage.holds.count;
  let settled = false;
  ctx.storage.holds.count = async where => {
    if (!settled && where?.coupon === trailId) {
      settled = true;
      await ctx.storage.uses.put("settled-o-0", { coupon: trailId, order: "settled-o-0", test: false, at: "2026-01-01T00:00:00.000Z" });
      await ctx.storage.holds.delete("bulk-h-0");
    }
    return origCount.call(ctx.storage.holds, where);
  };

  const meter = measured(ctx, 30);
  const res = await ask(meter.ctx, { codes: ["TRAIL"], hold: false });
  ctx.storage.holds.count = origCount;

  assert.equal(settled, true, "expected holds.count fallback to run and trigger mid-fallback settlement");
  assert.equal(res.codes[0].ok, false);
  assert.equal(res.codes[0].reason, "used_up");
  assert.equal(res.answer, null);

  // Verify strict ordering: no holds.* call occurred after the first uses.* call.
  const firstUse = meter.calls.findIndex(call => call.startsWith("uses."));
  const lastHold = meter.calls.findLastIndex(call => call.startsWith("holds."));
  assert.ok(firstUse !== -1, "expected uses.* read in Phase 2");
  assert.ok(lastHold < firstUse, `expected all holds reads before uses reads, saw: ${meter.calls.join(", ")}`);
});

test("replacement reserves batched marker fallback read before writing lineage or fencing outgoing refs", async () => {
  const { ctx, ids } = await setup("150");
  const cartHash = createHash("sha256").update("cart:original-cart").digest("hex");
  const emailHash = createHash("sha256").update(`email:${email}`).digest("hex");
  await seedBulkUses(ctx, [ids.get("TRAIL")], 101);
  // Seed two distinct outgoing hold references on this cart, with one pre-existing non-pinned marker
  // (as left by an interrupted release/replacement) and an incoming coupon ("RIDGE") needing a new lineage entry.
  const until = new Date(Date.now() + 30 * 60_000).toISOString();
  const refA = `h_old_a.${ids.get("TRAIL")}`;
  const refB = `h_old_b.${ids.get("CAMP")}`;
  await ctx.storage.holds.put(`${cartHash}:${ids.get("TRAIL")}`, { coupon: ids.get("TRAIL"), cart: cartHash, ref: refA, email: emailHash, until });
  await ctx.storage.holds.put(`${cartHash}:${ids.get("CAMP")}`, { coupon: ids.get("CAMP"), cart: cartHash, ref: refB, email: emailHash, until });
  const markerKeyA = `marker:${createHash("sha256").update(refA).digest("hex")}`;
  await ctx.storage.guesses.put(markerKeyA, {
    wrong: 0, blocked: false, until,
    marker: { state: "replaced", orderId: cartHash, at: new Date().toISOString() },
  });

  const beforeHolds = [...ctx.storage.holds.rows.entries()].map(([id, row]) => [id, structuredClone(row.data)]);
  const beforeMarkers = markerEntries(ctx).map(([id, row]) => [id, structuredClone(row.data)]);
  const beforeLineage = lineageEntries(ctx);

  // Six limited codes with single uses overflow + 2 outgoing refs + new lineage write would exceed 30 calls
  // once the reserved batched marker fallback read is counted, so it must fail closed before ANY mutation.
  const meter = measured(ctx, 30);
  await assert.rejects(() => ask(meter.ctx, { codes: replacement }), isBudgetExceeded);
  assert.ok(meter.calls.length <= 30, `expected <= 30 calls, got ${meter.calls.length}`);
  assert.deepEqual(claimIds(ctx), [], "all claims must be released");
  assert.deepEqual(lineageEntries(ctx), beforeLineage, "lineage must not be mutated before budget refusal");
  assert.deepEqual(
    markerEntries(ctx).map(([id, row]) => [id, structuredClone(row.data)]),
    beforeMarkers,
    "outgoing ref markers must not be fenced before budget refusal",
  );
  assert.deepEqual(
    [...ctx.storage.holds.rows.entries()].map(([id, row]) => [id, structuredClone(row.data)]),
    beforeHolds,
    "prior cart holds must remain intact after budget refusal",
  );

  // With 1 outgoing ref (already marked), the batched guesses.getMany fits inside the exact 30-call budget.
  await ctx.storage.holds.delete(`${cartHash}:${ids.get("CAMP")}`);
  const oneRefMeter = measured(ctx, 30);
  const ok = await ask(oneRefMeter.ctx, { codes: replacement });
  assert.ok(ok.answer?.ref);
  assert.ok(oneRefMeter.calls.length <= 30, `expected <= 30 calls for 1-ref replacement, got ${oneRefMeter.calls.length}`);
  assert.equal(oneRefMeter.calls.filter(c => c === "guesses.get").length, 0, "marker fallback must use guesses.getMany");
});

test("replacement with multiple existing non-pinned markers uses one batched guesses.getMany and still refuses pinned markers", async () => {
  const { ctx, ids } = await setup("10");
  const cartHash = createHash("sha256").update("cart:original-cart").digest("hex");
  const emailHash = createHash("sha256").update(`email:${email}`).digest("hex");
  const until = new Date(Date.now() + 30 * 60_000).toISOString();
  const refA = `h_multi_a.${ids.get("TRAIL")}`;
  const refB = `h_multi_b.${ids.get("CAMP")}`;
  await ctx.storage.holds.put(`${cartHash}:${ids.get("TRAIL")}`, { coupon: ids.get("TRAIL"), cart: cartHash, ref: refA, email: emailHash, until });
  await ctx.storage.holds.put(`${cartHash}:${ids.get("CAMP")}`, { coupon: ids.get("CAMP"), cart: cartHash, ref: refB, email: emailHash, until });
  const keyA = `marker:${createHash("sha256").update(refA).digest("hex")}`;
  const keyB = `marker:${createHash("sha256").update(refB).digest("hex")}`;
  await ctx.storage.guesses.put(keyA, { wrong: 0, blocked: false, until, marker: { state: "replaced", orderId: cartHash, at: new Date().toISOString() } });
  await ctx.storage.guesses.put(keyB, { wrong: 0, blocked: false, until, marker: { state: "released", orderId: cartHash, at: new Date().toISOString() } });

  const meter = measured(ctx, 30);
  const res = await ask(meter.ctx, { codes: replacement });
  assert.ok(res.answer?.ref);
  assert.ok(meter.calls.length <= 28, `expected <= 28 calls with batched marker check, got ${meter.calls.length}`);
  assert.equal(meter.calls.filter(c => c === "guesses.get").length, 0, "marker fallback must use guesses.getMany, not per-ref guesses.get");

  // Now verify a pinned marker among multiple outgoing refs is still rejected cleanly.
  const pinnedCartHash = createHash("sha256").update("cart:pinned-cart").digest("hex");
  const pinnedEmail = "pinned-shopper@example.test";
  const pinnedEmailHash = createHash("sha256").update(`email:${pinnedEmail}`).digest("hex");
  const refC = `h_pinned_c.${ids.get("TRAIL")}`;
  const refD = `h_pinned_d.${ids.get("CAMP")}`;
  await ctx.storage.holds.put(`${pinnedCartHash}:${ids.get("TRAIL")}`, { coupon: ids.get("TRAIL"), cart: pinnedCartHash, ref: refC, email: pinnedEmailHash, until });
  await ctx.storage.holds.put(`${pinnedCartHash}:${ids.get("CAMP")}`, { coupon: ids.get("CAMP"), cart: pinnedCartHash, ref: refD, email: pinnedEmailHash, until });
  const keyC = `marker:${createHash("sha256").update(refC).digest("hex")}`;
  const keyD = `marker:${createHash("sha256").update(refD).digest("hex")}`;
  await ctx.storage.guesses.put(keyC, { wrong: 0, blocked: false, until, marker: { state: "replaced", orderId: pinnedCartHash, at: new Date().toISOString() } });
  await ctx.storage.guesses.put(keyD, { wrong: 0, blocked: false, until, marker: { state: "pinned", orderId: "ord-1", at: new Date().toISOString() } });
  await assert.rejects(
    () => ask(ctx, { cart: "pinned-cart", email: pinnedEmail, codes: replacement }),
    err => err?.name === "PluginRouteError" && err?.code === "HOLD_PINNED" && err?.status === 409,
  );
});

test("email-probe throttling stays inside the 30-call bridge budget and fails closed on OverBudget with zero leaked claims", async () => {
  const { ctx, ids } = await setup("1000");
  const usedEmailHash = createHash("sha256").update(`email:${email}`).digest("hex");
  await ctx.storage.uses.put("probe-used-trail", {
    coupon: ids.get("TRAIL"), order: "probe-ord", email: usedEmailHash, test: false, at: "2026-01-01T00:00:00.000Z",
  });

  // Normal volume: 6 limited oncePerShopper codes with used_by_you + hold:true stays well inside 30 calls.
  const mNormal = measured(ctx, 30);
  const resNormal = await ask(mNormal.ctx, { cart: "probe-budget-1", codes: stack, hold: true });
  assert.equal(resNormal.answer, null);
  assert.equal(resNormal.codes[0].reason, "used_by_you");
  assert.ok(mNormal.calls.length <= 25, `expected <= 25 calls on normal used_by_you probe, got ${mNormal.calls.length}`);
  assert.deepEqual(claimIds(ctx), []);

  // Single overflow (>100 paid uses): 6 limited oncePerShopper codes with used_by_you + hold:true still fits within 30 calls.
  await seedBulkUses(ctx, [ids.get("CAMP")], 105);
  const mSingle = measured(ctx, 30);
  const resSingle = await ask(mSingle.ctx, { cart: "probe-budget-2", codes: stack, hold: true });
  assert.equal(resSingle.answer, null);
  assert.equal(resSingle.codes[0].reason, "used_by_you");
  assert.ok(mSingle.calls.length <= 30, `expected <= 30 calls on single-overflow used_by_you probe, got ${mSingle.calls.length}`);
  assert.deepEqual(claimIds(ctx), []);

  // Double overflow (>100 holds and >100 uses) with 5 limited oncePerShopper codes hits OverBudget inside recordEmailProbe:
  // must fail closed with CHECKOUT_BUDGET_EXCEEDED, write zero partial guesses rows, and release all 5 acquired claims within 30 calls.
  await seedBulkHolds(ctx, [ids.get("CAMP")], 105);
  const fiveCodes = ["TRAIL", "CAMP", "LAKE", "PINE", "FREIGHT"];
  const beforeGuesses = [...ctx.storage.guesses.rows.entries()].map(([id, row]) => [id, structuredClone(row.data)]);
  const mOver = measured(ctx, 30);
  await assert.rejects(ask(mOver.ctx, { cart: "probe-budget-3", codes: fiveCodes, hold: true }), isBudgetExceeded);
  assert.ok(mOver.calls.length <= 30, `expected <= 30 calls on OverBudget during probe, got ${mOver.calls.length}`);
  assert.deepEqual(claimIds(ctx), []);
  assert.deepEqual(
    [...ctx.storage.guesses.rows.entries()].map(([id, row]) => [id, structuredClone(row.data)]),
    beforeGuesses,
    "pre-mutation budget guard must prevent partial cart/connection probe writes on OverBudget",
  );
});

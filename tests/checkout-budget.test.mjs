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

const isBudgetExceeded = err =>
  err?.name === "PluginRouteError" &&
  err?.code === "CHECKOUT_BUDGET_EXCEEDED" &&
  err?.status === 409 &&
  err?.retryable === false &&
  typeof err?.message === "string" &&
  err.message.startsWith("CHECKOUT_BUDGET_EXCEEDED:");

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
    const ref = `h1.${prefix.padEnd(64, "0").slice(0, 64)}.1.${i.toString(16).padStart(16, "0")}`;
    await ctx.storage.holds.put(`${ref}:${coupon}`, {
      coupon, cart: `${prefix}-c-${i}`, ref, until, ...(holdEmail ? { email: holdEmail } : {}),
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

test("0..6 codes fit strictly inside the 30-call bridge budget (31st call throws) across fresh, retry, and replacement", async t => {
  const codeSets = [
    [],
    ["TRAIL"],
    ["TRAIL", "CAMP"],
    ["TRAIL", "CAMP", "LAKE"],
    ["TRAIL", "CAMP", "LAKE", "PINE"],
    ["TRAIL", "CAMP", "LAKE", "PINE", "FREIGHT"],
    stack,
  ];
  const counts = [];
  for (let n = 0; n <= 6; n++) {
    const { ctx } = await setup("2");
    const m = measured(ctx, 30);
    const res = await ask(m.ctx, { codes: codeSets[n], hold: true });
    assert.ok(m.calls.length <= 28, `${n} codes fresh used ${m.calls.length} calls`);
    if (n === 0) assert.equal(res.answer, null);
    else assert.equal(res.answer?.codes.length, n);
    counts.push(`${n}:${m.calls.length}`);
  }
  t.diagnostic(`0..6 codes fresh call counts: ${counts.join(", ")}`);

  const { ctx } = await setup("2");
  await ask(ctx, { cart: "competing-cart", email: "other@example.test", codes: stack });
  const fresh = await checkout(ctx, "6-code first hold", stack, 30, 28);
  const again = await checkout(ctx, "6-code same-cart retry", stack, 30, 28);
  assert.equal(again.ref, fresh.ref);

  const { ctx: rCtx, ids: rIds } = await setup("1", multiReplacement);
  const prior = await checkout(rCtx, "prior 6-code hold", stack, 30, 28);
  const repOne = await checkout(rCtx, "1-code replacement", replacement, 30, 28);
  assert.notEqual(repOne.ref, prior.ref);
  assert.equal(rCtx.storage.holds.rows.size, 6);
  assert.equal([...rCtx.storage.holds.rows.values()].some(row => row.data.coupon === rIds.get("PASS")), false);

  const fullRep = await checkout(rCtx, "full 6-code replacement", multiReplacement, 30, 28);
  assert.notEqual(fullRep.ref, repOne.ref);
  assert.equal(rCtx.storage.holds.rows.size, 6);
  t.diagnostic(`6-code counts: fresh=${fresh.calls}, retry=${again.calls}, replace1=${repOne.calls}, replace6=${fullRep.calls}`);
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

  const nine = await ask(ctx, { codes: ["BAD7", "BAD8", "BAD9"] });
  assert.deepEqual(nine.codes.map(c => c.reason), ["not_found", "not_found", "not_found"]);
  const tenth = await ask(ctx, { codes: ["BAD10", "TRAIL"] });
  assert.deepEqual(tenth.codes.map(c => c.reason), ["not_found", "try_later"]);
  assert.equal(tenth.answer, null);

  for (let c = 2; c <= 8; c++) {
    const res = await ask(ctx, { cart: `conn-cart-${c}`, codes: ["W1", "W2", "W3", "W4", "W5"] });
    assert.deepEqual(res.codes.map(x => x.reason), Array(5).fill("not_found"));
  }
  const m4 = measured(ctx, 30);
  const boundary = await ask(m4.ctx, { cart: "conn-cart-9", codes: ["C46", "C47", "C48", "C49", "C50", "TRAIL"] });
  assert.deepEqual(boundary.codes.map(c => c.reason), ["not_found", "not_found", "not_found", "not_found", "not_found", "try_later"]);
  assert.ok(m4.calls.length <= 28);
});

test("100 vs 101 pagination boundaries and double overflow on 6 codes succeed within 28 calls; triple overflow rejects cleanly <= 30 calls", async t => {
  for (const mode of ["none", "holds", "uses", "double"]) {
    const { ctx, ids } = await setup("1000");
    if (mode === "holds" || mode === "double") await seedBulkHolds(ctx, [ids.get("TRAIL")], 105);
    if (mode === "uses" || mode === "double") await seedBulkUses(ctx, [ids.get("TRAIL")], 105);

    const fresh = await checkout(ctx, `${mode} 6-code fresh`, stack, 30, 28);
    const retry = await checkout(ctx, `${mode} 6-code retry`, stack, 30, 28);
    assert.equal(retry.ref, fresh.ref);
    const rep = await checkout(ctx, `${mode} 6-code replace`, replacement, 30, 28);
    assert.notEqual(rep.ref, fresh.ref);
    t.diagnostic(`mode=${mode}: fresh=${fresh.calls}, retry=${retry.calls}, replace=${rep.calls}`);
  }

  // Triple overflow (>100 global holds, >100 shopper holds, >100 global uses) exceeds 28-call ceiling -> CHECKOUT_BUDGET_EXCEEDED <= 30 calls, zero leaked rows.
  const { ctx, ids } = await setup("1000");
  const prior = await checkout(ctx, "seed prior hold", stack, 30, 28);
  const emailHash = createHash("sha256").update(`email:${email}`).digest("hex");
  await seedBulkHolds(ctx, [ids.get("TRAIL")], 105, { email: emailHash, prefix: "triple-h" });
  await seedBulkUses(ctx, [ids.get("TRAIL")], 105, { email: emailHash, prefix: "triple-u" });
  const beforeRows = new Map([...ctx.storage.holds.rows.entries()].map(([k, v]) => [k, structuredClone(v.data)]));

  const mTriple = measured(ctx, 30);
  await assert.rejects(ask(mTriple.ctx, { codes: replacement }), isBudgetExceeded);
  assert.ok(mTriple.calls.length <= 30, `triple overflow used ${mTriple.calls.length} calls`);
  assert.equal(ctx.storage.holds.rows.size, beforeRows.size, "staged rows must be rolled back");
  const cartKey = `cart:${createHash("sha256").update("cart:original-cart").digest("hex")}`;
  const env = ctx.storage.guesses.rows.get(cartKey)?.data;
  assert.equal(env?.phase, "open", "prior open envelope restored on budget abort");
  assert.equal(env?.currentRef, prior.ref);
  t.diagnostic(`triple overflow abort: ${mTriple.calls.length} calls (CHECKOUT_BUDGET_EXCEEDED)`);
});

test("saturated self-replacement subtracts at most 1 ONLY for unequivocal unexpired open CartEnvelope", async () => {
  // Limit = 106: 105 bulk holds + 1 own hold = 106 -> otherHeld is 105 < 106 -> replacement succeeds;
  // another cart gets used_up (because 106 holds exist).
  const { ctx, ids } = await setup("106");
  const trailId = ids.get("TRAIL");
  const prior = await ask(ctx, { codes: ["TRAIL"], hold: true });
  assert.ok(prior.answer?.ref);
  await seedBulkHolds(ctx, [trailId], 105);

  const mRep = measured(ctx, 30);
  const rep = await ask(mRep.ctx, { codes: ["TRAIL", "CAMP"], hold: true });
  assert.ok(rep.answer?.ref);
  assert.ok(mRep.calls.length <= 28);

  const third = await ask(ctx, { cart: "third-cart", codes: ["TRAIL"], hold: false });
  assert.equal(third.codes[0].reason, "used_up");

  // If prior hold was expired (ambiguous/unusable), priorSelf deduction is 0 (fail-closed).
  const { ctx: expCtx, ids: expIds } = await setup("106");
  const expTrail = expIds.get("TRAIL");
  await ask(expCtx, { codes: ["TRAIL"], hold: true });
  const cartKey = `cart:${createHash("sha256").update("cart:original-cart").digest("hex")}`;
  const expEnv = expCtx.storage.guesses.rows.get(cartKey).data;
  const past = new Date(Date.now() - 1000).toISOString();
  expEnv.holdDeadline = past;
  expEnv.until = past;
  // Leave old row with future until (simulating ambiguity) + 105 other holds = 106 live rows.
  await seedBulkHolds(expCtx, [expTrail], 105);
  const ambiguous = await ask(expCtx, { codes: ["TRAIL"], hold: true });
  assert.equal(ambiguous.answer, null);
  assert.equal(ambiguous.codes[0].reason, "used_up");
});

test("holds.hasMore fallback completes every hold read before any uses read so mid-fallback settlement never undercounts", async () => {
  const { ctx, ids } = await setup("105");
  const trailId = ids.get("TRAIL");
  await seedBulkHolds(ctx, [trailId], 105);

  const origCount = ctx.storage.holds.count;
  let settled = false;
  ctx.storage.holds.count = async where => {
    if (!settled && where?.coupon === trailId) {
      settled = true;
      await ctx.storage.uses.put("settled-o-0", { coupon: trailId, order: "settled-o-0", test: false, at: "2026-01-01T00:00:00.000Z" });
      await ctx.storage.holds.delete([...ctx.storage.holds.rows.keys()][0]);
    }
    return origCount.call(ctx.storage.holds, where);
  };

  const meter = measured(ctx, 30);
  const res = await ask(meter.ctx, { codes: ["TRAIL"], hold: false });
  ctx.storage.holds.count = origCount;

  assert.equal(settled, true);
  assert.equal(res.codes[0].ok, false);
  assert.equal(res.codes[0].reason, "used_up");
  assert.equal(res.answer, null);

  const firstUse = meter.calls.findIndex(call => call.startsWith("uses."));
  const lastHold = meter.calls.findLastIndex(call => call.startsWith("holds."));
  assert.ok(firstUse !== -1);
  assert.ok(lastHold < firstUse);
});

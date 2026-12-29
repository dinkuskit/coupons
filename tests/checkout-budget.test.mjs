import assert from "node:assert/strict";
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
    const fresh = await checkout(ctx, "first hold", stack);
    t.diagnostic(`${fresh.label}: ${fresh.calls} storage calls`);
    const again = await checkout(ctx, "same-cart retry", stack);
    assert.equal(again.ref, fresh.ref);
    t.diagnostic(`${again.label}: ${again.calls} storage calls`);
  });
  await t.test("replace one code while the previous checkout is held", async () => {
    const { ctx, ids } = await setup();
    const prior = await checkout(ctx, "prior checkout", stack);
    t.diagnostic(`${prior.label}: ${prior.calls} storage calls`);
    const next = await checkout(ctx, "replacement", replacement);
    assert.notEqual(next.ref, prior.ref);
    assert.equal(ctx.storage.holds.rows.size, 6);
    assert.equal([...ctx.storage.holds.rows.values()].some(row => row.data.coupon === ids.get("PASS")), false);
    const other = await ask(ctx, { cart: "other-cart", email: "other@example.test", codes: ["PASS"], hold: false });
    assert.equal(other.codes[0].ok, true);
    t.diagnostic(`${next.label}: ${next.calls} storage calls`);
  });
  await t.test("replace all six held codes at once while the previous checkout is held", async () => {
    const { ctx, ids } = await setup("1", multiReplacement);
    const prior = await checkout(ctx, "prior 6-code hold", stack);
    const next = await checkout(ctx, "full 6-code replacement", multiReplacement);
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

test("hasMore fallback in checkLimits stays under 30 calls across uses.hasMore, holds.hasMore, and mixed unlimited oncePerShopper", async t => {
  await t.test("uses.hasMore on 6 limited oncePerShopper codes stays within 30 calls (fresh and replace)", async () => {
    const { ctx, ids } = await setup("150");
    const trailId = ids.get("TRAIL");
    for (let i = 0; i < 105; i++) {
      await ctx.storage.uses.put(`bulk-u-${i}`, { coupon: trailId, order: `bulk-o-${i}`, test: false, at: "2026-01-01T00:00:00.000Z" });
    }
    const fresh = await checkout(ctx, "uses.hasMore fresh", stack, 30, 30);
    t.diagnostic(`uses.hasMore fresh: ${fresh.calls} storage calls`);
    const replaced = await checkout(ctx, "uses.hasMore replace", replacement, 30, 30);
    t.diagnostic(`uses.hasMore replace: ${replaced.calls} storage calls`);
  });

  await t.test("holds.hasMore on 6 limited oncePerShopper codes stays within 30 calls and computes exact used_up", async () => {
    const { ctx, ids } = await setup("150");
    const trailId = ids.get("TRAIL");
    const until = new Date(Date.now() + 60 * 60_000).toISOString();
    for (let i = 0; i < 105; i++) {
      await ctx.storage.holds.put(`bulk-h-${i}`, { coupon: trailId, cart: `bulk-c-${i}`, ref: `h_bulk_${i}`, until });
    }
    const fresh = await checkout(ctx, "holds.hasMore fresh", stack, 30, 30);
    t.diagnostic(`holds.hasMore fresh: ${fresh.calls} storage calls`);
    const replaced = await checkout(ctx, "holds.hasMore replace", replacement, 30, 30);
    t.diagnostic(`holds.hasMore replace: ${replaced.calls} storage calls`);

    for (let i = 0; i < 50; i++) {
      await ctx.storage.uses.put(`bulk-u-${i}`, { coupon: trailId, order: `bulk-o-${i}`, test: false, at: "2026-01-01T00:00:00.000Z" });
    }
    const over = await ask(ctx, { codes: ["TRAIL"], hold: false });
    assert.equal(over.codes[0].reason, "used_up");
  });

  await t.test("unlimited oncePerShopper coupon with >100 paid uses does not poison 5 limited codes", async () => {
    const { ctx, ids } = await setup("10");
    const welcome = await route(ctx, "tools/save", owner({
      code: "WELCOME", oncePerShopper: true, combinesWithOrder: true, combinesWithShipping: true,
      discount: "percent", percent: "1",
    }));
    assert.equal(welcome.saved, true);
    const welcomeId = welcome.coupon.id;
    for (let i = 0; i < 105; i++) {
      await ctx.storage.uses.put(`w-u-${i}`, {
        coupon: welcomeId, order: `w-o-${i}`, email: `user${i}`, test: false, at: "2026-01-01T00:00:00.000Z",
      });
    }
    const mixed = [...money.slice(0, 4), "WELCOME", shipping];
    const fresh = await checkout(ctx, "mixed unlimited+limited fresh", mixed);
    t.diagnostic(`mixed unlimited+limited fresh: ${fresh.calls} storage calls`);
    const replaced = await checkout(ctx, "mixed unlimited+limited replace", [...money.slice(0, 5), shipping]);
    t.diagnostic(`mixed unlimited+limited replace: ${replaced.calls} storage calls`);
    void ids;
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

import assert from "node:assert/strict";
import test from "node:test";
import plugin from "../dist/plugin.mjs";
import { owner, store, storeCode } from "./store.mjs";

const money = ["TRAIL", "CAMP", "LAKE", "PINE", "PASS"];
const shipping = "FREIGHT";
const stack = [...money, shipping];
const replacement = [...money.slice(0, -1), "RIDGE", shipping];
const lines = [{ item: "daypack", price: "10000", quantity: 1 }];
const email = "shopper@example.test";
const route = (ctx, name, input) => plugin.routes[name].handler(input, ctx);
const ask = (ctx, overrides = {}) => route(ctx, "checkout/answer", storeCode({
  cart: "original-cart", connection: "shopper-connection", email, codes: stack, lines, hold: true, ...overrides,
}));

async function setup(limit = "1") {
  const ctx = store();
  const ids = new Map();
  for (const code of [...money, "RIDGE", shipping]) {
    const result = await route(ctx, "tools/save", owner({
      code, limit, oncePerShopper: true, combinesWithOrder: true, combinesWithShipping: true,
      ...(code === shipping ? { discount: "none", freeShipping: true } : { discount: "percent", percent: "1" }),
    }));
    assert.equal(result.saved, true);
    ids.set(code, result.coupon.id);
  }
  return { ctx, ids };
}

function measured(ctx, budget) {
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

async function checkout(ctx, label, codes, budget = 50) {
  const meter = measured(ctx, budget);
  const { answer } = await ask(meter.ctx, { codes });
  assert.deepEqual(answer?.codes, codes);
  assert.equal(answer.ship, "free");
  assert.deepEqual(answer.lines, [{ item: "daypack", price: "10000", qty: 1, off: "500" }]);
  assert.ok(answer.ref);
  return { label, ref: answer.ref, calls: meter.calls.length };
}

test("five limited money codes and free shipping fit the checkout storage budget, even when replacing a held code", async t => {
  await t.test("start checkout", async () => {
    const { ctx } = await setup();
    const fresh = await checkout(ctx, "first hold", stack);
    t.diagnostic(`${fresh.label}: ${fresh.calls} storage calls`);
    const again = await checkout(ctx, "same-cart retry", stack);
    assert.equal(again.ref, fresh.ref);
    t.diagnostic(`${again.label}: ${again.calls} storage calls`);
  });
  await t.test("replace one code while the previous checkout is held", async () => {
    const { ctx, ids } = await setup();
    const prior = await checkout(ctx, "prior checkout", stack, Infinity);
    t.diagnostic(`${prior.label}: ${prior.calls} storage calls`);
    const next = await checkout(ctx, "replacement", replacement);
    assert.notEqual(next.ref, prior.ref);
    assert.equal(ctx.storage.holds.rows.size, 6);
    assert.equal([...ctx.storage.holds.rows.values()].some(row => row.data.coupon === ids.get("PASS")), false);
    const other = await ask(ctx, { cart: "other-cart", email: "other@example.test", codes: ["PASS"], hold: false });
    assert.equal(other.codes[0].ok, true);
    t.diagnostic(`${next.label}: ${next.calls} storage calls`);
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

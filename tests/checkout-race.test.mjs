import test from "node:test";
import assert from "node:assert/strict";
import plugin from "../dist/plugin.mjs";
import { courier, lines, owner, storeCode, store } from "./store.mjs";

const routes = plugin.routes;
const save = async (ctx, fields) => {
  const done = await routes["tools/save"].handler(owner({ discount: "percent", percent: "10", ...fields }), ctx);
  assert.equal(done.saved, true, JSON.stringify(done.problems));
  return done.coupon;
};
const ask = (ctx, input) => routes["checkout/answer"].handler(storeCode({ cart: "cart-1", lines: lines(), ...input }), ctx);
const active = (holds, coupon) => [...holds.rows.values()].filter(row => row.data.coupon === coupon && Date.parse(row.data.until) > Date.now());

/**
 * Pauses each checkout inside the availability count until `parties` of them have read it, then lets them reserve
 * together. A correct grant still admits one checkout per remaining use.
 */
function gateAvailability(holds, parties) {
  let arrived = 0;
  let release = () => {};
  const gate = new Promise(resolve => { release = resolve; });
  const count = holds.count.bind(holds);
  holds.count = async where => {
    const n = await count(where);
    const watched = Boolean(where?.coupon && where.until && where.cart === undefined && where.email === undefined);
    if (watched && arrived < parties) {
      arrived += 1;
      if (arrived === parties) release();
      await gate;
    }
    return n;
  };
}

test("overlapping checkouts cannot both reserve the last use", async () => {
  const ctx = store();
  const coupon = await save(ctx, { code: "ONCE", limit: "1" });
  gateAvailability(ctx.storage.holds, 2);
  const [first, second] = await Promise.all([
    ask(ctx, { cart: "cart-a", codes: ["ONCE"], hold: true }),
    ask(ctx, { cart: "cart-b", codes: ["ONCE"], hold: true }),
  ]);
  const results = [first, second];
  const wins = results.filter(result => result.answer?.ref);
  const lost = results.filter(result => result.codes[0]?.reason === "used_up");
  assert.equal(wins.length, 1);
  assert.equal(lost.length, 1);
  assert.equal(lost[0].answer, null);
  assert.equal(lost[0].codes[0].message, "This code has been used up.");
  assert.equal(active(ctx.storage.holds, coupon.id).length, 1);
  const winner = wins[0];
  const cart = winner === first ? "cart-a" : "cart-b";
  const again = await ask(ctx, { cart, codes: ["ONCE"], hold: true });
  assert.equal(again.answer.ref, winner.answer.ref);
  assert.equal(active(ctx.storage.holds, coupon.id).length, 1);
});

test("a two-use code allows two overlapping holds and refuses the third", async () => {
  const ctx = store();
  const coupon = await save(ctx, { code: "TWICE", limit: "2" });
  gateAvailability(ctx.storage.holds, 3);
  const results = await Promise.all(["cart-a", "cart-b", "cart-c"].map(cart => ask(ctx, { cart, codes: ["TWICE"], hold: true })));
  assert.equal(results.filter(result => result.answer?.ref).length, 2);
  assert.equal(results.filter(result => result.codes[0]?.reason === "used_up").length, 1);
  assert.equal(active(ctx.storage.holds, coupon.id).length, 2);
});

test("overlapping reclamation of an expired hold grants it once", async () => {
  const ctx = store();
  const coupon = await save(ctx, { code: "ONCE", limit: "1" });
  await ask(ctx, { cart: "cart-old", codes: ["ONCE"], hold: true });
  for (const row of ctx.storage.holds.rows.values()) row.data.until = new Date(Date.now() - 1000).toISOString();
  gateAvailability(ctx.storage.holds, 2);
  const results = await Promise.all([
    ask(ctx, { cart: "cart-a", codes: ["ONCE"], hold: true }),
    ask(ctx, { cart: "cart-b", codes: ["ONCE"], hold: true }),
  ]);
  assert.equal(results.filter(result => result.answer?.ref).length, 1);
  assert.equal(results.filter(result => result.codes[0]?.reason === "used_up").length, 1);
  assert.equal(active(ctx.storage.holds, coupon.id).length, 1);
});

test("a payment after the hold expired counts once", async () => {
  const ctx = store();
  const coupon = await save(ctx, { code: "ONCE", limit: "1" });
  const { answer } = await ask(ctx, { codes: ["ONCE"], hold: true });
  for (const row of ctx.storage.holds.rows.values()) row.data.until = new Date(Date.now() - 1000).toISOString();
  const delivery = { op: "deliver", from: "dinkus-commerce", topic: "order.paid", after: null, next: "k1", items: [
    { id: "order-1:paid", at: "2026-11-24T15:00:00.000Z", data: { orderId: "order-1", number: 1001, test: false, email: "sam@example.test", lines: [], total: { currency: "USD", minor: "12600" }, addons: [{ from: "dinkus-coupons", ref: answer.ref, codes: answer.codes }] } },
  ] };
  assert.equal((await routes["courier/inbox"].handler(courier(delivery), ctx)).saved, 1);
  assert.equal((await routes["courier/inbox"].handler(courier({ ...delivery, after: "k1", next: "k2" }), ctx)).saved, 0);
  assert.equal((await routes["tools/get"].handler(owner({ id: coupon.id }), ctx)).coupon.used, 1);
  assert.equal(active(ctx.storage.holds, coupon.id).length, 0);
  assert.equal((await ask(ctx, { cart: "cart-2", codes: ["ONCE"], hold: true })).codes[0].reason, "used_up");
});

test("a code that loses a stacked checkout does not leave the other code held", async () => {
  const ctx = store();
  const left = await save(ctx, { code: "AAA", limit: "1", combinesWithOrder: true });
  const right = await save(ctx, { code: "BBB", limit: "1", combinesWithOrder: true });
  const byId = new Map([[left.id, "AAA"], [right.id, "BBB"]]);
  let stolen = null;
  const steal = async coupon => {
    if (stolen || !byId.has(coupon)) return;
    stolen = coupon;
    const code = byId.get(coupon) === "AAA" ? "BBB" : "AAA";
    const other = await ask(ctx, { cart: "cart-b", codes: [code], hold: true });
    assert.equal(other.codes[0].ok, true, JSON.stringify(other.codes));
  };
  // The old path records a hold with put. The guarded path raises the versioned counter before the row is written.
  const put = ctx.storage.holds.put.bind(ctx.storage.holds);
  ctx.storage.holds.put = async (id, data) => {
    await put(id, data);
    if (data.coupon) await steal(data.coupon);
  };
  const compareAndSet = ctx.kv.compareAndSet.bind(ctx.kv);
  ctx.kv.compareAndSet = async (key, expected, value) => {
    const prior = typeof key === "string" && key.startsWith("limit:") ? await ctx.kv.getVersioned(key) : null;
    const result = await compareAndSet(key, expected, value);
    const before = prior && typeof prior.value?.active === "number" ? prior.value.active : 0;
    if (result.applied && typeof key === "string" && key.startsWith("limit:") && typeof value?.active === "number" && value.active > before) {
      await steal(key.slice("limit:".length));
    }
    return result;
  };
  const stacked = await ask(ctx, { cart: "cart-a", codes: ["AAA", "BBB"], hold: true });
  assert.ok(stolen);
  assert.equal(stacked.answer, null);
  assert.equal(stacked.codes.find(result => !result.ok).reason, "used_up");
  assert.equal(active(ctx.storage.holds, stolen).length, 0);
  const kept = stolen === left.id ? right.id : left.id;
  assert.equal(active(ctx.storage.holds, kept).length, 1);
  assert.equal((await ask(ctx, { cart: "cart-c", codes: [byId.get(stolen)], hold: true })).codes[0].ok, true);
});

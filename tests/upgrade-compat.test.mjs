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
const digest = async text => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))].map(byte => byte.toString(16).padStart(2, "0")).join("");
const cartKey = cart => digest(`cart:${cart}`);

/** A hold row as stored before cart-keyed reservations: no book fields, no shopper slot. */
const plant = async (ctx, coupon, cart, until) => {
  const id = await cartKey(cart);
  const ref = `h_${cart}.${coupon}`;
  await ctx.storage.holds.put(`${id}:${coupon}`, { coupon, cart: id, ref, until });
  return { id, ref };
};

test("a pre-change store keeps live holds, ignores expired ones, and still checks out", async () => {
  const ctx = store();
  const coupon = await save(ctx, { code: "KEEP", limit: "2" });
  const future = new Date(Date.now() + 60_000).toISOString();
  const past = new Date(Date.now() - 1000).toISOString();
  const live = await plant(ctx, coupon.id, "cart-legacy", future);
  const expired = await plant(ctx, coupon.id, "cart-old", past);
  assert.equal(await ctx.kv.get(`limit:${coupon.id}`), null);
  assert.deepEqual(Object.keys(ctx.storage.holds.rows.get(`${live.id}:${coupon.id}`).data).sort(), ["cart", "coupon", "ref", "until"]);

  const checkout = await ask(ctx, { cart: "cart-new", codes: ["KEEP"], hold: true });
  assert.equal(checkout.codes[0].ok, true, JSON.stringify(checkout.codes));
  const upgraded = await ctx.kv.get(`limit:${coupon.id}`);
  assert.equal(upgraded.version, 2);
  assert.equal(upgraded.active, undefined);
  assert.equal(Object.hasOwn(upgraded.carts, live.id), true);
  assert.equal(upgraded.carts[live.id].ref, live.ref);
  assert.equal(Object.hasOwn(upgraded.carts, expired.id), false);
  assert.equal(ctx.storage.holds.rows.get(`${live.id}:${coupon.id}`).data.ref, live.ref);

  await plugin.hooks.cron({ name: "sweep" }, ctx);
  assert.equal(ctx.storage.holds.rows.has(`${expired.id}:${coupon.id}`), false);
  assert.equal(ctx.storage.holds.rows.get(`${live.id}:${coupon.id}`).data.ref, live.ref);
  assert.equal(Object.hasOwn((await ctx.kv.get(`limit:${coupon.id}`)).carts, live.id), true);

  const delivery = { op: "deliver", from: "dinkus-commerce", topic: "order.paid", after: null, next: "k1", items: [
    { id: "order-1:paid", at: "2026-11-24T15:00:00.000Z", data: { orderId: "order-1", number: 1001, test: false, email: "sam@example.test", lines: [], total: { currency: "USD", minor: "12600" }, addons: [{ from: "dinkus-coupons", ref: checkout.answer.ref, codes: checkout.answer.codes }] } },
  ] };
  assert.equal((await routes["courier/inbox"].handler(courier(delivery), ctx)).saved, 1);
  assert.equal((await routes["tools/get"].handler(owner({ id: coupon.id }), ctx)).coupon.used, 1);
  assert.equal(ctx.storage.holds.rows.has(`${await cartKey("cart-new")}:${coupon.id}`), false);
  assert.equal(ctx.storage.holds.rows.get(`${live.id}:${coupon.id}`).data.ref, live.ref);
  assert.equal((await ask(ctx, { cart: "cart-full", codes: ["KEEP"], hold: true })).codes[0].reason, "used_up");

  assert.deepEqual(await routes["checkout/release"].handler(storeCode({ cart: "cart-legacy" }), ctx), { released: 1 });
  assert.equal(ctx.storage.holds.rows.has(`${live.id}:${coupon.id}`), false);
  assert.equal(Object.hasOwn((await ctx.kv.get(`limit:${coupon.id}`)).carts, live.id), false);
  assert.equal((await ask(ctx, { cart: "cart-after", codes: ["KEEP"], hold: true })).codes[0].ok, true);

  const counted = store();
  const old = await save(counted, { code: "OLD", limit: "2" });
  const kept = await plant(counted, old.id, "cart-kept", future);
  const lapsed = await plant(counted, old.id, "cart-lapsed", past);
  await counted.kv.set(`limit:${old.id}`, { active: 2 });
  const second = await ask(counted, { cart: "cart-new", codes: ["OLD"], hold: true });
  assert.equal(second.codes[0].ok, true, JSON.stringify(second.codes));
  const rebuilt = await counted.kv.get(`limit:${old.id}`);
  assert.equal(rebuilt.version, 2);
  assert.equal(rebuilt.active, undefined);
  assert.equal(rebuilt.carts[kept.id].ref, kept.ref);
  assert.equal(Object.hasOwn(rebuilt.carts, lapsed.id), false);
  assert.equal(counted.storage.holds.rows.get(`${kept.id}:${old.id}`).data.ref, kept.ref);
  assert.deepEqual(await routes["checkout/release"].handler(storeCode({ cart: "cart-new" }), counted), { released: 1 });
  assert.equal(Object.hasOwn((await counted.kv.get(`limit:${old.id}`)).carts, kept.id), true);
  assert.equal((await ask(counted, { cart: "cart-other", codes: ["OLD"], hold: true })).codes[0].ok, true);

  const open = store();
  const once = await save(open, { code: "ONCE", limit: "1" });
  const gone = await plant(open, once.id, "cart-old", past);
  await open.kv.set(`limit:${once.id}`, { active: 1 });
  const reclaimed = await ask(open, { cart: "cart-new", codes: ["ONCE"], hold: true });
  assert.equal(reclaimed.codes[0].ok, true, JSON.stringify(reclaimed.codes));
  const freed = await open.kv.get(`limit:${once.id}`);
  assert.equal(freed.version, 2);
  assert.equal(freed.active, undefined);
  assert.equal(Object.hasOwn(freed.carts, gone.id), false);
  assert.deepEqual(await routes["checkout/release"].handler(storeCode({ cart: "cart-new" }), open), { released: 1 });
  const paid = { op: "deliver", from: "dinkus-commerce", topic: "order.paid", after: null, next: "k1", items: [] };
  const again = await ask(open, { cart: "cart-pay", codes: ["ONCE"], hold: true });
  paid.items = [{ id: "order-2:paid", at: "2026-11-24T15:00:00.000Z", data: { orderId: "order-2", number: 1002, test: false, email: "sam@example.test", lines: [], total: { currency: "USD", minor: "12600" }, addons: [{ from: "dinkus-coupons", ref: again.answer.ref, codes: again.answer.codes }] } }];
  assert.equal((await routes["courier/inbox"].handler(courier(paid), open)).saved, 1);
  assert.equal((await routes["tools/get"].handler(owner({ id: once.id }), open)).coupon.used, 1);
  assert.equal(open.storage.holds.rows.has(`${await cartKey("cart-pay")}:${once.id}`), false);
  assert.equal(open.storage.holds.rows.has(`${gone.id}:${once.id}`), true);
  await plugin.hooks.cron({ name: "sweep" }, open);
  assert.equal(open.storage.holds.rows.size, 0);
  assert.deepEqual(Object.keys((await open.kv.get(`limit:${once.id}`)).carts), []);
  assert.equal((await ask(open, { cart: "cart-last", codes: ["ONCE"], hold: true })).codes[0].reason, "used_up");
});

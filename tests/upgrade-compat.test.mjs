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
  assert.equal(upgraded.version, 3);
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
  assert.equal(rebuilt.version, 3);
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
  assert.equal(freed.version, 3);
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
test("paid uses and a version 2 book upgrade in place, and release races reserve on a pre-upgrade store", { timeout: 10_000 }, async () => {
  const future = new Date(Date.now() + 60_000).toISOString();

  // A version 2 cart-keyed book has no paid count: a recorded paid use plus its live reservation fill a
  // two-use coupon, and the refused claim still upgrades the book in place with the paid use seeded.
  const seeded = store();
  const two = await save(seeded, { code: "TWO", limit: "2" });
  const keptLive = await plant(seeded, two.id, "cart-live", future);
  await seeded.storage.uses.put(`order-0:${two.id}`, { coupon: two.id, order: "order-0", test: false, at: "2026-11-24T15:00:00.000Z" });
  await seeded.kv.set(`limit:${two.id}`, { version: 2, carts: { [keptLive.id]: { expiresAt: Date.parse(future), ref: keptLive.ref } } });
  assert.equal((await ask(seeded, { cart: "cart-new", codes: ["TWO"], hold: true })).codes[0].reason, "used_up");
  assert.deepEqual(await routes["checkout/release"].handler(storeCode({ cart: "cart-live" }), seeded), { released: 1 });
  const upgradedBook = await seeded.kv.get(`limit:${two.id}`);
  assert.equal(upgradedBook.version, 3);
  assert.equal(upgradedBook.paid, 1);
  assert.deepEqual(Object.keys(upgradedBook.carts), []);
  assert.equal((await ask(seeded, { cart: "cart-new", codes: ["TWO"], hold: true })).codes[0].ok, true);
  assert.equal((await ask(seeded, { cart: "cart-more", codes: ["TWO"], hold: true })).codes[0].reason, "used_up");

  // No book at all, one paid use and one live pre-upgrade hold on a three-use coupon. A release paused
  // just before it deletes the legacy row must already have joined first initialization: the reserve
  // that lands meanwhile must not copy the released cart into the new book as a phantom.
  const ctx = store();
  const three = await save(ctx, { code: "THREE", limit: "3" });
  const legacy = await plant(ctx, three.id, "cart-legacy", future);
  await ctx.storage.uses.put(`order-0:${three.id}`, { coupon: three.id, order: "order-0", test: false, at: "2026-11-24T15:00:00.000Z" });
  assert.equal(await ctx.kv.get(`limit:${three.id}`), null);
  let paused = () => {};
  const releasePaused = new Promise(resolve => { paused = resolve; });
  let resume = () => {};
  const releaseGate = new Promise(resolve => { resume = resolve; });
  let noted = false;
  const compareAndDelete = ctx.storage.holds.compareAndDelete.bind(ctx.storage.holds);
  ctx.storage.holds.compareAndDelete = async (id, expected) => {
    if (!noted) {
      noted = true;
      paused();
      await releaseGate;
    }
    return compareAndDelete(id, expected);
  };
  const releasing = routes["checkout/release"].handler(storeCode({ cart: "cart-legacy" }), ctx);
  await releasePaused;
  assert.equal((await ask(ctx, { cart: "cart-b", codes: ["THREE"], hold: true })).codes[0].ok, true);
  resume();
  assert.deepEqual(await releasing, { released: 1 });
  const book = await ctx.kv.get(`limit:${three.id}`);
  assert.equal(book.version, 3);
  assert.equal(book.paid, 1);
  assert.equal(Object.hasOwn(book.carts, legacy.id), false);
  assert.equal(Object.keys(book.carts).length, 1);
  assert.equal((await ask(ctx, { cart: "cart-c", codes: ["THREE"], hold: true })).codes[0].ok, true);
  assert.equal((await ask(ctx, { cart: "cart-d", codes: ["THREE"], hold: true })).codes[0].reason, "used_up");
});

/** Pauses inside the availability count until `parties` checkouts have read it, then lets them reserve together. */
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

test("the built bundle keeps pre-upgrade holds, paid uses and settings through overlap, retry, rollback and release", { timeout: 15_000 }, async () => {
  assert.equal(typeof routes["checkout/answer"].handler, "function");
  const future = new Date(Date.now() + 60_000).toISOString();
  const zone = "America/Denver";
  const ctx = store();
  await ctx.kv.set("settings:timeZone", zone);

  // Rows only, as stored before a reservation book existed: one paid use and one live hold on a three-use code.
  const keep = await save(ctx, { code: "KEEP", limit: "3", combinesWithOrder: true });
  const legacy = await plant(ctx, keep.id, "cart-legacy", future);
  await ctx.storage.uses.put(`order-0:${keep.id}`, { coupon: keep.id, order: "order-0", test: false, at: "2026-11-24T15:00:00.000Z" });
  assert.equal(await ctx.kv.get(`limit:${keep.id}`), null);
  gateAvailability(ctx.storage.holds, 2);
  const [first, second] = await Promise.all([
    ask(ctx, { cart: "cart-a", codes: ["KEEP"], hold: true }),
    ask(ctx, { cart: "cart-b", codes: ["KEEP"], hold: true }),
  ]);
  const wins = [first, second].filter(result => result.answer?.ref);
  const lost = [first, second].filter(result => result.codes[0]?.reason === "used_up");
  assert.equal(wins.length, 1);
  assert.equal(lost.length, 1);
  assert.equal(lost[0].answer, null);
  const winnerCart = wins[0] === first ? "cart-a" : "cart-b";
  const winnerHash = await cartKey(winnerCart);
  const again = await ask(ctx, { cart: winnerCart, codes: ["KEEP"], hold: true });
  assert.equal(again.answer.ref, wins[0].answer.ref);
  assert.equal(ctx.storage.holds.rows.get(`${legacy.id}:${keep.id}`).data.ref, legacy.ref);
  assert.equal(ctx.storage.holds.rows.get(`${winnerHash}:${keep.id}`).data.ref, wins[0].answer.ref);
  let book = await ctx.kv.get(`limit:${keep.id}`);
  assert.equal(book.version, 3);
  assert.equal(book.paid, 1);
  assert.equal(book.carts[legacy.id].ref, legacy.ref);
  assert.equal(book.carts[winnerHash].ref, wins[0].answer.ref);

  const bbb = await save(ctx, { code: "BBB", limit: "1", combinesWithOrder: true });
  await ctx.kv.set(`limit:${bbb.id}`, {
    version: 3, paid: 0,
    carts: { "cart-holder": { expiresAt: Date.now() + 60_000, ref: "h_holder" } },
  });
  const failed = await ask(ctx, { cart: winnerCart, codes: ["KEEP", "BBB"], hold: true });
  assert.equal(failed.answer, null);
  assert.equal(failed.codes.find(code => code.code === "BBB").reason, "used_up");
  assert.equal(ctx.storage.holds.rows.get(`${winnerHash}:${keep.id}`).data.ref, wins[0].answer.ref);
  assert.equal(ctx.storage.holds.rows.get(`${legacy.id}:${keep.id}`).data.ref, legacy.ref);
  book = await ctx.kv.get(`limit:${keep.id}`);
  assert.equal(book.paid, 1);
  assert.equal(book.carts[legacy.id].ref, legacy.ref);
  assert.equal(book.carts[winnerHash].ref, wins[0].answer.ref);
  assert.equal(ctx.storage.uses.rows.get(`order-0:${keep.id}`).data.order, "order-0");

  assert.deepEqual(await routes["checkout/release"].handler(storeCode({ cart: winnerCart }), ctx), { released: 1 });
  assert.equal(ctx.storage.holds.rows.has(`${winnerHash}:${keep.id}`), false);
  assert.equal(ctx.storage.holds.rows.get(`${legacy.id}:${keep.id}`).data.ref, legacy.ref);
  assert.equal(Object.hasOwn((await ctx.kv.get(`limit:${keep.id}`)).carts, legacy.id), true);
  assert.equal(Object.hasOwn((await ctx.kv.get(`limit:${keep.id}`)).carts, winnerHash), false);
  assert.equal((await ask(ctx, { cart: "cart-after", codes: ["KEEP"], hold: true })).codes[0].ok, true);
  assert.deepEqual(await routes["checkout/release"].handler(storeCode({ cart: "cart-legacy" }), ctx), { released: 1 });
  assert.equal(ctx.storage.holds.rows.has(`${legacy.id}:${keep.id}`), false);
  assert.equal((await routes["tools/get"].handler(owner({ id: keep.id }), ctx)).coupon.used, 1);
  assert.equal((await routes["tools/get"].handler(owner({ id: keep.id }), ctx)).coupon.timeZone, zone);

  // The first reservation counter, `{ active }`, plus a paid use and a live hold. The counter is not a book:
  // the next checkout rebuilds from the live row and the paid use, and leaves that row in place.
  const counter = await save(ctx, { code: "COUNTER", limit: "3" });
  const counterHold = await plant(ctx, counter.id, "cart-counter", future);
  await ctx.storage.uses.put(`order-counter:${counter.id}`, { coupon: counter.id, order: "order-counter", test: false, at: "2026-11-24T15:00:00.000Z" });
  await ctx.kv.set(`limit:${counter.id}`, { active: 1 });
  const admitted = await ask(ctx, { cart: "cart-counter-new", codes: ["COUNTER"], hold: true });
  assert.equal(admitted.codes[0].ok, true, JSON.stringify(admitted.codes));
  const counted = await ctx.kv.get(`limit:${counter.id}`);
  const counterNew = await cartKey("cart-counter-new");
  assert.equal(counted.version, 3);
  assert.equal(counted.active, undefined);
  assert.equal(counted.paid, 1);
  assert.equal(counted.carts[counterHold.id].ref, counterHold.ref);
  assert.equal(counted.carts[counterNew].ref, admitted.answer.ref);
  assert.equal(ctx.storage.holds.rows.get(`${counterHold.id}:${counter.id}`).data.ref, counterHold.ref);
  assert.equal((await ask(ctx, { cart: "cart-counter-full", codes: ["COUNTER"], hold: true })).codes[0].reason, "used_up");
  assert.deepEqual(await routes["checkout/release"].handler(storeCode({ cart: "cart-counter-new" }), ctx), { released: 1 });
  assert.equal(Object.hasOwn((await ctx.kv.get(`limit:${counter.id}`)).carts, counterHold.id), true);
  assert.equal(Object.hasOwn((await ctx.kv.get(`limit:${counter.id}`)).carts, counterNew), false);
  assert.equal((await ctx.kv.get(`limit:${counter.id}`)).paid, 1);
  assert.equal((await ask(ctx, { cart: "cart-counter-full", codes: ["COUNTER"], hold: true })).codes[0].ok, true);
  assert.equal((await routes["tools/get"].handler(owner({ id: counter.id }), ctx)).coupon.used, 1);

  // A version 2 cart-keyed book has no paid count. Rollback of a failed stack restores the pre-upgrade hold.
  const keyed = await save(ctx, { code: "KEYED", limit: "2", combinesWithOrder: true });
  const keyedHold = await plant(ctx, keyed.id, "cart-keyed", future);
  await ctx.storage.uses.put(`order-keyed:${keyed.id}`, { coupon: keyed.id, order: "order-keyed", test: false, at: "2026-11-24T15:00:00.000Z" });
  await ctx.kv.set(`limit:${keyed.id}`, {
    version: 2,
    carts: { [keyedHold.id]: { expiresAt: Date.parse(future), ref: keyedHold.ref } },
  });
  const side = await save(ctx, { code: "SIDE", limit: "1", combinesWithOrder: true });
  await ctx.kv.set(`limit:${side.id}`, {
    version: 3, paid: 0,
    carts: { "cart-holder": { expiresAt: Date.now() + 60_000, ref: "h_side" } },
  });
  const rolled = await ask(ctx, { cart: "cart-keyed", codes: ["KEYED", "SIDE"], hold: true });
  assert.equal(rolled.answer, null);
  assert.equal(rolled.codes.find(code => code.code === "SIDE").reason, "used_up");
  assert.equal(ctx.storage.holds.rows.get(`${keyedHold.id}:${keyed.id}`).data.ref, keyedHold.ref);
  const upgraded = await ctx.kv.get(`limit:${keyed.id}`);
  assert.equal(upgraded.version, 3);
  assert.equal(upgraded.paid, 1);
  assert.equal(upgraded.carts[keyedHold.id].ref, keyedHold.ref);
  const retry = await ask(ctx, { cart: "cart-keyed", codes: ["KEYED"], hold: true });
  assert.equal(retry.answer.ref, keyedHold.ref);
  assert.equal((await ask(ctx, { cart: "cart-keyed-other", codes: ["KEYED"], hold: true })).codes[0].reason, "used_up");
  assert.deepEqual(await routes["checkout/release"].handler(storeCode({ cart: "cart-keyed" }), ctx), { released: 1 });
  assert.equal(ctx.storage.holds.rows.has(`${keyedHold.id}:${keyed.id}`), false);
  assert.equal(Object.hasOwn((await ctx.kv.get(`limit:${keyed.id}`)).carts, keyedHold.id), false);
  assert.equal((await ctx.kv.get(`limit:${keyed.id}`)).paid, 1);
  assert.equal((await ask(ctx, { cart: "cart-keyed-other", codes: ["KEYED"], hold: true })).codes[0].ok, true);
  assert.equal((await routes["tools/get"].handler(owner({ id: keyed.id }), ctx)).coupon.used, 1);
  assert.equal(await ctx.kv.get("settings:timeZone"), zone);
  assert.equal((await routes["tools/get"].handler(owner({ id: keep.id }), ctx)).coupon.timeZone, zone);
});
test("rows stored before the generation record settle, load and fence cleanly on the built bundle", { timeout: 15_000 }, async () => {
  const ctx = store();
  const future = new Date(Date.now() + 60_000).toISOString();
  const keep = await save(ctx, { code: "LEGACY", limit: "2", combinesWithOrder: true });
  const side = await save(ctx, { code: "SIDE", limit: "1", combinesWithOrder: true });
  const legacy = await plant(ctx, keep.id, "cart-legacy", future);
  await ctx.kv.set("settings:timeZone", "America/Denver");
  await ctx.kv.set(`limit:${side.id}`, {
    version: 3, paid: 0,
    carts: { "cart-holder": { expiresAt: Date.now() + 60_000, ref: "h_holder" } },
  });
  const legacyHash = legacy.id;
  assert.equal(await ctx.kv.get(`holdgen:${legacyHash}`), null);
  assert.equal(ctx.storage.holds.rows.get(`${legacy.id}:${keep.id}`).data.committed, undefined);
  const adopted = await ask(ctx, { cart: "cart-legacy", codes: ["LEGACY"], hold: true });
  assert.equal(adopted.answer.ref, legacy.ref);
  assert.equal(await ctx.kv.get(`holdgen:${legacyHash}`), null);
  const fresh = await ask(ctx, { cart: "cart-new", codes: ["LEGACY", "SIDE"], hold: true });
  assert.equal(fresh.answer, null);
  assert.equal(fresh.codes.find(code => code.code === "SIDE").reason, "used_up");
  assert.equal(ctx.storage.holds.rows.size, 1);
  assert.equal(await ctx.kv.get(`holdgen:${await cartKey("cart-new")}`), null);
  const aaa = await save(ctx, { code: "UPAAA", limit: "1", combinesWithOrder: true });
  const bbb = await save(ctx, { code: "UPBBB", limit: "1", combinesWithOrder: true });
  const commit = ctx.storage.holds.compareAndSet.bind(ctx.storage.holds);
  ctx.storage.holds.compareAndSet = async (id, expected, data) => {
    if (data.coupon === bbb.id && data.committed === true) throw new Error("storage down");
    return commit(id, expected, data);
  };
  await assert.rejects(() => ask(ctx, { cart: "cart-new", codes: ["UPAAA", "UPBBB"], hold: true }), /storage down/);
  assert.equal(await ctx.kv.get(`holdgen:${await cartKey("cart-new")}`), null);
  assert.equal(ctx.storage.holds.rows.has(`${await cartKey("cart-new")}:${aaa.id}`), false);
  assert.equal(ctx.storage.holds.rows.has(`${await cartKey("cart-new")}:${bbb.id}`), false);
  ctx.storage.holds.compareAndSet = commit;
  assert.equal(ctx.storage.holds.rows.get(`${legacy.id}:${keep.id}`).data.ref, legacy.ref);
  const replacement = await ask(ctx, { cart: "cart-replace", codes: ["LEGACY"], hold: true });
  assert.equal(replacement.codes[0].ok, true, JSON.stringify(replacement.codes));
  assert.equal(ctx.storage.holds.rows.get(`${legacy.id}:${keep.id}`).data.ref, legacy.ref);
  assert.deepEqual(await routes["checkout/release"].handler(storeCode({ cart: "cart-legacy" }), ctx), { released: 1 });
  assert.equal(ctx.storage.holds.rows.has(`${legacy.id}:${keep.id}`), false);
  assert.equal((await routes["tools/get"].handler(owner({ id: keep.id }), ctx)).coupon.timeZone, "America/Denver");
  const record = await save(ctx, { code: "RECORD", limit: "1" });
  const held = await ask(ctx, { cart: "cart-paid", codes: ["RECORD"], hold: true });
  assert.equal(held.codes[0].ok, true, JSON.stringify(held.codes));
  const newHash = await cartKey("cart-paid");
  assert.deepEqual(await ctx.kv.get(`holdgen:${newHash}`), { ref: held.answer.ref, until: ctx.storage.holds.rows.get(`${newHash}:${record.id}`).data.until });
  const delivery = { op: "deliver", from: "dinkus-commerce", topic: "order.paid", after: null, next: "k1", items: [
    { id: "order-9:paid", at: "2026-11-24T15:00:00.000Z", data: { orderId: "order-9", number: 1009, test: false, email: "sam@example.test", lines: [], total: { currency: "USD", minor: "12600" }, addons: [{ from: "dinkus-coupons", ref: held.answer.ref, codes: held.answer.codes }] } },
  ] };
  assert.equal((await routes["courier/inbox"].handler(courier(delivery), ctx)).saved, 1);
  assert.equal((await routes["tools/get"].handler(owner({ id: record.id }), ctx)).coupon.used, 1);
  assert.equal(ctx.storage.holds.rows.has(`${newHash}:${record.id}`), false);
});

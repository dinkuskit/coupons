import test from "node:test";
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import plugin from "../dist/plugin.mjs";
import { courier, lines, owner, storeCode, store } from "./store.mjs";

const digest = async text => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))].map(byte => byte.toString(16).padStart(2, "0")).join("");
const cartKey = cart => digest(`cart:${cart}`);
const bookRefs = book => book && book.carts && typeof book.carts === "object" ? Object.values(book.carts).map(entry => entry.ref) : [];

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
  // The reservation is claimed before the hold row is written. Stealing there is what leaves the first code unused.
  const cartsOf = value => value && value.carts && typeof value.carts === "object" ? Object.keys(value.carts) : [];
  const put = ctx.storage.holds.put.bind(ctx.storage.holds);
  ctx.storage.holds.put = async (id, data) => {
    await put(id, data);
    if (data.coupon) await steal(data.coupon);
  };
  const compareAndSet = ctx.kv.compareAndSet.bind(ctx.kv);
  ctx.kv.compareAndSet = async (key, expected, value) => {
    const prior = typeof key === "string" && key.startsWith("limit:") ? await ctx.kv.getVersioned(key) : null;
    const result = await compareAndSet(key, expected, value);
    const before = new Set(cartsOf(prior?.value));
    if (result.applied && typeof key === "string" && key.startsWith("limit:") && cartsOf(value).some(id => !before.has(id))) {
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

/** Cart ids currently reserved for a coupon. An absent book is no reservation. */
const reserved = async (ctx, coupon) => {
  const book = await ctx.kv.get(`limit:${coupon}`);
  return book && book.carts && typeof book.carts === "object" ? Object.keys(book.carts) : [];
};

/** Pauses inside the reservation read until `parties` checkouts have all seen it, then lets them claim together. */
function gateLimit(kv, parties) {
  let arrived = 0;
  let open = () => {};
  const gate = new Promise(resolve => { open = resolve; });
  const getVersioned = kv.getVersioned.bind(kv);
  kv.getVersioned = async key => {
    const row = await getVersioned(key);
    if (typeof key === "string" && key.startsWith("limit:") && arrived < parties) {
      arrived += 1;
      if (arrived === parties) open();
      await gate;
    }
    return row;
  };
}

const plant = (ctx, coupon, cart, until) => ctx.storage.holds.put(`${cart}:${coupon}`, {
  coupon, cart, ref: `h_${cart}.${coupon}`, until,
});

test("an upgraded store counts a live hold once and does not grant an expired hold twice", async () => {
  const past = new Date(Date.now() - 1000).toISOString();
  const future = new Date(Date.now() + 60_000).toISOString();

  const expiredOnly = store();
  const once = await save(expiredOnly, { code: "ONCE", limit: "1" });
  assert.equal(await expiredOnly.kv.get(`limit:${once.id}`), null);
  await plant(expiredOnly, once.id, "cart-old", past);
  gateLimit(expiredOnly.kv, 2);
  const reclaimed = await Promise.all([
    ask(expiredOnly, { cart: "cart-a", codes: ["ONCE"], hold: true }),
    ask(expiredOnly, { cart: "cart-b", codes: ["ONCE"], hold: true }),
  ]);
  assert.equal(reclaimed.filter(result => result.answer?.ref).length, 1);
  assert.equal(reclaimed.filter(result => result.codes[0]?.reason === "used_up").length, 1);
  const reclaimedSlots = await reserved(expiredOnly, once.id);
  assert.equal(reclaimedSlots.length, 1);
  assert.equal(reclaimedSlots.includes("cart-old"), false);

  const liveOnly = store();
  const kept = await save(liveOnly, { code: "KEEP", limit: "1" });
  await plant(liveOnly, kept.id, "cart-live", future);
  const blocked = await ask(liveOnly, { cart: "cart-new", codes: ["KEEP"], hold: true });
  assert.equal(blocked.codes[0].reason, "used_up");
  assert.equal(blocked.answer, null);
  assert.equal(liveOnly.storage.holds.rows.has(`cart-live:${kept.id}`), true);
  assert.equal((await ask(liveOnly, { cart: "cart-other", codes: ["KEEP"], hold: true })).codes[0].reason, "used_up");

  const seeded = store();
  const open = await save(seeded, { code: "OPEN", limit: "2" });
  await plant(seeded, open.id, "cart-live", future);
  assert.equal((await ask(seeded, { cart: "cart-new", codes: ["OPEN"], hold: true })).codes[0].ok, true);
  const seededSlots = await reserved(seeded, open.id);
  assert.equal(seededSlots.includes("cart-live"), true);
  assert.equal(seededSlots.length, 2);
  assert.equal(seeded.storage.holds.rows.has(`cart-live:${open.id}`), true);
  assert.equal((await ask(seeded, { cart: "cart-other", codes: ["OPEN"], hold: true })).codes[0].reason, "used_up");

  const mixed = store();
  const coupon = await save(mixed, { code: "MIX", limit: "2" });
  await plant(mixed, coupon.id, "cart-live", future);
  await plant(mixed, coupon.id, "cart-old", past);
  gateLimit(mixed.kv, 2);
  const raced = await Promise.all([
    ask(mixed, { cart: "cart-a", codes: ["MIX"], hold: true }),
    ask(mixed, { cart: "cart-b", codes: ["MIX"], hold: true }),
  ]);
  assert.equal(raced.filter(result => result.answer?.ref).length, 1);
  assert.equal(raced.filter(result => result.codes[0]?.reason === "used_up").length, 1);
  const slots = await reserved(mixed, coupon.id);
  assert.equal(slots.includes("cart-live"), true);
  assert.equal(slots.includes("cart-old"), false);
  assert.equal(slots.length, 2);
  assert.equal(mixed.storage.holds.rows.has(`cart-live:${coupon.id}`), true);

  // A counter from the previous book is rebuilt from the hold rows, not added on top of them.
  const legacy = store();
  const old = await save(legacy, { code: "OLD", limit: "2" });
  await plant(legacy, old.id, "cart-live", future);
  await legacy.kv.set(`limit:${old.id}`, { active: 1 });
  assert.equal((await ask(legacy, { cart: "cart-new", codes: ["OLD"], hold: true })).codes[0].ok, true);
  const rebuilt = await legacy.kv.get(`limit:${old.id}`);
  assert.equal(rebuilt.active, undefined);
  assert.equal(Object.keys(rebuilt.carts).includes("cart-live"), true);
  assert.equal(Object.keys(rebuilt.carts).length, 2);
  assert.equal((await ask(legacy, { cart: "cart-other", codes: ["OLD"], hold: true })).codes[0].reason, "used_up");

  const lapsed = store();
  const lapsedCode = await save(lapsed, { code: "LAPSED", limit: "1" });
  await plant(lapsed, lapsedCode.id, "cart-old", past);
  await lapsed.kv.set(`limit:${lapsedCode.id}`, { active: 1 });
  gateLimit(lapsed.kv, 2);
  const inherited = await Promise.all([
    ask(lapsed, { cart: "cart-a", codes: ["LAPSED"], hold: true }),
    ask(lapsed, { cart: "cart-b", codes: ["LAPSED"], hold: true }),
  ]);
  assert.equal(inherited.filter(result => result.answer?.ref).length, 1);
  assert.equal(inherited.filter(result => result.codes[0]?.reason === "used_up").length, 1);
  const inheritedSlots = await reserved(lapsed, lapsedCode.id);
  assert.equal(inheritedSlots.length, 1);
  assert.equal(inheritedSlots.includes("cart-old"), false);
});

test("two checkouts of one empty cart take one slot and release leaves none", async () => {
  const ctx = store();
  const coupon = await save(ctx, { code: "TWICE", limit: "2" });
  gateLimit(ctx.kv, 2);
  const [first, second] = await Promise.all([
    ask(ctx, { cart: "cart-same", codes: ["TWICE"], hold: true }),
    ask(ctx, { cart: "cart-same", codes: ["TWICE"], hold: true }),
  ]);
  assert.equal(first.codes[0].ok, true, JSON.stringify(first.codes));
  assert.equal(second.codes[0].ok, true, JSON.stringify(second.codes));
  assert.equal(ctx.storage.holds.rows.size, 1);
  assert.equal((await reserved(ctx, coupon.id)).length, 1);
  assert.deepEqual(await routes["checkout/release"].handler(storeCode({ cart: "cart-same" }), ctx), { released: 1 });
  assert.deepEqual(await reserved(ctx, coupon.id), []);
  assert.equal((await ask(ctx, { cart: "cart-other", codes: ["TWICE"], hold: true })).codes[0].ok, true);
});

test("replacing the email on a hold frees the previous shopper", async () => {
  const ctx = store();
  const coupon = await save(ctx, { code: "ONCE", oncePerShopper: true, limit: "3" });
  assert.equal((await ask(ctx, { cart: "cart-1", email: "sam@example.test", codes: ["ONCE"], hold: true })).codes[0].ok, true);
  assert.equal((await ask(ctx, { cart: "cart-1", email: "lee@example.test", codes: ["ONCE"], hold: true })).codes[0].ok, true);
  const sam = await ask(ctx, { cart: "cart-2", email: "sam@example.test", codes: ["ONCE"], hold: true });
  assert.equal(sam.codes[0].ok, true, JSON.stringify(sam.codes));
  assert.equal((await reserved(ctx, coupon.id)).length, 2);
  assert.equal((await ask(ctx, { cart: "cart-3", email: "sam@example.test", codes: ["ONCE"], hold: true })).codes[0].reason, "used_by_you");
  assert.equal((await ask(ctx, { cart: "cart-4", email: "ada@example.test", codes: ["ONCE"], hold: true })).codes[0].ok, true);
  assert.equal((await reserved(ctx, coupon.id)).length, 3);
  assert.equal((await ask(ctx, { cart: "cart-5", email: "jo@example.test", codes: ["ONCE"], hold: true })).codes[0].reason, "used_up");
});

test("a failed hold write gives the reservation back and an expired reservation frees itself", async () => {
  const ctx = store();
  const coupon = await save(ctx, { code: "ONCE", limit: "1" });
  const put = ctx.storage.holds.put.bind(ctx.storage.holds);
  const publish = ctx.storage.holds.compareAndSet.bind(ctx.storage.holds);
  ctx.storage.holds.put = async () => { throw new Error("storage down"); };
  ctx.storage.holds.compareAndSet = async () => { throw new Error("storage down"); };
  await assert.rejects(() => ask(ctx, { codes: ["ONCE"], hold: true }), /storage down/);
  assert.deepEqual(await reserved(ctx, coupon.id), []);
  assert.equal(ctx.storage.holds.rows.size, 0);
  ctx.storage.holds.put = put;
  ctx.storage.holds.compareAndSet = publish;
  assert.equal((await ask(ctx, { codes: ["ONCE"], hold: true })).codes[0].ok, true);

  const stacked = store();
  const left = await save(stacked, { code: "AAA", limit: "1", combinesWithOrder: true });
  const right = await save(stacked, { code: "BBB", limit: "1", combinesWithOrder: true });
  const compareAndSet = stacked.kv.compareAndSet.bind(stacked.kv);
  stacked.kv.compareAndSet = async (key, expected, value) => {
    if (key === `limit:${right.id}`) throw new Error("storage down");
    return compareAndSet(key, expected, value);
  };
  await assert.rejects(() => ask(stacked, { codes: ["AAA", "BBB"], hold: true }), /storage down/);
  assert.deepEqual(await reserved(stacked, left.id), []);
  assert.deepEqual(await reserved(stacked, right.id), []);
  assert.equal(stacked.storage.holds.rows.size, 0);

  const healed = store();
  const couponId = (await save(healed, { code: "HEAL", limit: "1" })).id;
  await healed.kv.set(`limit:${couponId}`, { carts: { "stale-cart": { expiresAt: Date.now() - 1000, ref: "h_stale" } } });
  assert.equal((await ask(healed, { cart: "cart-new", codes: ["HEAL"], hold: true })).codes[0].ok, true);
  const keys = await reserved(healed, couponId);
  assert.equal(keys.includes("stale-cart"), false);
  assert.equal(keys.length, 1);
});

test("a contended release leaves the hold, and a later sweep frees the slot", async () => {
  const ctx = store();
  const coupon = await save(ctx, { code: "ONCE", limit: "1" });
  const block = kv => {
    let blocks = 20;
    const compareAndSet = kv.compareAndSet.bind(kv);
    kv.compareAndSet = async (key, expected, value) => {
      if (typeof key === "string" && key.startsWith("limit:") && blocks > 0) {
        blocks -= 1;
        return { applied: false };
      }
      return compareAndSet(key, expected, value);
    };
    return compareAndSet;
  };

  await ask(ctx, { cart: "cart-1", codes: ["ONCE"], hold: true });
  const first = block(ctx.kv);
  await assert.rejects(routes["checkout/release"].handler(storeCode({ cart: "cart-1" }), ctx), /must be retried/);
  assert.equal(ctx.storage.holds.rows.size, 1);
  assert.equal((await reserved(ctx, coupon.id)).length, 1);
  ctx.kv.compareAndSet = first;
  assert.deepEqual(await routes["checkout/release"].handler(storeCode({ cart: "cart-1" }), ctx), { released: 1 });
  assert.equal(ctx.storage.holds.rows.size, 0);
  assert.deepEqual(await reserved(ctx, coupon.id), []);

  await ask(ctx, { cart: "cart-2", codes: ["ONCE"], hold: true });
  const second = block(ctx.kv);
  await assert.rejects(routes["checkout/release"].handler(storeCode({ cart: "cart-2" }), ctx), /must be retried/);
  assert.equal(ctx.storage.holds.rows.size, 1);
  assert.equal((await reserved(ctx, coupon.id)).length, 1);
  ctx.kv.compareAndSet = second;
  for (const row of ctx.storage.holds.rows.values()) row.data.until = new Date(Date.now() - 1000).toISOString();
  await plugin.hooks.cron({ name: "sweep" }, ctx);
  assert.equal(ctx.storage.holds.rows.size, 0);
  assert.deepEqual(await reserved(ctx, coupon.id), []);
  assert.equal((await ask(ctx, { cart: "cart-3", codes: ["ONCE"], hold: true })).codes[0].ok, true);
});

test("a renewed reservation survives an older expired hold read by the next cart", { timeout: 10_000 }, async () => {
  const ctx = store();
  const coupon = await save(ctx, { code: "ONCE", limit: "1" });
  const first = await ask(ctx, { cart: "cart-a", codes: ["ONCE"], hold: true });
  const oldRef = first.answer.ref;
  for (const row of ctx.storage.holds.rows.values()) row.data.until = new Date(Date.now() - 1000).toISOString();
  const hash = await cartKey("cart-a");
  let releasePut = () => {};
  const holdPut = new Promise(resolve => { releasePut = resolve; });
  let bookWritten = () => {};
  const bookReady = new Promise(resolve => { bookWritten = resolve; });
  let noted = false;
  const compareAndSet = ctx.kv.compareAndSet.bind(ctx.kv);
  ctx.kv.compareAndSet = async (key, expected, value) => {
    const result = await compareAndSet(key, expected, value);
    if (!noted && result.applied && key === `limit:${coupon.id}` && bookRefs(value).some(ref => ref !== oldRef)) {
      noted = true;
      bookWritten();
    }
    return result;
  };
  const put = ctx.storage.holds.put.bind(ctx.storage.holds);
  ctx.storage.holds.put = async (id, data) => {
    if (data.cart === hash && data.ref !== oldRef) await holdPut;
    return put(id, data);
  };
  const publish = ctx.storage.holds.compareAndSet.bind(ctx.storage.holds);
  ctx.storage.holds.compareAndSet = async (id, expected, data) => {
    if (data.cart === hash && data.ref !== oldRef) await holdPut;
    return publish(id, expected, data);
  };
  const renewal = ask(ctx, { cart: "cart-a", codes: ["ONCE"], hold: true });
  await bookReady;
  const other = await ask(ctx, { cart: "cart-b", codes: ["ONCE"], hold: true });
  assert.equal(other.answer, null);
  assert.equal(other.codes[0].reason, "used_up");
  releasePut();
  const renewed = await renewal;
  assert.equal(renewed.codes[0].ok, true, JSON.stringify(renewed.codes));
  assert.notEqual(renewed.answer.ref, oldRef);
  assert.equal(active(ctx.storage.holds, coupon.id).length, 1);
  assert.deepEqual(bookRefs(await ctx.kv.get(`limit:${coupon.id}`)), [renewed.answer.ref]);
});

test("a sweep releases only the reservation its expired hold names", { timeout: 10_000 }, async () => {
  const ctx = store();
  const coupon = await save(ctx, { code: "ONCE", limit: "1" });
  const first = await ask(ctx, { cart: "cart-a", codes: ["ONCE"], hold: true });
  const oldRef = first.answer.ref;
  for (const row of ctx.storage.holds.rows.values()) row.data.until = new Date(Date.now() - 1000).toISOString();
  const hash = await cartKey("cart-a");
  let trap = true;
  let opened = () => {};
  const openedGate = new Promise(resolve => { opened = resolve; });
  let go = () => {};
  const resume = new Promise(resolve => { go = resolve; });
  let noted = false;
  let bookWritten = () => {};
  const bookReady = new Promise(resolve => { bookWritten = resolve; });
  let releasePut = () => {};
  const holdPut = new Promise(resolve => { releasePut = resolve; });
  const getVersioned = ctx.kv.getVersioned.bind(ctx.kv);
  ctx.kv.getVersioned = async key => {
    if (trap && key === `limit:${coupon.id}`) {
      trap = false;
      opened();
      await resume;
    }
    return getVersioned(key);
  };
  const compareAndSet = ctx.kv.compareAndSet.bind(ctx.kv);
  ctx.kv.compareAndSet = async (key, expected, value) => {
    const result = await compareAndSet(key, expected, value);
    if (!noted && result.applied && key === `limit:${coupon.id}` && bookRefs(value).some(ref => ref !== oldRef)) {
      noted = true;
      bookWritten();
    }
    return result;
  };
  const put = ctx.storage.holds.put.bind(ctx.storage.holds);
  ctx.storage.holds.put = async (id, data) => {
    if (data.cart === hash && data.ref !== oldRef) await holdPut;
    return put(id, data);
  };
  const publish = ctx.storage.holds.compareAndSet.bind(ctx.storage.holds);
  ctx.storage.holds.compareAndSet = async (id, expected, data) => {
    if (data.cart === hash && data.ref !== oldRef) await holdPut;
    return publish(id, expected, data);
  };
  const sweep = plugin.hooks.cron({ name: "sweep" }, ctx);
  await openedGate;
  const renewal = ask(ctx, { cart: "cart-a", codes: ["ONCE"], hold: true });
  await bookReady;
  go();
  await sweep;
  releasePut();
  const renewed = await renewal;
  assert.equal(renewed.codes[0].ok, true, JSON.stringify(renewed.codes));
  assert.notEqual(renewed.answer.ref, oldRef);
  assert.equal(active(ctx.storage.holds, coupon.id).length, 1);
  assert.deepEqual(bookRefs(await ctx.kv.get(`limit:${coupon.id}`)), [renewed.answer.ref]);
  assert.equal((await ask(ctx, { cart: "cart-b", codes: ["ONCE"], hold: true })).codes[0].reason, "used_up");
});

test("a stale hold snapshot cannot put a released cart back into an initialized book", { timeout: 10_000 }, async () => {
  const ctx = store();
  const coupon = await save(ctx, { code: "TWICE", limit: "2" });
  assert.equal((await ask(ctx, { cart: "cart-a", codes: ["TWICE"], hold: true })).codes[0].ok, true);
  const seen = await ctx.kv.get(`limit:${coupon.id}`);
  assert.equal(seen.version, 3);
  let arm = true;
  const query = ctx.storage.holds.query.bind(ctx.storage.holds);
  ctx.storage.holds.query = async options => {
    const result = await query(options);
    if (arm && options?.where?.coupon === coupon.id && Object.keys(options.where).length === 1) {
      arm = false;
      await routes["checkout/release"].handler(storeCode({ cart: "cart-a" }), ctx);
    }
    return result;
  };
  const next = await ask(ctx, { cart: "cart-b", codes: ["TWICE"], hold: true });
  assert.equal(next.codes[0].ok, true, JSON.stringify(next.codes));
  assert.equal(ctx.storage.holds.rows.has(`${await cartKey("cart-a")}:${coupon.id}`), false);
  assert.equal((await reserved(ctx, coupon.id)).length, 1);
  assert.equal((await ask(ctx, { cart: "cart-c", codes: ["TWICE"], hold: true })).codes[0].ok, true);
  assert.equal((await reserved(ctx, coupon.id)).length, 2);
  assert.equal((await ask(ctx, { cart: "cart-d", codes: ["TWICE"], hold: true })).codes[0].reason, "used_up");
});

test("overlapping rollbacks do not restore a claim that never wrote a hold", { timeout: 10_000 }, async () => {
  const ctx = store();
  const aaa = await save(ctx, { code: "AAA", limit: "1", combinesWithOrder: true });
  const bbb = await save(ctx, { code: "BBB", limit: "1", combinesWithOrder: true });
  await ctx.kv.set(`limit:${bbb.id}`, {
    version: 2,
    carts: { "cart-holder": { expiresAt: Date.now() + 60_000, ref: "h_holder" } },
  });
  const lanes = new AsyncLocalStorage();
  let claims = 0;
  let survivor = null;
  let claimsReady = () => {};
  const bothClaims = new Promise(resolve => { claimsReady = resolve; });
  let firstRolledBack = () => {};
  const loserDone = new Promise(resolve => { firstRolledBack = resolve; });
  const compareAndSet = ctx.kv.compareAndSet.bind(ctx.kv);
  ctx.kv.compareAndSet = async (key, expected, value) => {
    const result = await compareAndSet(key, expected, value);
    if (result.applied && key === `limit:${aaa.id}` && claims < 2) {
      claims += 1;
      survivor = lanes.getStore();
      if (claims === 2) claimsReady();
    }
    return result;
  };
  const getVersioned = ctx.kv.getVersioned.bind(ctx.kv);
  ctx.kv.getVersioned = async key => {
    const lane = lanes.getStore();
    if (lane && key === `limit:${bbb.id}`) {
      await bothClaims;
      if (lane === survivor) await loserDone;
    }
    return getVersioned(key);
  };
  const run = lane => lanes.run(lane, () => ask(ctx, { cart: "cart-same", codes: ["AAA", "BBB"], hold: true }).finally(() => {
    if (lane !== survivor) firstRolledBack();
  }));
  const [left, right] = await Promise.all([run("lane-a"), run("lane-b")]);
  assert.equal(claims, 2);
  for (const result of [left, right]) {
    assert.equal(result.answer, null);
    assert.equal(result.codes.find(code => code.code === "BBB").reason, "used_up");
  }
  assert.equal(ctx.storage.holds.rows.size, 0);
  assert.deepEqual(await reserved(ctx, aaa.id), []);
  assert.equal((await ask(ctx, { cart: "cart-fresh", codes: ["AAA"], hold: true })).codes[0].ok, true);
});

test("a failed replacement restores the reservation a live hold still names", async () => {
  const ctx = store();
  const aaa = await save(ctx, { code: "AAA", limit: "1", combinesWithOrder: true });
  const bbb = await save(ctx, { code: "BBB", limit: "1", combinesWithOrder: true });
  const first = await ask(ctx, { cart: "cart-same", codes: ["AAA"], hold: true });
  assert.equal(first.codes[0].ok, true, JSON.stringify(first.codes));
  await ctx.kv.set(`limit:${bbb.id}`, {
    version: 2,
    carts: { "cart-holder": { expiresAt: Date.now() + 60_000, ref: "h_holder" } },
  });
  const failed = await ask(ctx, { cart: "cart-same", codes: ["AAA", "BBB"], hold: true });
  assert.equal(failed.answer, null);
  assert.equal(failed.codes.find(code => code.code === "BBB").reason, "used_up");
  assert.deepEqual(bookRefs(await ctx.kv.get(`limit:${aaa.id}`)), [first.answer.ref]);
  assert.equal(ctx.storage.holds.rows.get(`${await cartKey("cart-same")}:${aaa.id}`).data.ref, first.answer.ref);
  assert.equal((await ask(ctx, { cart: "cart-other", codes: ["AAA"], hold: true })).codes[0].reason, "used_up");
  const again = await ask(ctx, { cart: "cart-same", codes: ["AAA"], hold: true });
  assert.equal(again.answer.ref, first.answer.ref);
});

test("a shopper-slot failure leaves the hold so a delivery retry can clean it up", async () => {
  const ctx = store();
  const coupon = await save(ctx, { code: "ONCE", limit: "2", oncePerShopper: true });
  const email = "sam@example.test";
  const held = await ask(ctx, { cart: "cart-1", email, codes: ["ONCE"], hold: true });
  assert.equal(held.codes[0].ok, true, JSON.stringify(held.codes));
  const shopperKey = `shopper:${coupon.id}:${await digest(`email:${email}`)}`;
  assert.equal((await ctx.kv.get(shopperKey)).ref, held.answer.ref);
  const getVersioned = ctx.kv.getVersioned.bind(ctx.kv);
  let faults = 1;
  ctx.kv.getVersioned = async key => {
    if (faults > 0 && typeof key === "string" && key.startsWith("shopper:")) {
      faults -= 1;
      throw new Error("storage down");
    }
    return getVersioned(key);
  };
  const delivery = { op: "deliver", from: "dinkus-commerce", topic: "order.paid", after: null, next: "k1", items: [
    { id: "order-1:paid", at: "2026-11-24T15:00:00.000Z", data: { orderId: "order-1", number: 1001, test: true, email, lines: [], total: { currency: "USD", minor: "12600" }, addons: [{ from: "dinkus-coupons", ref: held.answer.ref, codes: held.answer.codes }] } },
  ] };
  await assert.rejects(routes["courier/inbox"].handler(courier(delivery), ctx), /storage down/);
  assert.equal(ctx.storage.holds.rows.size, 1);
  assert.equal((await ctx.kv.get(shopperKey)).ref, held.answer.ref);
  assert.equal((await reserved(ctx, coupon.id)).includes(await cartKey("cart-1")), false);
  assert.equal((await ask(ctx, { cart: "cart-2", email, codes: ["ONCE"], hold: true })).codes[0].reason, "used_by_you");
  ctx.kv.getVersioned = getVersioned;
  assert.equal((await routes["courier/inbox"].handler(courier(delivery), ctx)).saved, 0);
  assert.equal(ctx.storage.holds.rows.size, 0);
  assert.equal(await ctx.kv.get(shopperKey), null);
  assert.equal((await routes["tools/get"].handler(owner({ id: coupon.id }), ctx)).coupon.used, 0);
  assert.equal((await ask(ctx, { cart: "cart-3", email, codes: ["ONCE"], hold: true })).codes[0].ok, true);
});

test("exhausted shopper-slot cleanup leaves the hold for the sweep", async () => {
  const ctx = store();
  const coupon = await save(ctx, { code: "ONCE", limit: "1", oncePerShopper: true });
  const email = "sam@example.test";
  const held = await ask(ctx, { cart: "cart-1", email, codes: ["ONCE"], hold: true });
  const shopperKey = `shopper:${coupon.id}:${await digest(`email:${email}`)}`;
  let blocks = 8;
  const compareAndDelete = ctx.kv.compareAndDelete.bind(ctx.kv);
  ctx.kv.compareAndDelete = async (key, expected) => {
    if (typeof key === "string" && key.startsWith("shopper:") && blocks > 0) {
      blocks -= 1;
      return { applied: false };
    }
    return compareAndDelete(key, expected);
  };
  const delivery = { op: "deliver", from: "dinkus-commerce", topic: "order.paid", after: null, next: "k1", items: [
    { id: "order-1:paid", at: "2026-11-24T15:00:00.000Z", data: { orderId: "order-1", number: 1001, test: true, email, lines: [], total: { currency: "USD", minor: "12600" }, addons: [{ from: "dinkus-coupons", ref: held.answer.ref, codes: held.answer.codes }] } },
  ] };
  await assert.rejects(routes["courier/inbox"].handler(courier(delivery), ctx), /must be retried/);
  assert.equal(blocks, 0);
  assert.equal(ctx.storage.holds.rows.size, 1);
  assert.equal((await ctx.kv.get(shopperKey)).ref, held.answer.ref);
  ctx.kv.compareAndDelete = compareAndDelete;
  for (const row of ctx.storage.holds.rows.values()) row.data.until = new Date(Date.now() - 1000).toISOString();
  await plugin.hooks.cron({ name: "sweep" }, ctx);
  assert.equal(ctx.storage.holds.rows.size, 0);
  assert.equal(await ctx.kv.get(shopperKey), null);
  assert.equal((await ask(ctx, { cart: "cart-2", email, codes: ["ONCE"], hold: true })).codes[0].ok, true);
});
test("a claim paused on its paid count cannot grant past a payment settled meanwhile", { timeout: 10_000 }, async () => {
  const ctx = store();
  const coupon = await save(ctx, { code: "ONCE", limit: "1" });
  const lanes = new AsyncLocalStorage();
  let bCounts = 0;
  let paused = () => {};
  const bPaused = new Promise(resolve => { paused = resolve; });
  let resume = () => {};
  const bGate = new Promise(resolve => { resume = resolve; });
  const count = ctx.storage.uses.count.bind(ctx.storage.uses);
  ctx.storage.uses.count = async where => {
    const n = await count(where);
    if (lanes.getStore() === "cart-b") {
      bCounts += 1;
      if (bCounts === 2) {
        paused();
        await bGate;
      }
    }
    return n;
  };
  const bAsk = lanes.run("cart-b", () => ask(ctx, { cart: "cart-b", codes: ["ONCE"], hold: true }));
  await bPaused;
  const aAsk = await lanes.run("cart-a", () => ask(ctx, { cart: "cart-a", codes: ["ONCE"], hold: true }));
  assert.equal(aAsk.codes[0].ok, true, JSON.stringify(aAsk.codes));
  const delivery = { op: "deliver", from: "dinkus-commerce", topic: "order.paid", after: null, next: "k1", items: [
    { id: "order-1:paid", at: "2026-11-24T15:00:00.000Z", data: { orderId: "order-1", number: 1001, test: false, email: "sam@example.test", lines: [], total: { currency: "USD", minor: "12600" }, addons: [{ from: "dinkus-coupons", ref: aAsk.answer.ref, codes: aAsk.answer.codes }] } },
  ] };
  assert.equal((await lanes.run("courier", () => routes["courier/inbox"].handler(courier(delivery), ctx))).saved, 1);
  resume();
  const bResult = await bAsk;
  assert.equal(bResult.answer, null);
  assert.equal(bResult.codes[0].reason, "used_up");
  assert.equal(active(ctx.storage.holds, coupon.id).length, 0);
  assert.deepEqual(await reserved(ctx, coupon.id), []);
  assert.equal((await ctx.kv.get(`limit:${coupon.id}`)).paid, 1);
  assert.equal((await ask(ctx, { cart: "cart-c", codes: ["ONCE"], hold: true })).codes[0].reason, "used_up");
});

test("an older same-cart attempt cannot publish over a newer claim", { timeout: 10_000 }, async () => {
  const ctx = store();
  const coupon = await save(ctx, { code: "ONCE", limit: "1" });
  const lanes = new AsyncLocalStorage();
  let paused = () => {};
  const aPaused = new Promise(resolve => { paused = resolve; });
  let resume = () => {};
  const aGate = new Promise(resolve => { resume = resolve; });
  let noted = false;
  const gateA = async data => {
    if (!noted && lanes.getStore() === "lane-a" && data?.coupon === coupon.id) {
      noted = true;
      paused();
      await aGate;
    }
  };
  const put = ctx.storage.holds.put.bind(ctx.storage.holds);
  ctx.storage.holds.put = async (id, data) => { await gateA(data); return put(id, data); };
  const publish = ctx.storage.holds.compareAndSet.bind(ctx.storage.holds);
  ctx.storage.holds.compareAndSet = async (id, expected, data) => { await gateA(data); return publish(id, expected, data); };
  const aAsk = lanes.run("lane-a", () => ask(ctx, { cart: "cart-same", codes: ["ONCE"], hold: true }));
  await aPaused;
  const bResult = await lanes.run("lane-b", () => ask(ctx, { cart: "cart-same", codes: ["ONCE"], hold: true }));
  assert.equal(bResult.codes[0].ok, true, JSON.stringify(bResult.codes));
  resume();
  const aResult = await aAsk;
  assert.equal(aResult.codes[0].ok, true, JSON.stringify(aResult.codes));
  assert.equal(aResult.answer.ref, bResult.answer.ref);
  const hash = await cartKey("cart-same");
  assert.equal(ctx.storage.holds.rows.get(`${hash}:${coupon.id}`).data.ref, bResult.answer.ref);
  assert.deepEqual(bookRefs(await ctx.kv.get(`limit:${coupon.id}`)), [bResult.answer.ref]);
  assert.deepEqual(await routes["checkout/release"].handler(storeCode({ cart: "cart-same" }), ctx), { released: 1 });
  assert.deepEqual(await reserved(ctx, coupon.id), []);
  assert.equal((await ask(ctx, { cart: "cart-other", codes: ["ONCE"], hold: true })).codes[0].ok, true);
});

test("overlapping shopper rollbacks do not restore a claim that never wrote a hold", { timeout: 10_000 }, async () => {
  const ctx = store();
  const aaa = await save(ctx, { code: "AAA", oncePerShopper: true, combinesWithOrder: true });
  const bbb = await save(ctx, { code: "BBB", limit: "1", combinesWithOrder: true });
  await ctx.kv.set(`limit:${bbb.id}`, {
    version: 3, paid: 0,
    carts: { "cart-holder": { expiresAt: Date.now() + 60_000, ref: "h_holder" } },
  });
  const email = "sam@example.test";
  const lanes = new AsyncLocalStorage();
  let claims = 0;
  let survivor = null;
  let claimsReady = () => {};
  const bothClaims = new Promise(resolve => { claimsReady = resolve; });
  let firstRolledBack = () => {};
  const loserDone = new Promise(resolve => { firstRolledBack = resolve; });
  const compareAndSet = ctx.kv.compareAndSet.bind(ctx.kv);
  ctx.kv.compareAndSet = async (key, expected, value) => {
    const result = await compareAndSet(key, expected, value);
    if (result.applied && typeof key === "string" && key.startsWith("shopper:") && claims < 2) {
      claims += 1;
      survivor = lanes.getStore();
      if (claims === 2) claimsReady();
    }
    return result;
  };
  const getVersioned = ctx.kv.getVersioned.bind(ctx.kv);
  ctx.kv.getVersioned = async key => {
    const lane = lanes.getStore();
    if (lane && key === `limit:${bbb.id}`) {
      await bothClaims;
      if (lane === survivor) await loserDone;
    }
    return getVersioned(key);
  };
  const run = lane => lanes.run(lane, () => ask(ctx, { cart: "cart-same", email, codes: ["AAA", "BBB"], hold: true }).finally(() => {
    if (lane !== survivor) firstRolledBack();
  }));
  const [left, right] = await Promise.all([run("lane-a"), run("lane-b")]);
  assert.equal(claims, 2);
  for (const result of [left, right]) {
    assert.equal(result.answer, null);
    assert.equal(result.codes.find(code => code.code === "BBB").reason, "used_up");
  }
  assert.equal(ctx.storage.holds.rows.size, 0);
  assert.equal(await ctx.kv.get(`shopper:${aaa.id}:${await digest(`email:${email}`)}`), null);
  assert.equal((await ask(ctx, { cart: "cart-fresh", email, codes: ["AAA"], hold: true })).codes[0].ok, true);
});

test("a failed later stacked write undoes the rows this attempt published", { timeout: 10_000 }, async () => {
  const failBbb = (ctx, bbbId) => {
    const put = ctx.storage.holds.put.bind(ctx.storage.holds);
    const publish = ctx.storage.holds.compareAndSet.bind(ctx.storage.holds);
    ctx.storage.holds.put = async (id, data) => {
      if (data.coupon === bbbId) throw new Error("storage down");
      return put(id, data);
    };
    ctx.storage.holds.compareAndSet = async (id, expected, data) => {
      if (data.coupon === bbbId) throw new Error("storage down");
      return publish(id, expected, data);
    };
    return () => { ctx.storage.holds.put = put; ctx.storage.holds.compareAndSet = publish; };
  };

  const ctx = store();
  const aaa = await save(ctx, { code: "AAA", limit: "1", combinesWithOrder: true });
  const bbb = await save(ctx, { code: "BBB", limit: "1", combinesWithOrder: true });
  const restore = failBbb(ctx, bbb.id);
  await assert.rejects(() => ask(ctx, { cart: "cart-a", codes: ["AAA", "BBB"], hold: true }), /storage down/);
  assert.equal(ctx.storage.holds.rows.size, 0);
  assert.deepEqual(await reserved(ctx, aaa.id), []);
  assert.deepEqual(await reserved(ctx, bbb.id), []);
  restore();
  const again = await ask(ctx, { cart: "cart-a", codes: ["AAA"], hold: true });
  assert.equal(again.codes[0].ok, true, JSON.stringify(again.codes));
  assert.equal(again.answer.ref.split(".").slice(1).join("."), aaa.id);
  assert.deepEqual(bookRefs(await ctx.kv.get(`limit:${aaa.id}`)), [again.answer.ref]);

  const kept = store();
  const keptAaa = await save(kept, { code: "AAA", limit: "1", combinesWithOrder: true });
  const keptBbb = await save(kept, { code: "BBB", limit: "1", combinesWithOrder: true });
  const first = await ask(kept, { cart: "cart-same", codes: ["AAA"], hold: true });
  assert.equal(first.codes[0].ok, true, JSON.stringify(first.codes));
  const restoreKept = failBbb(kept, keptBbb.id);
  await assert.rejects(() => ask(kept, { cart: "cart-same", codes: ["AAA", "BBB"], hold: true }), /storage down/);
  restoreKept();
  assert.equal(kept.storage.holds.rows.get(`${await cartKey("cart-same")}:${keptAaa.id}`).data.ref, first.answer.ref);
  assert.deepEqual(bookRefs(await kept.kv.get(`limit:${keptAaa.id}`)), [first.answer.ref]);
  assert.equal((await ask(kept, { cart: "cart-same", codes: ["AAA"], hold: true })).answer.ref, first.answer.ref);
  assert.equal((await ask(kept, { cart: "cart-other", codes: ["AAA"], hold: true })).codes[0].reason, "used_up");
});

test("release joins first book initialization instead of leaving a phantom reservation", { timeout: 10_000 }, async () => {
  const ctx = store();
  const coupon = await save(ctx, { code: "TWICE", limit: "2" });
  const legacyId = await cartKey("cart-legacy");
  await ctx.storage.holds.put(`${legacyId}:${coupon.id}`, {
    coupon: coupon.id, cart: legacyId, ref: `h_legacy.${coupon.id}`, until: new Date(Date.now() + 60_000).toISOString(),
  });
  assert.equal(await ctx.kv.get(`limit:${coupon.id}`), null);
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
  const bResult = await ask(ctx, { cart: "cart-b", codes: ["TWICE"], hold: true });
  assert.equal(bResult.codes[0].ok, true, JSON.stringify(bResult.codes));
  resume();
  assert.deepEqual(await releasing, { released: 1 });
  assert.equal(Object.hasOwn((await ctx.kv.get(`limit:${coupon.id}`)).carts, legacyId), false);
  assert.equal((await reserved(ctx, coupon.id)).length, 1);
  assert.equal((await ask(ctx, { cart: "cart-c", codes: ["TWICE"], hold: true })).codes[0].ok, true);
  assert.equal((await reserved(ctx, coupon.id)).length, 2);
  assert.equal((await ask(ctx, { cart: "cart-d", codes: ["TWICE"], hold: true })).codes[0].reason, "used_up");
});

test("a rolled-back reservation cannot publish a one-use hold another cart already took", { timeout: 10_000 }, async () => {
  const ctx = store();
  const aaa = await save(ctx, { code: "AAA", limit: "1", combinesWithOrder: true });
  const bbb = await save(ctx, { code: "BBB", limit: "1", combinesWithOrder: true });
  await ctx.kv.set(`limit:${bbb.id}`, {
    version: 3, paid: 0,
    carts: { "cart-holder": { expiresAt: Date.now() + 60_000, ref: "h_holder" } },
  });
  const lanes = new AsyncLocalStorage();
  const cartX = await cartKey("cart-x");
  const cartY = await cartKey("cart-y");
  let noted = false;
  let paused = () => {};
  const aPaused = new Promise(resolve => { paused = resolve; });
  let resume = () => {};
  const aGate = new Promise(resolve => { resume = resolve; });
  const publish = ctx.storage.holds.compareAndSet.bind(ctx.storage.holds);
  ctx.storage.holds.compareAndSet = async (id, expected, data) => {
    // After cart X has reserved AAA and before that row exists. A same-cart rollback can drop the slot here.
    if (!noted && lanes.getStore() === "lane-a" && data?.coupon === aaa.id) {
      noted = true;
      paused();
      await aGate;
    }
    return publish(id, expected, data);
  };
  const aAsk = lanes.run("lane-a", () => ask(ctx, { cart: "cart-x", codes: ["AAA"], hold: true }));
  await aPaused;
  assert.deepEqual(await reserved(ctx, aaa.id), [cartX]);
  const bResult = await lanes.run("lane-b", () => ask(ctx, { cart: "cart-x", codes: ["AAA", "BBB"], hold: true }));
  assert.equal(bResult.answer, null);
  assert.equal(bResult.codes.find(result => result.code === "BBB").reason, "used_up");
  assert.deepEqual(await reserved(ctx, aaa.id), []);
  assert.equal(ctx.storage.holds.rows.has(`${cartX}:${aaa.id}`), false);
  const yResult = await lanes.run("lane-y", () => ask(ctx, { cart: "cart-y", codes: ["AAA"], hold: true }));
  assert.equal(yResult.codes[0].ok, true, JSON.stringify(yResult.codes));
  assert.equal(ctx.storage.holds.rows.get(`${cartY}:${aaa.id}`).data.ref, yResult.answer.ref);
  resume();
  const aResult = await aAsk;
  assert.equal(aResult.answer, null);
  assert.equal(aResult.codes[0].reason, "used_up");
  assert.equal(ctx.storage.holds.rows.has(`${cartX}:${aaa.id}`), false);
  assert.equal(ctx.storage.holds.rows.get(`${cartY}:${aaa.id}`).data.ref, yResult.answer.ref);
  assert.deepEqual(await reserved(ctx, aaa.id), [cartY]);
  assert.deepEqual(bookRefs(await ctx.kv.get(`limit:${aaa.id}`)), [yResult.answer.ref]);
  assert.equal(active(ctx.storage.holds, aaa.id).length, 1);
});

test("a thrown paid-use recheck rolls the new reservation back before the error leaves", async () => {
  const ctx = store();
  const coupon = await save(ctx, { code: "ONCE", limit: "1" });
  const compareAndSet = ctx.kv.compareAndSet.bind(ctx.kv);
  const count = ctx.storage.uses.count.bind(ctx.storage.uses);
  let armed = false;
  let thrown = false;
  ctx.kv.compareAndSet = async (key, expected, value) => {
    const result = await compareAndSet(key, expected, value);
    if (result.applied && key === `limit:${coupon.id}`) armed = true;
    return result;
  };
  ctx.storage.uses.count = async where => {
    // The recheck is the first paid-use read after the reservation write. Later reads must still work so the rollback can finish.
    if (armed && !thrown && where?.coupon === coupon.id && where.test === false) {
      thrown = true;
      throw new Error("storage down");
    }
    return count(where);
  };
  await assert.rejects(() => ask(ctx, { cart: "cart-x", codes: ["ONCE"], hold: true }), /storage down/);
  assert.equal(thrown, true);
  assert.equal(ctx.storage.holds.rows.size, 0);
  assert.deepEqual(await reserved(ctx, coupon.id), []);
  const other = await ask(ctx, { cart: "cart-z", codes: ["ONCE"], hold: true });
  assert.equal(other.codes[0].ok, true, JSON.stringify(other.codes));
  assert.equal(active(ctx.storage.holds, coupon.id).length, 1);
  assert.deepEqual(await reserved(ctx, coupon.id), [await cartKey("cart-z")]);
});

test("a superseded shopper slot cannot publish a hold another cart already took", { timeout: 10_000 }, async () => {
  const ctx = store();
  const aaa = await save(ctx, { code: "AAA", oncePerShopper: true, combinesWithOrder: true });
  const bbb = await save(ctx, { code: "BBB", limit: "1", combinesWithOrder: true });
  await ctx.kv.set(`limit:${bbb.id}`, {
    version: 3, paid: 0,
    carts: { "cart-holder": { expiresAt: Date.now() + 60_000, ref: "h_holder" } },
  });
  const email = "sam@example.test";
  const lanes = new AsyncLocalStorage();
  const cartX = await cartKey("cart-x");
  const cartY = await cartKey("cart-y");
  const shopperKey = `shopper:${aaa.id}:${await digest(`email:${email}`)}`;
  let noted = false;
  let paused = () => {};
  const aPaused = new Promise(resolve => { paused = resolve; });
  let resume = () => {};
  const aGate = new Promise(resolve => { resume = resolve; });
  const publish = ctx.storage.holds.compareAndSet.bind(ctx.storage.holds);
  ctx.storage.holds.compareAndSet = async (id, expected, data) => {
    // After cart X has reserved the shopper slot and before that row exists.
    if (!noted && lanes.getStore() === "lane-a" && data?.coupon === aaa.id) {
      noted = true;
      paused();
      await aGate;
    }
    return publish(id, expected, data);
  };
  const aAsk = lanes.run("lane-a", () => ask(ctx, { cart: "cart-x", email, codes: ["AAA"], hold: true }));
  await aPaused;
  assert.equal((await ctx.kv.get(shopperKey)).cart, cartX);
  assert.equal(ctx.storage.holds.rows.has(`${cartX}:${aaa.id}`), false);
  const bResult = await lanes.run("lane-b", () => ask(ctx, { cart: "cart-x", email, codes: ["AAA", "BBB"], hold: true }));
  assert.equal(bResult.answer, null);
  assert.equal(bResult.codes.find(result => result.code === "BBB").reason, "used_up");
  assert.equal(await ctx.kv.get(shopperKey), null);
  assert.equal(ctx.storage.holds.rows.has(`${cartX}:${aaa.id}`), false);
  const yResult = await lanes.run("lane-y", () => ask(ctx, { cart: "cart-y", email, codes: ["AAA"], hold: true }));
  assert.equal(yResult.codes[0].ok, true, JSON.stringify(yResult.codes));
  assert.equal((await ctx.kv.get(shopperKey)).ref, yResult.answer.ref);
  assert.equal((await ctx.kv.get(shopperKey)).cart, cartY);
  assert.equal(ctx.storage.holds.rows.get(`${cartY}:${aaa.id}`).data.ref, yResult.answer.ref);
  resume();
  const aResult = await aAsk;
  assert.equal(aResult.answer, null);
  assert.equal(aResult.codes[0].reason, "used_by_you");
  assert.equal(ctx.storage.holds.rows.has(`${cartX}:${aaa.id}`), false);
  assert.equal(ctx.storage.holds.rows.get(`${cartY}:${aaa.id}`).data.ref, yResult.answer.ref);
  assert.equal((await ctx.kv.get(shopperKey)).cart, cartY);
  assert.equal([...ctx.storage.holds.rows.values()].filter(row => row.data.coupon === aaa.id).length, 1);
  assert.equal((await ask(ctx, { cart: "cart-z", email, codes: ["AAA"], hold: true })).codes[0].reason, "used_by_you");
});

test("a restored reservation is removed when its hold disappears before the rollback lands", { timeout: 10_000 }, async () => {
  const ctx = store();
  const aaa = await save(ctx, { code: "AAA", limit: "1", combinesWithOrder: true });
  const bbb = await save(ctx, { code: "BBB", limit: "1", combinesWithOrder: true });
  const first = await ask(ctx, { cart: "cart-same", codes: ["AAA"], hold: true });
  assert.equal(first.codes[0].ok, true, JSON.stringify(first.codes));
  const pRef = first.answer.ref;
  const cartHash = await cartKey("cart-same");
  await ctx.kv.set(`limit:${bbb.id}`, {
    version: 3, paid: 0,
    carts: { "cart-holder": { expiresAt: Date.now() + 60_000, ref: "h_holder" } },
  });
  let noted = false;
  let paused = () => {};
  const holdSeen = new Promise(resolve => { paused = resolve; });
  let resume = () => {};
  const gate = new Promise(resolve => { resume = resolve; });
  const query = ctx.storage.holds.query.bind(ctx.storage.holds);
  ctx.storage.holds.query = async options => {
    const result = await query(options);
    const where = options?.where;
    // restoreLimit has read the live hold and not yet written the previous reservation back.
    if (!noted && where?.coupon === aaa.id && where?.cart === cartHash && result.items.some(item => item.data.ref === pRef)) {
      noted = true;
      paused();
      await gate;
    }
    return result;
  };
  const stacked = ask(ctx, { cart: "cart-same", codes: ["AAA", "BBB"], hold: true });
  await holdSeen;
  const during = await ctx.kv.get(`limit:${aaa.id}`);
  assert.equal(bookRefs(during).includes(pRef), false);
  assert.equal(ctx.storage.holds.rows.get(`${cartHash}:${aaa.id}`).data.ref, pRef);
  const beforeRelease = await ctx.kv.getVersioned(`limit:${aaa.id}`);
  assert.deepEqual(await routes["checkout/release"].handler(storeCode({ cart: "cart-same" }), ctx), { released: 1 });
  const afterRelease = await ctx.kv.getVersioned(`limit:${aaa.id}`);
  assert.equal(afterRelease.revision, beforeRelease.revision);
  assert.equal(bookRefs(afterRelease.value).includes(pRef), false);
  assert.equal(ctx.storage.holds.rows.has(`${cartHash}:${aaa.id}`), false);
  resume();
  const failed = await stacked;
  assert.equal(failed.answer, null);
  assert.equal(failed.codes.find(code => code.code === "BBB").reason, "used_up");
  assert.equal(bookRefs(await ctx.kv.get(`limit:${aaa.id}`)).includes(pRef), false);
  assert.deepEqual(await reserved(ctx, aaa.id), []);
  assert.equal(ctx.storage.holds.rows.size, 0);
  const other = await ask(ctx, { cart: "cart-other", codes: ["AAA"], hold: true });
  assert.equal(other.codes[0].ok, true, JSON.stringify(other.codes));
  assert.deepEqual(await reserved(ctx, aaa.id), [await cartKey("cart-other")]);
  assert.equal(bookRefs(await ctx.kv.get(`limit:${aaa.id}`)).includes(pRef), false);
});

test("a thrown final reservation read rolls the published one-use hold back", { timeout: 10_000 }, async () => {
  const ctx = store();
  const coupon = await save(ctx, { code: "ONCE", limit: "1" });
  const publish = ctx.storage.holds.compareAndSet.bind(ctx.storage.holds);
  const getVersioned = ctx.kv.getVersioned.bind(ctx.kv);
  let published = false;
  let readsAfterPublish = 0;
  ctx.storage.holds.compareAndSet = async (id, expected, data) => {
    const result = await publish(id, expected, data);
    if (result.applied && data?.coupon === coupon.id) published = true;
    return result;
  };
  ctx.kv.getVersioned = async key => {
    if (published && key === `limit:${coupon.id}`) {
      readsAfterPublish += 1;
      // The post-publication check is the first read. Only the later read, the one before the answer, fails.
      if (readsAfterPublish === 2) throw new Error("storage down");
    }
    return getVersioned(key);
  };
  await assert.rejects(() => ask(ctx, { cart: "cart-x", codes: ["ONCE"], hold: true }), /storage down/);
  assert.equal(readsAfterPublish >= 2, true);
  assert.equal(ctx.storage.holds.rows.size, 0);
  assert.deepEqual(await reserved(ctx, coupon.id), []);
  const other = await ask(ctx, { cart: "cart-z", codes: ["ONCE"], hold: true });
  assert.equal(other.codes[0].ok, true, JSON.stringify(other.codes));
  assert.equal(active(ctx.storage.holds, coupon.id).length, 1);
  assert.deepEqual(await reserved(ctx, coupon.id), [await cartKey("cart-z")]);
});
test("subset retry does not adopt an uncommitted hold that later rolls back", { timeout: 10_000 }, async () => {
  const ctx = store();
  const aaa = await save(ctx, { code: "AAA", limit: "1", combinesWithOrder: true });
  const bbb = await save(ctx, { code: "BBB", limit: "1", combinesWithOrder: true });
  const lanes = new AsyncLocalStorage();
  const cartHash = await cartKey("cart-x");
  let noted = false;
  let paused = () => {};
  const aPaused = new Promise(resolve => { paused = resolve; });
  let resume = () => {};
  const gate = new Promise(resolve => { resume = resolve; });
  const publish = ctx.storage.holds.compareAndSet.bind(ctx.storage.holds);
  let aRef = null;
  ctx.storage.holds.compareAndSet = async (id, expected, data) => {
    if (!noted && lanes.getStore() === "lane-a" && data?.coupon === bbb.id) {
      noted = true;
      paused();
      await gate;
      throw new Error("storage down");
    }
    const result = await publish(id, expected, data);
    if (lanes.getStore() === "lane-a" && data?.coupon === aaa.id && result.applied) {
      aRef = data.ref;
    }
    return result;
  };
  const aAsk = lanes.run("lane-a", () => ask(ctx, { cart: "cart-x", codes: ["AAA", "BBB"], hold: true }).catch(error => error));
  await aPaused;
  const snapshot = ctx.storage.holds.rows.get(`${cartHash}:${aaa.id}`);
  assert.ok(snapshot, "AAA should be published before the pause");
  assert.equal(snapshot.data.committed, false);
  assert.equal(snapshot.data.ref, aRef);
  const bResult = await lanes.run("lane-b", () => ask(ctx, { cart: "cart-x", codes: ["AAA"], hold: true }));
  assert.equal(bResult.codes[0].ok, true, JSON.stringify(bResult.codes));
  assert.notEqual(bResult.answer.ref, aRef, "subset retry must not adopt the uncommitted hold");
  resume();
  const aError = await aAsk;
  assert.ok(aError instanceof Error && /storage down/.test(String(aError.message || aError)), JSON.stringify(aError));
  const afterRollback = ctx.storage.holds.rows.get(`${cartHash}:${aaa.id}`);
  assert.ok(afterRollback, "B's committed hold must survive A's rollback");
  assert.equal(afterRollback.data.ref, bResult.answer.ref);
  assert.notEqual(afterRollback.data.committed, false);
  assert.deepEqual(bookRefs(await ctx.kv.get(`limit:${aaa.id}`)), [bResult.answer.ref]);
  assert.deepEqual(await reserved(ctx, bbb.id), []);
  assert.equal(ctx.storage.holds.rows.has(`${cartHash}:${bbb.id}`), false);
  const again = await ask(ctx, { cart: "cart-x", codes: ["AAA"], hold: true });
  assert.equal(again.answer.ref, bResult.answer.ref);
  const otherY = await ask(ctx, { cart: "cart-y", codes: ["AAA"], hold: true });
  assert.equal(otherY.codes[0].reason, "used_up");
});
test("full-set retry does not adopt rows before the attempt commits", { timeout: 10_000 }, async () => {
  const ctx = store();
  const aaa = await save(ctx, { code: "AAA", limit: "1", combinesWithOrder: true });
  const bbb = await save(ctx, { code: "BBB", limit: "1", combinesWithOrder: true });
  const lanes = new AsyncLocalStorage();
  const cartHash = await cartKey("cart-x");
  let published = false;
  let aPaused = () => {};
  const pausedGate = new Promise(resolve => { aPaused = resolve; });
  let resume = () => {};
  const gate = new Promise(resolve => { resume = resolve; });
  let readsAfterPublish = 0;
  const publish = ctx.storage.holds.compareAndSet.bind(ctx.storage.holds);
  ctx.storage.holds.compareAndSet = async (id, expected, data) => {
    const result = await publish(id, expected, data);
    if (result.applied && lanes.getStore() === "lane-a" && (data.coupon === aaa.id || data.coupon === bbb.id)) {
      const aaaRow = ctx.storage.holds.rows.get(`${cartHash}:${aaa.id}`);
      const bbbRow = ctx.storage.holds.rows.get(`${cartHash}:${bbb.id}`);
      if (aaaRow && bbbRow && aaaRow.data.ref === bbbRow.data.ref) published = true;
    }
    return result;
  };
  const getVersioned = ctx.kv.getVersioned.bind(ctx.kv);
  ctx.kv.getVersioned = async key => {
    if (published && lanes.getStore() === "lane-a" && key === `limit:${aaa.id}`) {
      readsAfterPublish += 1;
      if (readsAfterPublish === 1) {
        aPaused();
        await gate;
        throw new Error("storage down");
      }
    }
    return getVersioned(key);
  };
  const aAsk = lanes.run("lane-a", () => ask(ctx, { cart: "cart-x", codes: ["AAA", "BBB"], hold: true }).catch(error => error));
  await pausedGate;
  const aaaRow = ctx.storage.holds.rows.get(`${cartHash}:${aaa.id}`);
  const bbbRow = ctx.storage.holds.rows.get(`${cartHash}:${bbb.id}`);
  assert.ok(aaaRow && bbbRow, "attempt A should have published both rows before pausing");
  assert.equal(aaaRow.data.ref, bbbRow.data.ref);
  assert.equal(aaaRow.data.committed, false);
  assert.equal(bbbRow.data.committed, false);
  const aRef = aaaRow.data.ref;
  const bResult = await lanes.run("lane-b", () => ask(ctx, { cart: "cart-x", codes: ["AAA", "BBB"], hold: true }));
  assert.equal(bResult.codes.every(code => code.ok), true, JSON.stringify(bResult.codes));
  assert.notEqual(bResult.answer.ref, aRef, "full-set retry must not adopt uncommitted rows");
  resume();
  const aError = await aAsk;
  assert.ok(aError instanceof Error && /storage down/.test(String(aError.message || aError)), JSON.stringify(aError));
  const finalAaa = ctx.storage.holds.rows.get(`${cartHash}:${aaa.id}`);
  const finalBbb = ctx.storage.holds.rows.get(`${cartHash}:${bbb.id}`);
  assert.ok(finalAaa && finalBbb, "B's committed rows must survive A's rollback");
  assert.equal(finalAaa.data.ref, bResult.answer.ref);
  assert.equal(finalBbb.data.ref, bResult.answer.ref);
  assert.notEqual(finalAaa.data.committed, false);
  assert.notEqual(finalBbb.data.committed, false);
  assert.deepEqual(bookRefs(await ctx.kv.get(`limit:${aaa.id}`)), [bResult.answer.ref]);
  assert.deepEqual(bookRefs(await ctx.kv.get(`limit:${bbb.id}`)), [bResult.answer.ref]);
  const again = await ask(ctx, { cart: "cart-x", codes: ["AAA", "BBB"], hold: true });
  assert.equal(again.answer.ref, bResult.answer.ref);
});
test("a stacked commit failure leaves no adoptable orphan row", { timeout: 10_000 }, async () => {
  const ctx = store();
  const aaa = await save(ctx, { code: "AAA", limit: "1", combinesWithOrder: true });
  const bbb = await save(ctx, { code: "BBB", limit: "1", combinesWithOrder: true });
  const commit = ctx.storage.holds.compareAndSet.bind(ctx.storage.holds);
  ctx.storage.holds.compareAndSet = async (id, expected, data) => {
    if (data.coupon === bbb.id && data.committed === true) throw new Error("storage down");
    return commit(id, expected, data);
  };
  await assert.rejects(() => ask(ctx, { cart: "cart-a", codes: ["AAA", "BBB"], hold: true }), /storage down/);
  const cartHash = await cartKey("cart-a");
  assert.equal(ctx.storage.holds.rows.size, 0);
  assert.deepEqual(await reserved(ctx, aaa.id), []);
  assert.deepEqual(await reserved(ctx, bbb.id), []);
  assert.equal(await ctx.kv.get(`holdgen:${cartHash}`), null);
  ctx.storage.holds.compareAndSet = commit;
  const again = await ask(ctx, { cart: "cart-a", codes: ["AAA"], hold: true });
  assert.equal(again.codes[0].ok, true, JSON.stringify(again.codes));
  assert.equal(again.answer.ref.split(".").slice(1).join("."), aaa.id);
  assert.deepEqual(bookRefs(await ctx.kv.get(`limit:${aaa.id}`)), [again.answer.ref]);
  assert.deepEqual(await ctx.kv.get(`holdgen:${cartHash}`), { ref: again.answer.ref, until: ctx.storage.holds.rows.get(`${cartHash}:${aaa.id}`).data.until });
  const other = await ask(ctx, { cart: "cart-b", codes: ["AAA"], hold: true });
  assert.equal(other.codes[0].reason, "used_up");
  assert.equal(active(ctx.storage.holds, aaa.id).length, 1);
});
test("a replaced reservation never commits without its slot", { timeout: 10_000 }, async () => {
  const ctx = store();
  const aaa = await save(ctx, { code: "AAA", limit: "1", combinesWithOrder: true });
  const bbb = await save(ctx, { code: "BBB", limit: "1", combinesWithOrder: true });
  await ctx.kv.set(`limit:${bbb.id}`, {
    version: 3, paid: 0,
    carts: { "cart-holder": { expiresAt: Date.now() + 60_000, ref: "h_holder" } },
  });
  const lanes = new AsyncLocalStorage();
  const cartX = await cartKey("cart-x");
  const cartY = await cartKey("cart-y");
  let noted = false;
  let paused = () => {};
  const aPaused = new Promise(resolve => { paused = resolve; });
  let resume = () => {};
  const aGate = new Promise(resolve => { resume = resolve; });
  const getVersioned = ctx.storage.holds.getVersioned.bind(ctx.storage.holds);
  ctx.storage.holds.getVersioned = async id => {
    if (!noted && lanes.getStore() === "lane-a" && id === `${cartX}:${aaa.id}`) {
      const row = ctx.storage.holds.rows.get(id);
      if (row && row.data.committed === false) {
        noted = true;
        paused();
        await aGate;
      }
    }
    return getVersioned(id);
  };
  const aAsk = lanes.run("lane-a", () => ask(ctx, { cart: "cart-x", codes: ["AAA"], hold: true }).catch(error => error));
  await aPaused;
  const aRow = ctx.storage.holds.rows.get(`${cartX}:${aaa.id}`);
  assert.ok(aRow, "attempt A should have published its row before pausing");
  const aRef = aRow.data.ref;
  assert.deepEqual(bookRefs(await ctx.kv.get(`limit:${aaa.id}`)), [aRef]);
  const bResult = await lanes.run("lane-b", () => ask(ctx, { cart: "cart-x", codes: ["AAA", "BBB"], hold: true }));
  assert.equal(bResult.answer, null);
  assert.equal(bResult.codes.find(result => result.code === "BBB").reason, "used_up");
  assert.deepEqual(bookRefs(await ctx.kv.get(`limit:${aaa.id}`)), [aRef]);
  assert.equal(ctx.storage.holds.rows.get(`${cartX}:${aaa.id}`).data.ref, aRef);
  const yResult = await lanes.run("lane-y", () => ask(ctx, { cart: "cart-y", codes: ["AAA"], hold: true }));
  assert.equal(yResult.codes[0].reason, "used_up");
  resume();
  const aResult = await aAsk;
  assert.ok(!(aResult instanceof Error), JSON.stringify(aResult));
  assert.equal(aResult.codes[0].ok, true, JSON.stringify(aResult.codes));
  assert.equal(aResult.answer.ref, aRef);
  assert.equal(ctx.storage.holds.rows.get(`${cartX}:${aaa.id}`).data.ref, aRef);
  assert.equal(ctx.storage.holds.rows.get(`${cartX}:${aaa.id}`).data.committed, true);
  assert.deepEqual(await reserved(ctx, aaa.id), [cartX]);
  assert.deepEqual(bookRefs(await ctx.kv.get(`limit:${aaa.id}`)), [aRef]);
  assert.deepEqual(await ctx.kv.get(`holdgen:${cartX}`), { ref: aRef, until: ctx.storage.holds.rows.get(`${cartX}:${aaa.id}`).data.until });
  assert.equal(active(ctx.storage.holds, aaa.id).length, 1);
  assert.equal(ctx.storage.holds.rows.has(`${cartY}:${aaa.id}`), false);
});

const payFor = (ctx, answer, order) => routes["courier/inbox"].handler(courier({
  op: "deliver", from: "dinkus-commerce", topic: "order.paid", after: null, next: order,
  items: [{
    id: `${order}:paid`, at: "2026-11-24T15:00:00.000Z",
    data: {
      orderId: order, number: 1100, test: false, email: "sam@example.test", lines: [],
      total: { currency: "USD", minor: "12600" },
      addons: [{ from: "dinkus-coupons", ref: answer.ref, codes: answer.codes }],
    },
  }],
}), ctx);

/** Writes a newer generation over `key` and returns that record. */
const replaceGen = async (ctx, key, cart) => {
  const current = await ctx.kv.getVersioned(key);
  const newer = { ref: `h_newer_${cart}`, until: new Date(Date.now() + 60 * 60_000).toISOString() };
  assert.equal((await ctx.kv.compareAndSet(key, current.revision, newer)).applied, true);
  return newer;
};

test("a generation record is stored with the hold's expiration", async () => {
  const ctx = store();
  const writes = [];
  const compareAndSet = ctx.kv.compareAndSet.bind(ctx.kv);
  ctx.kv.compareAndSet = async (key, expected, value, options) => {
    if (typeof key === "string" && key.startsWith("holdgen:")) writes.push({ value, options });
    return compareAndSet(key, expected, value, options);
  };
  const coupon = await save(ctx, { code: "LIFE", limit: "1" });
  const held = await ask(ctx, { cart: "cart-life", codes: ["LIFE"], hold: true });
  const hash = await cartKey("cart-life");
  const until = ctx.storage.holds.rows.get(`${hash}:${coupon.id}`).data.until;
  assert.equal(writes.length, 1);
  const write = writes[0];
  assert.deepEqual(write.value, { ref: held.answer.ref, until });
  const at = Date.parse(until);
  assert.equal(write.options.expiration, Math.ceil(at / 1000));
  const remain = Math.max(1, Math.ceil((at - Date.now()) / 1000));
  assert.ok(write.options.ttl === remain || write.options.ttl === remain + 1 || write.options.ttl === remain + 2);
  assert.ok(write.options.ttl <= 60 * 60);
  assert.ok(write.options.expiration > Math.floor(Date.now() / 1000));
});

test("settlement, release and sweep remove a finished generation record", async () => {
  const ctx = store();
  const coupon = await save(ctx, { code: "DONE", limit: "3" });
  const finish = async (cart, order, how) => {
    const held = await ask(ctx, { cart, codes: ["DONE"], hold: true });
    const hash = await cartKey(cart);
    const key = `holdgen:${hash}`;
    assert.equal((await ctx.kv.get(key)).ref, held.answer.ref);
    if (how === "settle") assert.equal((await payFor(ctx, held.answer, order)).saved, 1);
    else if (how === "release") assert.equal((await routes["checkout/release"].handler(storeCode({ cart }), ctx)).released, 1);
    else {
      ctx.storage.holds.rows.get(`${hash}:${coupon.id}`).data.until = new Date(Date.now() - 1000).toISOString();
      await plugin.hooks.cron({ name: "sweep" }, ctx);
    }
    assert.equal(ctx.storage.holds.rows.has(`${hash}:${coupon.id}`), false);
    assert.equal(await ctx.kv.get(key), null);
  };
  await finish("cart-pay", "order-pay", "settle");
  await finish("cart-let", "order-let", "release");
  await finish("cart-old", "order-old", "sweep");
});

test("an older generation finish leaves the replacement record", async () => {
  const ctx = store();
  const coupon = await save(ctx, { code: "FENCE", limit: "3" });
  const finish = async (cart, order, how) => {
    const held = await ask(ctx, { cart, codes: ["FENCE"], hold: true });
    const hash = await cartKey(cart);
    const key = `holdgen:${hash}`;
    const newer = await replaceGen(ctx, key, cart);
    if (how === "settle") assert.equal((await payFor(ctx, held.answer, order)).saved, 1);
    else if (how === "release") assert.equal((await routes["checkout/release"].handler(storeCode({ cart }), ctx)).released, 1);
    else {
      ctx.storage.holds.rows.get(`${hash}:${coupon.id}`).data.until = new Date(Date.now() - 1000).toISOString();
      await plugin.hooks.cron({ name: "sweep" }, ctx);
    }
    assert.equal(ctx.storage.holds.rows.has(`${hash}:${coupon.id}`), false);
    assert.deepEqual(await ctx.kv.get(key), newer);
  };
  await finish("cart-pay", "order-fence-pay", "settle");
  await finish("cart-let", "order-fence-let", "release");
  await finish("cart-old", "order-fence-old", "sweep");
});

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
  ctx.storage.holds.put = async () => { throw new Error("storage down"); };
  await assert.rejects(() => ask(ctx, { codes: ["ONCE"], hold: true }), /storage down/);
  assert.deepEqual(await reserved(ctx, coupon.id), []);
  assert.equal(ctx.storage.holds.rows.size, 0);
  ctx.storage.holds.put = put;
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

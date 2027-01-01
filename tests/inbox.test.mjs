import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import plugin from "../dist/plugin.mjs";
import { approvedSave } from "./approval.mjs";
import { courier, lines, owner, storeCode, store } from "./store.mjs";

const routes = plugin.routes;
/**
 * Workerd's plugin storage. Collections are created when read and are not own properties, so
 * `Object.keys` and `Object.entries` stay empty. Symbols and other properties pass through.
 */
const workerdStorage = (storage) => new Proxy(Object.create(null), {
  get: (_target, prop) => storage[prop],
  has: (_target, prop) => prop in storage,
  ownKeys: () => [],
  getOwnPropertyDescriptor: () => undefined,
  set: (_target, prop, value) => { storage[prop] = value; return true; },
  deleteProperty: (_target, prop) => { delete storage[prop]; return true; },
});
const inbox = (ctx, input) => routes["courier/inbox"].handler(courier(input), { ...ctx, storage: workerdStorage(ctx.storage) });
const save = async (ctx, fields) => (await approvedSave(ctx, { discount: "percent", percent: "10", ...fields })).coupon;
const BOOKMARK_KEY = "courier:after:dinkus-commerce:order.paid";
const PARTIAL_KEY = `${BOOKMARK_KEY}:partial`;
/** The SHA-256 hex fingerprint the inbox stores for a finished prefix (or full page for legacy cursors). */
const pageTag = (items) => createHash("sha256").update(JSON.stringify(items)).digest("hex");
/** Every storage and kv call counted one; the `cap + 1`th call fails the way an exhausted D1 budget would. */
const meter = (ctx, cap, state = { calls: 0 }) => {
  const gate = obj => new Proxy(obj, {
    get: (target, prop) => {
      const value = target[prop];
      return typeof value === "function" ? async (...args) => {
        if (++state.calls > cap) throw new Error("D1 budget exceeded");
        return value.apply(target, args);
      } : value;
    },
  });
  const cached = new Map();
  const storage = new Proxy(ctx.storage, {
    get: (target, prop) => {
      if (typeof prop === "symbol") return target[prop];
      if (cached.has(prop)) return cached.get(prop);
      const value = target[prop];
      if (value !== null && typeof value === "object") {
        const gated = gate(value);
        cached.set(prop, gated);
        return gated;
      }
      return value;
    },
  });
  return { ...ctx, storage, kv: gate(ctx.kv) };
};
/** Orders whose use row is written during later deliveries, in the order the writes happen. */
const trackUses = (ctx) => {
  const orders = [];
  const uses = ctx.storage.uses;
  const compareAndSet = uses.compareAndSet;
  uses.compareAndSet = async (id, expected, data) => {
    orders.push(data.order);
    return compareAndSet.call(uses, id, expected, data);
  };
  return orders;
};
const paid = (orderId, addons, over = {}) => ({ id: `${orderId}:paid`, at: "2026-11-24T15:00:00.000Z",
  data: { orderId, number: 1001, test: false, email: "sam@example.test", lines: [], total: { currency: "USD", minor: "12600" }, addons, ...over } });
const used = async (ctx, id) => (await routes["tools/get"].handler(owner({ id }), ctx)).coupon.used;

test("the inbox is for the store's courier only, and asks Commerce for paid orders", async () => {
  const ctx = store();
  await assert.rejects(routes["courier/inbox"].handler(owner({ courier: 1, op: "wants" }), ctx), /^PluginRouteError: COURIER_ONLY/);
  await assert.rejects(inbox(ctx, { op: "deliver", from: "dinkus-commerce", topic: "order.shipped", items: [] }), /UNWANTED_TOPIC/);
  assert.deepEqual(await inbox(ctx, { op: "wants" }), { courier: 1, wants: [{ from: "dinkus-commerce", topic: "order.paid", after: null, limit: 50 }] });
});

test("a paid order turns its hold into one counted use, once, and a test order never counts", async () => {
  const ctx = store();
  const coupon = await save(ctx, { code: "ONE", limit: "1" });
  const { answer } = await routes["checkout/answer"].handler(storeCode({ cart: "cart-1", codes: ["one"], lines: lines(), hold: true }), ctx);
  const delivery = { op: "deliver", from: "dinkus-commerce", topic: "order.paid", after: null, next: "k1",
    items: [paid("order-1", [{ from: "dinkus-coupons", ref: answer.ref, codes: answer.codes }]), paid("order-2", [])] };
  assert.deepEqual(await inbox(ctx, delivery), { courier: 1, saved: 1, moved: true });
  assert.equal(await used(ctx, coupon.id), 1);
  assert.equal(ctx.storage.holds.rows.size, 0, "the hold is gone once the use counts");
  // The same delivery again changes nothing.
  assert.deepEqual(await inbox(ctx, { ...delivery, after: "k1", next: "k1" }), { courier: 1, saved: 0, moved: false });
  assert.equal(await used(ctx, coupon.id), 1);
  // The one use is gone for everyone else now.
  const late = await routes["checkout/answer"].handler(storeCode({ cart: "cart-2", codes: ["ONE"], lines: lines() }), ctx);
  assert.equal(late.codes[0].reason, "used_up");
  // A test order is kept but does not count.
  await inbox(ctx, { ...delivery, after: "k1", next: "k2", items: [paid("order-3", [{ from: "dinkus-coupons", codes: ["ONE"] }], { test: true })] });
  assert.equal(await used(ctx, coupon.id), 1);
  assert.equal(ctx.storage.uses.rows.size, 2);
  assert.doesNotMatch(JSON.stringify([...ctx.storage.uses.rows.values()]), /example\.test/);
});

test("a payment after the hold lapsed still counts, even over the limit, and a rename since checkout loses nothing", async () => {
  const ctx = store();
  const coupon = await save(ctx, { code: "LAST", limit: "1" });
  const first = await routes["checkout/answer"].handler(storeCode({ cart: "a", codes: ["LAST"], lines: lines(), hold: true }), ctx);
  for (const row of ctx.storage.holds.rows.values()) row.data.until = new Date(Date.now() - 1).toISOString();
  const second = await routes["checkout/answer"].handler(storeCode({ cart: "b", codes: ["LAST"], lines: lines(), hold: true }), ctx);
  assert.equal(second.codes[0].ok, true);
  await approvedSave(ctx, { id: coupon.id, version: 1, code: "RENAMED" });
  await inbox(ctx, { op: "deliver", from: "dinkus-commerce", topic: "order.paid", after: null, next: "k1", items: [
    paid("order-b", [{ from: "dinkus-coupons", ref: second.answer.ref, codes: ["LAST"] }]),
    paid("order-a", [{ from: "dinkus-coupons", ref: first.answer.ref, codes: ["LAST"] }]),
  ] });
  assert.equal(await used(ctx, coupon.id), 2);
});

/** Eight six-code test orders plus one real one-use order: 49 holds, taller than one 30-call window. */
const tallBatch = async ctx => {
  const money = [];
  for (let i = 1; i <= 5; i++) {
    money.push(await save(ctx, { code: `A${i}`, percent: String(i), combinesWithProduct: true, combinesWithOrder: true, combinesWithShipping: true }));
  }
  const ship = await save(ctx, { code: "SHIPX", discount: "none", freeShipping: true, combinesWithProduct: true, combinesWithOrder: true, combinesWithShipping: true });
  const ninth = await save(ctx, { code: "ONCE", limit: "1" });
  const six = [...money, ship].map(coupon => coupon.code);
  const items = [];
  for (let i = 1; i <= 8; i++) {
    const { answer } = await routes["checkout/answer"].handler(storeCode({ cart: `test-${i}`, codes: six, lines: lines(), hold: true }), ctx);
    assert.equal(answer.codes.length, 6);
    items.push(paid(`test-${i}`, [{ from: "dinkus-coupons", ref: answer.ref, codes: answer.codes }], { test: true }));
  }
  const { answer: last } = await routes["checkout/answer"].handler(storeCode({ cart: "real-9", codes: ["ONCE"], lines: lines(), hold: true }), ctx);
  items.push(paid("real-9", [{ from: "dinkus-coupons", ref: last.ref, codes: last.codes }]));
  return { money, ship, ninth, items };
};

test("a batch taller than the D1 budget still counts every paid order, one window at a time", async () => {
  const ctx = store();
  const { money, ship, ninth, items } = await tallBatch(ctx);
  assert.equal(ctx.storage.holds.rows.size, 49);
  assert.equal(await ctx.kv.get(BOOKMARK_KEY), null);
  const state = { calls: 0 };
  const mctx = meter(ctx, 30, state);
  // The courier re-reads the same page while the bookmark stands still, so each tick offers the same 9 orders.
  const delivery = { op: "deliver", from: "dinkus-commerce", topic: "order.paid", after: null, next: "k1", items };
  let moved = false, ticks = 0, result;
  const saves = [];
  while (!moved && ticks < 20) {
    state.calls = 0;
    result = await inbox(mctx, delivery);
    saves.push(result.saved);
    assert.ok(state.calls <= 28, `tick ${ticks} spent ${state.calls} D1 calls`);
    ticks++;
    moved = result.moved;
    if (!moved) assert.equal(await ctx.kv.get(BOOKMARK_KEY), null, "the bookmark must not move before every use is saved");
  }
  assert.equal(moved, true, "the batch must finish under the 30-call budget");
  assert.ok(ticks > 1, "the batch took more than one window");
  assert.equal(result.moved, true);
  // The first window finishes 2 complete 6-code orders (12 uses) within 28 calls.
  assert.equal(saves[0], 12, "the first interrupted delivery reports every use it persisted");
  assert.equal(saves.reduce((sum, saved) => sum + saved, 0), 49, "saved across deliveries adds up to every persisted use");
  assert.equal(saves.reduce((sum, saved) => sum + saved, 0), ctx.storage.uses.rows.size);
  // Test uses are kept but stay out of merchant counts; the one-use code counted exactly once.
  assert.equal(await used(ctx, ninth.id), 1);
  for (const coupon of [...money, ship]) assert.equal(await used(ctx, coupon.id), 0);
  assert.equal(ctx.storage.uses.rows.size, 49);
  assert.equal(ctx.storage.holds.rows.size, 0, "every hold cleared with its use");
  const late = await routes["checkout/answer"].handler(storeCode({ cart: "late", codes: ["ONCE"], lines: lines() }), ctx);
  assert.equal(late.codes[0].reason, "used_up");
  // Replay adds no uses.
  assert.deepEqual(await inbox(ctx, { ...delivery, after: "k1", next: "k1" }), { courier: 1, saved: 0, moved: false });
  assert.equal(await used(ctx, ninth.id), 1);
  assert.equal(ctx.storage.uses.rows.size, 49);
});

test("pre-budget inbox state without a resume cursor resumes without dropping or double-counting uses", async () => {
  const ctx = store();
  const { money, ship, ninth, items } = await tallBatch(ctx);
  // Simulate test-1 already settled (uses written, holds removed, CartEnvelope cleared, and receipt persisted)
  // while the bookmark never moved and no resume cursor exists yet.
  for (const coupon of [...money, ship]) {
    await ctx.storage.uses.put(`test-1:${coupon.id}`, { coupon: coupon.id, order: "test-1", test: true, at: "2026-11-24T14:00:00.000Z" });
  }
  const firstRef = items[0].data.addons[0].ref;
  for (const [key, row] of [...ctx.storage.holds.rows]) if (row.data.ref === firstRef) await ctx.storage.holds.delete(key);
  const firstCart = `cart:${createHash("sha256").update("cart:test-1").digest("hex")}`;
  const firstEnv = ctx.storage.guesses.rows.get(firstCart);
  if (firstEnv) {
    firstEnv.data.phase = "idle";
    firstEnv.data.currentRef = null;
    firstEnv.data.couponSnapshot = [];
  }
  const emailHash = createHash("sha256").update("email:sam@example.test").digest("hex");
  const receiptKey = `receipt:${createHash("sha256").update(`test-1\0${firstRef}`).digest("hex")}`;
  await ctx.storage.guesses.put(receiptKey, {
    kind: "receipt", completed: true, orderId: "test-1", ref: firstRef, emailHash, test: true,
    couponIds: [...money, ship].map(c => c.id), at: "2026-11-24T14:00:00.000Z", until: "9999-12-31T23:59:59.999Z",
  });
  assert.equal(ctx.storage.uses.rows.size, 6);
  assert.equal(ctx.storage.holds.rows.size, 43);
  assert.equal(await ctx.kv.get(BOOKMARK_KEY), null);
  assert.equal(await ctx.kv.get(PARTIAL_KEY), null, "no resume cursor exists before the change");
  // A cursor-shaped value without the new fields must be ignored, not taken as orders already done.
  await ctx.kv.set(PARTIAL_KEY, { after: null, done: 8 });
  const state = { calls: 0 };
  const mctx = meter(ctx, 30, state);
  const delivery = { op: "deliver", from: "dinkus-commerce", topic: "order.paid", after: null, next: "k1", items };
  let moved = false, ticks = 0;
  const saves = [];
  while (!moved && ticks < 20) {
    state.calls = 0;
    const result = await inbox(mctx, delivery);
    saves.push(result.saved);
    assert.ok(state.calls <= 28, `tick ${ticks} spent ${state.calls} D1 calls`);
    ticks++;
    moved = result.moved;
    if (!moved) assert.equal(await ctx.kv.get(BOOKMARK_KEY), null, "the bookmark must not move before every use is saved");
  }
  assert.equal(moved, true, "the batch must finish under the 30-call budget");
  assert.ok(ticks > 1, "the batch took more than one window");
  // The 6 pre-existing uses are not counted again; every later use is counted exactly once.
  assert.equal(saves.reduce((sum, saved) => sum + saved, 0), 43);
  assert.equal(6 + saves.reduce((sum, saved) => sum + saved, 0), 49);
  assert.equal(ctx.storage.uses.rows.size, 49);
  assert.equal(6 + saves.reduce((sum, saved) => sum + saved, 0), ctx.storage.uses.rows.size);
  assert.equal(ctx.storage.holds.rows.size, 0, "every hold cleared with its use");
  assert.equal(await used(ctx, ninth.id), 1);
  // Replay adds no uses and reports none saved.
  assert.deepEqual(await inbox(ctx, { ...delivery, after: "k1", next: "k1" }), { courier: 1, saved: 0, moved: false });
  assert.equal(ctx.storage.uses.rows.size, 49);
});

test("workerd storage has no enumerable collections, and a paid order still counts", async () => {
  const ctx = store();
  const mark = Symbol("runtime");
  ctx.storage[mark] = { ok: true };
  ctx.storage.ready = true;
  const storage = workerdStorage(ctx.storage);
  assert.deepEqual(Object.keys(storage), []);
  assert.deepEqual(Object.entries(storage), []);
  assert.deepEqual(Object.getOwnPropertyNames(storage), []);
  assert.equal(storage.ready, true);
  assert.equal(storage[mark].ok, true);
  assert.equal(storage.coupons, ctx.storage.coupons);
  const coupon = await save(ctx, { code: "LAZY", limit: "1" });
  const { answer } = await routes["checkout/answer"].handler(storeCode({ cart: "lazy", codes: ["LAZY"], lines: lines(), hold: true }), ctx);
  const delivery = { op: "deliver", from: "dinkus-commerce", topic: "order.paid", after: null, next: "k1",
    items: [paid("lazy-1", [{ from: "dinkus-coupons", ref: answer.ref, codes: answer.codes }])] };
  assert.deepEqual(await inbox({ ...ctx, storage }, delivery), { courier: 1, saved: 1, moved: true });
  assert.equal(await used(ctx, coupon.id), 1);
  assert.equal(ctx.storage.holds.rows.size, 0);
});

test("an underfilled page keeps its completed prefix when ordinary orders are appended", async () => {
  const ctx = store();
  const { ninth, items } = await tallBatch(ctx);
  assert.ok(items.length < 50, "the page can still grow");
  const state = { calls: 0 };
  const mctx = meter(ctx, 30, state);
  const delivery = { op: "deliver", from: "dinkus-commerce", topic: "order.paid", after: null, next: "k1", items };
  state.calls = 0;
  const first = await inbox(mctx, delivery);
  assert.equal(first.moved, false);
  assert.equal(first.saved, 12, "the interrupted delivery still reports every use it persisted");
  const cursor = await ctx.kv.get(PARTIAL_KEY);
  assert.equal(cursor.after, null);
  assert.ok(cursor.done > 0 && cursor.done < items.length);
  assert.equal(cursor.prefixTag, pageTag(items.slice(0, cursor.done)));
  assert.notEqual(cursor.prefixTag, pageTag(items));
  assert.equal(await used(ctx, ninth.id), 0, "the one-use coupon is still past the pause");
  const skipped = new Set(items.slice(0, cursor.done).map(item => item.data.orderId));
  const touched = trackUses(ctx);
  const grown = [...items];
  let result = first;
  let guard = 0;
  while (!result.moved && guard < 12) {
    grown.push(paid(`plain-${guard}`, [], { test: true }));
    assert.ok(grown.length < 50, "the page stays underfilled");
    touched.length = 0;
    state.calls = 0;
    result = await inbox(mctx, { ...delivery, items: grown });
    assert.ok(state.calls <= 28, `tick ${guard} spent ${state.calls} D1 calls`);
    for (const order of touched) assert.equal(skipped.has(order), false, `resumed into the finished prefix at ${order}`);
    guard++;
  }
  assert.equal(result.moved, true, "the grown page finishes without rechecking the prefix");
  assert.ok(guard >= 1);
  assert.equal(await used(ctx, ninth.id), 1);
  assert.equal(ctx.storage.uses.rows.size, 49);
  assert.equal(ctx.storage.holds.rows.size, 0);
  const late = await routes["checkout/answer"].handler(storeCode({ cart: "late-grown", codes: ["ONCE"], lines: lines() }), ctx);
  assert.equal(late.codes[0].reason, "used_up");
});

test("a changed completed prefix starts over instead of skipping orders", async () => {
  const ctx = store();
  const { ninth, items } = await tallBatch(ctx);
  const state = { calls: 0 };
  const mctx = meter(ctx, 30, state);
  const delivery = { op: "deliver", from: "dinkus-commerce", topic: "order.paid", after: null, next: "k1", items };
  assert.equal((await inbox(mctx, delivery)).moved, false);
  const cursor = await ctx.kv.get(PARTIAL_KEY);
  assert.ok(cursor.done > 0);
  // Replay on mutated prefix restarts from index 0 (receipts checked from index 0, even though uses are already saved).
  const changed = items.map((item, index) => index === 0 ? { ...item, data: { ...item.data, number: 9 } } : item);
  const visitedReceipts = [];
  const origGetV = ctx.storage.guesses.getVersioned;
  ctx.storage.guesses.getVersioned = async (id) => {
    if (id.startsWith("receipt:")) visitedReceipts.push(id);
    return origGetV.call(ctx.storage.guesses, id);
  };
  state.calls = 0;
  const again = await inbox(mctx, { ...delivery, items: changed });
  ctx.storage.guesses.getVersioned = origGetV;
  assert.equal(again.moved, false);
  const firstRKey = `receipt:${createHash("sha256").update(`${items[0].data.orderId}\0${items[0].data.addons[0].ref}`).digest("hex")}`;
  assert.equal(visitedReceipts.includes(firstRKey), true, "a mutated prefix re-checks from the start");
  assert.equal(await used(ctx, ninth.id), 0);
  const saved = await ctx.kv.get(PARTIAL_KEY);
  assert.equal(saved.prefixTag, pageTag(changed.slice(0, saved.done)));
});

test("a pre-change full-page cursor resumes when the page is unchanged, then stores a prefix", async () => {
  const ctx = store();
  const { money, ship, ninth, items } = await tallBatch(ctx);
  for (const coupon of [...money, ship]) {
    await ctx.storage.uses.put(`test-1:${coupon.id}`, { coupon: coupon.id, order: "test-1", test: true, at: "2026-11-24T14:00:00.000Z" });
  }
  const firstRef = items[0].data.addons[0].ref;
  for (const [key, row] of [...ctx.storage.holds.rows]) if (row.data.ref === firstRef) await ctx.storage.holds.delete(key);
  await ctx.kv.set(PARTIAL_KEY, { after: null, done: 1, tag: pageTag(items) });
  const state = { calls: 0 };
  const mctx = meter(ctx, 30, state);
  const touched = trackUses(ctx);
  const delivery = { op: "deliver", from: "dinkus-commerce", topic: "order.paid", after: null, next: "k1", items };
  state.calls = 0;
  const first = await inbox(mctx, delivery);
  assert.equal(first.moved, false);
  assert.equal(touched.includes("test-1"), false, "the legacy cursor skips the order it already finished");
  const upgraded = await ctx.kv.get(PARTIAL_KEY);
  assert.ok(upgraded.done > 1);
  assert.equal(upgraded.prefixTag, pageTag(items.slice(0, upgraded.done)));
  assert.equal(upgraded.tag, undefined);
  let moved = false, ticks = 1;
  const saves = [first.saved];
  while (!moved && ticks < 20) {
    touched.length = 0;
    state.calls = 0;
    const result = await inbox(mctx, delivery);
    saves.push(result.saved);
    assert.equal(touched.includes("test-1"), false);
    assert.ok(state.calls <= 28, `tick ${ticks} spent ${state.calls} D1 calls`);
    ticks++;
    moved = result.moved;
  }
  assert.equal(moved, true);
  assert.equal(6 + saves.reduce((sum, saved) => sum + saved, 0), 49);
  assert.equal(ctx.storage.uses.rows.size, 49);
  assert.equal(ctx.storage.holds.rows.size, 0);
  assert.equal(await used(ctx, ninth.id), 1);
  assert.deepEqual(await inbox(ctx, { ...delivery, after: "k1", next: "k1" }), { courier: 1, saved: 0, moved: false });
  assert.equal(ctx.storage.uses.rows.size, 49);
});

test("a later page does not erase the bookmark page's partial cursor", async () => {
  const ctx = store();
  const { money, ship, ninth, items } = await tallBatch(ctx);
  const page1 = [...items];
  while (page1.length < 50) page1.push(paid(`pad-${page1.length}`, [], { test: true }));
  const page1LastId = page1[page1.length - 1].id;
  const fiftyFirst = paid("order-51", [], { test: true });
  const state = { calls: 0 };
  const mctx = meter(ctx, 30, state);
  const page = { op: "deliver", from: "dinkus-commerce", topic: "order.paid" };
  state.calls = 0;
  const first = await inbox(mctx, { ...page, after: null, next: page1LastId, items: page1 });
  assert.equal(first.moved, false);
  assert.equal(first.saved, 12);
  const paused = structuredClone(await ctx.kv.get(PARTIAL_KEY));
  assert.equal(paused.after, null);
  assert.ok(paused.done > 0 && paused.done < page1.length);
  assert.equal(paused.prefixTag, pageTag(page1.slice(0, paused.done)));
  assert.equal(await ctx.kv.get(BOOKMARK_KEY), null);
  assert.equal(await used(ctx, ninth.id), 0);
  const codes = [...money, ship].map(coupon => coupon.code);
  const heavy = [];
  for (let i = 1; i <= 8; i++) heavy.push(paid(`later-${i}`, [{ from: "dinkus-coupons", codes }], { test: true }));
  state.calls = 0;
  const stalled = await inbox(mctx, { ...page, after: page1LastId, next: "page-2", items: heavy });
  assert.equal(stalled.moved, false, "a later page cannot move the bookmark");
  assert.ok(stalled.saved > 0 && stalled.saved < heavy.length * codes.length, "the later page pauses before its own end");
  assert.deepEqual(await ctx.kv.get(PARTIAL_KEY), paused, "a pause on a later page must not replace the cursor");
  assert.equal(await ctx.kv.get(BOOKMARK_KEY), null);
  state.calls = 0;
  const tail = await inbox(mctx, { ...page, after: page1LastId, next: "page-2b", items: [fiftyFirst] });
  assert.deepEqual(tail, { courier: 1, saved: 0, moved: false });
  assert.deepEqual(await ctx.kv.get(PARTIAL_KEY), paused, "a finished later page must not clear the cursor");
  assert.equal(await ctx.kv.get(BOOKMARK_KEY), null);
  const skipped = new Set(page1.slice(0, paused.done).map(item => item.data.orderId));
  const touched = trackUses(ctx);
  let moved = false, guard = 0;
  while (!moved && guard < 20) {
    touched.length = 0;
    state.calls = 0;
    const result = await inbox(mctx, { ...page, after: null, next: page1LastId, items: page1 });
    for (const order of touched) assert.equal(skipped.has(order), false, `page 1 restarted at ${order}`);
    assert.ok(state.calls <= 28, `retry ${guard} spent ${state.calls} D1 calls`);
    guard++;
    moved = result.moved;
    if (!moved) {
      const next = await ctx.kv.get(PARTIAL_KEY);
      assert.equal(next.after, null);
      assert.ok(next.done >= paused.done);
      assert.equal(next.prefixTag, pageTag(page1.slice(0, next.done)));
    }
  }
  assert.equal(moved, true, "page 1 resumes from its saved prefix and finishes");
  assert.equal(await ctx.kv.get(BOOKMARK_KEY), page1LastId);
  assert.equal(await used(ctx, ninth.id), 1);
  assert.equal(ctx.storage.holds.rows.size, 0);
});

test("a failure mid-batch never advances the bookmark, and the batch still finishes", async () => {
  const ctx = store();
  await save(ctx, { code: "MID", percent: "10" });
  const items = [];
  for (let i = 1; i <= 3; i++) {
    const { answer } = await routes["checkout/answer"].handler(storeCode({ cart: `m-${i}`, codes: ["MID"], lines: lines(), hold: true }), ctx);
    items.push(paid(`order-${i}`, [{ from: "dinkus-coupons", ref: answer.ref, codes: answer.codes }]));
  }
  const delivery = { op: "deliver", from: "dinkus-commerce", topic: "order.paid", after: null, next: "k1", items };
  const fragile = meter(ctx, 10);
  await assert.rejects(inbox(fragile, delivery), /D1 budget exceeded/);
  assert.equal(ctx.storage.uses.rows.size, 1, "the first use landed before the failure");
  assert.equal(await ctx.kv.get(BOOKMARK_KEY), null, "a failure mid-batch advances no bookmark");
  const done = await inbox(ctx, delivery);
  assert.equal(done.moved, true);
  assert.equal(ctx.storage.uses.rows.size, 3);
  assert.equal(ctx.storage.holds.rows.size, 0);
  assert.deepEqual(await inbox(ctx, { ...delivery, after: "k1", next: "k1" }), { courier: 1, saved: 0, moved: false });
  assert.equal(ctx.storage.uses.rows.size, 3);
});

for (const when of ["before settling CAS", "after settling CAS"]) {
  test(`late paid cleanup preserves a replacement hold written ${when}`, async () => {
    const ctx = store();
    const coupon = await save(ctx, { code: "TRAIL10", limit: "2" });
    const ask = cart => routes["checkout/answer"].handler(storeCode({ cart, codes: ["TRAIL10"], lines: lines(), hold: true }), ctx);
    const { answer: previous } = await ask("cart-a");
    const envRow = [...ctx.storage.guesses.rows.values()].find(r => r.data.kind === "cart");
    const past = new Date(Date.now() - 1).toISOString();
    envRow.data.holdDeadline = past;
    envRow.data.until = past;
    for (const row of ctx.storage.holds.rows.values()) row.data.until = past;
    let next;
    const origGetV = ctx.storage.guesses.getVersioned;
    if (when === "before settling CAS") {
      let replaced = false;
      ctx.storage.guesses.getVersioned = async id => {
        const snapshot = await origGetV.call(ctx.storage.guesses, id);
        if (!replaced && id.startsWith("cart:") && snapshot?.value.currentRef === previous.ref) {
          replaced = true;
          next = (await ask("cart-a")).answer;
          assert.ok(next?.ref && next.ref !== previous.ref);
        }
        return snapshot;
      };
      const delivery = { op: "deliver", from: "dinkus-commerce", topic: "order.paid", after: null, next: "k1",
        items: [paid("order-a", [{ from: "dinkus-coupons", ref: previous.ref, codes: previous.codes }])] };
      const res = await inbox(ctx, delivery);
      ctx.storage.guesses.getVersioned = origGetV;
      // Contended CAS pauses without touching next's hold row; once cart-a's replacement hold exists, it stays intact.
      assert.equal(res.moved, false);
      assert.ok(next?.ref);
      assert.equal(ctx.storage.holds.rows.has(`${next.ref}:${coupon.id}`), true);
    } else {
      // If settling CAS already won, a concurrent replacement attempt refuses cleanly with HOLD_PINNED and preserves settlement.
      const origCas = ctx.storage.guesses.compareAndSet;
      let checked = false;
      ctx.storage.guesses.compareAndSet = async (id, expected, data) => {
        const res = await origCas.call(ctx.storage.guesses, id, expected, data);
        if (!checked && id.startsWith("cart:") && data?.phase === "settling" && res.applied) {
          checked = true;
          await assert.rejects(ask("cart-a"), /HOLD_PINNED/);
        }
        return res;
      };
      const delivery = { op: "deliver", from: "dinkus-commerce", topic: "order.paid", after: null, next: "k1",
        items: [paid("order-a", [{ from: "dinkus-coupons", ref: previous.ref, codes: previous.codes }])] };
      assert.deepEqual(await inbox(ctx, delivery), { courier: 1, saved: 1, moved: true });
      ctx.storage.guesses.compareAndSet = origCas;
      assert.equal(checked, true);
      assert.equal(await used(ctx, coupon.id), 1);
      assert.equal(ctx.storage.holds.rows.size, 0);
    }
  });
}

test("prefixTag uses 64-char SHA-256 hex and restarts safely on prefixTag mismatch", async () => {
  const ctx = store();
  const { items } = await tallBatch(ctx);
  const state = { calls: 0 };
  const mctx = meter(ctx, 30, state);
  const delivery = { op: "deliver", from: "dinkus-commerce", topic: "order.paid", after: null, next: "k1", items };
  const first = await inbox(mctx, delivery);
  assert.equal(first.moved, false);
  assert.ok(state.calls <= 28, `tick spent ${state.calls} D1 calls`);
  const cursor = await ctx.kv.get(PARTIAL_KEY);
  assert.match(cursor.prefixTag, /^[0-9a-f]{64}$/, "prefixTag must be 64-char lowercase SHA-256 hex");
  assert.equal(cursor.prefixTag, pageTag(items.slice(0, cursor.done)));
  // Corrupt one hex nibble of prefixTag: inbox must restart from index 0 (re-checking receipt 0) instead of skipping.
  const flipped = `${cursor.prefixTag[0] === "0" ? "1" : "0"}${cursor.prefixTag.slice(1)}`;
  await ctx.kv.set(PARTIAL_KEY, { ...cursor, prefixTag: flipped });
  const visitedReceipts = [];
  const origGetV = ctx.storage.guesses.getVersioned;
  ctx.storage.guesses.getVersioned = async (id) => {
    if (id.startsWith("receipt:")) visitedReceipts.push(id);
    return origGetV.call(ctx.storage.guesses, id);
  };
  state.calls = 0;
  const second = await inbox(mctx, delivery);
  ctx.storage.guesses.getVersioned = origGetV;
  assert.equal(second.moved, false);
  assert.ok(state.calls <= 28, `mismatch recovery tick spent ${state.calls} D1 calls`);
  const firstRKey = `receipt:${createHash("sha256").update(`${items[0].data.orderId}\0${items[0].data.addons[0].ref}`).digest("hex")}`;
  assert.equal(visitedReceipts.includes(firstRKey), true, "mismatched SHA-256 prefixTag restarts from index 0");
  assert.equal((await ctx.kv.get(PARTIAL_KEY)).prefixTag, pageTag(items.slice(0, (await ctx.kv.get(PARTIAL_KEY)).done)));
});

test("concurrent delivery losing PARTIAL CAS on pause does not overwrite the winner's PARTIAL cursor", async () => {
  const ctx = store();
  const { items } = await tallBatch(ctx);
  const delivery = { op: "deliver", from: "dinkus-commerce", topic: "order.paid", after: null, next: "k1", items };
  // Seed an initial PARTIAL cursor after tick 1.
  const firstState = { calls: 0 };
  assert.equal((await inbox(meter(ctx, 30, firstState), delivery)).moved, false);
  assert.ok(firstState.calls <= 28);
  const initialCursor = structuredClone(await ctx.kv.get(PARTIAL_KEY));
  // Intercept delivery B after it reads PARTIAL so winner A advances PARTIAL first.
  let injected = false;
  const winnerCursor = { after: null, done: initialCursor.done + 2, prefixTag: pageTag(items.slice(0, initialCursor.done + 2)) };
  const baseGetVersioned = ctx.kv.getVersioned;
  const racingKv = {
    ...ctx.kv,
    async getVersioned(key) {
      const snap = await baseGetVersioned(key);
      if (key === PARTIAL_KEY && !injected) {
        injected = true;
        // Winner advances PARTIAL to a newer revision before loser B finishes its tick.
        const cas = await ctx.kv.compareAndSet(PARTIAL_KEY, snap?.revision ?? null, winnerCursor);
        assert.equal(cas.applied, true);
      }
      return snap;
    },
  };
  const loserState = { calls: 0 };
  const loserResult = await inbox(meter({ ...ctx, kv: racingKv }, 30, loserState), delivery);
  assert.equal(loserResult.moved, false);
  assert.ok(loserState.calls <= 28, `loser tick spent ${loserState.calls} D1 calls`);
  assert.deepEqual(await ctx.kv.get(PARTIAL_KEY), winnerCursor, "loser must not overwrite winner's newer PARTIAL cursor");
});

test("concurrent delivery losing BOOKMARK CAS on completion does not delete a successor's PARTIAL cursor", async () => {
  const ctx = store();
  const coupon = await save(ctx, { code: "RACE10", limit: "5" });
  const { answer } = await routes["checkout/answer"].handler(storeCode({ cart: "race-1", codes: ["RACE10"], lines: lines(), hold: true }), ctx);
  const page1 = [paid("race-order-1", [{ from: "dinkus-coupons", ref: answer.ref, codes: answer.codes }])];
  // Seed an existing PARTIAL cursor on page 1 so loser starts with a non-null partialRev.
  await ctx.kv.set(PARTIAL_KEY, { after: null, done: 0, prefixTag: pageTag([]) });
  const successorCursor = { after: "k1", done: 3, prefixTag: pageTag([paid("next-1", []), paid("next-2", []), paid("next-3", [])]) };
  let injected = false;
  const baseGetVersioned = ctx.kv.getVersioned;
  const racingKv = {
    ...ctx.kv,
    async getVersioned(key) {
      const snap = await baseGetVersioned(key);
      if (key === PARTIAL_KEY && !injected) {
        injected = true;
        // Winner advances BOOKMARK to "k1", deletes old PARTIAL, and successor writes PARTIAL for "k1".
        const moved = await ctx.kv.compareAndSet(BOOKMARK_KEY, null, "k1");
        assert.equal(moved.applied, true);
        const cleared = await ctx.kv.compareAndDelete(PARTIAL_KEY, snap.revision);
        assert.equal(cleared.applied, true);
        const created = await ctx.kv.compareAndSet(PARTIAL_KEY, null, successorCursor);
        assert.equal(created.applied, true);
      }
      return snap;
    },
  };
  const loserState = { calls: 0 };
  const delivery = { op: "deliver", from: "dinkus-commerce", topic: "order.paid", after: null, next: "k1", items: page1 };
  const loser = await inbox(meter({ ...ctx, kv: racingKv }, 30, loserState), delivery);
  assert.equal(loser.moved, false, "loser loses BOOKMARK CAS");
  assert.ok(loserState.calls <= 28, `loser tick spent ${loserState.calls} D1 calls`);
  assert.equal(await ctx.kv.get(BOOKMARK_KEY), "k1", "winner's BOOKMARK stays intact");
  assert.deepEqual(await ctx.kv.get(PARTIAL_KEY), successorCursor, "loser must not delete successor's PARTIAL cursor");
  assert.equal(await used(ctx, coupon.id), 1);
});

test("code-only orders stay idempotent on retry and stay strictly under the 30-call D1 budget", async () => {
  const ctx = store();
  const c1 = await save(ctx, { code: "CODE1", percent: "10", combinesWithProduct: true, combinesWithOrder: true, combinesWithShipping: true });
  const c2 = await save(ctx, { code: "CODE2", percent: "5", combinesWithProduct: true, combinesWithOrder: true, combinesWithShipping: true });
  const items = [];
  for (let i = 1; i <= 25; i++) {
    items.push(paid(`code-only-${i}`, [{ from: "dinkus-coupons", codes: ["CODE1", "CODE2"] }]));
  }
  const delivery = { op: "deliver", from: "dinkus-commerce", topic: "order.paid", after: null, next: "k-codes", items };
  const state = { calls: 0 };
  const mctx = meter(ctx, 30, state);
  let moved = false, ticks = 0, totalSaved = 0;
  while (!moved && ticks < 10) {
    state.calls = 0;
    const res = await inbox(mctx, delivery);
    assert.ok(state.calls <= 28, `code-only tick ${ticks} spent ${state.calls} D1 calls`);
    totalSaved += res.saved;
    moved = res.moved;
    ticks++;
  }
  assert.equal(moved, true);
  assert.ok(ticks > 1, "50 uses across 25 code-only orders spans multiple ticks");
  assert.equal(totalSaved, 50);
  assert.equal(await used(ctx, c1.id), 25);
  assert.equal(await used(ctx, c2.id), 25);
  // Replay does not double-count.
  const replay = await inbox(ctx, { ...delivery, after: "k-codes", next: "k-codes" });
  assert.deepEqual(replay, { courier: 1, saved: 0, moved: false });
  assert.equal(await used(ctx, c1.id), 25);
  assert.equal(await used(ctx, c2.id), 25);
});

test("6-code pinned paid order settles holds and marks settled under a strict 30-call meter", async () => {
  const ctx = store();
  const coupons = [];
  for (let i = 1; i <= 5; i++) {
    coupons.push(await save(ctx, { code: `P${i}`, percent: "1", limit: "1", combinesWithOrder: true, combinesWithShipping: true }));
  }
  coupons.push(await save(ctx, { code: "PSHIP", discount: "none", freeShipping: true, limit: "1", combinesWithOrder: true, combinesWithShipping: true }));
  const codes = coupons.map(c => c.code);
  const { answer } = await routes["checkout/answer"].handler(storeCode({ cart: "pin-cart", codes, lines: lines(), hold: true }), ctx);
  assert.equal(answer.codes.length, 6);
  const pinned = await routes["holds/pin"].handler(storeCode({
    orderId: "order:pin6", attemptId: "att_pin6", operationKey: "op_pin6", holdRef: answer.ref,
  }), ctx);
  assert.equal(pinned.ok, true);

  const state = { calls: 0 };
  const delivery = {
    op: "deliver", from: "dinkus-commerce", topic: "order.paid", after: null, next: "k-pin6",
    items: [paid("order:pin6", [{ from: "dinkus-coupons", ref: answer.ref, codes: answer.codes }])],
  };
  const settled = await inbox(meter(ctx, 30, state), delivery);
  assert.deepEqual(settled, { courier: 1, saved: 6, moved: true });
  assert.ok(state.calls <= 28, `6-code pinned settlement spent ${state.calls} calls`);
  assert.equal(ctx.storage.holds.rows.size, 0);
  await assert.rejects(routes["holds/pin"].handler(storeCode({
    orderId: "order:pin6", attemptId: "att_pin6", operationKey: "op_pin6", holdRef: answer.ref,
  }), ctx), /HOLD_PIN_FAILED/);
});

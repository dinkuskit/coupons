import test from "node:test";
import assert from "node:assert/strict";
import plugin from "../dist/plugin.mjs";
import { courier, lines, owner, storeCode, store } from "./store.mjs";

const routes = plugin.routes;
const inbox = (ctx, input) => routes["courier/inbox"].handler(courier(input), ctx);
const save = async (ctx, fields) => (await routes["tools/save"].handler(owner({ discount: "percent", percent: "10", ...fields }), ctx)).coupon;
const BOOKMARK_KEY = "courier:after:dinkus-commerce:order.paid";
const PARTIAL_KEY = `${BOOKMARK_KEY}:partial`;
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
  const storage = {};
  for (const [name, collection] of Object.entries(ctx.storage)) storage[name] = gate(collection);
  return { ...ctx, storage, kv: gate(ctx.kv) };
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
  await routes["tools/save"].handler(owner({ id: coupon.id, version: 1, code: "RENAMED" }), ctx);
  await inbox(ctx, { op: "deliver", from: "dinkus-commerce", topic: "order.paid", after: null, next: "k1", items: [
    paid("order-b", [{ from: "dinkus-coupons", ref: second.answer.ref, codes: ["LAST"] }]),
    paid("order-a", [{ from: "dinkus-coupons", ref: first.answer.ref, codes: ["LAST"] }]),
  ] });
  assert.equal(await used(ctx, coupon.id), 2);
});

/** Eight six-code test orders plus one real one-use order: 49 holds, taller than one 50-call window. */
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
  const mctx = meter(ctx, 50, state);
  // The courier re-reads the same page while the bookmark stands still, so each tick offers the same 9 orders.
  const delivery = { op: "deliver", from: "dinkus-commerce", topic: "order.paid", after: null, next: "k1", items };
  let moved = false, ticks = 0, result;
  const saves = [];
  while (!moved && ticks < 20) {
    state.calls = 0;
    result = await inbox(mctx, delivery);
    saves.push(result.saved);
    assert.ok(state.calls <= 50, `tick ${ticks} spent ${state.calls} D1 calls`);
    ticks++;
    moved = result.moved;
    if (!moved) assert.equal(await ctx.kv.get(BOOKMARK_KEY), null, "the bookmark must not move before every use is saved");
  }
  assert.equal(moved, true, "the batch must finish under the 50-call budget");
  assert.ok(ticks > 1, "the batch took more than one window");
  assert.equal(result.moved, true);
  // The first window is interrupted during the second order's hold cleanup, after its 6 uses landed:
  // the response must report those 6 alongside the first order's 6, not drop the interrupted order.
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
  // State as the pre-change code left it: the first order was already counted (its uses are in and
  // its holds are out), the bookmark never moved, and the resume-cursor key does not exist yet.
  for (const coupon of [...money, ship]) {
    await ctx.storage.uses.put(`test-1:${coupon.id}`, { coupon: coupon.id, order: "test-1", test: true, at: "2026-11-24T14:00:00.000Z" });
  }
  const firstRef = items[0].data.addons[0].ref;
  for (const [key, row] of [...ctx.storage.holds.rows]) if (row.data.ref === firstRef) await ctx.storage.holds.delete(key);
  assert.equal(ctx.storage.uses.rows.size, 6);
  assert.equal(ctx.storage.holds.rows.size, 43);
  assert.equal(await ctx.kv.get(BOOKMARK_KEY), null);
  assert.equal(await ctx.kv.get(PARTIAL_KEY), null, "no resume cursor exists before the change");
  // A cursor-shaped value without the new fields must be ignored, not taken as orders already done.
  await ctx.kv.set(PARTIAL_KEY, { after: null, done: 8 });
  const state = { calls: 0 };
  const mctx = meter(ctx, 50, state);
  const delivery = { op: "deliver", from: "dinkus-commerce", topic: "order.paid", after: null, next: "k1", items };
  let moved = false, ticks = 0;
  const saves = [];
  while (!moved && ticks < 20) {
    state.calls = 0;
    const result = await inbox(mctx, delivery);
    saves.push(result.saved);
    assert.ok(state.calls <= 50, `tick ${ticks} spent ${state.calls} D1 calls`);
    ticks++;
    moved = result.moved;
    if (!moved) assert.equal(await ctx.kv.get(BOOKMARK_KEY), null, "the bookmark must not move before every use is saved");
  }
  assert.equal(moved, true, "the batch must finish under the 50-call budget");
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

test("a failure mid-batch never advances the bookmark, and the batch still finishes", async () => {
  const ctx = store();
  await save(ctx, { code: "MID", percent: "10" });
  const items = [];
  for (let i = 1; i <= 3; i++) {
    const { answer } = await routes["checkout/answer"].handler(storeCode({ cart: `m-${i}`, codes: ["MID"], lines: lines(), hold: true }), ctx);
    items.push(paid(`order-${i}`, [{ from: "dinkus-coupons", ref: answer.ref, codes: answer.codes }]));
  }
  const delivery = { op: "deliver", from: "dinkus-commerce", topic: "order.paid", after: null, next: "k1", items };
  const fragile = meter(ctx, 5);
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

for (const when of ["after the ref query", "after the revision read"]) {
  test(`late paid cleanup preserves a replacement hold written ${when}`, async () => {
    const ctx = store();
    const coupon = await save(ctx, { code: "TRAIL10", limit: "2" });
    const ask = cart => routes["checkout/answer"].handler(storeCode({ cart, codes: ["TRAIL10"], lines: lines(), hold: true }), ctx);
    const { answer: previous } = await ask("cart-a");
    const holds = ctx.storage.holds;
    const [[key, row]] = holds.rows;
    row.data.until = new Date(Date.now() - 1).toISOString();
    let next;
    const replace = async () => {
      next = (await ask("cart-a")).answer;
      assert.ok(next?.ref && next.ref !== previous.ref);
      assert.equal(holds.rows.get(key).data.ref, next.ref);
    };
    if (when === "after the ref query") {
      const query = holds.query;
      holds.query = async options => {
        const result = await query(options);
        if (options?.where?.ref === previous.ref) await replace();
        return result;
      };
    } else {
      const getVersioned = holds.getVersioned;
      holds.getVersioned = async id => {
        const snapshot = await getVersioned(id);
        if (snapshot?.value.ref === previous.ref) await replace();
        return snapshot;
      };
    }
    const delivery = { op: "deliver", from: "dinkus-commerce", topic: "order.paid", after: null, next: "k1",
      items: [paid("order-a", [{ from: "dinkus-coupons", ref: previous.ref, codes: previous.codes }])] };
    assert.deepEqual(await inbox(ctx, delivery), { courier: 1, saved: 1, moved: true });
    assert.ok(next?.ref);
    assert.equal(holds.rows.get(key)?.data.ref, next.ref);
    assert.equal((await ask("cart-b")).codes[0].reason, "used_up");
    assert.deepEqual(await inbox(ctx, delivery), { courier: 1, saved: 0, moved: false });
    assert.equal(holds.rows.get(key)?.data.ref, next.ref);
    assert.equal(await used(ctx, coupon.id), 1);
  });
}

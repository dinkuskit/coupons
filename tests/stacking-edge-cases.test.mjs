// Stacking and $0 edge cases: displaced, fully covered and rounding-to-$0 codes neither burn a
// limited use nor block checkout nor take a combining slot, and a damaged saved coupon answers
// as a code that does not exist instead of crashing checkout while it is priced.
import test from "node:test";
import assert from "node:assert/strict";
import plugin from "../dist/plugin.mjs";
import { approvedSave } from "./approval.mjs";
import { lines, owner, storeCode, store } from "./store.mjs";

const routes = plugin.routes;
const save = async (ctx, fields) => {
  const done = await approvedSave(ctx, { discount: "percent", percent: "10", ...fields });
  assert.equal(done.saved, true, JSON.stringify(done.problems));
  return done.coupon;
};
const ask = (ctx, input) => routes["checkout/answer"].handler(storeCode({ cart: "cart-1", lines: lines(), ...input }), ctx);
const offs = answer => answer.lines.map(line => line.off);
const mug = [{ item: "mug", product: "mug", price: "2400", quantity: 1 }];

test("a percent code that rounds to $0 on a tiny line does not burn its only use", async () => {
  const ctx = store();
  await save(ctx, { code: "TINY10", percent: "10", appliesTo: "products", ids: ["mug"], limit: "1" });
  const tiny = [{ item: "mug", product: "mug", price: "4", quantity: 1 }];
  const held = await ask(ctx, { codes: ["TINY10"], lines: tiny, hold: true });
  assert.deepEqual(held.codes, [{ code: "TINY10", ok: true, off: "0", freeShipping: false }]);
  assert.equal(held.answer, null, "nothing was saved, so there is no answer for Commerce");
  assert.equal(ctx.storage.holds.rows.size, 0, "a $0 code takes no hold");
  // The one use is still there for a cart where the code is worth something.
  const worth = await ask(ctx, { codes: ["TINY10"], lines: mug, cart: "cart-2", hold: true });
  assert.deepEqual(worth.codes, [{ code: "TINY10", ok: true, off: "240", freeShipping: false }]);
  assert.deepEqual(worth.answer.codes, ["TINY10"]);
});

test("an order code fully covered by an earlier 100% code is displaced and does not burn its only use", async () => {
  const ctx = store();
  await save(ctx, { code: "ALL", percent: "100", combinesWithOrder: true });
  await save(ctx, { code: "MORE", discount: "order", dollars: "500", combinesWithOrder: true, limit: "1" });
  const held = await ask(ctx, { codes: ["ALL", "MORE"], hold: true });
  assert.deepEqual(held.codes, [
    { code: "ALL", ok: true, off: "14000", freeShipping: false },
    { code: "MORE", ok: true, off: "0", freeShipping: false, reason: "displaced", message: "Another code already covers these items." },
  ]);
  assert.deepEqual(held.answer.codes, ["ALL"]);
  assert.deepEqual(offs(held.answer), ["8000", "3000", "3000"], "no line goes below $0");
  assert.equal(ctx.storage.holds.rows.size, 1, "only the covering code is held");
  const alone = await ask(ctx, { codes: ["MORE"], cart: "cart-2" });
  assert.equal(alone.codes[0].ok, true, "the covered code's use is still free");
});

test("a fixed order discount still gives its full amount when an earlier code covered one line", async () => {
  const ctx = store();
  const cart = [{ item: "boots", price: "8000", quantity: 1 }, { item: "mug", price: "1200", quantity: 2, sale: true }];
  await save(ctx, { code: "REGULAR", discount: "order", dollars: "80", excludeSale: true, combinesWithOrder: true });
  await save(ctx, { code: "TEN", discount: "order", dollars: "10", limit: "1", combinesWithOrder: true });
  const input = { codes: ["REGULAR", "TEN"], lines: cart };
  const preview = await ask(ctx, input);
  const held = await ask(ctx, { ...input, hold: true });
  assert.deepEqual(preview.codes.map(code => code.off), ["8000", "1000"]);
  assert.deepEqual(held.codes, preview.codes);
  assert.deepEqual(offs(held.answer), ["8000", "1000"]);
  assert.equal(ctx.storage.holds.rows.size, 2);
  // A percentage is still line-specific: only 10% of the mugs, not 10% of the original cart.
  await save(ctx, { code: "PERCENT", percent: "10", combinesWithOrder: true });
  const percent = await ask(ctx, { codes: ["REGULAR", "PERCENT"], lines: cart });
  assert.deepEqual(offs(percent.answer), ["8000", "240"]);
});

test("two equal order discounts do not leave a cent behind when both round up on the same line", async () => {
  const ctx = store();
  const cart = [{ item: "cup", price: "499", quantity: 1 }, { item: "plate", price: "501", quantity: 1 }];
  for (const code of ["FIRST", "SECOND"]) await save(ctx, { code, discount: "order", dollars: "5", combinesWithOrder: true });
  const result = await ask(ctx, { codes: ["FIRST", "SECOND"], lines: cart });
  assert.deepEqual(result.codes.map(code => code.off), ["500", "500"]);
  assert.deepEqual(offs(result.answer), ["499", "501"]);
});

test("a fixed order discount stops at the eligible balance, even with room on sale items", async () => {
  const ctx = store();
  await save(ctx, { code: "HALF", percent: "50", combinesWithOrder: true });
  await save(ctx, { code: "REGULAR", discount: "order", dollars: "80", excludeSale: true, combinesWithOrder: true });
  const result = await ask(ctx, { codes: ["HALF", "REGULAR"] });
  assert.deepEqual(result.codes.map(code => code.off), ["7000", "5500"]);
  assert.deepEqual(offs(result.answer), ["8000", "3000", "1500"]);
});

test("an order code on a $0 cart rounds to $0 and does not burn its only use", async () => {
  const ctx = store();
  await save(ctx, { code: "FIVEOFF", discount: "order", dollars: "5", limit: "1" });
  const free = [{ item: "sample", product: "sample", price: "0", quantity: 2 }];
  const held = await ask(ctx, { codes: ["FIVEOFF"], lines: free, hold: true });
  assert.deepEqual(held.codes, [{ code: "FIVEOFF", ok: true, off: "0", freeShipping: false }]);
  assert.equal(held.answer, null);
  assert.equal(ctx.storage.holds.rows.size, 0);
  assert.equal((await ask(ctx, { codes: ["FIVEOFF"], lines: free, cart: "cart-2" })).codes[0].ok, true);
});

test("wholly displaced product codes do not take money-code slots from a later order code", async () => {
  const ctx = store();
  for (let n = 1; n <= 5; n++) {
    await save(ctx, { code: `B${n}`, percent: `${n * 10}`, appliesTo: "products", ids: ["boots"], combinesWithProduct: true, combinesWithOrder: true });
  }
  await save(ctx, { code: "ORD5", percent: "5", combinesWithProduct: true, combinesWithOrder: true });
  const both = await ask(ctx, { codes: ["B1", "B2", "B3", "B4", "B5", "ORD5"] });
  assert.deepEqual(both.codes.map(code => code.reason ?? "ok"), ["displaced", "displaced", "displaced", "displaced", "ok", "ok"]);
  // B5 takes 50% of the $80 boots; ORD5 then takes 5% of the $100 left across the cart.
  assert.deepEqual(both.codes.map(code => code.off), ["0", "0", "0", "0", "4000", "500"]);
  assert.deepEqual(both.answer.codes, ["B5", "ORD5"]);
  assert.deepEqual(offs(both.answer), ["4200", "150", "150"]);
});

test("a wholly displaced code at its limit does not block checkout at Pay", async () => {
  const ctx = store();
  await save(ctx, { code: "MUG40", percent: "40", appliesTo: "products", ids: ["mug"], combinesWithProduct: true });
  await save(ctx, { code: "MUG10", percent: "10", appliesTo: "products", ids: ["mug"], combinesWithProduct: true, limit: "1" });
  // Another cart holds MUG10's only use.
  await ask(ctx, { codes: ["MUG10"], lines: mug, cart: "cart-2", hold: true });
  const held = await ask(ctx, { codes: ["MUG40", "MUG10"], lines: mug, hold: true });
  assert.deepEqual(held.codes, [
    { code: "MUG40", ok: true, off: "960", freeShipping: false },
    { code: "MUG10", ok: true, off: "0", freeShipping: false, reason: "displaced", message: "Another code already covers these items." },
  ]);
  assert.deepEqual(held.answer.codes, ["MUG40"]);
  assert.ok(held.answer.ref, "checkout proceeds with the winning code");
});

test("a wholly displaced one-use-per-shopper code does not demand an email at Pay", async () => {
  const ctx = store();
  await save(ctx, { code: "MUG40", percent: "40", appliesTo: "products", ids: ["mug"], combinesWithProduct: true });
  await save(ctx, { code: "MUGWELCOME", percent: "10", appliesTo: "products", ids: ["mug"], combinesWithProduct: true, oncePerShopper: true });
  const held = await ask(ctx, { codes: ["MUG40", "MUGWELCOME"], lines: mug, hold: true });
  assert.equal(held.codes[1].reason, "displaced");
  assert.deepEqual(held.answer.codes, ["MUG40"]);
});

test("when the winning code is used up, the displaced code revives and prices instead", async () => {
  const ctx = store();
  await save(ctx, { code: "MUG40", percent: "40", appliesTo: "products", ids: ["mug"], combinesWithProduct: true, limit: "1" });
  await save(ctx, { code: "MUG10", percent: "10", appliesTo: "products", ids: ["mug"], combinesWithProduct: true });
  await ask(ctx, { codes: ["MUG40"], lines: mug, cart: "cart-2", hold: true });
  const preview = await ask(ctx, { codes: ["MUG40", "MUG10"], lines: mug });
  assert.deepEqual(preview.codes, [
    { code: "MUG40", ok: false, reason: "used_up", message: "This code has been used up." },
    { code: "MUG10", ok: true, off: "240", freeShipping: false },
  ]);
  assert.deepEqual(preview.answer.codes, ["MUG10"]);
  assert.deepEqual(offs(preview.answer), ["240"]);
});

test("damaged saved coupons answer as codes that do not exist instead of crashing checkout", async () => {
  const ctx = store();
  const row = (code, extra) => ({
    code, key: code.toUpperCase(), on: true, version: 1,
    amount: { type: "percent", basisPoints: 1000 }, freeShipping: false,
    appliesTo: "all", ids: [], excludeSale: false, minimum: { type: "none" },
    starts: new Date(Date.now() - 1000).toISOString(), oncePerShopper: false,
    combines: { product: true, order: true, shipping: true },
    createdAt: new Date(Date.now() - 1000).toISOString(), updatedAt: new Date(Date.now() - 1000).toISOString(),
    ...extra,
  });
  await ctx.storage.coupons.put("c_damaged________1", row("BADAMT", { amount: { type: "order", cents: "abc" } }));
  await ctx.storage.coupons.put("c_damaged________2", row("BADMIN", { minimum: { type: "amount", cents: "xyz" } }));
  await ctx.storage.coupons.put("c_damaged________3", row("BADPCT", { amount: { type: "percent", basisPoints: 20000 } }));
  await ctx.storage.coupons.put("c_damaged________4", row("BADCOMB", { combines: null }));
  await ctx.storage.coupons.put("c_damaged________5", row("BADAMOUNT", { amount: null }));
  for (const [index, code] of ["BADAMT", "BADMIN", "BADPCT", "BADCOMB", "BADAMOUNT"].entries()) {
    const result = await ask(ctx, { codes: [code], cart: `cart-bad-${index}` });
    assert.deepEqual(result.codes, [{ code, ok: false, reason: "not_found", message: "This code isn't valid." }], code);
    assert.equal(result.answer, null, code);
  }
  const listed = await routes["tools/list"].handler(owner({}), ctx);
  assert.deepEqual(listed.coupons, [], "damaged rows are not coupons and stay out of the list");
});

test("bulk pricing: large quantities price in whole cents and per-item discounts cap at the line", async () => {
  const ctx = store();
  await save(ctx, { code: "BULK15", percent: "15", minimum: "items", minimumItems: "400" });
  await save(ctx, { code: "PERGRAM", discount: "each", dollars: "30", appliesTo: "products", ids: ["cbd-isolate"], combinesWithProduct: true });
  // 400 units at $25: a $10,000 line. The items minimum is met exactly.
  const bulk = [{ item: "cbd-isolate-1kg", product: "cbd-isolate", price: "2500", quantity: 400 }];
  const percent = await ask(ctx, { codes: ["BULK15"], lines: bulk });
  assert.deepEqual(percent.codes, [{ code: "BULK15", ok: true, off: "150000", freeShipping: false }]);
  assert.deepEqual(offs(percent.answer), ["150000"]);
  // $30 off each on 400 units asks $12,000 off a $10,000 line; the line stops at $0.
  const each = await ask(ctx, { codes: ["PERGRAM"], lines: bulk, cart: "cart-2" });
  assert.deepEqual(offs(each.answer), ["1000000"]);
  assert.equal(each.codes[0].off, "1000000");
});

test("a combining refusal is reconsidered when its provisional blocker is later removed", async () => {
  const ctx = store();
  await save(ctx, { code: "WEAK10", percent: "10", appliesTo: "products", ids: ["mug"], combinesWithProduct: true, combinesWithOrder: false });
  await save(ctx, { code: "ORDER5", percent: "5", combinesWithProduct: true, combinesWithOrder: true });
  await save(ctx, { code: "STRONG40", percent: "40", appliesTo: "products", ids: ["mug"], combinesWithProduct: true, combinesWithOrder: false });
  const hundred = [{ item: "mug", product: "mug", price: "10000", quantity: 1 }];
  const preview = await ask(ctx, { codes: ["WEAK10", "ORDER5", "STRONG40"], lines: hundred });
  assert.deepEqual(preview.codes, [
    { code: "WEAK10", ok: true, off: "0", freeShipping: false, reason: "displaced", message: "Another code already covers these items." },
    { code: "ORDER5", ok: false, reason: "not_combinable", message: "This code can't be used with your other codes." },
    { code: "STRONG40", ok: true, off: "4000", freeShipping: false },
  ]);
  assert.deepEqual(preview.answer.codes, ["STRONG40"]);
  assert.deepEqual(offs(preview.answer), ["4000"]);
});

test("a revived product code that wholly displaces the earlier one does not need product-combining consent", async () => {
  const ctx = store();
  await save(ctx, { code: "WEAK10", percent: "10", appliesTo: "products", ids: ["mug"], combinesWithProduct: false, combinesWithOrder: false });
  await save(ctx, { code: "ORDER5", percent: "5", combinesWithProduct: true, combinesWithOrder: true });
  await save(ctx, { code: "STRONG40", percent: "40", appliesTo: "products", ids: ["mug"], combinesWithProduct: false, combinesWithOrder: false });
  const hundred = [{ item: "mug", product: "mug", price: "10000", quantity: 1 }];
  const preview = await ask(ctx, { codes: ["WEAK10", "ORDER5", "STRONG40"], lines: hundred });
  assert.deepEqual(preview.codes, [
    { code: "WEAK10", ok: true, off: "0", freeShipping: false, reason: "displaced", message: "Another code already covers these items." },
    { code: "ORDER5", ok: false, reason: "not_combinable", message: "This code can't be used with your other codes." },
    { code: "STRONG40", ok: true, off: "4000", freeShipping: false },
  ]);
  assert.deepEqual(preview.answer.codes, ["STRONG40"]);
  assert.deepEqual(offs(preview.answer), ["4000"]);
});

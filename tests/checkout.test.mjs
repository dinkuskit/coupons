import test from "node:test";
import assert from "node:assert/strict";
import plugin from "../dist/plugin.mjs";
import { approvedSave } from "./approval.mjs";
import { courier, lines, owner, storeCode, store } from "./store.mjs";

const routes = plugin.routes;
const save = async (ctx, fields) => {
  const done = await approvedSave(ctx, { discount: "percent", percent: "10", ...fields });
  assert.equal(done.saved, true, JSON.stringify(done.problems));
  return done.coupon;
};
const ask = (ctx, input) => routes["checkout/answer"].handler(storeCode({ cart: "cart-1", lines: lines(), ...input }), ctx);
const offs = answer => answer.lines.map(line => line.off);

test("only the store's own code may ask, and a malformed ask is refused before anything is read", async () => {
  const ctx = store();
  await assert.rejects(routes["checkout/answer"].handler({ ...owner({ cart: "c", codes: [], lines: lines() }) }, ctx), /^PluginRouteError: STORE_ONLY/);
  await assert.rejects(routes["checkout/release"].handler(owner({ cart: "c" }), ctx), /STORE_ONLY/);
  for (const bad of [
    { codes: ["A"], lines: [] },
    { codes: ["A"], lines: [{ ...lines()[0], price: "12.50" }] },
    { codes: ["A"], lines: [{ ...lines()[0], price: "1000000001" }] },
    { codes: ["A"], lines: [lines()[0], lines()[0]] },
    { codes: ["A", "B", "C", "D", "E", "F", "G"] },
    { codes: ["x".repeat(65)] },
    { codes: ["A"], total: "100" },
  ]) await assert.rejects(ask(ctx, bad), /BAD_REQUEST/);
});

test("percent off the order, dollars off the order spread by price, and dollars off each item", async () => {
  const ctx = store();
  await save(ctx, { code: "TEN" });
  await save(ctx, { code: "FIVE", discount: "order", dollars: "5" });
  await save(ctx, { code: "EACH", discount: "each", dollars: "2", appliesTo: "categories", ids: ["footwear"] });
  // Lines: boots $80, mugs 2 x $15, socks 3 x $10 (on sale): $140.
  const ten = await ask(ctx, { codes: ["ten"] });
  assert.deepEqual(offs(ten.answer), ["800", "300", "300"]);
  assert.deepEqual(ten.codes, [{ code: "TEN", ok: true, off: "1400", freeShipping: false }]);
  assert.equal(ten.answer.from, "dinkus-coupons");
  assert.deepEqual(ten.answer.codes, ["TEN"]);
  assert.equal(ten.answer.ref, undefined, "only a hold names a ref");
  // Each line names the item, unit price and quantity it priced, so Commerce refuses it for a cart that changed since.
  assert.deepEqual(ten.answer.lines.map(line => [line.item, line.price, line.qty]), [["boots", "8000", 1], ["mug", "1500", 2], ["socks-m", "1000", 3]]);
  const five = await ask(ctx, { codes: ["Five"] });
  assert.deepEqual(offs(five.answer), ["286", "107", "107"]);
  const each = await ask(ctx, { codes: ["EACH"] });
  assert.deepEqual(offs(each.answer), ["200", "0", "600"]);
});

test("sale items are discounted unless the coupon excludes them; a minimum counts only what the coupon reaches", async () => {
  const ctx = store();
  await save(ctx, { code: "NOSALE", excludeSale: true });
  await save(ctx, { code: "BIG", minimum: "amount", minimumDollars: "150" });
  await save(ctx, { code: "THREE", minimum: "items", minimumItems: "3", appliesTo: "products", ids: ["socks"] });
  await save(ctx, { code: "KIT", appliesTo: "categories", ids: ["garden"] });
  assert.deepEqual(offs((await ask(ctx, { codes: ["NOSALE"] })).answer), ["800", "300", "0"]);
  const big = await ask(ctx, { codes: ["BIG"] });
  assert.equal(big.answer, null);
  assert.deepEqual(big.codes, [{ code: "BIG", ok: false, reason: "minimum", message: "This code needs an order of $150.00 or more." }]);
  assert.deepEqual(offs((await ask(ctx, { codes: ["THREE"] })).answer), ["0", "0", "300"]);
  assert.equal((await ask(ctx, { codes: ["KIT"] })).codes[0].reason, "no_items");
});

test("a turned-off code answers exactly like a code that does not exist", async () => {
  const ctx = store();
  const coupon = await save(ctx, { code: "GONE" });
  await approvedSave(ctx, { id: coupon.id, version: coupon.version, on: false });
  const off = await ask(ctx, { codes: ["GONE"] });
  const none = await ask(ctx, { codes: ["NOPE"], cart: "cart-2" });
  assert.deepEqual(off.codes[0], { ...none.codes[0], code: "GONE" });
  assert.equal(off.codes[0].reason, "not_found");
});

test("dates: not started yet, and ended", async () => {
  const ctx = store();
  await save(ctx, { code: "LATER", startsOn: "2099-01-01" });
  const ended = await save(ctx, { code: "OLD" });
  const row = ctx.storage.coupons.rows.get(ended.id);
  row.data.ends = "2020-01-01T04:59:59.000Z";
  assert.equal((await ask(ctx, { codes: ["LATER"] })).codes[0].reason, "not_started");
  assert.equal((await ask(ctx, { codes: ["OLD"] })).codes[0].reason, "expired");
});

test("codes combine only when each one's box allows the other's class, Shopify's way", async () => {
  const ctx = store();
  await save(ctx, { code: "ORDER10" });
  await save(ctx, { code: "ORDER20", percent: "20", combinesWithOrder: true });
  await save(ctx, { code: "ORDER5", percent: "5", combinesWithOrder: true, combinesWithProduct: true, combinesWithShipping: true });
  await save(ctx, { code: "BOOTS", discount: "order", dollars: "30", appliesTo: "products", ids: ["boots"], combinesWithOrder: true });
  await save(ctx, { code: "BOOTS2", percent: "50", appliesTo: "products", ids: ["boots"], combinesWithOrder: true, combinesWithProduct: true });
  await save(ctx, { code: "SHIP", discount: "none", freeShipping: true, combinesWithOrder: true });
  await save(ctx, { code: "SHIP2", discount: "none", freeShipping: true, combinesWithOrder: true });

  // Off by default: the second order code is refused.
  const plain = await ask(ctx, { codes: ["ORDER10", "ORDER20"] });
  assert.deepEqual(plain.codes.map(code => code.reason ?? "ok"), ["ok", "not_combinable"]);
  assert.equal(plain.codes[1].message, "This code can't be used with your other codes.");

  // Two order discounts each on the subtotal left after product discounts, added up: 20% + 5% of $140 = $35.
  const both = await ask(ctx, { codes: ["ORDER20", "ORDER5"] });
  assert.deepEqual(both.codes.map(code => code.off), ["2800", "700"]);

  // A product discount first, then an order discount on what is left: $30 off boots, then 5% of $110.
  const mixed = await ask(ctx, { codes: ["BOOTS", "ORDER5"] });
  assert.deepEqual(mixed.codes.map(code => code.off), ["3000", "550"]);
  assert.deepEqual(offs(mixed.answer), ["3250", "150", "150"]);

  const best = await ask(ctx, { codes: ["BOOTS2", "BOOTS"] });
  // BOOTS2's $40 wins the boots line and BOOTS is wholly displaced, so it stays non-blocking even
  // though the two do not combine: combining is settled on the codes that actually price something.
  assert.deepEqual(best.codes.map(code => code.reason ?? "ok"), ["ok", "displaced"]);

  // Free shipping rides along; a second shipping code is refused.
  const ship = await ask(ctx, { codes: ["ORDER5", "SHIP", "SHIP2"] });
  assert.deepEqual(ship.codes.map(code => code.reason ?? "ok"), ["ok", "ok", "not_combinable"]);
  assert.equal(ship.answer.ship, "free");
  assert.deepEqual(ship.answer.codes, ["ORDER5", "SHIP"]);
});

test("only the best product discount applies to one line", async () => {
  const ctx = store();
  await save(ctx, { code: "HALF", percent: "50", appliesTo: "products", ids: ["boots"], combinesWithProduct: true });
  await save(ctx, { code: "TENBOOTS", discount: "order", dollars: "10", appliesTo: "products", ids: ["boots", "mug"], combinesWithProduct: true });
  const both = await ask(ctx, { codes: ["TENBOOTS", "HALF"] });
  // TENBOOTS spreads $10 as $7.27 on boots and $2.73 on mugs; HALF's $40 wins on boots, so TENBOOTS keeps only the mugs.
  assert.deepEqual(offs(both.answer), ["4000", "273", "0"]);
  assert.deepEqual(both.codes.map(code => code.off), ["273", "4000"]);
});

test("at most 5 money codes and 1 shipping code", async () => {
  const ctx = store();
  for (let n = 1; n <= 6; n++) await save(ctx, { code: `P${n}`, percent: "1", combinesWithOrder: true });
  const six = await ask(ctx, { codes: ["P1", "P2", "P3", "P4", "P5", "P6"] });
  assert.deepEqual(six.codes.map(code => code.ok), [true, true, true, true, true, false]);
});

test("no line goes below $0, whatever the codes add up to", async () => {
  const ctx = store();
  await save(ctx, { code: "ALL", percent: "100", combinesWithOrder: true });
  await save(ctx, { code: "MORE", discount: "order", dollars: "500", combinesWithOrder: true });
  const answer = (await ask(ctx, { codes: ["ALL", "MORE"] })).answer;
  assert.deepEqual(offs(answer), ["8000", "3000", "3000"]);
});

test("a hold keeps a use for one cart; the same codes again keep its ref, and release gives it back", async () => {
  const ctx = store();
  const coupon = await save(ctx, { code: "ONE", limit: "1" });
  const first = await ask(ctx, { codes: ["ONE"], hold: true });
  assert.match(first.answer.ref, /^h1\.[0-9a-f]{64}\.1\.[0-9a-f]{16}$/);
  assert.equal((await ask(ctx, { codes: ["ONE"], hold: true })).answer.ref, first.answer.ref);
  // Another cart finds the last use held.
  const other = await ask(ctx, { codes: ["ONE"], cart: "cart-2" });
  assert.equal(other.codes[0].reason, "used_up");
  assert.equal((await routes["tools/get"].handler(owner({ id: coupon.id }), ctx)).coupon.held, 1);
  assert.deepEqual(await routes["checkout/release"].handler(storeCode({ cart: "cart-1" }), ctx), { released: 1 });
  assert.equal((await ask(ctx, { codes: ["ONE"], cart: "cart-2" })).codes[0].ok, true);
  // A hold lapses after 60 minutes.
  await ask(ctx, { codes: ["ONE"], hold: true });
  const [row] = ctx.storage.holds.rows.values();
  assert.ok(Date.parse(row.data.until) - Date.now() <= 60 * 60_000 && Date.parse(row.data.until) - Date.now() > 59 * 60_000);
  row.data.until = new Date(Date.now() - 1000).toISOString();
  assert.equal((await ask(ctx, { codes: ["ONE"], cart: "cart-2" })).codes[0].ok, true);
  // No accepted code at checkout start lets go of the cart's hold.
  await ask(ctx, { codes: ["ONE"], hold: true });
  await ask(ctx, { codes: [], hold: true });
  assert.equal(ctx.storage.holds.rows.size, 0);
});

test("a refused Pay leaves one-use codes available and does not disturb an existing hold", async () => {
  const ctx = store();
  await save(ctx, { code: "LAST", limit: "1" });
  const mixed = { codes: ["LAST", "MISSPELLED"] };
  const preview = await ask(ctx, mixed);
  assert.deepEqual(preview.answer.codes, ["LAST"]);
  assert.equal(preview.answer.ref, undefined);
  const refused = await ask(ctx, { ...mixed, hold: true });
  assert.deepEqual(refused, { codes: preview.codes, answer: null });
  assert.equal(ctx.storage.holds.rows.size, 0);

  const payingCart = { cart: "cart-2", hold: true };
  const held = await ask(ctx, { ...payingCart, codes: ["LAST", "last"] });
  assert.ok(held.answer.ref);
  assert.equal(ctx.storage.holds.rows.size, 1);
  assert.equal((await ask(ctx, { ...payingCart, ...mixed })).answer, null);
  assert.equal((await ask(ctx, { ...payingCart, codes: ["MISSPELLED"] })).answer, null);
  assert.equal((await ask(ctx, { ...payingCart, codes: ["LAST"] })).answer.ref, held.answer.ref);
  assert.equal((await ask(ctx, { codes: ["LAST"] })).codes[0].reason, "used_up");
});

test("one use per shopper, by order email", async () => {
  const ctx = store();
  const coupon = await save(ctx, { code: "WELCOME", oncePerShopper: true });
  await ask(ctx, { codes: ["WELCOME"], email: "Sam@Example.test", hold: true });
  const again = await ask(ctx, { codes: ["WELCOME"], email: "sam@example.test ".trim(), cart: "cart-2" });
  assert.deepEqual(again.codes[0], { code: "WELCOME", ok: false, reason: "used_by_you", message: "You've already used this code." });
  // The email is kept only as a one-way hash.
  assert.doesNotMatch(JSON.stringify([...ctx.storage.holds.rows.values()]), /example\.test/i);
  assert.equal((await ask(ctx, { codes: ["WELCOME"], email: "lee@example.test", cart: "cart-3" })).codes[0].ok, true);
  // Without the order's email the code can be shown on Apply, but checkout cannot hold it, so no discount goes to Commerce.
  assert.equal((await ask(ctx, { codes: ["WELCOME"], cart: "cart-4" })).codes[0].ok, true);
  const unnamed = await ask(ctx, { codes: ["WELCOME"], cart: "cart-4", hold: true });
  assert.deepEqual(unnamed.codes[0], { code: "WELCOME", ok: false, reason: "needs_email", message: "Enter your email to use this code." });
  assert.equal(unnamed.answer, null);
  assert.equal([...ctx.storage.holds.rows.values()].some(row => row.data.cart === "cart-4"), false);
  void coupon;
});

test("10 wrong codes on one cart, or 50 from one connection, then an hour's wait", async () => {
  const ctx = store();
  await save(ctx, { code: "REAL" });
  for (let n = 0; n < 9; n++) assert.equal((await ask(ctx, { codes: [`WRONG${n}`], connection: "203.0.113.9" })).codes[0].reason, "not_found");
  const tenth = await ask(ctx, { codes: ["WRONG9", "REAL"], connection: "203.0.113.9" });
  assert.deepEqual(tenth.codes.map(code => code.reason), ["not_found", "try_later"]);
  assert.equal((await ask(ctx, { codes: ["REAL"] })).codes[0].message, "Too many codes were tried. Try again in an hour.");
  // The connection is kept only as a hash.
  assert.doesNotMatch(JSON.stringify([...ctx.storage.guesses.rows.keys()]), /203\.0\.113/);
  // Another cart on the same connection still has tries until the connection reaches 50.
  for (let cart = 2; cart <= 5; cart++) {
    for (let n = 0; n < 10; n++) await ask(ctx, { codes: [`W${n}`], cart: `cart-${cart}`, connection: "203.0.113.9" });
  }
  const fresh = await ask(ctx, { codes: ["REAL"], cart: "cart-9", connection: "203.0.113.9" });
  assert.equal(fresh.codes[0].reason, "try_later");
  assert.equal((await ask(ctx, { codes: ["REAL"], cart: "cart-9", connection: "198.51.100.1" })).codes[0].ok, true);
  // After the hour the timer clears them.
  const past = new Date(Date.now() - 1).toISOString();
  for (const row of ctx.storage.guesses.rows.values()) {
    row.data.until = past;
    if ("guessUntil" in row.data) row.data.guessUntil = past;
  }
  for (let tick = 0; tick < 5 && ctx.storage.guesses.rows.size > 0; tick++) {
    await plugin.hooks.cron({ name: "sweep" }, ctx);
  }
  assert.equal(ctx.storage.guesses.rows.size, 0);
  assert.equal((await ask(ctx, { codes: ["REAL"] })).codes[0].ok, true);
});

const mug = () => [{ item: "mug", product: "mug", price: "2400", quantity: 1 }];
const counts = async (ctx, id) => (await routes["tools/get"].handler(owner({ id }), ctx)).coupon;
const paidItem = (orderId, answer, over = {}) => ({
  id: `${orderId}:paid`, at: "2026-11-24T15:00:00.000Z",
  data: { orderId, number: 1001, test: false, email: "sam@example.test", lines: [], total: { currency: "USD", minor: "1440" },
    addons: [{ from: "dinkus-coupons", ref: answer.ref, codes: answer.codes }], ...over },
});

/** Delivers one paid order, then the same event again. The replay must add no uses. */
async function pay(ctx, orderId, answer, over = {}) {
  const item = paidItem(orderId, answer, over);
  const deliver = (after, next) => routes["courier/inbox"].handler(courier({
    op: "deliver", from: "dinkus-commerce", topic: "order.paid", after, next, items: [item],
  }), ctx);
  const first = await deliver(null, `${orderId}-k`);
  const replay = await deliver(`${orderId}-k`, `${orderId}-k`);
  assert.equal(replay.saved, 0);
  return first;
}

test("a product code wholly displaced by a better one stays non-blocking (ok: true) and is not held or counted", async () => {
  const ctx = store();
  const mug40 = await save(ctx, { code: "MUG40", percent: "40", appliesTo: "products", ids: ["mug"], combinesWithProduct: true, limit: "1" });
  const mug10 = await save(ctx, { code: "MUG10", percent: "10", appliesTo: "products", ids: ["mug"], combinesWithProduct: true, limit: "1" });
  const cart = { codes: ["MUG40", "MUG10"], lines: mug() };
  const preview = await ask(ctx, cart);
  assert.deepEqual(preview.codes, [
    { code: "MUG40", ok: true, off: "960", freeShipping: false },
    { code: "MUG10", ok: true, off: "0", freeShipping: false, reason: "displaced", message: "Another code already covers these items." },
  ]);
  assert.equal(preview.answer.ship, undefined);
  assert.deepEqual(preview.answer.codes, ["MUG40"]);
  assert.deepEqual(offs(preview.answer), ["960"]);
  assert.equal(ctx.storage.holds.rows.size, 0);

  const held = await ask(ctx, { ...cart, hold: true });
  assert.deepEqual(held.codes, preview.codes);
  // Existing checkout consumers (Template Store) require every requested code to return ok: true with whole-cent `off`, boolean `freeShipping`, and a non-null `answer`.
  assert.equal(held.codes.length, cart.codes.length);
  assert.equal(held.codes.every(code => code.ok === true && /^\d{1,10}$/.test(code.off) && typeof code.freeShipping === "boolean"), true);
  assert.equal(held.codes.reduce((sum, code) => sum + BigInt(code.off), 0n), 960n);
  assert.notEqual(held.answer, null);
  assert.deepEqual(held.answer.codes, ["MUG40"]);
  assert.match(held.answer.ref, /^h1\.[0-9a-f]{64}\.1\.[0-9a-f]{16}$/);
  assert.deepEqual([...ctx.storage.holds.rows.values()].map(row => row.data.coupon), [mug40.id]);
  assert.equal((await counts(ctx, mug40.id)).held, 1);
  assert.equal((await counts(ctx, mug10.id)).held, 0);
  // A misspelled extra code still refuses Pay, and does not hold the displaced code or drop the hold already taken.
  const refused = await ask(ctx, { ...cart, codes: ["MUG40", "MUG10", "NOPE"], hold: true });
  assert.equal(refused.answer, null);
  assert.deepEqual(refused.codes.map(code => [code.ok, code.reason ?? null]), [[true, null], [true, "displaced"], [false, "not_found"]]);
  assert.deepEqual([...ctx.storage.holds.rows.values()].map(row => row.data.coupon), [mug40.id]);
  // The displaced code's only use is still free, so another cart can apply it on its own.
  const alone = await ask(ctx, { codes: ["MUG10"], lines: mug(), cart: "cart-2" });
  assert.deepEqual(alone.codes, [{ code: "MUG10", ok: true, off: "240", freeShipping: false }]);

  // A test order clears the hold and does not count a merchant use.
  assert.equal((await pay(ctx, "order-test", held.answer, { test: true })).saved, 1);
  assert.equal(ctx.storage.holds.rows.size, 0);
  assert.equal((await counts(ctx, mug40.id)).used, 0);
  assert.equal((await counts(ctx, mug10.id)).used, 0);
  assert.equal((await ask(ctx, { codes: ["MUG10"], lines: mug(), cart: "cart-3" })).codes[0].ok, true);

  const again = await ask(ctx, { ...cart, cart: "cart-4", hold: true });
  assert.deepEqual(again.answer.codes, ["MUG40"]);
  assert.equal((await ask(ctx, { codes: ["MUG10"], lines: mug(), cart: "cart-5" })).codes[0].ok, true);
  assert.equal((await pay(ctx, "order-live", again.answer)).saved, 1);
  assert.equal((await counts(ctx, mug40.id)).used, 1);
  assert.equal((await counts(ctx, mug10.id)).used, 0);
  assert.equal(ctx.storage.holds.rows.size, 0);
  assert.equal((await ask(ctx, { codes: ["MUG40"], lines: mug(), cart: "cart-6" })).codes[0].reason, "used_up");
  const mug10After = await ask(ctx, { codes: ["MUG10"], lines: mug(), cart: "cart-6", hold: true });
  assert.deepEqual(mug10After.codes, [{ code: "MUG10", ok: true, off: "240", freeShipping: false }]);
  assert.deepEqual(mug10After.answer.codes, ["MUG10"]);
  assert.match(mug10After.answer.ref, /^h1\.[0-9a-f]{64}\.1\.[0-9a-f]{16}$/);
});

test("adding a better product code releases a cart's prior hold on the displaced code regardless of entry order", async () => {
  const ctx = store();
  const mug40 = await save(ctx, { code: "MUG40", percent: "40", appliesTo: "products", ids: ["mug"], combinesWithProduct: true, limit: "1" });
  const mug10 = await save(ctx, { code: "MUG10", percent: "10", appliesTo: "products", ids: ["mug"], combinesWithProduct: true, limit: "1" });
  const first = await ask(ctx, { codes: ["MUG10"], lines: mug(), hold: true });
  assert.deepEqual(first.answer.codes, ["MUG10"]);
  assert.deepEqual([...ctx.storage.holds.rows.values()].map(row => row.data.coupon), [mug10.id]);
  const upgraded = await ask(ctx, { codes: ["MUG10", "MUG40"], lines: mug(), hold: true });
  assert.deepEqual(upgraded.codes, [
    { code: "MUG10", ok: true, off: "0", freeShipping: false, reason: "displaced", message: "Another code already covers these items." },
    { code: "MUG40", ok: true, off: "960", freeShipping: false },
  ]);
  assert.deepEqual(upgraded.answer.codes, ["MUG40"]);
  assert.match(upgraded.answer.ref, /^h1\.[0-9a-f]{64}\.2\.[0-9a-f]{16}$/);
  assert.deepEqual([...ctx.storage.holds.rows.values()].map(row => row.data.coupon), [mug40.id]);
  const otherShopper = await ask(ctx, { codes: ["MUG10"], lines: mug(), cart: "cart-2", hold: true });
  assert.deepEqual(otherShopper.codes, [{ code: "MUG10", ok: true, off: "240", freeShipping: false }]);
  assert.deepEqual(otherShopper.answer.codes, ["MUG10"]);
});

test("a code with no merchandise savings that waives shipping is still held and counted", async () => {
  const ctx = store();
  const mug40 = await save(ctx, { code: "MUG40", percent: "40", appliesTo: "products", ids: ["mug"], combinesWithProduct: true, limit: "1" });
  const ship = await save(ctx, { code: "MUGSHIP", percent: "10", appliesTo: "products", ids: ["mug"], combinesWithProduct: true, freeShipping: true, limit: "1" });
  const held = await ask(ctx, { codes: ["MUG40", "MUGSHIP"], lines: mug(), hold: true });
  assert.deepEqual(held.codes, [
    { code: "MUG40", ok: true, off: "960", freeShipping: false },
    { code: "MUGSHIP", ok: true, off: "0", freeShipping: true },
  ]);
  assert.equal(held.answer.ship, "free");
  assert.deepEqual(held.answer.codes, ["MUG40", "MUGSHIP"]);
  assert.deepEqual([...ctx.storage.holds.rows.values()].map(row => row.data.coupon).sort(), [mug40.id, ship.id].sort());
  assert.equal((await ask(ctx, { codes: ["MUGSHIP"], lines: mug(), cart: "cart-2" })).codes[0].reason, "used_up");
  assert.equal((await pay(ctx, "order-ship", held.answer)).saved, 2);
  assert.equal((await counts(ctx, ship.id)).used, 1);
  assert.equal((await counts(ctx, mug40.id)).used, 1);
});

test("a product code that loses one line and saves on another is still held and counted", async () => {
  const ctx = store();
  const cartLines = [
    { item: "mug", product: "mug", price: "2400", quantity: 1 },
    { item: "hat", product: "hat", price: "2800", quantity: 1 },
  ];
  const mug40 = await save(ctx, { code: "MUG40", percent: "40", appliesTo: "products", ids: ["mug"], combinesWithProduct: true, limit: "1" });
  const wide = await save(ctx, { code: "WIDE10", percent: "10", appliesTo: "products", ids: ["mug", "hat"], combinesWithProduct: true, limit: "1" });
  const held = await ask(ctx, { codes: ["MUG40", "WIDE10"], lines: cartLines, hold: true });
  assert.deepEqual(held.codes.map(code => code.off), ["960", "280"]);
  assert.deepEqual(offs(held.answer), ["960", "280"]);
  assert.deepEqual(held.answer.codes, ["MUG40", "WIDE10"]);
  assert.deepEqual([...ctx.storage.holds.rows.values()].map(row => row.data.coupon).sort(), [mug40.id, wide.id].sort());
  assert.equal((await ask(ctx, { codes: ["WIDE10"], lines: cartLines, cart: "cart-2" })).codes[0].reason, "used_up");
  assert.equal((await pay(ctx, "order-wide", held.answer)).saved, 2);
  assert.equal((await counts(ctx, wide.id)).used, 1);
  assert.equal((await counts(ctx, mug40.id)).used, 1);
});

test("a product code used alone saves, holds and counts its discount", async () => {
  const ctx = store();
  const mug10 = await save(ctx, { code: "MUG10", percent: "10", appliesTo: "products", ids: ["mug"], limit: "1" });
  const held = await ask(ctx, { codes: ["MUG10"], lines: mug(), hold: true });
  assert.deepEqual(held.codes, [{ code: "MUG10", ok: true, off: "240", freeShipping: false }]);
  assert.deepEqual(held.answer.codes, ["MUG10"]);
  assert.deepEqual(offs(held.answer), ["240"]);
  assert.equal((await counts(ctx, mug10.id)).held, 1);
  assert.equal((await ask(ctx, { codes: ["MUG10"], lines: mug(), cart: "cart-2" })).codes[0].reason, "used_up");
  assert.equal((await pay(ctx, "order-alone", held.answer)).saved, 1);
  assert.equal((await counts(ctx, mug10.id)).used, 1);
  assert.equal((await ask(ctx, { codes: ["MUG10"], lines: mug(), cart: "cart-3" })).codes[0].reason, "used_up");
});

test("wrong() CAS exhaustion fails closed with CONTENTION and leaks neither code validity nor holds", async () => {
  const ctx = store();
  await save(ctx, { code: "REAL", limit: "1" });
  const cas = ctx.storage.guesses.compareAndSet;
  ctx.storage.guesses.compareAndSet = async () => ({ applied: false });
  await assert.rejects(
    ask(ctx, { codes: ["BAD1", "REAL"], connection: "203.0.113.10", hold: true }),
    err => err?.name === "PluginRouteError" && err?.code === "CONTENTION" && err?.status === 409,
  );
  assert.equal(ctx.storage.holds.rows.size, 0);

  // Also fails closed when cartGuess succeeds and connectionGuess exhausts 4 CAS retries.
  let writes = 0;
  ctx.storage.guesses.compareAndSet = async (id, expected, data) => {
    writes++;
    if (id.startsWith("connection:")) return { applied: false };
    return cas.call(ctx.storage.guesses, id, expected, data);
  };
  await assert.rejects(
    ask(ctx, { codes: ["BAD2", "REAL"], connection: "203.0.113.10", hold: true }),
    err => err?.name === "PluginRouteError" && err?.code === "CONTENTION" && err?.status === 409,
  );
  assert.equal(writes, 5);
  assert.equal(ctx.storage.holds.rows.size, 0);
});

test("oncePerShopper email probing is throttled per cart and connection without penalizing own-email retries", async () => {
  const ctx = store();
  const welcome = await save(ctx, { code: "WELCOME", oncePerShopper: true });
  await save(ctx, { code: "REAL" });
  const seedUse = async (i, email) => ctx.storage.uses.put(`seed-${i}`, {
    coupon: welcome.id, order: `ord-${i}`,
    email: await (async () => {
      const { createHash } = await import("node:crypto");
      return createHash("sha256").update(`email:${email.trim().toLowerCase()}`).digest("hex");
    })(),
    test: false, at: "2026-11-24T15:00:00.000Z",
  });
  for (let i = 1; i <= 25; i++) await seedUse(i, `victim${i}@example.test`);

  // Normal shopper retrying their own email (with case variation) is never throttled or counted multiple times.
  for (let retry = 0; retry < 12; retry++) {
    const email = retry % 2 === 0 ? "victim1@example.test" : "Victim1@Example.test";
    const res = await ask(ctx, { cart: "normal-retry", connection: "198.51.100.1", codes: ["WELCOME"], email, hold: retry % 3 === 0 });
    assert.equal(res.codes[0].reason, "used_by_you");
  }
  // Fixing a typo / switching to an unused email after hitting used_by_you succeeds and holds cleanly.
  const typo = await ask(ctx, { cart: "normal-retry", connection: "198.51.100.1", codes: ["WELCOME"], email: "victim2@example.test" });
  assert.equal(typo.codes[0].reason, "used_by_you");
  const recovered = await ask(ctx, { cart: "normal-retry", connection: "198.51.100.1", codes: ["WELCOME"], email: "unused@example.test", hold: true });
  assert.equal(recovered.codes[0].ok, true);
  assert.ok(recovered.answer?.ref);

  // Per-cart lockout: 4 distinct used_by_you probes return used_by_you; 5th trips try_later (masking used_by_you and companion codes).
  for (let i = 1; i <= 4; i++) {
    const res = await ask(ctx, { cart: "probe-cart", connection: "203.0.113.11", codes: ["WELCOME"], email: `victim${i}@example.test` });
    assert.equal(res.codes[0].reason, "used_by_you");
  }
  const fifth = await ask(ctx, {
    cart: "probe-cart", connection: "203.0.113.11",
    codes: ["WELCOME", "REAL"], email: "victim5@example.test", hold: true,
  });
  assert.deepEqual(fifth.codes.map(c => c.reason), ["try_later", "try_later"]);
  assert.equal(fifth.answer, null);
  const blockedUnused = await ask(ctx, {
    cart: "probe-cart", connection: "203.0.113.11",
    codes: ["WELCOME", "REAL"], email: "fresh-shopper@example.test",
  });
  assert.deepEqual(blockedUnused.codes.map(c => c.reason), ["try_later", "try_later"]);

  // Mixed wrong codes and email probes on one cart preserve each other's counters on the shared guesses row.
  await ask(ctx, { cart: "mixed-cart", codes: ["W1", "W2"] });
  await ask(ctx, { cart: "mixed-cart", codes: ["WELCOME"], email: "victim1@example.test" });
  await ask(ctx, { cart: "mixed-cart", codes: ["W3"] });
  const mixedCartGuesses = [...ctx.storage.guesses.rows.values()].find(r => r.data.wrong === 3);
  assert.equal(mixedCartGuesses.data.emailProbes, 1);

  // Email-probe CAS exhaustion (including connectionGuess CAS exhaustion) fails closed with CONTENTION,
  // leaves zero claims, and never marks cartGuess as seen when connectionGuess fails.
  const origCas = ctx.storage.guesses.compareAndSet;
  ctx.storage.guesses.compareAndSet = async () => ({ applied: false });
  await assert.rejects(
    ask(ctx, { cart: "cas-probe", codes: ["WELCOME"], email: "victim1@example.test", hold: true }),
    err => err?.name === "PluginRouteError" && err?.code === "CONTENTION" && err?.status === 409,
  );
  ctx.storage.guesses.compareAndSet = async (id, expected, data) => {
    if (id.startsWith("connection:")) return { applied: false };
    return origCas.call(ctx.storage.guesses, id, expected, data);
  };
  await assert.rejects(
    ask(ctx, { cart: "cas-probe-conn", connection: "203.0.113.55", codes: ["WELCOME"], email: "victim1@example.test", hold: true }),
    err => err?.name === "PluginRouteError" && err?.code === "CONTENTION" && err?.status === 409,
  );
  ctx.storage.guesses.compareAndSet = origCas;
  assert.equal([...ctx.storage.holds.rows.keys()].some(id => id.startsWith("claim:")), false);
  // Retrying on cas-probe-conn now succeeds and records both cart and connection probe counts cleanly.
  const afterConnCas = await ask(ctx, { cart: "cas-probe-conn", connection: "203.0.113.55", codes: ["WELCOME"], email: "victim1@example.test" });
  assert.equal(afterConnCas.codes[0].reason, "used_by_you");
  const { createHash } = await import("node:crypto");
  const connCasKey = `connection:${createHash("sha256").update("connection:203.0.113.55").digest("hex")}`;
  assert.equal(ctx.storage.guesses.rows.get(connCasKey)?.data.emailProbes, 1);

  // Per-connection lockout across carts: 24 distinct carts probe 1 used_by_you email each, 25th locks out the connection.
  for (let i = 1; i <= 24; i++) {
    const res = await ask(ctx, { cart: `conn-probe-${i}`, connection: "203.0.113.77", codes: ["WELCOME"], email: `victim${i}@example.test` });
    assert.equal(res.codes[0].reason, "used_by_you");
  }
  const connTrip = await ask(ctx, { cart: "conn-probe-25", connection: "203.0.113.77", codes: ["WELCOME"], email: "victim25@example.test" });
  assert.equal(connTrip.codes[0].reason, "try_later");
  const connBlocked = await ask(ctx, { cart: "conn-probe-26", connection: "203.0.113.77", codes: ["REAL"], email: "unused@example.test" });
  assert.equal(connBlocked.codes[0].reason, "try_later");
  // Different connection and hashed storage guarantees hold.
  assert.equal((await ask(ctx, { cart: "conn-probe-26", connection: "198.51.100.88", codes: ["REAL"], email: "unused@example.test" })).codes[0].ok, true);
  const serializedGuesses = JSON.stringify([...ctx.storage.guesses.rows.entries()]);
  assert.doesNotMatch(serializedGuesses, /example\.test|203\.0\.113\.77/);

  // Expired probe rows sweep cleanly across bounded cron ticks and restore normal checking.
  const past = new Date(Date.now() - 1).toISOString();
  for (const row of ctx.storage.guesses.rows.values()) {
    if (row.data.kind === "receipt" || row.data.kind === "snap") continue;
    row.data.until = past;
    if ("guessUntil" in row.data) row.data.guessUntil = past;
    if ("holdDeadline" in row.data && row.data.holdDeadline) row.data.holdDeadline = past;
    if ("lineage" in row.data && row.data.lineage) row.data.lineage = {};
  }
  const isProtected = k => k.startsWith("receipt:") || k.startsWith("snap:");
  for (let tick = 0; tick < 12 && [...ctx.storage.guesses.rows.keys()].some(k => !isProtected(k)); tick++) {
    await plugin.hooks.cron({ name: "sweep" }, ctx);
  }
  assert.equal([...ctx.storage.guesses.rows.keys()].some(k => !isProtected(k)), false);
  assert.equal((await ask(ctx, { cart: "probe-cart", connection: "203.0.113.77", codes: ["REAL"] })).codes[0].ok, true);
});

test("wrong() lockout masks valid codes in mixed [REAL, WRONG] batches and concurrent guessing races", async () => {
  const ctx = store();
  await save(ctx, { code: "REAL" });
  for (let i = 0; i < 9; i++) await ask(ctx, { cart: "mixed-wrong", codes: [`W${i}`] });
  const mixed = await ask(ctx, { cart: "mixed-wrong", codes: ["REAL", "W9"], hold: false });
  assert.deepEqual(mixed.codes.map(c => c.reason), ["try_later", "not_found"]);
  assert.equal(mixed.answer, null);

  // Two parallel [BAD1..BAD5, REAL] batches on a fresh cart: the threshold-crossing batch masks REAL to try_later.
  const [first, second] = await Promise.all([
    ask(ctx, { cart: "race-wrong", codes: ["B1", "B2", "B3", "B4", "B5", "REAL"], hold: false }),
    ask(ctx, { cart: "race-wrong", codes: ["B6", "B7", "B8", "B9", "B10", "REAL"], hold: false }),
  ]);
  const realReasons = [first.codes[5].reason ?? "ok", second.codes[5].reason ?? "ok"].sort();
  assert.deepEqual(realReasons, ["ok", "try_later"]);
});

test("6-code oncePerShopper stack on preview counts 1 probe per request and masks all 6 codes at threshold", async () => {
  const ctx = store();
  const codes = ["O1", "O2", "O3", "O4", "O5", "O6"];
  for (const code of codes) {
    await save(ctx, { code, percent: "1", oncePerShopper: true, combinesWithOrder: true });
  }
  const { createHash } = await import("node:crypto");
  const firstId = [...ctx.storage.coupons.rows.keys()][0];
  for (let i = 1; i <= 5; i++) {
    const emailHash = createHash("sha256").update(`email:p${i}@example.test`).digest("hex");
    await ctx.storage.uses.put(`o1-use-${i}`, { coupon: firstId, order: `ord-p-${i}`, email: emailHash, test: false, at: "2026-11-24T15:00:00.000Z" });
  }
  for (let i = 1; i <= 4; i++) {
    const res = await ask(ctx, { cart: "stack-probe", codes, email: `p${i}@example.test`, hold: false });
    assert.deepEqual(res.codes.map(c => c.reason ?? "ok"), ["used_by_you", "ok", "ok", "ok", "ok", "ok"]);
    assert.deepEqual(res.answer.codes, ["O2", "O3", "O4", "O5", "O6"]);
  }
  const cartKey = `cart:${createHash("sha256").update("cart:stack-probe").digest("hex")}`;
  assert.equal(ctx.storage.guesses.rows.get(cartKey)?.data.emailProbes, 4);

  const fifth = await ask(ctx, { cart: "stack-probe", codes, email: "p5@example.test", hold: false });
  assert.deepEqual(fifth.codes.map(c => c.reason), Array(6).fill("try_later"));
  assert.equal(fifth.answer, null);
});

test("pre-upgrade stored guesses rows without emailProbes/emails load, update, enforce, and sweep cleanly", async () => {
  const ctx = store();
  await save(ctx, { code: "WELCOME", oncePerShopper: true });
  await save(ctx, { code: "REAL" });
  const { createHash } = await import("node:crypto");
  const [welcomeId] = [...ctx.storage.coupons.rows.entries()].find(([, r]) => r.data.code === "WELCOME");
  const emailHash = createHash("sha256").update("email:legacy@example.test").digest("hex");
  await ctx.storage.uses.put("legacy-use", { coupon: welcomeId, order: "ord-legacy", email: emailHash, test: false, at: "2026-11-24T15:00:00.000Z" });

  const future = new Date(Date.now() + 30 * 60_000).toISOString();
  const past = new Date(Date.now() - 60_000).toISOString();
  const activeKey = `cart:${createHash("sha256").update("cart:legacy-active").digest("hex")}`;
  const blockedKey = `cart:${createHash("sha256").update("cart:legacy-blocked").digest("hex")}`;
  const expiredKey = `cart:${createHash("sha256").update("cart:legacy-expired").digest("hex")}`;

  await ctx.storage.guesses.put(activeKey, { wrong: 8, blocked: false, until: future });
  await ctx.storage.guesses.put(blockedKey, { wrong: 10, blocked: true, until: future });
  await ctx.storage.guesses.put(expiredKey, { wrong: 5, blocked: false, until: past });

  assert.equal((await ask(ctx, { cart: "legacy-blocked", codes: ["REAL"] })).codes[0].reason, "try_later");

  const probe = await ask(ctx, { cart: "legacy-active", codes: ["WELCOME"], email: "legacy@example.test" });
  assert.equal(probe.codes[0].reason, "used_by_you");
  assert.equal(ctx.storage.guesses.rows.get(activeKey)?.data.wrong, 8);
  assert.equal(ctx.storage.guesses.rows.get(activeKey)?.data.until, future);
  assert.equal(ctx.storage.guesses.rows.get(activeKey)?.data.emailProbes, 1);

  const twoMoreWrong = await ask(ctx, { cart: "legacy-active", codes: ["W9", "W10", "REAL"] });
  assert.deepEqual(twoMoreWrong.codes.map(c => c.reason), ["not_found", "not_found", "try_later"]);
  assert.equal(ctx.storage.guesses.rows.get(activeKey)?.data.wrong, 10);
  assert.equal(ctx.storage.guesses.rows.get(activeKey)?.data.emailProbes, 1);
  assert.equal(ctx.storage.guesses.rows.get(activeKey)?.data.blocked, true);

  await plugin.hooks.cron({ name: "sweep" }, ctx);
  assert.equal(ctx.storage.guesses.rows.has(expiredKey), false);
  assert.equal(ctx.storage.guesses.rows.has(activeKey), true);
  assert.equal(ctx.storage.guesses.rows.has(blockedKey), true);
});

// Coupons written before codes were limited to English letters:
// the code as it was typed, the lookup key as that string trimmed and uppercased (no NFC/NFD rewrite),
// alongside Option C CartEnvelope and generation-scoped hold rows.
import test from "node:test";
import assert from "node:assert/strict";
import plugin from "../dist/plugin.mjs";
import { approvedSave } from "./approval.mjs";
import { courier, lines, owner, storeCode, store } from "./store.mjs";

const routes = plugin.routes;
const admin = routes.admin.handler;
const ask = (ctx, input) => routes["checkout/answer"].handler(storeCode({ cart: "cart-1", lines: lines(), ...input }), ctx);
const release = (ctx, cart) => routes["checkout/release"].handler(storeCode({ cart }), ctx);
const deliver = (ctx, items, over = {}) => routes["courier/inbox"].handler(courier({
  op: "deliver", from: "dinkus-commerce", topic: "order.paid", after: null, next: "k1", items, ...over,
}), ctx);
const text = response => JSON.stringify(response);
const ago = "2026-11-01T16:00:00.000Z";
const soon = () => new Date(Date.now() + 30 * 60_000).toISOString();
const NFC = "CAF\u00c925";
const NFD = "CAFE\u030125";

async function sha256(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}
const cartKey = cart => sha256(`cart:${cart}`);
const emailKey = email => sha256(`email:${email.trim().toLowerCase()}`);

function legacyCoupon(code, extra = {}) {
  const trimmed = code.trim();
  return {
    on: true,
    version: 1,
    amount: { type: "percent", basisPoints: 1000 },
    freeShipping: false,
    appliesTo: "all",
    ids: [],
    excludeSale: false,
    minimum: { type: "none" },
    starts: ago,
    oncePerShopper: false,
    combines: { product: false, order: false, shipping: false },
    createdAt: ago,
    updatedAt: ago,
    ...extra,
    code: trimmed,
    key: trimmed.toUpperCase(),
  };
}

async function seedEnvelopeHold(ctx, { cartHash, generation, ref, couponId, code, limit, oncePerShopper = false, email, until }) {
  const deadlineSec = Math.floor(Date.parse(until) / 1000);
  await ctx.storage.guesses.put(`cart:${cartHash}`, {
    kind: "cart",
    cart: cartHash,
    generation,
    lastGen: generation,
    phase: "open",
    nonce: null,
    currentRef: ref,
    pendingRef: null,
    emailHash: email ?? null,
    holdDeadline: until,
    leaseUntil: null,
    couponSnapshot: [{ id: couponId, code, version: 1, ...(limit !== undefined ? { limit } : {}), oncePerShopper }],
    lineage: { [couponId]: deadlineSec },
    owner: null,
    wrong: 0,
    blocked: false,
    until,
  });
  await ctx.storage.holds.put(`${ref}:${couponId}`, {
    coupon: couponId,
    cart: cartHash,
    ref,
    ...(email ? { email } : {}),
    until,
  });
}

function paid(orderId, addon, over = {}) {
  return {
    id: `${orderId}:paid`,
    at: "2026-11-24T15:00:00.000Z",
    data: {
      orderId, number: 1001, test: false, email: "sam@example.test", lines: [],
      total: { currency: "USD", minor: "12600" }, addons: [addon], ...over,
    },
  };
}

test("a coupon stored before the ASCII rule still loads, prices, and pays with a printable-ASCII answer", async () => {
  const ctx = store();
  const saveId = "c_11111111111111111111";
  await ctx.storage.coupons.put(saveId, legacyCoupon("Save10"));
  await ctx.storage.coupons.put("c_22222222222222222222", legacyCoupon("SPRING-25"));
  await ctx.storage.coupons.put("c_33333333333333333333", legacyCoupon("SAVE_10"));
  const before = structuredClone(ctx.storage.coupons.rows.get(saveId).data);
  assert.equal(before.key, "SAVE10", "the stored lookup key stays the uppercased typed code");

  const byCode = await routes["tools/get"].handler(owner({ code: "save10" }), ctx);
  assert.equal(byCode.coupon.id, saveId);
  assert.equal(byCode.coupon.code, "Save10");
  assert.equal(byCode.coupon.version, 1);
  const listed = await routes["tools/list"].handler(owner({}), ctx);
  assert.ok(listed.coupons.some(coupon => coupon.id === saveId && coupon.code === "Save10"));

  const preview = await ask(ctx, { codes: ["save10"] });
  assert.deepEqual(preview.codes, [{ code: "Save10", ok: true, off: "1400", freeShipping: false }]);
  assert.deepEqual(preview.answer.codes, ["Save10"]);
  assert.deepEqual(preview.answer.lines.map(line => line.off), ["800", "300", "300"]);
  assert.equal(preview.answer.from, "dinkus-coupons");
  assert.ok(preview.answer.codes.every(code => /^[A-Za-z0-9_-]+$/.test(code)));

  const held = await ask(ctx, { codes: ["Save10"], hold: true });
  assert.deepEqual(held.answer.codes, ["Save10"]);
  const hash = await cartKey("cart-1");
  assert.match(held.answer.ref, new RegExp(`^h1\\.${hash}\\.1\\.[0-9a-f]{16}$`));
  assert.equal(ctx.storage.holds.rows.get(`${held.answer.ref}:${saveId}`).data.cart, hash);
  assert.deepEqual(ctx.storage.coupons.rows.get(saveId).data, before, "reading and holding does not rewrite the stored coupon");

  const dashed = await ask(ctx, { cart: "cart-2", codes: ["spring-25"] });
  assert.deepEqual(dashed.answer.codes, ["SPRING-25"]);
  assert.equal(dashed.codes[0].off, "1400");
  const underscored = await ask(ctx, { cart: "cart-3", codes: ["save_10"] });
  assert.deepEqual(underscored.answer.codes, ["SAVE_10"]);
  assert.equal(underscored.codes[0].ok, true);
});

test("holds and uses stored before the ASCII rule still block, release, and settle", async () => {
  const ctx = store();
  const id = "c_44444444444444444444";
  const order = "order-old";
  await ctx.storage.coupons.put(id, legacyCoupon("Save10", { limit: 2 }));
  await ctx.storage.uses.put(`${order}:${id}`, { coupon: id, order, test: false, at: ago });
  await ctx.storage.uses.put(`order-test:${id}`, { coupon: id, order: "order-test", test: true, at: ago });
  const liveCart = await cartKey("shopper-a");
  const oldCart = await cartKey("shopper-old");
  const ref = `h1.${liveCart}.1.4444444444444444`;
  const oldRef = `h1.${oldCart}.1.5555555555555555`;
  const holdId = `${ref}:${id}`;
  await seedEnvelopeHold(ctx, { cartHash: liveCart, generation: 1, ref, couponId: id, code: "Save10", limit: 2, until: soon() });
  await seedEnvelopeHold(ctx, { cartHash: oldCart, generation: 1, ref: oldRef, couponId: id, code: "Save10", limit: 2, until: new Date(Date.now() - 1000).toISOString() });

  await plugin.hooks.cron({ name: "sweep" }, ctx);
  assert.equal(ctx.storage.holds.rows.has(`${oldRef}:${id}`), false, "an expired hold still matches the sweep");
  assert.equal(ctx.storage.holds.rows.has(holdId), true);
  assert.equal(ctx.storage.uses.rows.has(`${order}:${id}`), true, "sweep does not drop paid uses");

  const open = await admin(owner({ type: "block_action", action_id: "open", value: id }), ctx);
  assert.match(text(open), /Save10/);
  assert.match(text(open), /"label":"Used","value":1/);
  assert.match(text(open), /"label":"In checkouts now","value":1/);
  const page = await admin(owner({ type: "page_load" }), ctx);
  assert.match(text(page), /1 of 2/);

  const held = structuredClone(ctx.storage.holds.rows.get(holdId));
  const again = await ask(ctx, { cart: "shopper-a", codes: ["save10"], hold: true });
  assert.equal(again.codes[0].ok, true, "the cart that already holds the last open use can still pay");
  assert.equal(again.answer.ref, ref);
  assert.deepEqual(again.answer.codes, ["Save10"]);
  assert.deepEqual(ctx.storage.holds.rows.get(holdId), held, "the same codes keep the stored hold, its ref and its end time");

  const other = await ask(ctx, { cart: "shopper-b", codes: ["SAVE10"], hold: true });
  assert.equal(other.codes[0].reason, "used_up");
  assert.equal(other.answer, null);
  assert.equal(ctx.storage.holds.rows.size, 1, "a refused cart does not take another hold");

  assert.deepEqual(await release(ctx, "shopper-a"), { released: 1 });
  assert.equal(ctx.storage.holds.rows.size, 0);
  assert.equal(ctx.storage.uses.rows.has(`${order}:${id}`), true, "release returns a hold and leaves the paid use");

  const next = await ask(ctx, { cart: "shopper-b", codes: ["save10"], hold: true });
  assert.equal(next.codes[0].ok, true);
  assert.notEqual(next.answer.ref, ref);
  const first = await deliver(ctx, [paid(order, { from: "dinkus-coupons", ref, codes: ["Save10"] })]);
  assert.deepEqual(first, { courier: 1, saved: 0, moved: true, quarantined: 1 });
  const settled = await deliver(ctx, [paid("order-new", { from: "dinkus-coupons", ref: next.answer.ref, codes: ["SAVE10"] })], { after: "k1", next: "k2" });
  assert.deepEqual(settled, { courier: 1, saved: 1, moved: true });
  assert.equal(ctx.storage.holds.rows.size, 0, "settling drops the hold the ref names");
  assert.equal(ctx.storage.uses.rows.has(`order-new:${id}`), true);
  const view = await routes["tools/get"].handler(owner({ id }), ctx);
  assert.equal(view.coupon.used, 2);
  assert.equal(view.coupon.held, 0);
  assert.equal((await ask(ctx, { cart: "shopper-c", codes: ["save10"] })).codes[0].reason, "used_up");
  const repeated = await deliver(ctx, [paid("order-new", { from: "dinkus-coupons", ref: next.answer.ref, codes: ["Save10"] })], { after: "k2", next: "k3" });
  assert.equal(repeated.saved, 0);
  assert.equal((await routes["tools/get"].handler(owner({ id }), ctx)).coupon.used, 2);
});

test("a one-use-per-shopper row stored before the ASCII rule still matches the same email hash", async () => {
  const ctx = store();
  const id = "c_66666666666666666666";
  await ctx.storage.coupons.put(id, legacyCoupon("Welcome", { oncePerShopper: true }));
  const sam = await emailKey("sam@example.test");
  const lee = await emailKey("lee@example.test");
  await ctx.storage.uses.put(`order-sam:${id}`, { coupon: id, order: "order-sam", email: sam, test: false, at: ago });
  const cart = await cartKey("lee-cart");
  const ref = `h1.${cart}.1.6666666666666666`;
  const holdId = `${ref}:${id}`;
  await seedEnvelopeHold(ctx, { cartHash: cart, generation: 1, ref, couponId: id, code: "Welcome", oncePerShopper: true, email: lee, until: soon() });
  const before = structuredClone(ctx.storage.holds.rows.get(holdId).data);

  const samAgain = await ask(ctx, { cart: "sam-cart", codes: ["welcome"], email: "SAM@Example.test" });
  assert.equal(samAgain.codes[0].reason, "used_by_you");
  assert.equal(samAgain.answer, null);
  assert.equal(ctx.storage.holds.rows.size, 1);

  const leeAgain = await ask(ctx, { cart: "lee-cart", codes: ["Welcome"], email: "lee@example.test", hold: true });
  assert.equal(leeAgain.codes[0].ok, true);
  assert.equal(leeAgain.answer.ref, ref);
  assert.deepEqual(leeAgain.answer.codes, ["Welcome"]);
  assert.deepEqual(ctx.storage.holds.rows.get(holdId).data, before);

  const pat = await ask(ctx, { cart: "pat-cart", codes: ["welcome"], email: "pat@example.test" });
  assert.equal(pat.codes[0].ok, true);
  assert.equal(pat.codes[0].off, "1400");
  assert.equal(ctx.storage.holds.rows.size, 1, "a preview does not take the other shopper's hold");

  assert.deepEqual(await release(ctx, "lee-cart"), { released: 1 });
  assert.equal(ctx.storage.uses.rows.get(`order-sam:${id}`).data.email, sam);
  assert.equal((await ask(ctx, { cart: "sam-cart", codes: ["welcome"], email: "sam@example.test", hold: true })).codes[0].reason, "used_by_you");
  const leeNext = await ask(ctx, { cart: "lee-cart", codes: ["welcome"], email: "Lee@Example.test", hold: true });
  assert.equal(leeNext.codes[0].ok, true);
  assert.notEqual(leeNext.answer.ref, ref);
  assert.doesNotMatch(JSON.stringify([...ctx.storage.uses.rows.values(), ...ctx.storage.holds.rows.values()]), /example\.test/i);
});

test("an NFC coupon stored before the ASCII rule still loads, and its hold and use stay attached after upgrade", async () => {
  const ctx = store();
  const id = "c_77777777777777777777";
  const saveId = "c_88888888888888888888";
  assert.equal(NFC.normalize("NFC"), NFC);
  assert.notEqual(NFC.normalize("NFD"), NFC);
  assert.equal("caf\u00e925".toUpperCase(), NFC);
  await ctx.storage.coupons.put(id, legacyCoupon(NFC, { limit: 1 }));
  await ctx.storage.coupons.put(saveId, legacyCoupon("SAVE10"));
  const cart = await cartKey("cafe-cart");
  const shared = await cartKey("shared-cart");
  const ref = `h1.${cart}.1.7777777777777777`;
  const holdId = `${ref}:${id}`;
  const saveRef = `h1.${shared}.1.8888888888888888`;
  const saveHold = `${saveRef}:${saveId}`;
  await seedEnvelopeHold(ctx, { cartHash: cart, generation: 1, ref, couponId: id, code: NFC, limit: 1, until: soon() });
  await seedEnvelopeHold(ctx, { cartHash: shared, generation: 1, ref: saveRef, couponId: saveId, code: "SAVE10", until: soon() });
  const couponBefore = structuredClone(ctx.storage.coupons.rows.get(id).data);
  const holdBefore = structuredClone(ctx.storage.holds.rows.get(holdId));
  const saveBefore = structuredClone(ctx.storage.holds.rows.get(saveHold));

  const typed = await ask(ctx, { cart: "cafe-cart", codes: ["caf\u00e925"], hold: true });
  assert.equal(typed.codes[0].reason, "unsupported");
  assert.equal(typed.answer, null, "checkout does not hand a non-ASCII code to pay");
  assert.deepEqual(ctx.storage.coupons.rows.get(id).data, couponBefore);
  assert.deepEqual(ctx.storage.holds.rows.get(holdId), holdBefore, "refusing the code does not drop or rewrite its hold");
  const found = await routes["tools/get"].handler(owner({ code: NFC }), ctx);
  assert.equal(found.coupon.id, id);
  assert.equal(found.coupon.used, 0);
  assert.equal(found.coupon.held, 1);
  const opened = await admin(owner({ type: "block_action", action_id: "open", value: id }), ctx);
  assert.match(text(opened), /can't be used at checkout/);
  assert.match(text(opened), new RegExp(NFC));
  const edit = await admin(owner({ type: "block_action", action_id: "edit", value: id }), ctx);
  assert.match(text(edit), new RegExp(NFC));

  const mixed = await ask(ctx, { cart: "shared-cart", codes: ["SAVE10", "caf\u00e925"], hold: true });
  assert.equal(mixed.answer, null);
  assert.equal(mixed.codes.find(code => code.code === "SAVE10").ok, true);
  assert.equal(mixed.codes.find(code => code.code === "caf\u00e925").reason, "unsupported");
  assert.deepEqual(ctx.storage.holds.rows.get(saveHold), saveBefore, "a refused legacy code leaves the cart's ASCII hold in place");
  assert.equal(ctx.storage.holds.rows.size, 2);

  const settled = await deliver(ctx, [paid("order-cafe", { from: "dinkus-coupons", ref, codes: [NFC] })]);
  assert.deepEqual(settled, { courier: 1, saved: 1, moved: true });
  assert.equal(ctx.storage.holds.rows.has(holdId), false, "the paid order clears the hold named by the stored ref");
  assert.equal(ctx.storage.uses.rows.get(`order-cafe:${id}`).data.coupon, id);
  assert.deepEqual(ctx.storage.holds.rows.get(saveHold), saveBefore);
  const again = await deliver(ctx, [paid("order-cafe", { from: "dinkus-coupons", ref, codes: [NFC] })], { after: "k1", next: "k2" });
  assert.equal(again.saved, 0);
  assert.equal((await ask(ctx, { cart: "cafe-cart", codes: [NFC] })).codes[0].reason, "unsupported");

  const fixed = await admin(owner({ type: "form_submit", action_id: `save:1:${id}`, values: { code: "CAFE25" } }), ctx);
  assert.equal(fixed.toast.type, "success");
  assert.equal(ctx.storage.coupons.rows.get(id).data.code, "CAFE25");
  assert.equal(ctx.storage.coupons.rows.get(id).data.key, "CAFE25");
  assert.equal(ctx.storage.coupons.rows.get(id).data.version, 2);
  assert.equal(ctx.storage.uses.rows.get(`order-cafe:${id}`).data.coupon, id, "the rename keeps the coupon id, so the paid use still belongs to it");
  const blocked = await ask(ctx, { cart: "someone", codes: ["cafe25"], hold: true });
  assert.equal(blocked.codes[0].reason, "used_up");
  assert.equal(blocked.answer, null);
  assert.equal(ctx.storage.holds.rows.has(saveHold), true, "renaming the legacy code does not touch the other hold");
  await assert.rejects(routes["tools/get"].handler(owner({ code: NFC }), ctx), /NOT_FOUND/);
});

test("an NFD coupon stored before the ASCII rule still matches that exact key, releases, and settles", async () => {
  const ctx = store();
  const id = "c_99999999999999999999";
  assert.equal(NFD.normalize("NFD"), NFD);
  assert.notEqual(NFD.normalize("NFC"), NFD);
  assert.equal("cafe\u030125".toUpperCase(), NFD);
  await ctx.storage.coupons.put(id, legacyCoupon(NFD, { limit: 1 }));
  assert.equal(ctx.storage.coupons.rows.get(id).data.key, NFD);
  const cart = await cartKey("nfd-cart");
  const ref = `h1.${cart}.1.9999999999999999`;
  const holdId = `${ref}:${id}`;
  await seedEnvelopeHold(ctx, { cartHash: cart, generation: 1, ref, couponId: id, code: NFD, limit: 1, until: soon() });
  const holdBefore = structuredClone(ctx.storage.holds.rows.get(holdId).data);

  const typed = await ask(ctx, { cart: "nfd-cart", codes: ["cafe\u030125"], hold: true });
  assert.equal(typed.codes[0].reason, "unsupported");
  assert.equal(typed.answer, null);
  assert.deepEqual(ctx.storage.holds.rows.get(holdId).data, holdBefore);
  assert.equal((await routes["tools/get"].handler(owner({ code: "cafe\u030125" }), ctx)).coupon.id, id);

  // No ref: the paid order is counted by the stored code key (and flagged as refless_over_limit anomaly while held).
  const settled = await deliver(ctx, [paid("order-nfd", { from: "dinkus-coupons", codes: [NFD] })]);
  assert.equal(settled.saved, 1);
  assert.equal(ctx.storage.uses.rows.get(`order-nfd:${id}`).data.coupon, id);
  assert.deepEqual(ctx.storage.holds.rows.get(holdId).data, holdBefore);
  assert.deepEqual(await release(ctx, "nfd-cart"), { released: 1 });
  assert.equal(ctx.storage.holds.rows.size, 0);
  assert.equal(ctx.storage.uses.rows.has(`order-nfd:${id}`), true);
  const repeated = await deliver(ctx, [paid("order-nfd", { from: "dinkus-coupons", codes: [NFD] })], { after: "k1", next: "k2" });
  assert.equal(repeated.saved, 0);

  const view = await routes["tools/get"].handler(owner({ code: NFD }), ctx);
  assert.equal(view.coupon.used, 1);
  assert.equal(view.coupon.held, 0);
  const fixed = await approvedSave(ctx, { id, version: 1, code: "CAFE25" });
  assert.equal(fixed.saved, true, JSON.stringify(fixed.problems));
  assert.equal(fixed.coupon.id, id);
  assert.equal(fixed.coupon.used, 1);
  assert.equal(fixed.coupon.code, "CAFE25");
  const blocked = await ask(ctx, { cart: "other", codes: ["CAFE25"], hold: true });
  assert.equal(blocked.codes[0].reason, "used_up");
  assert.equal(ctx.storage.holds.rows.size, 0);
  assert.equal(ctx.storage.coupons.rows.get(id).data.key, "CAFE25");
});

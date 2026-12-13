import test from "node:test";
import assert from "node:assert/strict";
import plugin from "../dist/plugin.mjs";
import { lines, owner, storeCode, store } from "./store.mjs";

const routes = plugin.routes;
const admin = plugin.routes.admin.handler;
const text = response => JSON.stringify(response);
const ask = (ctx, input) => routes["checkout/answer"].handler(storeCode({ cart: "cart-1", lines: lines(), ...input }), ctx);

test("saving a new coupon with accented/non-ASCII characters is rejected", async () => {
  const ctx = store();
  for (const code of ["CAFÉ25", "café25", "ÑANDU10", "naïve-10", "SEÑOR5", "ünïcode10"]) {
    const done = await routes["tools/save"].handler(owner({ code, discount: "percent", percent: "10" }), ctx);
    assert.equal(done.saved, false, `expected ${code} to be rejected`);
    assert.ok(
      done.problems.some(problem => /ASCII|English letters/.test(problem)),
      `expected ASCII hint for ${code}: ${JSON.stringify(done.problems)}`,
    );
    assert.ok(done.problems.some(problem => /numbers/.test(problem) && /dashes/.test(problem)), JSON.stringify(done.problems));
  }
  // Nothing was saved.
  assert.equal(ctx.storage.coupons.rows.size, 0);
});

test("the admin form refuses accented codes and keeps the typed value with an ASCII hint", async () => {
  const ctx = store();
  const draft = await admin(owner({ type: "block_action", action_id: "new" }), ctx);
  const action_id = draft.blocks.find(block => block.type === "form").submit.action_id;
  const refused = await admin(owner({ type: "form_submit", action_id, values: { code: "CAFÉ25", discount: "percent", percent: "10", on: true } }), ctx);
  assert.match(text(refused), /ASCII/);
  assert.match(text(refused), /English letters/);
  assert.equal(ctx.storage.coupons.rows.size, 0);
});

test("other invalid characters stay refused: spaces and punctuation", async () => {
  const ctx = store();
  for (const code of ["CAFE 25", "CAFE.25", "CAFE+25", "CAFE/25", "CAFE:25", "CAFÉ*"]) {
    const done = await routes["tools/save"].handler(owner({ code, discount: "percent", percent: "10" }), ctx);
    assert.equal(done.saved, false, code);
  }
});

test("ASCII codes save, apply and checkout normally, case-insensitively", async () => {
  const ctx = store();
  for (const code of ["CAFE25", "SPRING-25", "SAVE_10", "A1-b_2", "Z".repeat(64)]) {
    const done = await routes["tools/save"].handler(owner({ code, discount: "percent", percent: "10" }), ctx);
    assert.equal(done.saved, true, `${code}: ${JSON.stringify(done.problems)}`);
  }
  const preview = await ask(ctx, { codes: ["cafe25"] });
  assert.deepEqual(preview.codes, [{ code: "CAFE25", ok: true, off: "1400", freeShipping: false }]);
  assert.deepEqual(preview.answer.codes, ["CAFE25"]);
  assert.ok(/^[A-Za-z0-9_-]+$/.test(preview.answer.codes[0]), "answer code must be printable ASCII for Commerce");
  const held = await ask(ctx, { codes: ["CaFe25"], hold: true });
  assert.equal(held.codes[0].ok, true);
  assert.ok(held.answer.ref);
  assert.deepEqual(held.answer.codes, ["CAFE25"]);
});

test("a legacy stored non-ASCII coupon is rejected cleanly on preview and hold, not previewed", async () => {
  const ctx = store();
  // Saved under the old Unicode validator: insert directly, bypassing termsFrom.
  await ctx.storage.coupons.put("c_legacy", {
    code: "CAFÉ25",
    key: "CAFÉ25",
    on: true,
    version: 1,
    amount: { type: "percent", basisPoints: 1000 },
    freeShipping: false,
    appliesTo: "all",
    ids: [],
    excludeSale: false,
    minimum: { type: "none" },
    starts: new Date(Date.now() - 1000).toISOString(),
    oncePerShopper: false,
    combines: { product: false, order: false, shipping: false },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  for (const hold of [false, true]) {
    const result = await ask(ctx, { codes: ["CAFÉ25"], ...(hold ? { hold: true } : {}) });
    assert.equal(result.codes[0].ok, false);
    assert.equal(result.codes[0].reason, "unsupported");
    assert.match(result.codes[0].message, /English letters/);
    // No discount previewed, and checkout would never hand a non-ASCII code to Commerce.
    assert.equal(result.answer, null);
    assert.equal(ctx.storage.holds.rows.size, 0, "no hold should be taken for an unsupported code");
  }
  // Lowercase typing of the legacy code is the same code and stays rejected.
  const lower = await ask(ctx, { codes: ["café25"] });
  assert.equal(lower.codes[0].reason, "unsupported");
  assert.equal(lower.answer, null);
  // A supported code alongside the legacy one still works alone, and the legacy one blocks hold.
  await routes["tools/save"].handler(owner({ code: "CAFE25", discount: "percent", percent: "10" }), ctx);
  const mixedPreview = await ask(ctx, { codes: ["CAFE25", "CAFÉ25"] });
  assert.deepEqual(mixedPreview.codes.map(code => code.ok), [true, false]);
  assert.deepEqual(mixedPreview.answer.codes, ["CAFE25"]);
  const mixedHold = await ask(ctx, { codes: ["CAFE25", "CAFÉ25"], hold: true });
  assert.equal(mixedHold.answer, null, "hold must fail when any code is unsupported");
  assert.equal(ctx.storage.holds.rows.size, 0);
});

test("unsupported codes do not count as wrong guesses", async () => {
  const ctx = store();
  await ctx.storage.coupons.put("c_legacy", {
    code: "CAFÉ25", key: "CAFÉ25", on: true, version: 1,
    amount: { type: "percent", basisPoints: 1000 }, freeShipping: false,
    appliesTo: "all", ids: [], excludeSale: false, minimum: { type: "none" },
    starts: new Date(Date.now() - 1000).toISOString(), oncePerShopper: false,
    combines: { product: false, order: false, shipping: false },
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  });
  await routes["tools/save"].handler(owner({ code: "REAL", discount: "percent", percent: "10" }), ctx);
  for (let n = 0; n < 10; n++) {
    assert.equal((await ask(ctx, { codes: ["CAFÉ25"], connection: "203.0.113.7" })).codes[0].reason, "unsupported");
  }
  assert.equal(ctx.storage.guesses.rows.size, 0);
  assert.equal((await ask(ctx, { codes: ["REAL"], connection: "203.0.113.7" })).codes[0].ok, true);
});

test("merchants can see and fix a legacy code: it lists, opens with a warning, and must become ASCII to save", async () => {
  const ctx = store();
  await ctx.storage.coupons.put("c_legacy", {
    code: "CAFÉ25", key: "CAFÉ25", on: true, version: 1,
    amount: { type: "percent", basisPoints: 1000 }, freeShipping: false,
    appliesTo: "all", ids: [], excludeSale: false, minimum: { type: "none" },
    starts: new Date(Date.now() - 1000).toISOString(), oncePerShopper: false,
    combines: { product: false, order: false, shipping: false },
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  });
  const page = await admin(owner({ type: "page_load" }), ctx);
  assert.match(text(page), /CAFÉ25/, "legacy coupon stays visible in the list");
  const opened = await admin(owner({ type: "block_action", action_id: "open", value: "c_legacy" }), ctx);
  assert.match(text(opened), /can't be used at checkout/);
  assert.match(text(opened), /ASCII/);
  // An edit that keeps the accented code is refused until the merchant picks ASCII.
  const draft = await admin(owner({ type: "block_action", action_id: "edit", value: "c_legacy" }), ctx);
  const action_id = draft.blocks.find(block => block.type === "form").submit.action_id;
  const kept = await admin(owner({ type: "form_submit", action_id, values: { code: "CAFÉ25", discount: "percent", percent: "15" } }), ctx);
  assert.match(text(kept), /ASCII/);
  assert.equal(ctx.storage.coupons.rows.get("c_legacy").data.amount.basisPoints, 1000, "refused edit did not change percent");
  const fixed = await admin(owner({ type: "form_submit", action_id, values: { code: "CAFE25", discount: "percent", percent: "15" } }), ctx);
  assert.equal(fixed.toast.type, "success");
  assert.equal(ctx.storage.coupons.rows.get("c_legacy").data.code, "CAFE25");
  const afterFix = await ask(ctx, { codes: ["CAFE25"] });
  assert.equal(afterFix.codes[0].ok, true);
});

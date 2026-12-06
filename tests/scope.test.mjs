import test from "node:test";
import assert from "node:assert/strict";
import { validateBlockResponse } from "@emdash-cms/blocks/server";
import plugin from "../dist/plugin.mjs";
import { owner, store, storeCode } from "./store.mjs";

const admin = plugin.routes.admin.handler;
const act = (ctx, action_id, value) => admin(owner({ type: "block_action", action_id, value }), ctx);
const submit = (ctx, action_id, values) => admin(owner({ type: "form_submit", action_id, values }), ctx);
const formOf = response => response.blocks.find(block => block.type === "form");
const inputOf = (form, id) => form.fields.find(field => field.action_id === id).initial_value;
const apply = (ctx, cart, category) => plugin.routes["checkout/answer"].handler(storeCode({
  cart, codes: ["TRAIL"], lines: [{ item: "camp-cup", price: "2000", quantity: 1, categories: [category] }],
}), ctx);

const categories = Array.from({ length: 100 }, (_, index) => `seasonal-camping-equipment-replacement-parts-${index + 1}`);

test("the coupon form keeps every chosen category when editing a coupon saved by the tool", async () => {
  const ctx = store();
  const scope = categories.join(", ");
  assert.ok(scope.length > 4000);
  const { saved, coupon } = await plugin.routes["tools/save"].handler(owner({
    code: "TRAIL", discount: "percent", percent: "15", appliesTo: "categories", ids: categories,
  }), ctx);
  assert.equal(saved, true);
  assert.equal((await apply(ctx, "initial-cart", categories.at(-1))).codes[0].off, "300");

  const editing = formOf(await act(ctx, "edit", coupon.id));
  assert.equal(inputOf(editing, "ids"), scope);
  const values = Object.fromEntries(editing.fields.map(field => [field.action_id, field.initial_value]));
  const result = await submit(ctx, editing.submit.action_id, { ...values, percent: "20" });
  assert.equal(result.toast.type, "success");
  const reopened = formOf(await act(ctx, "edit", coupon.id));
  assert.equal(reopened.submit.action_id.split("|")[0], `save:2:${coupon.id}`);
  assert.equal(inputOf(reopened, "ids"), scope);
  assert.equal((await apply(ctx, "first-cart", categories[0])).codes[0].off, "400");
  assert.equal((await apply(ctx, "last-cart", categories.at(-1))).codes[0].off, "400");
  assert.equal((await apply(ctx, "other-cart", "unrelated-category")).codes[0].reason, "no_items");
});

test("the form accepts the maximum scope and refuses longer input instead of saving a prefix", async () => {
  const ctx = store();
  const ids = Array.from({ length: 100 }, (_, index) => `product-id-${index}`.padEnd(200, "x"));
  const values = { code: "FULLSCOPE", discount: "percent", percent: "20", appliesTo: "products", ids: ids.join(", ") };
  const create = formOf(await act(ctx, "new")).submit.action_id;
  const refused = await submit(ctx, create, { ...values, ids: `${values.ids}more` });
  assert.equal(validateBlockResponse(refused).valid, true);
  assert.match(refused.blocks.find(block => block.type === "banner").description, /100.*200/);
  assert.equal(ctx.storage.coupons.rows.size, 0);
  const retry = await submit(ctx, formOf(refused).submit.action_id, values);
  assert.equal(retry.toast.type, "success");
  assert.equal(validateBlockResponse(retry).valid, true);
  const [{ data }] = ctx.storage.coupons.rows.values();
  assert.deepEqual(data.ids, ids);
});

test("the form still refuses a short list with too many distinct IDs or an overlong ID", async () => {
  const ctx = store();
  const values = { code: "FULLSCOPE", discount: "percent", percent: "20", appliesTo: "products" };
  const create = formOf(await act(ctx, "new")).submit.action_id;
  for (const [ids, problem] of [
    [Array.from({ length: 101 }, (_, i) => `item-${i}`).join(", "), /at most 100 products/],
    [`product-${"x".repeat(201)}`, /product id is too long/],
  ]) {
    const refused = await submit(ctx, create, { ...values, ids });
    assert.match(refused.blocks.find(block => block.type === "banner").description, problem);
    assert.equal(inputOf(formOf(refused), "ids"), ids);
  }
  assert.equal(ctx.storage.coupons.rows.size, 0);
});

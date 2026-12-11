import test from "node:test";
import assert from "node:assert/strict";
import plugin from "../dist/plugin.mjs";
import { owner, storeCode, store } from "./store.mjs";

const admin = plugin.routes.admin.handler;

for (const [name, now, title, reason] of [
  ["scheduled", "2030-02-28T12:00:00Z", "This coupon hasn't started yet", "not_started"],
  ["ended", "2030-04-01T12:00:00Z", "This coupon has ended", "expired"],
]) {
  test(`turning on a coupon confirms the change while keeping its ${name} state`, async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: new Date("2030-02-01T12:00:00Z") });
    const ctx = store();
    const draft = await admin(owner({ type: "block_action", action_id: "new" }), ctx);
    await admin(owner({ type: "form_submit", action_id: draft.blocks.find(block => block.type === "form").submit.action_id, values: {
      code: "SPRING10", discount: "percent", percent: "10", startsOn: "2030-03-01", endsOn: "2030-03-31", on: false,
    } }), ctx);
    t.mock.timers.setTime(Date.parse(now));
    const list = await admin(owner({ type: "page_load" }), ctx);
    const [row] = list.blocks.find(block => block.type === "table").rows;
    const enabled = await admin(owner({ type: "block_action", action_id: "turn_on", value: row.open.value }), ctx);
    assert.equal(enabled.blocks.find(block => block.type === "banner").title, title);
    const checkout = await plugin.routes["checkout/answer"].handler(storeCode({
      cart: "sample-cart", codes: ["SPRING10"], lines: [{ item: "sample-item", price: "1400", quantity: 1 }],
    }), ctx);
    assert.equal(checkout.codes[0].reason, reason);
    assert.equal(checkout.answer, null);
    assert.deepEqual(enabled.toast, { message: "Turned on.", type: "success" });
  });
}

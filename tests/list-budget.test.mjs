import test from "node:test";
import assert from "node:assert/strict";
import { validateBlockResponse } from "@emdash-cms/blocks/server";
import plugin from "../dist/plugin.mjs";
import { approvedSave } from "./approval.mjs";
import { couponListFixture, queryMeter } from "./list-budget-fixture.mjs";
import { owner } from "./store.mjs";

const table = page => {
  assert.equal(validateBlockResponse(page).valid, true);
  return page.blocks.find(block => block.type === "table");
};

test("Admin can page through a full coupon list and save_zone within 24 calls under a 30-call meter", async () => {
  const { ctx, codes, oldest, newest } = await couponListFixture(plugin);
  const { ctx: metered, calls } = queryMeter(ctx, 30);
  const admin = input => plugin.routes.admin.handler(owner(input), metered);
  const first = table(await admin({ type: "page_load" }));
  assert.equal(first.rows.length, 20);
  assert.ok(first.next_cursor);
  assert.ok(calls.length <= 24, `page_load spent ${calls.length} calls`);
  assert.equal(calls.length, 23);
  assert.equal(calls.includes("holds.count"), false);

  calls.length = 0;
  const next = table(await admin({ type: "block_action", action_id: first.page_action_id, value: { cursor: first.next_cursor } }));
  assert.equal(next.rows.length, 6);
  assert.equal(next.next_cursor, undefined);
  assert.ok(calls.length <= 24, `more spent ${calls.length} calls`);
  assert.equal(calls.length, 9);
  assert.deepEqual([...first.rows, ...next.rows].map(row => row.code), codes);
  assert.deepEqual([first.rows[0].open.value, first.rows[0].used], [newest, "1 of 8"]);
  assert.deepEqual([next.rows.at(-1).open.value, next.rows.at(-1).used], [oldest, "0 of 8"]);

  calls.length = 0;
  const savedZone = await admin({ type: "form_submit", action_id: "save_zone", values: { timeZone: "America/Chicago" } });
  assert.equal(savedZone.toast?.type, "success");
  assert.equal(table(savedZone).rows.length, 20);
  assert.ok(calls.length <= 24, `save_zone spent ${calls.length} calls`);
  assert.equal(calls.length, 24);
  assert.equal(calls.filter(call => call === "kv.get").length, 2);

  calls.length = 0;
  const detail = await admin({ type: "block_action", action_id: next.rows.at(-1).open.action_id, value: oldest });
  assert.deepEqual(detail.blocks.find(block => block.type === "stats")?.items.map(item => item.value), [0, 1, 7]);
  assert.ok(calls.length <= 24, `open spent ${calls.length} calls`);
});

test("Admin more page of 20 coupons on a 45-coupon store completes within 24 calls", async () => {
  const { ctx } = await couponListFixture(plugin);
  for (let index = 27; index <= 45; index++) {
    const code = `TRAIL${String(index).padStart(2, "0")}`;
    const result = await approvedSave(ctx, { code, discount: "percent", percent: "10", limit: "8" });
    assert.equal(result.saved, true);
    const row = await ctx.storage.coupons.get(result.coupon.id);
    await ctx.storage.coupons.put(result.coupon.id, { ...row, createdAt: new Date(Date.UTC(2026, 0, index)).toISOString() });
  }
  const { ctx: metered, calls } = queryMeter(ctx, 30);
  const admin = input => plugin.routes.admin.handler(owner(input), metered);
  const first = table(await admin({ type: "page_load" }));
  assert.equal(first.rows.length, 20);
  assert.ok(calls.length <= 24, `page_load spent ${calls.length} calls`);
  calls.length = 0;
  const second = table(await admin({ type: "block_action", action_id: first.page_action_id, value: { cursor: first.next_cursor } }));
  assert.equal(second.rows.length, 20);
  assert.ok(second.next_cursor);
  assert.ok(calls.length <= 24, `full-page more spent ${calls.length} calls`);
  assert.equal(calls.length, 23);
  assert.equal(calls.filter(call => call === "kv.get").length, 2);
});

test("the agent can follow coupon cursors without exhausting the budget or losing counts", async () => {
  const { ctx, codes, oldest, newest } = await couponListFixture(plugin);
  const { ctx: metered, calls } = queryMeter(ctx, 30);
  const list = input => plugin.routes["tools/list"].handler(owner(input), metered);
  const rows = [];
  let cursor;
  for (const [count, budget] of [[12, 26], [12, 26], [2, 6]]) {
    calls.length = 0;
    const page = await list(cursor ? { cursor } : {});
    assert.equal(page.coupons.length, count);
    assert.equal(calls.filter(call => call === "kv.get").length, 1);
    assert.equal(calls.length, budget);
    rows.push(...page.coupons);
    if (rows.length < codes.length) assert.ok(page.cursor && page.cursor !== cursor);
    else assert.equal(page.cursor, undefined);
    cursor = page.cursor;
  }
  assert.deepEqual(rows.map(row => row.code), codes);
  assert.ok(rows.every(row => row.timeZone === "America/Los_Angeles"));
  const summary = ({ id, used, held }) => [id, used, held];
  assert.deepEqual(summary(rows[0]), [newest, 1, 1]);
  assert.deepEqual(summary(rows.at(-1)), [oldest, 0, 1]);
  const fetched = await plugin.routes["tools/get"].handler(owner({ id: oldest }), ctx);
  assert.deepEqual(fetched.coupon, rows.at(-1));
});

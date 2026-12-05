import test from "node:test";
import assert from "node:assert/strict";
import { validateBlockResponse } from "@emdash-cms/blocks/server";
import plugin from "../dist/plugin.mjs";
import { couponListFixture, queryMeter } from "./list-budget-fixture.mjs";
import { owner } from "./store.mjs";

const table = page => {
  assert.equal(validateBlockResponse(page).valid, true);
  return page.blocks.find(block => block.type === "table");
};

test("Admin can page through a full coupon list without loading each hold count", async () => {
  const { ctx, codes, oldest, newest } = await couponListFixture(plugin);
  const { ctx: metered, calls } = queryMeter(ctx, 50);
  const admin = input => plugin.routes.admin.handler(owner(input), metered);
  const first = table(await admin({ type: "page_load" }));
  assert.equal(first.rows.length, 25);
  assert.ok(first.next_cursor);
  assert.ok(calls.length <= 45);
  assert.equal(calls.includes("holds.count"), false);
  calls.length = 0;
  const next = table(await admin({ type: "block_action", action_id: first.page_action_id, value: { cursor: first.next_cursor } }));
  assert.equal(next.next_cursor, undefined);
  assert.deepEqual([...first.rows, ...next.rows].map(row => row.code), codes);
  assert.deepEqual([first.rows[0].open.value, first.rows[0].used], [newest, "1 of 8"]);
  assert.deepEqual([next.rows[0].open.value, next.rows[0].used], [oldest, "0 of 8"]);
  calls.length = 0;
  const detail = await admin({ type: "block_action", action_id: next.rows[0].open.action_id, value: oldest });
  assert.deepEqual(detail.blocks.find(block => block.type === "stats")?.items.map(item => item.value), [0, 1, 7]);
});

test("the agent can follow coupon cursors without exhausting the budget or losing counts", async () => {
  const { ctx, codes, oldest, newest } = await couponListFixture(plugin);
  const { ctx: metered, calls } = queryMeter(ctx, 50);
  const list = input => plugin.routes["tools/list"].handler(owner(input), metered);
  const first = await list({});
  assert.equal(first.coupons.length, 20);
  assert.equal(calls.filter(call => call === "kv.get").length, 1);
  assert.ok(calls.length <= 45);
  assert.ok(first.cursor);
  calls.length = 0;
  const next = await list({ cursor: first.cursor });
  assert.equal(next.cursor, undefined);
  assert.ok(calls.length <= 45);
  const rows = [...first.coupons, ...next.coupons];
  assert.deepEqual(rows.map(row => row.code), codes);
  assert.ok(rows.every(row => row.timeZone === "America/Los_Angeles"));
  const summary = ({ id, used, held }) => [id, used, held];
  assert.deepEqual(summary(rows[0]), [newest, 1, 1]);
  assert.deepEqual(summary(rows.at(-1)), [oldest, 0, 1]);
  const fetched = await plugin.routes["tools/get"].handler(owner({ id: oldest }), ctx);
  assert.deepEqual(fetched.coupon, rows.at(-1));
});

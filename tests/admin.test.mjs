import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { validateBlockResponse } from "@emdash-cms/blocks/server";
import plugin from "../dist/plugin.mjs";
import { lines, owner, storeCode, store } from "./store.mjs";

const admin = plugin.routes.admin.handler;
const text = response => JSON.stringify(response);
const valid = response => { const checked = validateBlockResponse(response); assert.equal(checked.valid, true, JSON.stringify(checked.errors)); return response; };
const press = (ctx, action_id, value) => admin(owner({ type: "block_action", action_id, value }), ctx);
const submit = (ctx, action_id, values) => admin(owner({ type: "form_submit", action_id, values }), ctx);
const form = response => response.blocks.find(block => block.type === "form");

test("the Coupons page is for Administrators", async () => {
  assert.equal(plugin.routes.admin.public, false);
  assert.equal(plugin.routes.admin.permission, "plugins:manage");
  for (const route of [owner({ type: "page_load" }, 40), { ...owner({ type: "page_load" }), user: undefined }, owner({ type: "page_load" }, 50, "widget")]) {
    assert.match(text(await admin(route, store())), /Coupons is for Administrators/);
  }
});

test("an empty store lists no coupons, warns that the courier has not come by, and offers the time zone", async () => {
  const page = valid(await admin(owner({ type: "page_load" }), store()));
  assert.match(text(page), /No coupons yet/);
  assert.match(text(page), /Paid uses aren't being counted yet/);
  assert.equal(form(page).fields[0].initial_value, "America/New_York");
});

test("create a coupon from the form, see it listed, edit it and turn it off", async () => {
  const ctx = store();
  const blank = valid(await press(ctx, "new"));
  assert.equal(form(blank).submit.action_id, "create");
  const refused = valid(await submit(ctx, "create", { code: "spring sale", discount: "percent", percent: "150" }));
  assert.match(text(refused), /no spaces/);
  assert.match(text(refused), /from 0.01 to 100/);
  assert.equal(form(refused).fields.find(field => field.action_id === "code").initial_value, "spring sale", "a refused form keeps what was typed");

  const made = valid(await submit(ctx, "create", { code: "Spring25", discount: "percent", percent: "25", endsOn: "2099-03-31", limit: "100", on: true }));
  assert.equal(made.toast.message, "Coupon Spring25 created.");
  assert.match(text(made), /25% off the order/);
  assert.match(text(made), /Mar 31, 2099, 11:59 PM EDT/);
  const [id] = ctx.storage.coupons.rows.keys();

  const dupe = valid(await submit(ctx, "create", { code: "SPRING25", discount: "order", dollars: "5", on: true }));
  assert.match(text(dupe), /Another coupon already uses that code/);

  const list = valid(await admin(owner({ type: "page_load" }), ctx));
  const row = list.blocks.find(block => block.type === "table").rows[0];
  assert.deepEqual([row.code, row.status, row.used], ["Spring25", "🟢 On", "0 of 100"]);

  const editing = valid(await press(ctx, "edit", id));
  assert.equal(form(editing).submit.action_id, `save:1:${id}`);
  const saved = valid(await submit(ctx, "save:1:" + id, { code: "Spring25", discount: "order", dollars: "10", endsOn: "2099-03-31", limit: "100" }));
  assert.match(saved.toast.message, /Checkouts already started keep the terms/);
  const after = ctx.storage.coupons.rows.get(id).data;
  assert.equal(after.version, 2);
  assert.deepEqual(after.amount, { type: "order", cents: "1000" });
  assert.equal(after.ends, "2099-04-01T03:59:59.000Z", "an unchanged last day keeps its exact time");

  const stale = valid(await submit(ctx, "save:1:" + id, { code: "Spring25", discount: "order", dollars: "12" }));
  assert.match(text(stale), /Someone changed this coupon/);

  const off = valid(await press(ctx, "turn_off", id));
  assert.match(off.toast.message, /Turned off/);
  assert.equal(ctx.storage.coupons.rows.get(id).data.on, false);
  assert.equal(ctx.storage.coupons.rows.get(id).data.version, 3);
});

// Model the unique key index rejecting a write after both saves found the code free.
function loseCodeRace(ctx, winner) {
  const coupons = ctx.storage.coupons;
  const write = coupons.compareAndSet;
  coupons.compareAndSet = async () => {
    coupons.compareAndSet = write;
    assert.equal((await submit(ctx, "create", winner)).toast.type, "success");
    throw new Error("D1_ERROR: UNIQUE constraint failed: index 'coupon_key'");
  };
}

test("a conflicting rename returns the edit form with the entered terms and lets the owner correct just the code", async () => {
  const ctx = store();
  await submit(ctx, "create", { code: "OLD", discount: "order", dollars: "5" });
  const [id] = ctx.storage.coupons.rows.keys();
  loseCodeRace(ctx, { code: "Week", discount: "order", dollars: "10" });
  const failed = valid(await submit(ctx, `save:1:${id}`, { code: "WEEK", dollars: "7.50", limit: "8" }));
  assert.match(text(failed), /Another coupon already uses that code/);
  const { fields, submit: button } = form(failed);
  assert.equal(button.action_id, `save:1:${id}`);
  const draft = Object.fromEntries(fields.map(field => [field.action_id, field.initial_value]));
  assert.deepEqual([draft.code, draft.dollars, draft.limit], ["WEEK", "7.50", "8"]);
  assert.equal(ctx.storage.coupons.rows.get(id).data.code, "OLD");
  const retry = valid(await submit(ctx, button.action_id, { ...draft, code: "MONTH" }));
  assert.equal(retry.toast.type, "success");
  const { data } = ctx.storage.coupons.rows.get(id);
  assert.deepEqual([data.version, data.code, data.amount.cents, data.limit], [2, "MONTH", "750", 8]);
});

test("a competing create gives the agent the ordinary duplicate-code problem, not a storage error", async () => {
  const ctx = store();
  loseCodeRace(ctx, { code: "Spring", discount: "order", dollars: "5" });
  const create = () => plugin.routes["tools/save"].handler(owner({ code: "SPRING", discount: "order", dollars: "10" }), ctx);
  const lost = await create();
  assert.equal(lost.saved, false);
  assert.match(lost.problems[0], /Another coupon already uses that code/);
  assert.deepEqual(lost, await create());
  assert.equal(ctx.storage.coupons.rows.size, 1);
});

test("a failed write without a confirmed competing coupon still throws", async () => {
  const ctx = store();
  for (const message of ["UNIQUE constraint failed", "storage unavailable"]) {
    const error = new Error(message);
    ctx.storage.coupons.compareAndSet = async () => { throw error; };
    await assert.rejects(submit(ctx, "create", { code: "SPRING", discount: "order", dollars: "5" }), caught => caught === error);
  }
});

test("switching a new coupon to shipping only ignores the previous money-off scope", async () => {
  const ctx = store();
  const values = { code: "TRAILSHIP", appliesTo: "categories", ids: "", excludeSale: true, freeShipping: true };
  const missingScope = valid(await submit(ctx, "create", { ...values, discount: "percent", percent: "15" }));
  assert.match(text(missingScope), /List at least one category/);
  assert.equal(ctx.storage.coupons.rows.size, 0);

  const created = valid(await submit(ctx, "create", { ...values, discount: "none" }));
  assert.equal(created.toast.message, "Coupon TRAILSHIP created.");
  const [{ data: { appliesTo, ids, excludeSale } }] = ctx.storage.coupons.rows.values();
  assert.deepEqual({ appliesTo, ids, excludeSale }, { appliesTo: "all", ids: [], excludeSale: false });
  assert.doesNotMatch(text(created), /Sale items/);
});

test("the store's time zone decides when a coupon's days start and end", async () => {
  const ctx = store();
  const saved = valid(await submit(ctx, "save_zone", { timeZone: "America/Los_Angeles" }));
  assert.match(saved.toast.message, /Saved/);
  await submit(ctx, "create", { code: "WEST", discount: "percent", percent: "5", startsOn: "2099-06-01", on: true });
  const coupon = [...ctx.storage.coupons.rows.values()][0].data;
  assert.equal(coupon.starts, "2099-06-01T07:00:00.000Z");
  assert.match(text(await submit(ctx, "save_zone", { timeZone: "Mars/Olympus" })), /Pick a time zone from the list/);
});

test("the agent tools: create, read, edit with the version read, and turn off, with plain problems for bad input", async () => {
  const ctx = store();
  const tools = plugin.routes;
  await assert.rejects(tools["tools/list"].handler(owner({}, 40), ctx), /ADMINISTRATORS_ONLY/);
  const bad = await tools["tools/save"].handler(owner({ code: "X", discount: "each" }), ctx);
  assert.deepEqual(bad, { saved: false, problems: ["Enter the dollars off in US dollars, such as 5 or 12.50."] });
  const made = await tools["tools/save"].handler(owner({ code: "SHIPFREE", discount: "none", freeShipping: true, oncePerShopper: true }), ctx);
  assert.equal(made.saved, true);
  assert.equal(made.coupon.terms.Discount, "Free shipping");
  assert.equal((await tools["tools/get"].handler(owner({ code: "shipfree" }), ctx)).coupon.id, made.coupon.id);
  const edited = await tools["tools/save"].handler(owner({ id: made.coupon.id, version: 1, discount: "percent", percent: "10" }), ctx);
  assert.equal(edited.coupon.version, 2);
  assert.equal(edited.coupon.terms.Discount, "10% off the order and free shipping");
  assert.equal((await tools["tools/turn"].handler(owner({ id: made.coupon.id, on: false }), ctx)).coupon.on, false);
  assert.equal((await tools["tools/list"].handler(owner({}), ctx)).coupons.length, 1);

  const manifest = JSON.parse(await readFile(new URL("../dist/manifest.json", import.meta.url), "utf8"));
  const names = (manifest.mcp?.tools ?? []).map(tool => `${tool.name}:${tool.route}:${tool.permission}`).sort();
  assert.deepEqual(names, ["get_coupon:tools/get:plugins:manage", "list_coupons:tools/list:plugins:manage", "save_coupon:tools/save:plugins:manage", "turn_coupon:tools/turn:plugins:manage"]);
});

test("valid US dollar amounts still save as the same cents, on the form and through the agent tools", async () => {
  const ctx = store();
  const cases = [
    ["$0.25", "25"], ["0.25", "25"], ["12.50", "1250"], ["$12.50", "1250"], ["12", "1200"], ["$12", "1200"],
    ["1,200.50", "120050"], ["$1,200.50", "120050"], ["1,000,000.00", "100000000"], ["1200", "120000"], ["12.5", "1250"],
    ["$ 12.50", "1250"], ["1,200.5", "120050"], ["10,000,000", "1000000000"],
  ];
  for (const [index, [dollars, cents]] of cases.entries()) {
    const made = await plugin.routes["tools/save"].handler(owner({ code: `VALID${index}`, discount: "order", dollars }), ctx);
    assert.equal(made.saved, true, `${dollars}: ${JSON.stringify(made.problems)}`);
    assert.equal(ctx.storage.coupons.rows.get(made.coupon.id).data.amount.cents, cents, dollars);
  }
  const minimum = await plugin.routes["tools/save"].handler(owner({ code: "VALIDMIN", discount: "percent", percent: "10", minimum: "amount", minimumDollars: "$1,200.50" }), ctx);
  assert.equal(minimum.saved, true, JSON.stringify(minimum.problems));
  assert.deepEqual(ctx.storage.coupons.rows.get(minimum.coupon.id).data.minimum, { type: "amount", cents: "120050" });
  const made = valid(await submit(ctx, "create", { code: "FORMOK", discount: "order", dollars: "$0.25", on: true }));
  assert.equal(made.toast.message, "Coupon FORMOK created.");
  assert.match(text(made), /\$0\.25 off the order/);
});

test("malformed comma dollar amounts are refused on the form, keep what was typed, and save nothing", async () => {
  const ctx = store();
  for (const dollars of ["0,25", "1,50", "12.5,0", "1,23", "12,34,567", ",500", "1,,000", "1,000,", "$0,25", "1,0000", "1234,567"]) {
    const refused = valid(await submit(ctx, "create", { code: "NOPE", discount: "order", dollars, on: true }));
    assert.match(text(refused), /Enter the dollars off in US dollars, such as 5 or 12\.50\./, dollars);
    assert.equal(form(refused).fields.find(field => field.action_id === "dollars").initial_value, dollars, dollars);
    assert.equal(ctx.storage.coupons.rows.size, 0, dollars);
  }
  const refusedMinimum = valid(await submit(ctx, "create", { code: "NOPE", discount: "percent", percent: "10", minimum: "amount", minimumDollars: "1,50", on: true }));
  assert.match(text(refusedMinimum), /Enter the minimum order amount in US dollars, such as 12\.50 or 50\./);
  assert.equal(form(refusedMinimum).fields.find(field => field.action_id === "minimumDollars").initial_value, "1,50");
  assert.equal(ctx.storage.coupons.rows.size, 0);
});

test("the agent tools refuse malformed comma dollar and minimum amounts before saving", async () => {
  const ctx = store();
  const tools = plugin.routes;
  assert.deepEqual(
    await tools["tools/save"].handler(owner({ code: "AGENTBAD", discount: "order", dollars: "0,25" }), ctx),
    { saved: false, problems: ["Enter the dollars off in US dollars, such as 5 or 12.50."] },
  );
  assert.deepEqual(
    await tools["tools/save"].handler(owner({ code: "AGENTMIN", discount: "percent", percent: "10", minimum: "amount", minimumDollars: "1,50" }), ctx),
    { saved: false, problems: ["Enter the minimum order amount in US dollars, such as 12.50 or 50."] },
  );
  for (const dollars of ["12.5,0", "1,23", "12,34,567", ",500", "1,,000", "1,000,", "-5", "+5", "12.", ".50", "12.345", "10,000,000.01", "123456789", "0"]) {
    assert.equal((await tools["tools/save"].handler(owner({ code: "AGENTBAD", discount: "each", dollars }), ctx)).saved, false, dollars);
  }
  assert.equal(ctx.storage.coupons.rows.size, 0);
});

test("editing with a malformed dollar amount keeps the original terms and version; correcting it saves the same coupon", async () => {
  const ctx = store();
  valid(await submit(ctx, "create", { code: "KEEPME", discount: "order", dollars: "12.50", on: true }));
  const [id] = ctx.storage.coupons.rows.keys();
  const before = structuredClone(ctx.storage.coupons.rows.get(id).data);
  const refused = valid(await submit(ctx, "save:1:" + id, { code: "KEEPME", discount: "order", dollars: "12.5,0" }));
  assert.match(text(refused), /Enter the dollars off in US dollars, such as 5 or 12\.50\./);
  assert.equal(form(refused).fields.find(field => field.action_id === "dollars").initial_value, "12.5,0");
  assert.deepEqual(ctx.storage.coupons.rows.get(id).data, before);
  // The agent tool refuses the same edit without bumping the version either.
  assert.deepEqual(
    await plugin.routes["tools/save"].handler(owner({ id, version: 1, discount: "order", dollars: "12.5,0" }), ctx),
    { saved: false, problems: ["Enter the dollars off in US dollars, such as 5 or 12.50."] },
  );
  assert.deepEqual(ctx.storage.coupons.rows.get(id).data, before);
  const saved = valid(await submit(ctx, "save:1:" + id, { code: "KEEPME", discount: "order", dollars: "$0.50" }));
  assert.match(saved.toast.message, /Checkouts already started keep the terms/);
  const after = ctx.storage.coupons.rows.get(id).data;
  assert.deepEqual([after.version, after.amount], [2, { type: "order", cents: "50" }]);
  assert.deepEqual([...ctx.storage.coupons.rows.keys()], [id]);
});

test("coupons, uses and holds saved before the stricter dollar check still load, count and price unchanged", async () => {
  const ctx = store();
  // A coupon exactly as the previous code saved it: cents are already whole cents as a string.
  const saved = {
    code: "LEGACY", key: "LEGACY", on: true, version: 7,
    amount: { type: "order", cents: "120050" }, freeShipping: false, appliesTo: "all", ids: [], excludeSale: false,
    minimum: { type: "amount", cents: "5000" }, starts: "2020-01-01T05:00:00.000Z",
    oncePerShopper: false, combines: { product: false, order: false, shipping: false },
    createdAt: "2020-01-01T05:00:00.000Z", updatedAt: "2020-01-02T05:00:00.000Z",
  };
  await ctx.storage.coupons.put("c_legacy", saved);
  await ctx.storage.uses.put("order-1:c_legacy", { coupon: "c_legacy", order: "order-1", test: false, at: "2020-01-03T05:00:00.000Z" });
  await ctx.storage.holds.put("held", { coupon: "c_legacy", cart: "other", ref: "h_legacy.c_legacy", until: new Date(Date.now() + 60_000).toISOString() });
  const before = structuredClone(ctx.storage.coupons.rows.get("c_legacy").data);
  const view = (await plugin.routes["tools/get"].handler(owner({ id: "c_legacy" }), ctx)).coupon;
  assert.deepEqual([view.version, view.used, view.held, view.fields.dollars, view.fields.minimumDollars], [7, 1, 1, "1200.50", "50.00"]);
  assert.equal(view.terms.Discount, "$1,200.50 off the order");
  assert.equal(view.terms.Minimum, "$50.00 order");
  const asked = await plugin.routes["checkout/answer"].handler(storeCode({ cart: "cart-legacy", codes: ["legacy"], lines: lines() }), ctx);
  assert.equal(asked.codes[0].ok, true);
  // $1,200.50 off a $140 order is capped at the order total, as before.
  assert.equal(asked.codes[0].off, "14000");
  // Reading and pricing never rewrote the stored cents or version.
  assert.deepEqual(ctx.storage.coupons.rows.get("c_legacy").data, before);
  // Opening it for editing shows the same dollars, and saving it back unchanged keeps the same cents.
  const editing = valid(await press(ctx, "edit", "c_legacy"));
  assert.equal(form(editing).fields.find(field => field.action_id === "dollars").initial_value, "1200.50");
  assert.equal(form(editing).fields.find(field => field.action_id === "minimumDollars").initial_value, "50.00");
  const resaved = await plugin.routes["tools/save"].handler(owner({ id: "c_legacy", version: 7 }), ctx);
  assert.equal(resaved.saved, true, JSON.stringify(resaved.problems));
  const after = ctx.storage.coupons.rows.get("c_legacy").data;
  assert.deepEqual([after.version, after.amount, after.minimum], [8, before.amount, before.minimum]);
});

test("activating schedules the 15-minute sweep that deletes ended holds", async () => {
  const ctx = store();
  await plugin.hooks["plugin:activate"]({}, ctx);
  assert.equal(ctx.tasks.get("sweep"), "*/15 * * * *");
  await ctx.storage.holds.put("old", { coupon: "c", cart: "x", ref: "h", until: new Date(Date.now() - 1).toISOString() });
  await ctx.storage.holds.put("live", { coupon: "c", cart: "y", ref: "h2", until: new Date(Date.now() + 60_000).toISOString() });
  await plugin.hooks.cron({ name: "sweep" }, ctx);
  assert.deepEqual([...ctx.storage.holds.rows.keys()], ["live"]);
});

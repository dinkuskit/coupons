import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { adaptSandboxEntry } from "emdash/internal/plugins/adapt-sandbox-entry";
import { POST as mcpPost } from "emdash/internal/routes/api/mcp";
import { POST as pluginPost } from "emdash/internal/routes/api/plugins/_pluginId_/_...path_";
import descriptor from "../dist/index.mjs";
import plugin from "../dist/plugin.mjs";
import { provision, signed } from "./approval.mjs";
import { couponListFixture, queryMeter } from "./list-budget-fixture.mjs";
import { owner, store, storeCode } from "./store.mjs";

const { id: pluginId, mcp, routes } = adaptSandboxEntry(plugin, descriptor);
const tools = Object.entries(mcp.tools).map(([name, tool]) => ({
  pluginId, name, ...tool, inputSchema: tool.input, permission: routes[tool.route].permission,
}));
const nameOf = tool => `${pluginId}__${tool}`;
const rule = { code: "SPRING", discount: "percent", percent: "15" };
const upsert = (ctx, input, role = 50) => plugin.routes["tools/upsert"].handler(owner(input, role), ctx);
const forbidden = { status: 403, code: "FORBIDDEN", message: "Not authorized" };
const expired = { status: 403, code: "APPROVAL_EXPIRED", message: /Approval expired; review and reapprove\./ };
const freeze = t => t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2030-03-01T12:00:00Z") });

// Real EmDash MCP transport, schema conversion, name prefix, permission check
// and route adapter. Stand in only for the enabled store, audit and DB fence.
async function rpc(ctx, role, method, params) {
  const user = owner({}, role).user;
  const request = new Request(`${ctx.site.url}/_emdash/api/mcp`, {
    method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const emdash = {
    config: {},
    db: { getExecutor: () => ({ transformQuery: q => q, compileQuery: q => q, executeQuery: async () => ({ rows: [] }) }) },
    getEnabledPluginMcpTools: async () => tools,
    handlePluginMcpDenied: async () => {},
    async handlePluginMcpTool(id, name, route, input, actor, request, user) {
      assert.equal(id, pluginId);
      assert.equal(route, mcp.tools[name].route);
      assert.equal(actor, user.id);
      return { success: true, data: await routes[route].handler({ ...ctx, user, input, request }) };
    },
  };
  const response = await mcpPost({ request, locals: { user, emdash } });
  assert.equal(response.status, 200);
  const text = await response.text();
  const { result, error } = JSON.parse(text.split("\n").find(line => line.startsWith("data: "))?.slice(6) ?? text);
  assert.ifError(error);
  return result;
}

test("Registry and native MCP discover and dispatch only the three private tools; Editor POST is HTTP 403", async () => {
  const backend = await readFile(new URL("../.tmp/registry-bundle/extracted/backend.js", import.meta.url));
  const manifest = JSON.parse(await readFile(new URL("../.tmp/registry-bundle/extracted/manifest.json", import.meta.url)));
  assert.ok(backend.byteLength < 120 * 1024);
  assert.deepEqual(manifest.mcp, descriptor.mcp);
  assert.deepEqual(manifest.mcp.tools.map(t => [t.name, t.route, t.permission]), [
    ["coupons_list", "tools/list", "plugins:read"], ["coupons_show", "tools/get", "plugins:read"],
    ["coupons_upsert", "tools/upsert", "plugins:manage"],
  ]);
  assert.equal(routes["tools/save"], undefined);
  assert.equal(routes["tools/turn"], undefined);
  const ctx = store();
  const discovery = await rpc(ctx, 40, "tools/list", {});
  const ours = discovery.tools.filter(t => t.name.startsWith(`${pluginId}__`));
  assert.deepEqual(ours.map(t => [t.name, t.annotations.destructiveHint]), [
    [nameOf("coupons_list"), false], [nameOf("coupons_show"), false], [nameOf("coupons_upsert"), true],
  ]);
  await provision(ctx);
  const input = await signed(ctx, rule);
  const path = mcp.tools.coupons_upsert.route;
  const denied = await pluginPost({
    params: { pluginId, path },
    request: new Request(`${ctx.site.url}/_emdash/api/plugins/${pluginId}/${path}`, {
      method: "POST", headers: { "X-EmDash-Request": "1", "content-type": "application/json" }, body: JSON.stringify(input),
    }),
    locals: { user: owner({}, 40).user, emdash: {
      getPluginRouteMeta: (_, path) => routes[path.slice(1)], handlePluginApiRoute: () => assert.fail("Editor reached write route"),
    } },
  });
  assert.equal(denied.status, 403);
  const call = (role, tool, args) => rpc(ctx, role, "tools/call", { name: nameOf(tool), arguments: args });
  assert.equal((await call(40, "coupons_upsert", input)).isError, true);
  assert.equal(ctx.storage.coupons.rows.size, 0);
  const data = result => {
    assert.ok(!result.isError, JSON.stringify(result));
    return JSON.parse(result.content[0].text);
  };
  const made = data(await call(50, "coupons_upsert", input));
  const { coupons } = data(await call(40, "coupons_list", {}));
  assert.equal(coupons[0].id, made.coupon.id);
  const shown = data(await call(40, "coupons_show", { code: "spring" }));
  assert.deepEqual(shown.coupon, coupons[0]);
});

test("Editor and Administrator READ allowlists: lifecycle, terms and counts only; zero writes under 30 calls", async t => {
  freeze(t);
  const { ctx, newest } = await couponListFixture(plugin);
  const stored = ctx.storage.coupons.rows.get(newest).data;
  Object.assign(stored, { secret: "private-value", email: "private-value", credentials: "private-value" });
  stored.amount.private = "private-value";
  const first = [...ctx.storage.coupons.rows.values()].reverse().slice(0, 4);
  first[1].data.starts = "2031-01-01T00:00:00Z";
  first[2].data.ends = "2030-03-01T12:00:00Z";
  first[3].data.on = false;
  const before = structuredClone(ctx.storage.coupons.rows);
  const meter = queryMeter(ctx, 30);
  for (const role of [40, 50]) {
    meter.calls.length = 0;
    const page = await plugin.routes["tools/list"].handler(owner({}, role), meter.ctx);
    assert.equal(meter.calls.length, 26);
    assert.deepEqual(page.coupons.slice(0, 4).map(c => c.status), ["active", "scheduled", "expired", "disabled"]);
    const { coupon } = await plugin.routes["tools/get"].handler(owner({ id: newest }, role), meter.ctx);
    assert.equal(meter.calls.length, 30);
    assert.ok(meter.calls.every(call => /^(coupons\.(get|query)|kv\.get|(holds|uses)\.count)$/.test(call)));
    assert.deepEqual(coupon, page.coupons[0]);
    assert.deepEqual(Object.keys(coupon).sort(), ["code", "fields", "held", "id", "on", "status", "terms", "timeZone", "used", "version"]);
    assert.deepEqual([coupon.used, coupon.held, coupon.fields.percent, coupon.fields.limit], [1, 1, "10", "8"]);
    assert.doesNotMatch(JSON.stringify(page), /private-value|lastUpsert|signature|digest|@|paid|orderId|cartHash|emailHash/);
  }
  assert.deepEqual(ctx.storage.coupons.rows, before);
  for (const name of ["tools/list", "tools/get"]) {
    const handle = plugin.routes[name].handler;
    for (const caller of [storeCode({}), owner({}, 30), owner({}, "50"), owner({}, NaN)]) {
      await assert.rejects(handle(caller, queryMeter(ctx, 0).ctx), forbidden);
    }
    await assert.rejects(handle(owner({ id: newest, email: true }), ctx), { status: 400 });
  }
});

test("only validly signed expired Admin approvals get expiry guidance; missing keys and tampering fail closed", async t => {
  freeze(t);
  const ctx = store();
  const now = Math.floor(Date.now() / 1000);
  const past = await signed(ctx, rule, { issuedAt: now - 120 });
  const valid = await signed(ctx, rule);
  await assert.rejects(upsert(ctx, past), forbidden);
  await ctx.kv.set("state:coupons:approval-p256", "unusable");
  await assert.rejects(upsert(ctx, valid), forbidden);
  await provision(ctx);
  for (const role of [10, 20, 30, 40, 49, 51, "50", NaN]) await assert.rejects(upsert(queryMeter(ctx, 0).ctx, past, role), forbidden);
  await assert.rejects(plugin.routes["tools/upsert"].handler(storeCode(valid), ctx), forbidden);
  const meter = queryMeter(ctx, 30);
  await assert.rejects(upsert(meter.ctx, past), expired);
  for (const input of [
    {}, { ...valid, approval: undefined }, { ...past, approval: { ...past.approval, signature: "0".repeat(128) } },
    { ...valid, idempotencyKey: "alternate-operation" }, { ...valid, id: "c_other", version: 1 },
    { ...valid, timeZone: "UTC" }, { ...valid, rule: { ...rule, percent: "90" } },
    { ...valid, rule: { ...rule, secret: true } }, { ...valid, user: { role: 50 } },
    await signed(ctx, rule, { actor: "another" }), await signed(ctx, rule, { issuedAt: now + 1 }),
    await signed(ctx, rule, { expiresAt: now + 301 }), await signed(ctx, { ...rule, appliesTo: "other" }),
    await signed({ ...ctx, site: { url: "https://other.example.test" } }, rule),
  ]) await assert.rejects(upsert(meter.ctx, input), forbidden);
  assert.ok(meter.calls.every(call => call === "kv.get"));
  assert.equal(ctx.storage.coupons.rows.size, 0);
});

test("durable result survives lost response, UI rename and toggle, later agent edits and renewed approval", async t => {
  freeze(t);
  const ctx = store();
  await provision(ctx);
  const input = await signed(ctx, rule);
  const { coupons } = ctx.storage;
  const cas = coupons.compareAndSet;
  coupons.compareAndSet = async (...args) => {
    assert.ok((await cas(...args)).applied);
    throw new Error("lost response");
  };
  await assert.rejects(upsert(ctx, input), /lost response/);
  coupons.compareAndSet = cas;
  const [id] = coupons.rows.keys();
  const receipt = { saved: true, coupon: { id, version: 1 } };
  assert.deepEqual(await upsert(ctx, input), receipt);
  const admin = values => plugin.routes.admin.handler(owner(values), ctx);
  await admin({ type: "form_submit", action_id: `save:1:${id}`, values: { code: "AUTUMN" } });
  await admin({ type: "block_action", action_id: "turn_off", value: id });
  assert.deepEqual(await upsert(ctx, input), receipt);
  const edit = await signed(ctx, { id, version: 3, percent: "20" });
  const meter = queryMeter(ctx, 30);
  const edited = await upsert(meter.ctx, edit);
  assert.equal(meter.calls.length, 8);
  assert.deepEqual(edited, { saved: true, coupon: { id, version: 4 } });
  const before = structuredClone(coupons.rows);
  t.mock.timers.tick(121000);
  await assert.rejects(upsert(ctx, input), expired);
  const renewed = await signed(ctx, rule, { idempotencyKey: input.idempotencyKey });
  const reloaded = (await import("../dist/plugin.mjs?restart")).default;
  assert.deepEqual(await reloaded.routes["tools/upsert"].handler(owner(renewed), ctx), receipt);
  await assert.rejects(upsert(ctx, await signed(ctx, { ...rule, code: "OTHER" }, { idempotencyKey: input.idempotencyKey })),
    { code: "IDEMPOTENCY_CONFLICT", status: 409 });
  assert.deepEqual(coupons.rows, before);
  assert.equal(coupons.rows.size, 1);
  assert.equal(coupons.rows.get(id).data.on, false);
  assert.equal(coupons.rows.get(id).data.code, "AUTUMN");
  assert.equal(ctx.storage.guesses.rows.size, 0);
});

test("revision CAS refuses a racing edit, permits one winner, and can resume an interrupted key reservation", async () => {
  const ctx = store();
  await provision(ctx);
  const { coupons } = ctx.storage;
  const cas = coupons.compareAndSet;
  coupons.compareAndSet = async () => { throw new Error("interrupted"); };
  const create = await signed(ctx, rule);
  await assert.rejects(upsert(ctx, create), /interrupted/);
  coupons.compareAndSet = cas;
  const { coupon } = await upsert(ctx, create);
  const a = await signed(ctx, { ...coupon, percent: "21" });
  const b = await signed(ctx, { ...coupon, percent: "22" });
  const meter = queryMeter(ctx, 30);
  coupons.compareAndSet = async (...args) => {
    coupons.compareAndSet = cas;
    const winner = await upsert(ctx, b);
    assert.equal(winner.coupon.version, 2);
    return cas(...args);
  };
  await assert.rejects(upsert(meter.ctx, a), { code: "CONFLICT", status: 409 });
  assert.equal(meter.calls.length, 10);
  await assert.rejects(upsert(ctx, a), { status: 409 });
  assert.equal((await upsert(ctx, b)).coupon.version, 2);
  const row = await coupons.get(coupon.id);
  assert.deepEqual([row.version, row.amount.basisPoints], [2, 2200]);
});

test("an in-flight identical request can complete a claimed create; both callers see one receipt", async () => {
  const ctx = store();
  await provision(ctx);
  const input = await signed(ctx, rule);
  const reserve = ctx.kv.compareAndSet;
  let concurrent;
  ctx.kv.compareAndSet = async (...args) => {
    ctx.kv.compareAndSet = reserve;
    const result = await reserve(...args);
    concurrent = await upsert(ctx, input);
    return result;
  };
  const original = await upsert(ctx, input);
  assert.deepEqual(original, concurrent);
  assert.equal(original.coupon.version, 1);
  assert.equal(ctx.storage.coupons.rows.size, 1);
});

test("an approval that expires during reservation cannot commit the coupon", async t => {
  freeze(t);
  const ctx = store();
  await provision(ctx);
  const input = await signed(ctx, rule);
  const reserve = ctx.kv.compareAndSet;
  ctx.kv.compareAndSet = async (...args) => {
    const result = await reserve(...args);
    t.mock.timers.tick(120000);
    return result;
  };
  await assert.rejects(upsert(ctx, input), expired);
  assert.equal(ctx.storage.coupons.rows.size, 0);
  const renewed = await signed(ctx, rule, { idempotencyKey: input.idempotencyKey });
  assert.equal((await upsert(ctx, renewed)).coupon.version, 1);
});

test("create, replay, and a changed store time zone respect the signed scope and bridge budget", async () => {
  const ctx = store();
  await provision(ctx);
  const input = await signed(ctx, { ...rule, appliesTo: "products", ids: ["a", "b"] });
  const meter = queryMeter(ctx, 30);
  await ctx.kv.set("settings:timeZone", "UTC");
  await assert.rejects(upsert(meter.ctx, input), { status: 409 });
  assert.equal(ctx.storage.coupons.rows.size, 0);
  await ctx.kv.delete("settings:timeZone");
  meter.calls.length = 0;
  const receipt = await upsert(meter.ctx, input);
  assert.equal(meter.calls.length, 7);
  meter.calls.length = 0;
  const reordered = { ...input, rule: Object.fromEntries(Object.entries(input.rule).reverse()) };
  assert.deepEqual(await upsert(meter.ctx, reordered), receipt);
  assert.deepEqual(meter.calls, ["kv.get", "coupons.getVersioned", "kv.get"]);
  await assert.rejects(upsert(ctx, { ...input, rule: { ...input.rule, ids: ["b", "c"] } }), forbidden);
  const { coupon } = await plugin.routes["tools/get"].handler(owner({ id: receipt.coupon.id }, 40), ctx);
  assert.deepEqual(coupon.fields.ids, ["a", "b"]);
});

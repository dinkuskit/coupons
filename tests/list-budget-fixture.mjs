import assert from "node:assert/strict";
import { approvedSave } from "./approval.mjs";
import { courier, store } from "./store.mjs";

// Each normal storage or KV call uses one query in the D1-backed store. The budget fixture
// counts only those plugin calls, not the runtime's own work.
export function queryMeter(ctx, limit = Infinity) {
  const calls = [];
  const wrap = (name, owner) => new Proxy(owner, {
    get(target, key) {
      const value = Reflect.get(target, key);
      return typeof value !== "function" ? value : (...args) => {
        if (calls.length === limit) throw new Error("D1 query budget exceeded");
        calls.push(`${name}.${key}`);
        return value.apply(target, args);
      };
    },
  });
  const storage = Object.fromEntries(Object.entries(ctx.storage).map(([name, collection]) => [name, wrap(name, collection)]));
  return { ctx: { ...ctx, storage, kv: wrap("kv", ctx.kv) }, calls };
}

export async function couponListFixture(plugin) {
  const ctx = store();
  const codes = Array.from({ length: 26 }, (_, index) => `TRAIL${String(index + 1).padStart(2, "0")}`);
  const coupons = [];
  for (const [index, code] of codes.entries()) {
    const result = await approvedSave(ctx, { code, discount: "percent", percent: "10", limit: "8" });
    assert.equal(result.saved, true);
    const { id } = result.coupon;
    const row = await ctx.storage.coupons.get(id);
    await ctx.storage.coupons.put(id, { ...row, createdAt: new Date(Date.UTC(2026, 0, index + 1)).toISOString() });
    coupons.push(id);
  }
  const [oldest, newest] = [coupons[0], coupons.at(-1)];
  await ctx.storage.uses.put("paid", { coupon: newest, order: "paid", test: false });
  await ctx.storage.uses.put("test", { coupon: oldest, order: "test", test: true });
  await ctx.storage.holds.put("older-active", { coupon: oldest, until: "2099-01-01T00:00:00.000Z" });
  await ctx.storage.holds.put("newer-active", { coupon: newest, until: "2099-01-01T00:00:00.000Z" });
  await ctx.storage.holds.put("newer-expired", { coupon: newest, until: "2000-01-01T00:00:00.000Z" });
  await ctx.kv.set("settings:timeZone", "America/Los_Angeles");
  await plugin.routes["courier/inbox"].handler(courier({ op: "wants" }), ctx);
  return { ctx, codes: codes.reverse(), oldest, newest };
}

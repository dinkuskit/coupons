import assert from "node:assert/strict";
import test from "node:test";
import plugin from "../dist/plugin.mjs";
import { store } from "./store.mjs";

for (const [name, data] of [
  ["holds", { coupon: "c", cart: "cart", ref: "old" }],
  ["guesses", { wrong: 1, blocked: false }],
]) {
  for (const method of ["query", "getVersioned"]) {
    test(`sweep keeps ${name} renewed after ${method}`, async () => {
      const ctx = store();
      const collection = ctx.storage[name];
      const expired = { ...data, until: "2020-01-01T00:00:00.000Z" };
      const renewed = { ...data, until: "2099-01-01T00:00:00.000Z" };
      await collection.put("renewed", expired);
      await collection.put("expired", expired);
      const read = collection[method];
      let replaced = false;
      collection[method] = async (...args) => {
        const snapshot = await read(...args);
        if (!replaced && (method === "query" || args[0] === "renewed")) {
          await collection.put("renewed", renewed);
          replaced = true;
        }
        return snapshot;
      };

      await plugin.hooks.cron({ name: "sweep" }, ctx);
      assert.equal(replaced, true);
      assert.deepEqual(await collection.get("renewed"), renewed);
      assert.equal(await collection.get("expired"), null);
    });
  }
}

test("sweep stays under 50 storage calls and cleans both holds and guesses under backlog", async () => {
  const ctx = store();
  const expiredAt = "2020-01-01T00:00:00.000Z";
  const liveAt = "2099-01-01T00:00:00.000Z";
  for (let i = 0; i < 30; i++) {
    await ctx.storage.holds.put(`expired-hold-${i}`, { coupon: "c", cart: `cart-${i}`, ref: `h-${i}`, until: expiredAt });
  }
  await ctx.storage.holds.put("live-hold", { coupon: "c", cart: "live", ref: "h-live", until: liveAt });
  for (let i = 0; i < 15; i++) {
    await ctx.storage.guesses.put(`expired-guess-${i}`, { wrong: 1, blocked: false, until: expiredAt });
  }
  await ctx.storage.guesses.put("live-guess", { wrong: 1, blocked: false, until: liveAt });

  let storageCalls = 0;
  for (const collection of Object.values(ctx.storage)) {
    for (const [key, value] of Object.entries(collection)) {
      if (typeof value !== "function") continue;
      collection[key] = (...args) => {
        storageCalls++;
        return value(...args);
      };
    }
  }

  await plugin.hooks.cron({ name: "sweep" }, ctx);
  const callsDuringSweep = storageCalls;

  assert.ok(callsDuringSweep < 50, `expected < 50 storage calls, got ${callsDuringSweep}`);
  assert.equal(callsDuringSweep, 42);
  assert.equal(ctx.storage.holds.rows.size, 21);
  assert.equal(ctx.storage.guesses.rows.size, 6);
  assert.equal(ctx.storage.holds.rows.has("live-hold"), true);
  assert.equal(ctx.storage.guesses.rows.has("live-guess"), true);
});

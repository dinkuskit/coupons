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

test("sweep stays within 28 storage calls under a 30-call meter and cleans both holds and guesses under backlog", async () => {
  const ctx = store();
  const expiredAt = "2020-01-01T00:00:00.000Z";
  const liveAt = "2099-01-01T00:00:00.000Z";
  for (let i = 0; i < 30; i++) {
    await ctx.storage.holds.put(`expired-hold-${i}`, { coupon: "c", cart: `cart-${i}`, ref: `h-${i}`, until: expiredAt });
  }
  await ctx.storage.holds.put("live-hold", { coupon: "c", cart: "live", ref: "h-live", until: liveAt });
  await ctx.storage.holds.put("pinned-hold", {
    coupon: "c", cart: "pinned", ref: "h-pin", until: "9999-12-31T23:59:59.999Z",
    pinned: { orderId: "o-pin", attemptId: "a-pin", operationKey: "op-pin", pinnedAt: expiredAt, holdUntil: liveAt },
  });
  for (let i = 0; i < 15; i++) {
    await ctx.storage.guesses.put(`expired-guess-${i}`, { wrong: 1, blocked: false, until: expiredAt });
  }
  await ctx.storage.guesses.put("live-guess", { wrong: 1, blocked: false, until: liveAt });
  await ctx.storage.guesses.put("expired-lineage", { wrong: 0, blocked: false, until: expiredAt, lineage: { c: 1 } });
  await ctx.storage.guesses.put("expired-marker", { wrong: 0, blocked: false, until: expiredAt, marker: { state: "released", orderId: "o1", at: expiredAt } });
  await ctx.storage.guesses.put("pinned-marker", { wrong: 0, blocked: false, until: "9999-12-31T23:59:59.999Z", marker: { state: "pinned", orderId: "o-pin", at: expiredAt } });

  let storageCalls = 0;
  for (const collection of Object.values(ctx.storage)) {
    for (const [key, value] of Object.entries(collection)) {
      if (typeof value !== "function") continue;
      collection[key] = (...args) => {
        storageCalls++;
        if (storageCalls > 30) throw new Error(`Exceeded 30-call bridge cap at ${key}`);
        return value(...args);
      };
    }
  }

  await plugin.hooks.cron({ name: "sweep" }, ctx);
  const callsDuringSweep = storageCalls;

  assert.ok(callsDuringSweep <= 28, `expected <= 28 storage calls, got ${callsDuringSweep}`);
  assert.equal(callsDuringSweep, 26);
  assert.equal(ctx.storage.holds.rows.size, 26);
  assert.equal(ctx.storage.guesses.rows.size, 13);
  assert.equal(ctx.storage.holds.rows.has("live-hold"), true);
  assert.equal(ctx.storage.holds.rows.has("pinned-hold"), true);
  assert.equal(ctx.storage.guesses.rows.has("live-guess"), true);
  assert.equal(ctx.storage.guesses.rows.has("pinned-marker"), true);

  // Subsequent ticks clear the remaining backlog while preserving live and pinned rows, each <= 28 calls.
  for (let tick = 0; tick < 5; tick++) {
    storageCalls = 0;
    await plugin.hooks.cron({ name: "sweep" }, ctx);
    assert.ok(storageCalls <= 28, `tick ${tick} spent ${storageCalls} storage calls`);
  }
  assert.equal(ctx.storage.holds.rows.size, 2);
  assert.equal(ctx.storage.guesses.rows.size, 2);
  assert.equal(ctx.storage.holds.rows.has("live-hold"), true);
  assert.equal(ctx.storage.holds.rows.has("pinned-hold"), true);
  assert.equal(ctx.storage.guesses.rows.has("live-guess"), true);
  assert.equal(ctx.storage.guesses.rows.has("pinned-marker"), true);
});

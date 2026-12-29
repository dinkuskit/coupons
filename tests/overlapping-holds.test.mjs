import assert from "node:assert/strict";
import test from "node:test";
import plugin from "../dist/plugin.mjs";
import { owner, store, storeCode } from "./store.mjs";

const call = (ctx, path, route) => plugin.routes[path].handler(route, ctx);
const pay = (ctx, cart, email, codes = ["SAVE"]) => call(ctx, "checkout/answer", storeCode({
  cart, email, codes, hold: true, lines: [{ item: "pack", price: "2000", quantity: 1 }],
}));
async function save(ctx, options) {
  const result = await call(ctx, "tools/save", owner({ code: "SAVE", discount: "order", dollars: "5", ...options }));
  assert.equal(result.saved, true);
  return result.coupon;
}

// Pause just before the first write, after availability has been checked. No timer or particular scheduler needed.
async function overlap(ctx, first, second) {
  const holds = ctx.storage.holds;
  const put = holds.put;
  const putMany = holds.putMany;
  const ready = Promise.withResolvers(), resume = Promise.withResolvers();
  const intercept = original => async (...args) => {
    holds.put = put;
    holds.putMany = putMany;
    ready.resolve();
    await resume.promise;
    return original(...args);
  };
  holds.put = intercept(put);
  holds.putMany = intercept(putMany);
  const pending = first();
  try {
    await Promise.race([ready.promise, pending.then(() => assert.fail("first checkout did not reach the hold"))]);
    return await second();
  } finally {
    resume.resolve();
    assert.ok((await pending).answer.ref);
  }
}

for (const [rule, options, email, reason] of [
  ["one remaining use", { limit: "2" }, "other@example.test", "used_up"],
  ["one use per email", { oncePerShopper: true }, "SAM@example.test", "used_by_you"],
]) test(`two checkouts cannot both claim ${rule}, even across a rename`, async () => {
  const ctx = store();
  const { id, version } = await save(ctx, options);
  if (options.limit) await pay(ctx, "earlier", "first@example.test");
  await save(ctx, { code: "KEEP", limit: "1" });
  const prior = await pay(ctx, "second", email, ["KEEP"]);
  const retry = () => pay(ctx, "second", email, ["NEW"]);
  await overlap(ctx, () => pay(ctx, "first", "sam@example.test"), async () => {
    await save(ctx, { id, version, code: "NEW", ...options });
    await assert.rejects(retry(), { code: "CONTENTION" });
  });
  assert.equal((await retry()).codes[0].reason, reason);
  assert.equal((await pay(ctx, "second", email, ["KEEP"])).answer.ref, prior.answer.ref);
  await call(ctx, "checkout/release", storeCode({ cart: "first" }));
  assert.ok((await retry()).answer.ref);
});

test("a different shopper can claim the same per-email offer while the first checkout writes", async () => {
  const ctx = store();
  await save(ctx, { oncePerShopper: true });
  const result = await overlap(ctx, () => pay(ctx, "first", "sam@example.test"), () => pay(ctx, "second", "lee@example.test"));
  assert.ok(result.answer.ref);
  assert.equal(ctx.storage.holds.rows.size, 2);
});

test("a failed write releases all claims; an abandoned one clears on retry without deleting its successor", async () => {
  const ctx = store();
  for (const code of ["SAVE", "MORE"]) await save(ctx, { code, limit: "1", combinesWithOrder: true });
  const start = () => pay(ctx, "cart", "lee@example.test", ["SAVE", "MORE"]);
  const holds = ctx.storage.holds;
  const put = holds.put;
  const putMany = holds.putMany;
  holds.put = async () => { throw new Error("write stopped"); };
  holds.putMany = async () => { throw new Error("write stopped"); };
  await assert.rejects(start(), /write stopped/);
  assert.equal(holds.rows.size, 0);
  holds.put = put;
  holds.putMany = putMany;

  const remove = holds.compareAndDelete;
  let abandoned;
  holds.compareAndDelete = async (id, revision) => {
    if (!abandoned) {
      abandoned = id;
      return { applied: false };
    }
    return remove(id, revision);
  };
  await assert.rejects(start(), { code: "CONTENTION" });
  holds.compareAndDelete = remove;
  await call(ctx, "checkout/release", storeCode({ cart: "cart" }));
  assert.equal(holds.rows.size, 1);
  const row = holds.rows.get(abandoned);
  row.data.until = "2000-01-01T00:00:00.000Z";
  holds.compareAndDelete = async (id, revision) => {
    if (id === abandoned) await put(id, { ...row.data, until: "2099-01-01T00:00:00.000Z" });
    return remove(id, revision);
  };
  await assert.rejects(start(), { code: "CONTENTION" });
  assert.equal(holds.rows.get(abandoned).data.until, "2099-01-01T00:00:00.000Z");
  holds.compareAndDelete = remove;
  holds.rows.get(abandoned).data.until = "2000-01-01T00:00:00.000Z";
  await assert.rejects(start(), { code: "CONTENTION" });
  assert.equal(holds.rows.size, 0);
  assert.ok((await start()).answer.ref);
});

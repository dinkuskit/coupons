import assert from "node:assert/strict";
import test from "node:test";
import plugin from "../dist/plugin.mjs";
import { approvedSave } from "./approval.mjs";
import { store, storeCode } from "./store.mjs";

const call = (ctx, path, route) => plugin.routes[path].handler(route, ctx);
const pay = (ctx, cart, email, codes = ["SAVE"]) => call(ctx, "checkout/answer", storeCode({
  cart, email, codes, hold: true, lines: [{ item: "pack", price: "2000", quantity: 1 }],
}));
async function save(ctx, options) {
  const result = await approvedSave(ctx, { code: "SAVE", discount: "order", dollars: "5", ...options });
  assert.equal(result.saved, true);
  return result.coupon;
}

// Pause just before holds.putMany writes candidate projection rows, after replacing CAS is claimed.
async function overlapBeforeStage(ctx, first, second) {
  const holds = ctx.storage.holds;
  const putMany = holds.putMany;
  const ready = Promise.withResolvers(), resume = Promise.withResolvers();
  holds.putMany = async (...args) => {
    holds.putMany = putMany;
    ready.resolve();
    await resume.promise;
    return putMany.apply(holds, args);
  };
  const pending = first();
  let secondRes;
  try {
    await Promise.race([ready.promise, pending.then(() => assert.fail("first checkout did not reach staging"))]);
    secondRes = await second();
  } finally {
    resume.resolve();
  }
  const firstRes = await pending;
  return { firstRes, secondRes };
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

  // First pauses right before staging; second stages and commits first, then first's post-stage recount sees second's hold and aborts cleanly.
  const { firstRes, secondRes } = await overlapBeforeStage(
    ctx,
    () => pay(ctx, "first", "sam@example.test"),
    async () => {
      await save(ctx, { id, version, code: "NEW", ...options });
      return retry();
    },
  );
  assert.ok(secondRes.answer?.ref, "committed contender holds the sole remaining slot");
  assert.equal(firstRes.answer, null, "deferred contender aborts cleanly on post-stage recount");
  assert.equal(firstRes.codes[0].reason, reason);
  assert.equal((await pay(ctx, "first", "sam@example.test", ["NEW"])).codes[0].reason, reason);
  assert.equal((await pay(ctx, "second", email, ["KEEP"])).codes[0].reason, undefined);
  await call(ctx, "checkout/release", storeCode({ cart: "second" }));
  assert.ok((await pay(ctx, "first", "sam@example.test", ["NEW"])).answer.ref);
  void prior;
});

test("a different shopper can claim the same per-email offer while the first checkout stages", async () => {
  const ctx = store();
  await save(ctx, { oncePerShopper: true });
  const { firstRes, secondRes } = await overlapBeforeStage(
    ctx,
    () => pay(ctx, "first", "sam@example.test"),
    () => pay(ctx, "second", "lee@example.test"),
  );
  assert.ok(firstRes.answer.ref);
  assert.ok(secondRes.answer.ref);
  assert.equal(ctx.storage.holds.rows.size, 2);
});

test("a failed write aborts replacing without corrupting prior holds or leaving staged rows behind", async () => {
  const ctx = store();
  for (const code of ["SAVE", "MORE"]) await save(ctx, { code, limit: "1", combinesWithOrder: true });
  const start = () => pay(ctx, "cart", "lee@example.test", ["SAVE", "MORE"]);
  const holds = ctx.storage.holds;
  const putMany = holds.putMany;
  holds.putMany = async () => { throw new Error("write stopped"); };
  await assert.rejects(start(), /write stopped/);
  assert.equal(holds.rows.size, 0);
  holds.putMany = putMany;

  // After failure, CartEnvelope rolled cleanly back to idle and a retry succeeds.
  const ok = await start();
  assert.ok(ok.answer.ref);
  assert.equal(holds.rows.size, 2);
  await call(ctx, "checkout/release", storeCode({ cart: "cart" }));
  assert.equal(holds.rows.size, 0);
});

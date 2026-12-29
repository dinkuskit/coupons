import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// Compiled-runtime upgrade proof. Unlike the inbox suite, which reuses one loaded module and
// one live context, every visit here is a fresh OS process (tests/compiled-visit.mjs) that
// imports the actual built bundle, rebuilds its storage and kv facades from a JSON backing
// store on disk, runs under a hard 30-call storage cap, persists, and exits. Resume between
// visits can therefore only come from persisted rows and keys — the restart case.
// The seeded rows below are literal pre-change records (the shapes the code before this
// change wrote): coupon, use and hold rows, a string delivery bookmark, and no resume cursor.
const ROOT = resolve(".");
const BUNDLE = resolve(ROOT, "dist/plugin.mjs");
const REGISTRY_BACKEND = resolve(ROOT, ".tmp/registry-bundle/extracted/backend.js");
const VISIT = resolve(ROOT, "tests/compiled-visit.mjs");
const BOOKMARK_KEY = "courier:after:dinkus-commerce:order.paid";
const PARTIAL_KEY = `${BOOKMARK_KEY}:partial`;
const AFTER = "legacy-page-0";
const NEXT = "legacy-page-1";
const CAP = 30;

const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const hexId = (prefix, n) => `${prefix}_${n.toString(16).padStart(20, "0")}`;
/** The page fingerprint stored by the inbox, recomputed here from the page alone (SHA-256 hex). */
const pageTag = (items) => sha256(JSON.stringify(items));
const paid = (orderId, addons, over = {}) => ({ id: `${orderId}:paid`, at: "2026-11-24T15:00:00.000Z",
  data: { orderId, number: 1001, test: false, email: "sam@example.test", lines: [], total: { currency: "USD", minor: "12600" }, addons, ...over } });
const checkoutLines = () => [
  { item: "boots", product: "boots", price: "8000", quantity: 1, categories: ["footwear"] },
  { item: "mug", product: "mug", price: "1500", quantity: 2, categories: ["kitchen"] },
  { item: "socks-m", product: "socks", price: "1000", quantity: 3, sale: true, categories: ["footwear"] },
];

/**
 * A tall pre-change store: 7 coupons, 9 paid orders carrying 49 coupon uses in total
 * (8 test orders × 6 codes + 1 real one-use order). Before the upgrade the first order
 * was already counted (6 uses in, its holds out) and one older real use sits outside the
 * batch, so the store starts with 7 uses and 43 holds and the batch still owes 43 uses.
 * One visit under the 30-call cap cannot settle all of that; several restarts must.
 */
function seed() {
  const at = "2026-11-24T14:00:00.000Z";
  const until = new Date(Date.now() + 60 * 60_000).toISOString();
  const email = sha256("email:sam@example.test");
  const couponRow = (code, extra = {}) => ({
    code, key: code.toUpperCase(), on: true, version: 1,
    amount: { type: "percent", basisPoints: 1000 }, freeShipping: false,
    appliesTo: "all", ids: [], excludeSale: false, minimum: { type: "none" },
    starts: "2026-01-01T05:00:00.000Z", oncePerShopper: false,
    combines: { product: true, order: true, shipping: true },
    createdAt: at, updatedAt: at, ...extra,
  });
  const coupons = {};
  const defs = [];
  for (let i = 1; i <= 5; i++) defs.push({ id: hexId("c", i), data: couponRow(`A${i}`, { amount: { type: "percent", basisPoints: i * 100 } }) });
  defs.push({ id: hexId("c", 6), data: couponRow("SHIPX", { amount: { type: "none" }, freeShipping: true }) });
  defs.push({ id: hexId("c", 7), data: couponRow("ONCE", { limit: 1 }) });
  for (const [index, def] of defs.entries()) coupons[def.id] = { data: def.data, revision: String(index + 1) };
  const six = defs.slice(0, 6);
  const once = defs[6];
  const holds = {};
  const uses = {};
  const items = [];
  let clock = 100;
  for (let order = 1; order <= 8; order++) {
    const cart = sha256(`cart:test-${order}`);
    const ref = [hexId("h", 100 + order), ...six.map(def => def.id)].join(".");
    for (const def of six) {
      if (order === 1) {
        uses[`test-1:${def.id}`] = { data: { coupon: def.id, order: "test-1", email, test: true, at }, revision: String(++clock) };
      } else {
        holds[`${cart}:${def.id}`] = { data: { coupon: def.id, cart, ref, until }, revision: String(++clock) };
      }
    }
    items.push(paid(`test-${order}`, [{ from: "dinkus-coupons", ref, codes: six.map(def => def.data.code) }], { test: true }));
  }
  const cart9 = sha256("cart:real-9");
  const ref9 = [hexId("h", 109), once.id].join(".");
  holds[`${cart9}:${once.id}`] = { data: { coupon: once.id, cart: cart9, ref: ref9, until }, revision: String(++clock) };
  items.push(paid("real-9", [{ from: "dinkus-coupons", ref: ref9, codes: ["ONCE"] }]));
  uses[`legacy-0:${defs[0].id}`] = { data: { coupon: defs[0].id, order: "legacy-0", email, test: false, at }, revision: String(++clock) };
  const state = {
    clock,
    collections: { coupons, holds, uses, guesses: {} },
    kv: {
      [BOOKMARK_KEY]: { value: AFTER, revision: "1" },
      "courier:last-visit": { value: "2026-11-24T14:59:00.000Z", revision: "2" },
    },
  };
  return { state, items, defs, once };
}

async function startStore(t, seeded) {
  const dir = await mkdtemp(join(tmpdir(), "coupons-compiled-upgrade-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "store.json");
  await writeFile(file, `${JSON.stringify(seeded.state)}\n`);
  return file;
}

/** Runs one visit as a new process and returns its JSON report. */
function visit(file, request) {
  const run = spawnSync(process.execPath, [VISIT, file, BUNDLE], { input: JSON.stringify(request), encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const report = JSON.parse(run.stdout.trim().split("\n").at(-1));
  assert.notEqual(report.pid, process.pid, "the visit must run outside this process");
  return report;
}

const readState = async (file) => JSON.parse(await readFile(file, "utf8"));
const rowCount = (state, name) => Object.keys(state.collections[name]).length;
const delivery = (items, over = {}) => ({
  op: "deliver",
  input: { op: "deliver", from: "dinkus-commerce", topic: "order.paid", after: AFTER, next: NEXT, items, ...over },
});

/** Delivers the same page in fresh processes until the bookmark moves; returns each visit report. */
function finishBatch(file, items, firstReports = []) {
  const reports = [...firstReports];
  let moved = reports.at(-1)?.result?.moved === true;
  for (let guard = 0; !moved && guard < 20; guard++) {
    const report = visit(file, delivery(items));
    assert.equal(report.error, null);
    assert.ok(report.calls <= CAP, `visit spent ${report.calls} storage calls over the ${CAP} cap`);
    reports.push(report);
    moved = report.result.moved;
  }
  assert.equal(moved, true, "the batch must finish across restarts under the cap");
  return reports;
}

const seededUsesKept = (before, after) => {
  for (const [key, row] of Object.entries(before.collections.uses)) {
    assert.deepEqual(after.collections.uses[key]?.data, row.data, `pre-upgrade use ${key} must survive verbatim`);
  }
};

test("the proof runs the built bundle, byte-identical to the Registry backend when packaged", async (t) => {
  assert.ok(existsSync(BUNDLE), "dist/plugin.mjs must be built before the tests run");
  const manifest = JSON.parse(await readFile(resolve(ROOT, "dist/manifest.json"), "utf8"));
  assert.equal(manifest.id, "dinkus-coupons");
  const inboxRoute = manifest.routes.find(route => route.name === "courier/inbox");
  assert.deepEqual({ public: inboxRoute.public, permission: inboxRoute.permission }, { public: false, permission: "plugins:manage" });
  const bytes = await readFile(BUNDLE);
  const digest = createHash("sha256").update(bytes).digest("hex");
  t.diagnostic(`compiled bundle dist/plugin.mjs bytes=${bytes.byteLength} sha256=${digest}`);
  if (existsSync(REGISTRY_BACKEND)) {
    assert.deepEqual(await readFile(REGISTRY_BACKEND), bytes, "the Registry backend is the bundle under test");
    t.diagnostic("registry backend .tmp/registry-bundle/extracted/backend.js is byte-identical");
  }
});

test("compiled runtime: pre-upgrade store resumes a tall paid batch across process restarts under the cap", async (t) => {
  const seeded = seed();
  const file = await startStore(t, seeded);
  const before = await readState(file);
  assert.equal(rowCount(before, "uses"), 7, "6 counted test uses + 1 older real use predate the upgrade");
  assert.equal(rowCount(before, "holds"), 43);
  assert.equal(before.kv[PARTIAL_KEY], undefined, "no resume cursor exists before the change");
  // The legacy string bookmark is offered back by a fresh compiled process.
  const wants = visit(file, { op: "wants", input: { op: "wants" } });
  assert.equal(wants.error, null);
  assert.deepEqual(wants.result, { courier: 1, wants: [{ from: "dinkus-commerce", topic: "order.paid", after: AFTER, limit: 50 }] });

  // Visit 1: progress lands, the bookmark stands still, and a completed-prefix cursor persists.
  const first = visit(file, delivery(seeded.items));
  assert.equal(first.error, null);
  assert.ok(first.calls <= CAP, `visit 1 spent ${first.calls} storage calls`);
  assert.equal(first.result.moved, false);
  assert.ok(first.result.saved > 0, "visit 1 persists some uses before pausing");
  const paused = await readState(file);
  assert.equal(paused.kv[BOOKMARK_KEY].value, AFTER, "the bookmark must not move before every use is saved");
  const cursor = paused.kv[PARTIAL_KEY]?.value;
  assert.equal(cursor.after, AFTER);
  assert.ok(cursor.done > 0 && cursor.done < seeded.items.length, `cursor done=${cursor.done}`);
  assert.equal(cursor.prefixTag, pageTag(seeded.items.slice(0, cursor.done)));
  assert.equal(rowCount(paused, "uses"), 7 + first.result.saved);
  assert.ok(rowCount(paused, "holds") < 43);
  seededUsesKept(before, paused);

  // Later visits are new processes again; each must stay under the hard cap and skip the prefix.
  const reports = finishBatch(file, seeded.items, [first]);
  const doneOrders = new Set(seeded.items.slice(0, cursor.done).map(item => item.data.orderId));
  for (const report of reports.slice(1)) {
    for (const order of report.touched) assert.equal(doneOrders.has(order), false, `a restarted visit rechecked finished order ${order}`);
  }
  const savedTotal = reports.reduce((sum, report) => sum + report.result.saved, 0);
  t.diagnostic(`batch=9 orders owed=43 uses cap=${CAP} visits=${reports.length} ` +
    `saved_per_visit=${reports.map(report => report.result.saved).join(",")} ` +
    `calls_per_visit=${reports.map(report => report.calls).join(",")} pids=${reports.map(report => report.pid).join(",")}`);
  assert.ok(reports.length >= 2 && reports.length <= 14, `expected multi-visit completion under cap, got ${reports.length} visits`);
  assert.ok(reports.every(report => report.calls <= CAP), "every visit stays under the hard 30 cap");
  assert.equal(reports.reduce((sum, report) => sum + (report.result.quarantined ?? 0), 0), 0, "pre-upgrade h_ orders must settle without quarantine");
  assert.equal(savedTotal, 43, "only the uses still owed are saved; seeded uses are never recounted");
  const finished = await readState(file);
  assert.equal(rowCount(finished, "uses"), 50, "7 pre-upgrade uses + 43 owed uses, zero duplicates");
  assert.equal(rowCount(finished, "holds"), 0, "every hold cleared exactly once");
  assert.equal(finished.kv[BOOKMARK_KEY].value, NEXT);
  assert.equal(finished.kv[PARTIAL_KEY]?.value ?? null, null, "the resume cursor clears on completion");
  seededUsesKept(before, finished);

  // Restart probes through other compiled routes read the same persisted store.
  const onceView = visit(file, { op: "getCoupon", id: seeded.once.id });
  assert.equal(onceView.result.coupon.used, 1);
  assert.equal(onceView.result.coupon.held, 0);
  const firstView = visit(file, { op: "getCoupon", id: seeded.defs[0].id });
  assert.equal(firstView.result.coupon.used, 1, "the older real use still counts; batch test uses do not");
  const late = visit(file, { op: "checkout", input: { cart: "late-cart", codes: ["ONCE"], lines: checkoutLines() } });
  assert.equal(late.result.codes[0].reason, "used_up");

  // Replay after completion, in yet another process, changes nothing.
  const replay = visit(file, delivery(seeded.items, { after: NEXT, next: NEXT }));
  assert.deepEqual(replay.result, { courier: 1, saved: 0, moved: false });
  const afterReplay = await readState(file);
  assert.equal(rowCount(afterReplay, "uses"), 50);
  assert.equal(rowCount(afterReplay, "holds"), 0);
  seededUsesKept(before, afterReplay);
});

test("compiled runtime: a legacy full-page cursor resumes, then upgrades to a completed prefix", async (t) => {
  const seeded = seed();
  seeded.state.kv[PARTIAL_KEY] = { value: { after: AFTER, done: 1, tag: pageTag(seeded.items) }, revision: "3" };
  const file = await startStore(t, seeded);
  const before = await readState(file);
  const first = visit(file, delivery(seeded.items));
  assert.equal(first.error, null);
  assert.equal(first.result.moved, false);
  assert.equal(first.touched.includes("test-1"), false, "the legacy cursor skips the order it already finished");
  const paused = await readState(file);
  const upgraded = paused.kv[PARTIAL_KEY].value;
  assert.ok(upgraded.done > 1);
  assert.equal(upgraded.prefixTag, pageTag(seeded.items.slice(0, upgraded.done)));
  assert.equal(upgraded.tag, undefined);
  seededUsesKept(before, paused);
  const reports = finishBatch(file, seeded.items, [first]);
  assert.equal(reports.reduce((sum, report) => sum + report.result.saved, 0), 43);
  const finished = await readState(file);
  assert.equal(rowCount(finished, "uses"), 50);
  assert.equal(rowCount(finished, "holds"), 0);
  assert.equal(finished.kv[BOOKMARK_KEY].value, NEXT);
  seededUsesKept(before, finished);
});

for (const [label, partial] of [
  ["a cursor without its fingerprint fields", { after: AFTER, done: 8 }],
  ["a cursor past the end of the page", { after: AFTER, done: 99, prefixTag: "x" }],
  ["a cursor for another page", { after: "some-other-page", done: 1, tag: "x" }],
  ["a cursor that is not a record", "garbage"],
]) {
  test(`compiled runtime: ${label} degrades to a safe restart without corrupting seeded rows`, async (t) => {
    const seeded = seed();
    seeded.state.kv[PARTIAL_KEY] = { value: partial, revision: "3" };
    const file = await startStore(t, seeded);
    const before = await readState(file);
    const first = visit(file, delivery(seeded.items));
    assert.equal(first.error, null);
    assert.equal(first.touched.includes("test-1"), true, "an unusable cursor restarts the page instead of skipping orders");
    seededUsesKept(before, await readState(file));
    const reports = finishBatch(file, seeded.items, [first]);
    assert.equal(reports.reduce((sum, report) => sum + report.result.saved, 0), 43);
    const finished = await readState(file);
    assert.equal(rowCount(finished, "uses"), 50, "restarting the page duplicates nothing");
    assert.equal(rowCount(finished, "holds"), 0);
    assert.equal(finished.kv[BOOKMARK_KEY].value, NEXT);
    seededUsesKept(before, finished);
  });
}

test("compiled runtime: pre-upgrade h_ holds pin, survive sweep/checkout-release, release cleanly, preserve lineage, and settle without quarantine", async (t) => {
  const now = Date.now();
  const at = new Date(now - 10 * 60_000).toISOString();
  const holdUntil = new Date(now + 40 * 60_000).toISOString();
  const lineageDeadline = Math.floor(Date.parse(holdUntil) / 1000);
  const couponId = hexId("c", 901);
  const coupon2Id = hexId("c", 902);
  const pinCart = sha256("cart:legacy-pin-cart");
  const relCart = sha256("cart:legacy-rel-cart");
  const pinRef = `${hexId("h", 901)}.${couponId}`;
  const relRef = `${hexId("h", 902)}.${coupon2Id}`;
  const couponRow = (code) => ({
    code, key: code.toUpperCase(), on: true, version: 1,
    amount: { type: "percent", basisPoints: 1000 }, freeShipping: false,
    appliesTo: "all", ids: [], excludeSale: false, minimum: { type: "none" },
    starts: "2026-01-01T05:00:00.000Z", limit: 1, oncePerShopper: false,
    combines: { product: false, order: false, shipping: false },
    createdAt: at, updatedAt: at,
  });
  const seeded = {
    state: {
      clock: 50,
      collections: {
        coupons: {
          [couponId]: { data: couponRow("LEGPIN"), revision: "1" },
          [coupon2Id]: { data: couponRow("LEGREL"), revision: "2" },
        },
        holds: {
          [`${pinCart}:${couponId}`]: { data: { coupon: couponId, cart: pinCart, ref: pinRef, until: holdUntil }, revision: "3" },
          [`${relCart}:${coupon2Id}`]: { data: { coupon: coupon2Id, cart: relCart, ref: relRef, until: holdUntil }, revision: "4" },
        },
        uses: {},
        guesses: {
          [`lineage:${relCart}`]: { data: { wrong: 0, blocked: false, until: holdUntil, lineage: { [coupon2Id]: lineageDeadline } }, revision: "5" },
        },
      },
      kv: {
        [BOOKMARK_KEY]: { value: AFTER, revision: "1" },
      },
    },
  };
  const file = await startStore(t, seeded);

  // 1. Pin pre-upgrade h_ hold (pinRef) -> succeeds within Gate(30) and preserves deadline.
  const pinned = visit(file, {
    op: "pin",
    input: { orderId: "order:leg-pin", attemptId: "att_1", operationKey: "op_1", holdRef: pinRef },
  });
  assert.equal(pinned.error, null);
  assert.ok(pinned.calls <= CAP);
  assert.deepEqual(pinned.result, {
    ok: true, holdRef: pinRef, pinned: true, couponDeadlineAt: lineageDeadline, alreadyPinned: false,
  });

  // 2. Sweep and checkout/release MUST preserve the pinned pre-upgrade h_ hold.
  const swp = visit(file, { op: "sweep" });
  assert.equal(swp.error, null);
  assert.ok(swp.calls <= CAP);
  const relBlocked = visit(file, { op: "releaseCheckout", input: { cart: "legacy-pin-cart" } });
  assert.equal(relBlocked.error, null);
  assert.deepEqual(relBlocked.result, { released: 0 });
  const swapBlocked = visit(file, {
    op: "checkout",
    input: { cart: "legacy-pin-cart", codes: ["LEGREL"], lines: checkoutLines(), hold: true },
  });
  assert.match(swapBlocked.error ?? "", /HOLD_PINNED/);
  assert.ok((await readState(file)).collections.holds[`${pinCart}:${couponId}`], "pinned legacy row must survive");

  // 3. Settle pinned pre-upgrade h_ hold via courier/inbox -> saves 1 use, deletes hold, fences delayed pin, zero quarantine!
  const settled = visit(file, delivery([
    paid("order:leg-pin", [{ from: "dinkus-coupons", ref: pinRef, codes: ["LEGPIN"] }]),
  ]));
  assert.equal(settled.error, null);
  assert.ok(settled.calls <= CAP);
  assert.deepEqual(settled.result, { courier: 1, saved: 1, moved: true });
  const afterSettle = await readState(file);
  assert.equal(afterSettle.collections.holds[`${pinCart}:${couponId}`], undefined);
  assert.ok(afterSettle.collections.uses[`order:leg-pin:${couponId}`]);
  const delayedPin = visit(file, {
    op: "pin",
    input: { orderId: "order:leg-pin", attemptId: "att_1", operationKey: "op_1", holdRef: pinRef },
  });
  assert.match(delayedPin.error ?? "", /HOLD_PIN_FAILED/);
  const postSettleRel = visit(file, {
    op: "releaseHold",
    input: { orderId: "order:leg-pin", attemptId: "att_1", operationKey: "op_rel", holdRef: pinRef },
  });
  assert.equal(postSettleRel.error, null);
  assert.deepEqual(postSettleRel.result, { ok: true, holdRef: pinRef, released: 0, alreadyReleased: true, settled: true });

  // 4. Pin and release the second pre-upgrade h_ hold (relRef), then re-checkout:
  //    must issue a new `h1.` CartEnvelope ref while inheriting the pre-upgrade 60m lineage deadline!
  const pin2 = visit(file, {
    op: "pin",
    input: { orderId: "order:leg-rel", attemptId: "att_2", operationKey: "op_2", holdRef: relRef },
  });
  assert.equal(pin2.error, null);
  assert.equal(pin2.result.couponDeadlineAt, lineageDeadline);
  const rel2 = visit(file, {
    op: "releaseHold",
    input: { orderId: "order:leg-rel", attemptId: "att_2", operationKey: "op_2_cancel", holdRef: relRef },
  });
  assert.equal(rel2.error, null);
  assert.ok(rel2.calls <= CAP);
  assert.deepEqual(rel2.result, { ok: true, holdRef: relRef, released: 1, alreadyReleased: false });
  assert.equal((await readState(file)).collections.holds[`${relCart}:${coupon2Id}`], undefined);

  const reclaimed = visit(file, {
    op: "checkout",
    input: { cart: "legacy-rel-cart", codes: ["LEGREL"], lines: checkoutLines(), hold: true },
  });
  assert.equal(reclaimed.error, null);
  assert.ok(reclaimed.calls <= CAP);
  assert.match(reclaimed.result.answer.ref, new RegExp(`^h1\\.${relCart}\\.1\\.[0-9a-f]{16}$`), "new checkouts strictly issue h1. CartEnvelope refs");
  assert.equal(reclaimed.result.couponDeadlineAt, lineageDeadline, "pre-upgrade 60m lineage deadline carries forward into CartEnvelope");
});

test("compiled runtime: saturated pre-upgrade h_ hold (limit=106, 105 other + 1 own) succeeds on hold:false preview and hold:true migration under cap", async (t) => {
  const now = Date.now();
  const at = new Date(now - 10 * 60_000).toISOString();
  const future = new Date(now + 45 * 60_000).toISOString();
  const past = new Date(now - 1000).toISOString();
  const expectedDeadline = Math.floor(Date.parse(future) / 1000);
  const c1Id = hexId("c", 951);
  const c2Id = hexId("c", 952);
  const shopperEmail = "sam@example.test";
  const shopperHash = sha256(`email:${shopperEmail}`);
  const ownCart = "legacy-sat-cart";
  const ownHash = sha256(`cart:${ownCart}`);
  const ownRef = `${hexId("h", 951)}.${c1Id}`;
  const expCart = "legacy-sat-expired";
  const expHash = sha256(`cart:${expCart}`);
  const expRef = `${hexId("h", 952)}.${c1Id}`;

  const couponRow = (code, limit) => ({
    code, key: code.toUpperCase(), on: true, version: 1,
    amount: { type: "percent", basisPoints: 1000 }, freeShipping: false,
    appliesTo: "all", ids: [], excludeSale: false, minimum: { type: "none" },
    starts: "2026-01-01T05:00:00.000Z", limit, oncePerShopper: true,
    combines: { product: true, order: true, shipping: true },
    createdAt: at, updatedAt: at,
  });

  const holds = {};
  let clock = 10;
  for (let i = 0; i < 105; i++) {
    const gCart = sha256(`cart:bulk-g-${i}`);
    const gRef = `${hexId("h", 1000 + i)}.${c1Id}`;
    holds[`${gCart}:${c1Id}`] = { data: { coupon: c1Id, cart: gCart, ref: gRef, until: future }, revision: String(++clock) };
    const sCart = sha256(`cart:bulk-s-${i}`);
    const sRef = `${hexId("h", 2000 + i)}.${c2Id}`;
    holds[`${sCart}:${c2Id}`] = { data: { coupon: c2Id, cart: sCart, ref: sRef, email: shopperHash, until: future }, revision: String(++clock) };
  }
  holds[`${ownHash}:${c1Id}`] = { data: { coupon: c1Id, cart: ownHash, ref: ownRef, email: shopperHash, until: future }, revision: String(++clock) };
  holds[`${expHash}:${c1Id}`] = { data: { coupon: c1Id, cart: expHash, ref: expRef, email: sha256("email:exp@example.test"), until: past }, revision: String(++clock) };

  const seeded = {
    state: {
      clock,
      collections: {
        coupons: {
          [c1Id]: { data: couponRow("SATLEG", 106), revision: "1" },
          [c2Id]: { data: couponRow("SATSHOP", 1000), revision: "2" },
        },
        holds,
        uses: {},
        guesses: {},
      },
      kv: { [BOOKMARK_KEY]: { value: AFTER, revision: "1" } },
    },
  };
  const file = await startStore(t, seeded);

  // 1. Saturated hold:false preview (both global and shopper queries overflow > 100) succeeds for own cart.
  const preview = visit(file, {
    op: "checkout",
    input: { cart: ownCart, email: shopperEmail, codes: ["SATLEG", "SATSHOP"], lines: checkoutLines(), hold: false },
  });
  assert.equal(preview.error, null);
  assert.ok(preview.calls <= CAP, `saturated legacy preview spent ${preview.calls} calls`);
  assert.equal(preview.result.codes[0].ok, true);
  assert.equal(preview.result.codes[1].reason, "used_by_you");
  assert.deepEqual(preview.result.answer?.codes, ["SATLEG"]);

  // 2. Different cart and expired legacy cart still get used_up under cap.
  const rival = visit(file, {
    op: "checkout",
    input: { cart: "rival-sat-cart", email: "rival@example.test", codes: ["SATLEG"], lines: checkoutLines(), hold: false },
  });
  assert.equal(rival.error, null);
  assert.ok(rival.calls <= CAP);
  assert.equal(rival.result.codes[0].reason, "used_up");

  const expired = visit(file, {
    op: "checkout",
    input: { cart: expCart, email: "exp@example.test", codes: ["SATLEG"], lines: checkoutLines(), hold: true },
  });
  assert.equal(expired.error, null);
  assert.ok(expired.calls <= CAP);
  assert.equal(expired.result.codes[0].reason, "used_up");

  // 3. Saturated hold:true migration succeeds for own cart, upgrades to h1., deletes legacy row, and preserves deadline.
  const migrated = visit(file, {
    op: "checkout",
    input: { cart: ownCart, email: shopperEmail, codes: ["SATLEG"], lines: checkoutLines(), hold: true },
  });
  assert.equal(migrated.error, null);
  assert.ok(migrated.calls <= CAP, `saturated legacy migration spent ${migrated.calls} calls`);
  assert.match(migrated.result.answer.ref, new RegExp(`^h1\\.${ownHash}\\.1\\.[0-9a-f]{16}$`));
  assert.equal(migrated.result.couponDeadlineAt, expectedDeadline);
  const finalState = await readState(file);
  assert.equal(finalState.collections.holds[`${ownHash}:${c1Id}`], undefined);
  assert.ok(finalState.collections.holds[`${migrated.result.answer.ref}:${c1Id}`]);
  assert.equal(finalState.collections.guesses[`cart:${ownHash}`]?.data.legacyImported, true);
});

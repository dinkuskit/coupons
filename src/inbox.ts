import type { PluginContext, SandboxedRouteContext } from "emdash/plugin";
import { ADDON, PluginRouteError } from "./checkout.js";
import {
  cartEnvelopeKey,
  db,
  emailKey,
  envelopeRowIds,
  findCode,
  findCodes,
  isCartEnvelope,
  isQuarantineRecord,
  isReceiptRecord,
  metered,
  newNonce,
  OverBudget,
  parseHoldRef,
  PINNED_UNTIL,
  sha256,
  toIdleEnvelope,
  TRANSITIONAL_LEASE_MS,
  type CartEnvelope,
  type CouponSnapshot,
  type Gate,
  type QuarantineReason,
  type QuarantineRecord,
  type ReceiptRecord,
} from "./store.js";
import { keyOf, type Coupon } from "./terms.js";

/**
 * Coupons' courier inbox (dinkuskit/courier docs/doors.md). Commerce's `order.paid` news, carried by the store's
 * courier about once a minute, turns a checkout's held use into a counted use, once per order and coupon
 * (coupons-hold-20261124).
 */
export const COURIER = 1;
export const SENDER = "dinkus-commerce";
export const TOPIC = "order.paid";
const BATCH = 50;
const MAX_ITEMS = 100;
const LAST_VISIT = "courier:last-visit";
const BOOKMARK = `courier:after:${encodeURIComponent(SENDER)}:${encodeURIComponent(TOPIC)}`;
const LATE_AFTER_MS = 5 * 60_000;
/** EmDash's sandbox bridge caps invocations at 30 storage+kv calls; 28 leaves 2 reserved calls for PARTIAL/BOOKMARK. */
const BRIDGE_CAP = 30;
const OPS = 28;
/** Finished prefix of the bookmark's page. The courier re-offers that page, so the next tick starts there. */
const PARTIAL = `${BOOKMARK}:partial`;

const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown, max: number): value is string => typeof value === "string" && value.length > 0 && value.length <= max;

/** The coupon part of one paid order, or null when Coupons priced nothing on it. */
export function paidUse(item: unknown): { order: string; email?: string; test: boolean; ref?: string; codes: string[] } | null {
  if (!record(item) || !record(item.data)) return null;
  const data = item.data;
  if (!text(data.orderId, 200) || !Array.isArray(data.addons)) return null;
  const mine = data.addons.find(addon => record(addon) && addon.from === ADDON) as Record<string, unknown> | undefined;
  if (!mine || !Array.isArray(mine.codes)) return null;
  const codes = mine.codes.filter((code): code is string => text(code, 64)).slice(0, 6);
  if (!codes.length) return null;
  return {
    order: data.orderId,
    ...(text(data.email, 254) ? { email: data.email } : {}),
    // An order is a test order unless Commerce says otherwise.
    test: data.test !== false,
    ...(text(mine.ref, 200) ? { ref: mine.ref } : {}),
    codes,
  };
}

function request(route: SandboxedRouteContext): Record<string, unknown> {
  // Over HTTP a private route always carries a signed-in person; the courier calls from the store's own code with none.
  if (route.user) throw new PluginRouteError("COURIER_ONLY", "Only the store's courier may use this door.", 403);
  const input = route.input;
  if (!record(input) || input.courier !== COURIER || typeof input.op !== "string") throw new PluginRouteError("BAD_COURIER_REQUEST", "This is not a courier request.", 400);
  return input;
}

class TransientSettlementError extends Error { override name = "TransientSettlementError"; }
class DeterministicMismatchError extends Error {
  override name = "DeterministicMismatchError";
  constructor(
    readonly reason: QuarantineReason,
    readonly detail: string,
    readonly couponIds?: string[],
  ) {
    super(detail);
  }
}

/** What one batch learned about its ref-less codes, so later orders avoid re-querying unchanged coupons. */
interface Seen {
  code: Map<string, CouponSnapshot | null>;
}

/** Uses persisted so far in this delivery, counted as each write lands so a budget pause mid-order still reports them. */
interface Progress { saved: number; quarantined: number }

const receiptDocKey = async (orderId: string, ref?: string) =>
  `receipt:${await sha256(`${orderId}\0${ref ?? ""}`)}`;

const quarantineDocKey = async (orderId: string, ref?: string) =>
  `quarantine:${await sha256(`${orderId}\0${ref ?? ""}`)}`;

const snapshotFromCoupon = (id: string, coupon: Coupon): CouponSnapshot => ({
  id,
  code: coupon.code,
  version: coupon.version,
  ...(coupon.limit !== undefined ? { limit: coupon.limit } : {}),
  oncePerShopper: coupon.oncePerShopper,
});

function receiptMatchesPayload(
  rec: ReceiptRecord,
  orderId: string,
  ref: string | null,
  emailHash: string | undefined,
  test: boolean,
): boolean {
  return rec.orderId === orderId && rec.ref === ref && rec.emailHash === emailHash && rec.test === test;
}

async function writeQuarantine(
  ctx: PluginContext,
  orderId: string,
  ref: string | null,
  reason: QuarantineReason,
  detail: string,
  emailHash: string | undefined,
  test: boolean,
  at: string,
  couponIds?: string[],
): Promise<void> {
  const key = await quarantineDocKey(orderId, ref ?? undefined);
  const { guesses } = db(ctx);
  const existing = await guesses.getVersioned(key);
  if (existing && isQuarantineRecord(existing.value) && existing.value.reason === reason) return;
  const doc: QuarantineRecord = {
    kind: "quarantine",
    orderId,
    ref,
    reason,
    detail,
    ...(couponIds ? { couponIds } : {}),
    ...(emailHash ? { emailHash } : {}),
    test,
    at,
    until: PINNED_UNTIL,
  };
  const cas = await guesses.compareAndSet(key, existing?.revision ?? null, doc);
  if (!cas.applied) throw new TransientSettlementError("CAS contention persisting quarantine record.");
}

async function writeUsesFromSnapshot(
  ctx: PluginContext,
  snapshot: CouponSnapshot[],
  orderId: string,
  emailHash: string | undefined,
  test: boolean,
  at: string,
  progress: Progress,
): Promise<string[]> {
  const { uses } = db(ctx);
  const writtenIds: string[] = [];
  const seen = new Set<string>();
  for (const item of snapshot) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    writtenIds.push(item.id);
    const useId = `${orderId}:${item.id}`;
    const row = { coupon: item.id, order: orderId, ...(emailHash ? { email: emailHash } : {}), test, at };
    const cas = await uses.compareAndSet(useId, null, row);
    if (cas.applied) {
      progress.saved++;
    } else {
      const existing = await uses.get(useId);
      if (!existing) throw new TransientSettlementError("Use write lost CAS without existing row.");
    }
  }
  return writtenIds;
}

/**
 * Settles one paid order:
 * - Checks receipt first (`D13`, Blocker #5): matching hits finalize any lingering `settling -> idle` envelope
 *   without touching newer generations; conflicting payloads quarantine (`receipt_conflict`).
 * - Ref-backed orders validate exact `(generation, ref)`, `owner.orderId`, and `emailHash` against `CartEnvelope`,
 *   claim `settling`, write `uses` from `couponSnapshot`, delete capacity rows, persist receipt, then transition to `idle`.
 * - Ref-less orders resolve codes to an immutable snapshot first (`D12`), record an explicit anomaly on over-limit
 *   consumption (Blocker #1), persist `uses`, and finalize the standardized empty-ref receipt.
 */
async function settleOrder(
  ctx: PluginContext,
  use: NonNullable<ReturnType<typeof paidUse>>,
  at: string,
  seen: Seen,
  progress: Progress,
): Promise<void> {
  const nowMs = Date.now();
  const emailHash = use.email ? await emailKey(use.email) : undefined;
  const rKey = await receiptDocKey(use.order, use.ref);
  const { guesses, holds, uses } = db(ctx);
  const receiptSnap = await guesses.getVersioned(rKey);

  // 1. Receipt-hit check (D13, Blocker #5).
  if (receiptSnap && isReceiptRecord(receiptSnap.value) && receiptSnap.value.completed) {
    if (!receiptMatchesPayload(receiptSnap.value, use.order, use.ref ?? null, emailHash, use.test)) {
      throw new DeterministicMismatchError("receipt_conflict", "Receipt payload mismatch on replay.");
    }
    if (use.ref) {
      const parsed = parseHoldRef(use.ref);
      if (parsed) {
        const cartKey = cartEnvelopeKey(parsed.cartHash);
        const envSnap = await guesses.getVersioned(cartKey);
        if (envSnap && isCartEnvelope(envSnap.value)) {
          const env = envSnap.value;
          if (env.phase === "settling" && env.generation === parsed.generation && env.currentRef === use.ref) {
            const idle = await guesses.compareAndSet(cartKey, envSnap.revision, toIdleEnvelope(env, nowMs));
            if (!idle.applied) throw new TransientSettlementError("Contention finalizing settling envelope on receipt hit.");
          }
        }
      }
    }
    return;
  }

  // 2. Ref-backed settlement (D12, D13, D14, Blocker #6).
  if (use.ref) {
    const parsed = parseHoldRef(use.ref);
    if (!parsed) {
      throw new DeterministicMismatchError("missing_hold", "Malformed hold reference on paid order.");
    }
    const cartKey = cartEnvelopeKey(parsed.cartHash);
    const envSnap = await guesses.getVersioned(cartKey);
    if (!envSnap || !isCartEnvelope(envSnap.value)) {
      throw new DeterministicMismatchError("missing_hold", "No CartEnvelope found for paid order ref.");
    }
    const env = envSnap.value;
    if (env.generation !== parsed.generation || env.currentRef !== use.ref || env.phase === "idle") {
      throw new DeterministicMismatchError("missing_hold", "CartEnvelope generation or ref does not match paid order.");
    }
    if (env.phase === "pinning") {
      if (!env.leaseUntil || nowMs < Date.parse(env.leaseUntil)) {
        throw new TransientSettlementError("Active foreign pinning lease in progress.");
      }
    } else if (env.phase === "replacing" || env.phase === "releasing" || env.phase === "aborting") {
      if (env.leaseUntil && nowMs < Date.parse(env.leaseUntil)) {
        throw new TransientSettlementError("Active transitional lease in progress.");
      }
    } else if (env.phase === "settling") {
      if (env.owner && env.owner.orderId !== use.order) {
        throw new DeterministicMismatchError("owner_mismatch", `Hold belongs to order ${env.owner.orderId}, not ${use.order}.`);
      }
      // Same-order settling takeover is idempotent and recovers immediately from mid-order budget pauses or crashes.
    }

    if (env.owner && env.owner.orderId !== use.order) {
      throw new DeterministicMismatchError("owner_mismatch", `Hold belongs to order ${env.owner.orderId}, not ${use.order}.`);
    }
    if (env.emailHash !== null && env.emailHash !== (emailHash ?? null)) {
      throw new DeterministicMismatchError("email_mismatch", "Paid order email does not match held email.");
    }
    if (!env.couponSnapshot.length) {
      throw new DeterministicMismatchError("missing_hold", "Held CartEnvelope has empty couponSnapshot.");
    }

    const settleNonce = newNonce();
    const leaseUntil = new Date(nowMs + TRANSITIONAL_LEASE_MS).toISOString();
    const settlingEnv: CartEnvelope = {
      ...env,
      phase: "settling",
      nonce: settleNonce,
      leaseUntil,
      owner: env.owner ?? { orderId: use.order },
      abortTarget: undefined,
      until: leaseUntil,
    };
    const claimed = await guesses.compareAndSet(cartKey, envSnap.revision, settlingEnv);
    if (!claimed.applied) {
      throw new TransientSettlementError("CAS contention claiming settling on CartEnvelope.");
    }

    const couponIds = await writeUsesFromSnapshot(ctx, env.couponSnapshot, use.order, emailHash, use.test, at, progress);
    const rowIds = [...new Set([
      ...envelopeRowIds(use.ref, env.couponSnapshot),
      ...envelopeRowIds(env.pendingRef ?? null, env.pendingSnapshot),
    ])];
    if (rowIds.length) await holds.deleteMany(rowIds);

    const receipt: ReceiptRecord = {
      kind: "receipt",
      completed: true,
      orderId: use.order,
      ref: use.ref,
      ...(emailHash ? { emailHash } : {}),
      test: use.test,
      couponIds,
      couponSnapshot: env.couponSnapshot,
      at,
      until: PINNED_UNTIL,
    };
    const recCas = await guesses.compareAndSet(rKey, receiptSnap?.revision ?? null, receipt);
    if (!recCas.applied) throw new TransientSettlementError("CAS contention writing completion receipt.");

    const idleCas = await guesses.compareAndSet(cartKey, claimed.revision, toIdleEnvelope(env, nowMs));
    if (!idleCas.applied) throw new TransientSettlementError("CAS contention clearing settling envelope to idle.");
    return;
  }

  // 3. Ref-less settlement (Blocker #1, D12, Blocker #5, Blocker #6).
  let snapshot: CouponSnapshot[] = [];
  let receiptRev = receiptSnap?.revision ?? null;
  let alreadyReconciled = false;
  if (receiptSnap && isReceiptRecord(receiptSnap.value) && !receiptSnap.value.completed && receiptSnap.value.couponSnapshot) {
    if (!receiptMatchesPayload(receiptSnap.value, use.order, null, emailHash, use.test)) {
      throw new DeterministicMismatchError("receipt_conflict", "In-flight ref-less receipt payload mismatch.");
    }
    snapshot = receiptSnap.value.couponSnapshot;
    alreadyReconciled = receiptSnap.value.reconciled === true;
  } else {
    const unseenKeys = [...new Set(use.codes.map(keyOf))].filter(k => !seen.code.has(k));
    if (unseenKeys.length === 1) {
      const k = unseenKeys[0]!;
      const code = use.codes.find(c => keyOf(c) === k)!;
      const hit = await findCode(ctx, code);
      seen.code.set(k, hit && hit.id.length <= 64 ? snapshotFromCoupon(hit.id, hit.coupon) : null);
    } else if (unseenKeys.length > 1) {
      const found = await findCodes(ctx, unseenKeys);
      for (const k of unseenKeys) {
        const hit = found.get(k);
        seen.code.set(k, hit ? snapshotFromCoupon(hit.id, hit.coupon) : null);
      }
    }
    const dedup = new Set<string>();
    for (const code of use.codes) {
      const resolved = seen.code.get(keyOf(code));
      if (!resolved) {
        throw new DeterministicMismatchError("unresolvable_refless", `Unresolvable coupon code ${code} on ref-less paid order.`);
      }
      if (!dedup.has(resolved.id)) {
        dedup.add(resolved.id);
        snapshot.push(resolved);
      }
    }

    const pendingReceipt: ReceiptRecord = {
      kind: "receipt",
      completed: false,
      reconciled: use.test || !snapshot.some(s => s.limit !== undefined || s.oncePerShopper),
      orderId: use.order,
      ref: null,
      ...(emailHash ? { emailHash } : {}),
      test: use.test,
      couponIds: snapshot.map(s => s.id),
      couponSnapshot: snapshot,
      at,
      until: PINNED_UNTIL,
    };
    const stagedCas = await guesses.compareAndSet(rKey, receiptRev, pendingReceipt);
    if (!stagedCas.applied) throw new TransientSettlementError("CAS contention persisting ref-less snapshot receipt.");
    receiptRev = stagedCas.revision;
    alreadyReconciled = pendingReceipt.reconciled === true;
  }

  // Blocker #1: Batched externally-committed over-limit reconciliation check (holds strictly before uses).
  if (!alreadyReconciled && !use.test) {
    const limitItems = snapshot.filter(s => s.limit !== undefined);
    const shopperItems = emailHash ? snapshot.filter(s => s.oncePerShopper) : [];
    const limitIds = limitItems.map(s => s.id);
    const shopperIds = shopperItems.map(s => s.id);

    const [holdsPage, shopperHoldsPage] = await Promise.all([
      limitIds.length ? holds.query({ where: { coupon: { in: limitIds }, until: { gt: at } }, limit: 100 }) : Promise.resolve(null),
      shopperIds.length ? holds.query({ where: { coupon: { in: shopperIds }, email: emailHash!, until: { gt: at } }, limit: 100 }) : Promise.resolve(null),
    ]);
    const heldById = new Map<string, number>();
    const shopperHeldById = new Map<string, number>();
    let anyHasMore = Boolean(holdsPage?.hasMore || shopperHoldsPage?.hasMore);

    if (holdsPage && !holdsPage.hasMore) {
      const seenCarts = new Set<string>();
      for (const { data } of holdsPage.items) {
        const pair = `${data.coupon}:${data.cart}`;
        if (!seenCarts.has(pair)) {
          seenCarts.add(pair);
          heldById.set(data.coupon, (heldById.get(data.coupon) ?? 0) + 1);
        }
      }
    } else if (limitIds.length) {
      for (const id of limitIds) heldById.set(id, await holds.count({ coupon: id, until: { gt: at } }));
    }

    if (shopperHoldsPage && !shopperHoldsPage.hasMore) {
      const seenCarts = new Set<string>();
      for (const { data } of shopperHoldsPage.items) {
        const pair = `${data.coupon}:${data.cart}`;
        if (!seenCarts.has(pair)) {
          seenCarts.add(pair);
          shopperHeldById.set(data.coupon, (shopperHeldById.get(data.coupon) ?? 0) + 1);
        }
      }
    } else if (shopperIds.length && emailHash) {
      for (const id of shopperIds) shopperHeldById.set(id, await holds.count({ coupon: id, email: emailHash, until: { gt: at } }));
    }

    const [usesPage, shopperUsesPage] = await Promise.all([
      limitIds.length ? uses.query({ where: { coupon: { in: limitIds }, test: false }, limit: 100 }) : Promise.resolve(null),
      shopperIds.length ? uses.query({ where: { coupon: { in: shopperIds }, email: emailHash!, test: false }, limit: 100 }) : Promise.resolve(null),
    ]);
    if (usesPage?.hasMore || shopperUsesPage?.hasMore) anyHasMore = true;

    const usedById = new Map<string, number>();
    const shopperUsedById = new Map<string, number>();
    if (usesPage && !usesPage.hasMore) {
      for (const { data } of usesPage.items) usedById.set(data.coupon, (usedById.get(data.coupon) ?? 0) + 1);
    } else if (limitIds.length) {
      for (const id of limitIds) usedById.set(id, await uses.count({ coupon: id, test: false }));
    }

    if (shopperUsesPage && !shopperUsesPage.hasMore) {
      for (const { data } of shopperUsesPage.items) shopperUsedById.set(data.coupon, (shopperUsedById.get(data.coupon) ?? 0) + 1);
    } else if (shopperIds.length && emailHash) {
      for (const id of shopperIds) shopperUsedById.set(id, await uses.count({ coupon: id, email: emailHash, test: false }));
    }

    const overLimitIds: string[] = [];
    for (const item of snapshot) {
      let exceeded = false;
      if (item.limit !== undefined && (heldById.get(item.id) ?? 0) + (usedById.get(item.id) ?? 0) >= item.limit) {
        exceeded = true;
      }
      if (!exceeded && item.oncePerShopper && emailHash && (shopperHeldById.get(item.id) ?? 0) + (shopperUsedById.get(item.id) ?? 0) > 0) {
        exceeded = true;
      }
      if (exceeded) overLimitIds.push(item.id);
    }
    if (overLimitIds.length) {
      await writeQuarantine(
        ctx,
        use.order,
        null,
        "refless_over_limit",
        "Externally-committed ref-less order consumed limited coupon at or above capacity.",
        emailHash,
        use.test,
        at,
        overLimitIds,
      );
    }
    if (anyHasMore) {
      const recCas = await guesses.compareAndSet(rKey, receiptRev, {
        kind: "receipt",
        completed: false,
        reconciled: true,
        orderId: use.order,
        ref: null,
        ...(emailHash ? { emailHash } : {}),
        test: use.test,
        couponIds: snapshot.map(s => s.id),
        couponSnapshot: snapshot,
        at,
        until: PINNED_UNTIL,
      });
      if (!recCas.applied) throw new TransientSettlementError("CAS contention persisting reconciled receipt state.");
      receiptRev = recCas.revision;
    }
  }

  const couponIds = await writeUsesFromSnapshot(ctx, snapshot, use.order, emailHash, use.test, at, progress);
  const completedReceipt: ReceiptRecord = {
    kind: "receipt",
    completed: true,
    orderId: use.order,
    ref: null,
    ...(emailHash ? { emailHash } : {}),
    test: use.test,
    couponIds,
    couponSnapshot: snapshot,
    at,
    until: PINNED_UNTIL,
  };
  const finalCas = await guesses.compareAndSet(rKey, receiptRev, completedReceipt);
  if (!finalCas.applied) throw new TransientSettlementError("CAS contention finalizing ref-less receipt.");
}

/** A fingerprint of a finished prefix. Orders appended after it do not change it; an edit inside it does. */
async function tagOf(items: unknown[]): Promise<string> {
  return sha256(JSON.stringify(items));
}

async function partialOf(ctx: PluginContext, after: string | null, items: unknown[]): Promise<{ done: number; revision: string | null }> {
  const found = await ctx.kv.getVersioned<unknown>(PARTIAL);
  const revision = found?.revision ?? null;
  const value = found?.value;
  if (!record(value) || value.after !== after) return { done: 0, revision };
  const done = value.done;
  if (typeof done !== "number" || !Number.isSafeInteger(done) || done < 0 || done > items.length) return { done: 0, revision };
  if (typeof value.prefixTag === "string") {
    return { done: value.prefixTag === await tagOf(items.slice(0, done)) ? done : 0, revision };
  }
  if (typeof value.tag === "string" && value.tag === await tagOf(items)) return { done, revision };
  return { done: 0, revision };
}

/** `POST courier/inbox`: says what Coupons listens to, then takes each batch of paid orders. */
export async function courierInbox(route: SandboxedRouteContext, ctx: PluginContext): Promise<unknown> {
  const input = request(route);
  const gate: Gate = { used: 0, limit: BRIDGE_CAP };
  const inner = metered(ctx, gate);
  if (input.op === "wants") {
    await inner.kv.set(LAST_VISIT, new Date().toISOString());
    const after = await inner.kv.get<unknown>(BOOKMARK);
    return { courier: COURIER, wants: [{ from: SENDER, topic: TOPIC, after: typeof after === "string" ? after : null, limit: BATCH }] };
  }
  if (input.op !== "deliver") throw new PluginRouteError("BAD_COURIER_REQUEST", "An inbox answers \"wants\" and \"deliver\".", 400);
  const { from, topic, items } = input;
  if (from !== SENDER || topic !== TOPIC) throw new PluginRouteError("UNWANTED_TOPIC", "Coupons only takes paid orders from Commerce.", 400);
  if (!Array.isArray(items) || items.length > MAX_ITEMS) throw new PluginRouteError("BAD_COURIER_REQUEST", "A delivery needs at most 100 items.", 400);
  const after = typeof input.after === "string" ? input.after : null, next = typeof input.next === "string" ? input.next : null;

  // Reserve 2 calls for PARTIAL / BOOKMARK finalization.
  gate.limit = OPS - 2;
  const before = await inner.kv.getVersioned<unknown>(BOOKMARK);
  const now = new Date().toISOString();
  const progress: Progress = { saved: 0, quarantined: 0 };
  const partial = await partialOf(inner, after, items);
  let done = partial.done;
  const partialRev = partial.revision;
  const seen: Seen = { code: new Map() };
  let paused = false;

  for (let index = done; index < items.length; index++) {
    const use = paidUse(items[index]);
    if (use) {
      try {
        await settleOrder(inner, use, now, seen, progress);
      } catch (error) {
        if (error instanceof OverBudget || error instanceof TransientSettlementError) {
          paused = true;
          break;
        }
        if (error instanceof DeterministicMismatchError) {
          try {
            const emailHash = use.email ? await emailKey(use.email) : undefined;
            await writeQuarantine(
              inner,
              use.order,
              use.ref ?? null,
              error.reason,
              error.detail,
              emailHash,
              use.test,
              now,
              error.couponIds,
            );
            progress.quarantined++;
          } catch (qErr) {
            if (qErr instanceof OverBudget || qErr instanceof TransientSettlementError) {
              paused = true;
              break;
            }
            throw qErr;
          }
        } else {
          throw error;
        }
      }
    }
    done = index + 1;
  }

  const saved = progress.saved;
  const current = typeof before?.value === "string" ? before.value : null;
  const owns = current === after;
  gate.limit = BRIDGE_CAP;
  if (paused || done < items.length) {
    if (owns) await inner.kv.compareAndSet(PARTIAL, partialRev, { after, done, prefixTag: await tagOf(items.slice(0, done)) });
    return { courier: COURIER, saved, moved: false, ...(progress.quarantined > 0 ? { quarantined: progress.quarantined } : {}) };
  }
  const wantsMove = next !== null && next !== after;
  let moved = false;
  if (owns && wantsMove) moved = (await inner.kv.compareAndSet(BOOKMARK, before?.revision ?? null, next)).applied;
  if (owns && partialRev !== null && (!wantsMove || moved)) await inner.kv.compareAndDelete(PARTIAL, partialRev);
  return { courier: COURIER, saved, moved, ...(progress.quarantined > 0 ? { quarantined: progress.quarantined } : {}) };
}

export interface CourierState { state: "visiting" | "late" | "missing"; lastVisit: string | null }

/** Whether the store's courier is coming by, for the owner's page: without it, paid uses are not counted. */
export async function courierState(ctx: PluginContext, now = Date.now()): Promise<CourierState> {
  const lastVisit = await ctx.kv.get<unknown>(LAST_VISIT);
  if (typeof lastVisit !== "string" || Number.isNaN(Date.parse(lastVisit))) return { state: "missing", lastVisit: null };
  return { state: now - Date.parse(lastVisit) > LATE_AFTER_MS ? "late" : "visiting", lastVisit };
}

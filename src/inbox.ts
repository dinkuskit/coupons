import type { PluginContext, SandboxedRouteContext } from "emdash/plugin";
import { ADDON, HOLD_MS, PluginRouteError } from "./checkout.js";
import {
  deterministicHoldKey,
  findDeterministicSlot,
  isDeterministicHoldRecord,
  markDeterministicHoldConsumed,
  MAX_DETERMINISTIC_HOLD_REF_LENGTH,
  parseDeterministicCheckoutHoldRef,
} from "./holds.js";
import {
  cartEnvelopeKey,
  db,
  emailKey,
  envelopeRowIds,
  findCode,
  findCodes,
  holdSnapshotKey,
  isCartEnvelope,
  isHoldSnapshotRecord,
  isQuarantineRecord,
  isReceiptRecord,
  legacyMarkerKey,
  metered,
  newNonce,
  OverBudget,
  parseHoldRef,
  parseLegacyHoldRef,
  pendingCleanupOf,
  PINNED_UNTIL,
  readCoupons,
  sha256,
  toIdleEnvelope,
  TRANSITIONAL_LEASE_MS,
  type CartEnvelope,
  type CouponSnapshot,
  type Gate,
  type GuessDoc,
  type QuarantineReason,
  type QuarantineRecord,
  type ReceiptReconcileState,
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
    ...(text(mine.ref, MAX_DETERMINISTIC_HOLD_REF_LENGTH) ? { ref: mine.ref } : {}),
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

/** What one batch learned about ref-less codes and legacy coupon IDs, so later orders avoid re-querying unchanged coupons. */
interface Seen {
  code: Map<string, CouponSnapshot | null>;
  coupon: Map<string, boolean>;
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

const LEGACY_SETTLE_MARKER_TTL_MS = 2 * HOLD_MS;

async function consumeDeterministicHold(
  ctx: PluginContext,
  params: Parameters<typeof markDeterministicHoldConsumed>[1],
): Promise<{ linkedHoldRef: string | null }> {
  try {
    return await markDeterministicHoldConsumed(ctx, params);
  } catch (error) {
    if (error instanceof PluginRouteError && error.code === "CONTENTION") {
      throw new TransientSettlementError("CAS contention marking deterministic hold consumed.");
    }
    throw error;
  }
}

async function releaseLinkedRefOnReflessSettle(
  ctx: PluginContext,
  orderId: string,
  linkedHoldRef: string,
  at: string,
  nowMs: number,
): Promise<void> {
  const { guesses, holds } = db(ctx);
  const parsed = parseHoldRef(linkedHoldRef);
  if (parsed) {
    const cartKey = cartEnvelopeKey(parsed.cartHash);
    const snap = await guesses.getVersioned(cartKey);
    if (!snap || !isCartEnvelope(snap.value)) return;
    const env = snap.value;
    if (env.phase === "idle" || env.generation !== parsed.generation || env.currentRef !== linkedHoldRef) return;
    if (env.owner && env.owner.orderId !== orderId) return;
    const rowIds = [...new Set([
      ...envelopeRowIds(linkedHoldRef, env.couponSnapshot),
      ...envelopeRowIds(env.pendingRef ?? null, env.pendingSnapshot),
      ...pendingCleanupOf(env),
    ])];
    if (rowIds.length) await holds.deleteMany(rowIds);
    await guesses.compareAndSet(cartKey, snap.revision, toIdleEnvelope(env, nowMs));
    return;
  }
  const legacyCoupons = parseLegacyHoldRef(linkedHoldRef);
  if (!legacyCoupons) return;
  const page = await holds.query({ where: { ref: linkedHoldRef }, limit: 20 });
  const base = Number.isNaN(Date.parse(at)) ? nowMs : Date.parse(at);
  await guesses.put(await legacyMarkerKey(linkedHoldRef), {
    wrong: 0,
    blocked: false,
    until: new Date(base + LEGACY_SETTLE_MARKER_TTL_MS).toISOString(),
    marker: { state: "settled", orderId, at },
  });
  for (const { id } of page.items) {
    const current = await holds.getVersioned(id);
    if (current?.value.ref === linkedHoldRef && (!current.value.pinned || current.value.pinned.orderId === orderId)) {
      await holds.compareAndDelete(id, current.revision);
    }
  }
}

async function settleLegacyOrder(
  ctx: PluginContext,
  use: NonNullable<ReturnType<typeof paidUse>>,
  legacyCoupons: string[],
  emailHash: string | undefined,
  at: string,
  seen: Seen,
  progress: Progress,
  rKey: string,
  receiptSnap: { value: GuessDoc; revision: string } | null,
  refOverride?: string,
  deterministicMeta?: { generation: number; holdRef: string } | null,
): Promise<void> {
  const { guesses, holds, uses } = db(ctx);
  const ref = refOverride ?? use.ref!;
  const receiptRef = use.ref ?? ref;
  // 1. Inspect any live legacy holds BEFORE writing uses so foreign pinned holds or email mismatches quarantine cleanly.
  const page = await holds.query({ where: { ref }, limit: 20 });
  let hasPinned = false;
  let linkedDet = deterministicMeta ?? null;
  for (const { data } of page.items) {
    if (data.pinned && data.pinned.orderId !== use.order) {
      throw new DeterministicMismatchError("owner_mismatch", `Legacy hold belongs to order ${data.pinned.orderId}, not ${use.order}.`);
    }
    if (data.email !== undefined && data.email !== (emailHash ?? null)) {
      throw new DeterministicMismatchError("email_mismatch", "Paid order email does not match legacy held email.");
    }
    if (data.pinned) {
      hasPinned = true;
      if (!linkedDet && data.pinned.deterministicRef) {
        linkedDet = { holdRef: data.pinned.deterministicRef, generation: data.pinned.deterministicGeneration ?? 0 };
      }
    }
  }

  // 2. Verify coupon IDs named in the legacy ref exist (cached across the batch so tall upgrades stay within Gate(30)).
  const unseen = legacyCoupons.filter(id => !seen.coupon.has(id));
  if (unseen.length) {
    const found = await readCoupons(ctx, unseen);
    for (const id of unseen) seen.coupon.set(id, found.has(id));
  }
  const validIds = legacyCoupons.filter(id => seen.coupon.get(id));
  if (!validIds.length) {
    throw new DeterministicMismatchError("missing_hold", "Legacy hold reference names no existing coupons.");
  }

  // 3. Write deterministic paid uses (idempotent on pre-upgrade already-counted uses).
  for (const id of validIds) {
    const row = { coupon: id, order: use.order, ...(emailHash ? { email: emailHash } : {}), test: use.test, at };
    if ((await uses.compareAndSet(`${use.order}:${id}`, null, row)).applied) progress.saved++;
  }

  // 4. Fence delayed holds/pin if pinned, and conditionally delete only rows still owned by this exact legacy ref.
  let markedSettled = false;
  const markSettled = async () => {
    if (markedSettled) return;
    markedSettled = true;
    const base = Number.isNaN(Date.parse(at)) ? Date.now() : Date.parse(at);
    const markerUntil = new Date(base + LEGACY_SETTLE_MARKER_TTL_MS).toISOString();
    await guesses.put(await legacyMarkerKey(ref), {
      wrong: 0,
      blocked: false,
      until: markerUntil,
      marker: { state: "settled", orderId: use.order, at },
    });
  };
  if (hasPinned) await markSettled();
  for (const { id } of page.items) {
    const current = await holds.getVersioned(id);
    if (current?.value.ref === ref) {
      if (current.value.pinned) {
        if (current.value.pinned.orderId !== use.order) continue;
        await markSettled();
      }
      await holds.compareAndDelete(id, current.revision);
    }
  }

  if (linkedDet || hasPinned || !use.test || page.items.length === 0) {
    await consumeDeterministicHold(ctx, {
      orderId: use.order,
      generation: linkedDet?.generation ?? null,
      holdRef: linkedDet?.holdRef ?? null,
      linkedHoldRef: ref,
      operationKey: use.order,
      committedAt: at,
    });
  }

  // 5. Persist completion receipt so future replays and holds/release see settled: true in O(1).
  const receipt: ReceiptRecord = {
    kind: "receipt",
    completed: true,
    orderId: use.order,
    ref: receiptRef,
    ...(ref !== receiptRef ? { linkedHoldRef: ref } : {}),
    ...(emailHash ? { emailHash } : {}),
    test: use.test,
    couponIds: validIds,
    at,
    until: PINNED_UNTIL,
  };
  const recCas = await guesses.compareAndSet(rKey, receiptSnap?.revision ?? null, receipt);
  if (!recCas.applied) throw new TransientSettlementError("CAS contention writing legacy completion receipt.");
}

async function settleCartEnvelopeOrder(
  ctx: PluginContext,
  use: NonNullable<ReturnType<typeof paidUse>>,
  targetRef: string,
  parsed: { cartHash: string; generation: number },
  emailHash: string | undefined,
  at: string,
  nowMs: number,
  progress: Progress,
  rKey: string,
  receiptSnap: { value: GuessDoc; revision: string } | null,
  deterministicMeta: { generation: number; holdRef: string } | null,
): Promise<void> {
  const { guesses, holds } = db(ctx);
  const receiptRef = use.ref ?? targetRef;
  const cartKey = cartEnvelopeKey(parsed.cartHash);
  const envSnap = await guesses.getVersioned(cartKey);
  const liveEnv = envSnap && isCartEnvelope(envSnap.value) ? envSnap.value : null;
  const matchesLiveEnv = Boolean(
    liveEnv && liveEnv.generation === parsed.generation && liveEnv.currentRef === targetRef && liveEnv.phase !== "idle",
  );

  if (!matchesLiveEnv) {
    // Late payment after expiry+sweep, replacement, or release: resolve from immutable per-ref snap:<ref>
    // without ever modifying CartEnvelope or any newer generation's capacity rows.
    const snapDoc = await guesses.get(holdSnapshotKey(targetRef));
    if (
      !snapDoc ||
      !isHoldSnapshotRecord(snapDoc) ||
      snapDoc.ref !== targetRef ||
      snapDoc.cartHash !== parsed.cartHash ||
      snapDoc.generation !== parsed.generation ||
      !snapDoc.couponSnapshot.length
    ) {
      throw new DeterministicMismatchError("missing_hold", "No CartEnvelope or hold snapshot found for paid order ref.");
    }
    if (snapDoc.emailHash !== null && snapDoc.emailHash !== (emailHash ?? null)) {
      throw new DeterministicMismatchError("email_mismatch", "Paid order email does not match held email.");
    }
    const couponIds = await writeUsesFromSnapshot(ctx, snapDoc.couponSnapshot, use.order, emailHash, use.test, at, progress);
    const deadRowIds = envelopeRowIds(targetRef, snapDoc.couponSnapshot);
    if (deadRowIds.length) await holds.deleteMany(deadRowIds);

    if (deterministicMeta || !use.test) {
      await consumeDeterministicHold(ctx, {
        orderId: use.order,
        generation: deterministicMeta?.generation ?? null,
        holdRef: deterministicMeta?.holdRef ?? null,
        linkedHoldRef: targetRef,
        operationKey: use.order,
        committedAt: at,
      });
    }

    const receipt: ReceiptRecord = {
      kind: "receipt",
      completed: true,
      orderId: use.order,
      ref: receiptRef,
      ...(targetRef !== receiptRef ? { linkedHoldRef: targetRef } : {}),
      ...(emailHash ? { emailHash } : {}),
      test: use.test,
      couponIds,
      couponSnapshot: snapDoc.couponSnapshot,
      at,
      until: PINNED_UNTIL,
    };
    const recCas = await guesses.compareAndSet(rKey, receiptSnap?.revision ?? null, receipt);
    if (!recCas.applied) throw new TransientSettlementError("CAS contention writing late completion receipt.");
    return;
  }

  const env = liveEnv!;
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
  const claimed = await guesses.compareAndSet(cartKey, envSnap!.revision, settlingEnv);
  if (!claimed.applied) {
    throw new TransientSettlementError("CAS contention claiming settling on CartEnvelope.");
  }

  const couponIds = await writeUsesFromSnapshot(ctx, env.couponSnapshot, use.order, emailHash, use.test, at, progress);
  const rowIds = [...new Set([
    ...envelopeRowIds(targetRef, env.couponSnapshot),
    ...envelopeRowIds(env.pendingRef ?? null, env.pendingSnapshot),
    ...pendingCleanupOf(env),
  ])];
  if (rowIds.length) await holds.deleteMany(rowIds);

  const detRef = deterministicMeta?.holdRef ?? env.owner?.deterministicRef ?? null;
  const detGen = deterministicMeta?.generation ?? env.owner?.deterministicGeneration ?? null;
  if (detRef !== null || env.owner !== null || !use.test) {
    await consumeDeterministicHold(ctx, {
      orderId: use.order,
      generation: detGen,
      holdRef: detRef,
      linkedHoldRef: targetRef,
      operationKey: use.order,
      committedAt: at,
    });
  }

  const receipt: ReceiptRecord = {
    kind: "receipt",
    completed: true,
    orderId: use.order,
    ref: receiptRef,
    ...(targetRef !== receiptRef ? { linkedHoldRef: targetRef } : {}),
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
}

/**
 * Settles one paid order:
 * - Checks receipt first (`D13`, Blocker #5): matching hits finalize any lingering `settling -> idle` envelope
 *   without touching newer generations; conflicting payloads quarantine (`receipt_conflict`).
 * - Ref-backed orders (`dkh1:coupon:...`, `h1...`, and legacy `h_...`) validate ownership, generation fencing,
 *   and `emailHash`, settle capacity rows, and atomically mark any linked/matching deterministic hold `consumed`.
 * - Ref-less orders resolve codes to an immutable snapshot first (`D12`), checkpoint over-limit reconciliation
 *   across ticks when queries overflow, record an explicit anomaly on over-limit consumption, persist `uses`,
 *   mark any active deterministic hold `consumed`, and finalize the completion receipt.
 */
async function settleOrder(
  ctx: PluginContext,
  gate: Gate,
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
      let targetHoldRef: string | null = null;
      let parsed = parseHoldRef(use.ref);
      if (parsed) {
        targetHoldRef = use.ref;
      } else {
        const parsedDhold = parseDeterministicCheckoutHoldRef(use.ref);
        if (parsedDhold && parsedDhold.orderId === use.order) {
          let candidate: string | null = typeof receiptSnap.value.linkedHoldRef === "string"
            ? receiptSnap.value.linkedHoldRef
            : null;
          if (candidate === null) {
            const dSnap = await guesses.get(await deterministicHoldKey(use.order, "coupon"));
            const existingDhold = isDeterministicHoldRecord(dSnap) ? dSnap : null;
            const slot = findDeterministicSlot(existingDhold, parsedDhold.generation);
            const pendingLink = existingDhold?.pendingLinks?.find(p => p.generation === parsedDhold.generation);
            candidate = slot?.linkedHoldRef ?? pendingLink?.linkedHoldRef ?? null;
          }
          if (candidate) {
            parsed = parseHoldRef(candidate);
            if (parsed) targetHoldRef = candidate;
          }
        }
      }
      if (parsed && targetHoldRef) {
        const cartKey = cartEnvelopeKey(parsed.cartHash);
        const envSnap = await guesses.getVersioned(cartKey);
        if (envSnap && isCartEnvelope(envSnap.value)) {
          const env = envSnap.value;
          if (
            env.phase === "settling" &&
            env.generation === parsed.generation &&
            env.currentRef === targetHoldRef &&
            (!env.owner || env.owner.orderId === use.order)
          ) {
            const pending = pendingCleanupOf(env);
            if (pending.length) await holds.deleteMany(pending);
            const idle = await guesses.compareAndSet(cartKey, envSnap.revision, toIdleEnvelope(env, nowMs));
            if (!idle.applied) throw new TransientSettlementError("Contention finalizing settling envelope on receipt hit.");
          }
        }
      }
    }
    return;
  }

  let deterministicTarget: { generation: number; holdRef: string } | null = null;

  // 2. Ref-backed settlement (Part 2 dkh1:coupon:..., Part 1 CartEnvelope h1., and legacy h_ compatibility).
  if (use.ref) {
    const parsedDhold = parseDeterministicCheckoutHoldRef(use.ref);
    if (parsedDhold) {
      if (parsedDhold.orderId !== use.order) {
        throw new DeterministicMismatchError("owner_mismatch", `Deterministic hold belongs to order ${parsedDhold.orderId}, not ${use.order}.`);
      }
      const dSnap = await guesses.get(await deterministicHoldKey(use.order, "coupon"));
      const existingDhold = isDeterministicHoldRecord(dSnap) ? dSnap : null;
      const slot = findDeterministicSlot(existingDhold, parsedDhold.generation);
      const pendingLink = existingDhold?.pendingLinks?.find(p => p.generation === parsedDhold.generation);
      if (
        existingDhold &&
        existingDhold.currentGeneration >= 0 &&
        parsedDhold.generation < existingDhold.currentGeneration &&
        (!slot || slot.status !== "consumed")
      ) {
        throw new DeterministicMismatchError("owner_mismatch", "Paid order names a stale checkout hold generation.");
      }
      if (
        existingDhold &&
        existingDhold.currentGeneration >= 0 &&
        existingDhold.status === "pinned" &&
        parsedDhold.generation !== existingDhold.currentGeneration
      ) {
        throw new DeterministicMismatchError("owner_mismatch", "Paid order generation does not match active pinned hold.");
      }
      deterministicTarget = { generation: parsedDhold.generation, holdRef: use.ref };
      const linkedHoldRef = slot?.linkedHoldRef ?? pendingLink?.linkedHoldRef ?? null;
      if (linkedHoldRef) {
        const linkedParsed = parseHoldRef(linkedHoldRef);
        if (linkedParsed) {
          await settleCartEnvelopeOrder(ctx, use, linkedHoldRef, linkedParsed, emailHash, at, nowMs, progress, rKey, receiptSnap, deterministicTarget);
          return;
        }
        const linkedLegacy = parseLegacyHoldRef(linkedHoldRef);
        if (!linkedLegacy) {
          throw new DeterministicMismatchError("missing_hold", "Malformed linked hold reference on deterministic hold.");
        }
        await settleLegacyOrder(ctx, use, linkedLegacy, emailHash, at, seen, progress, rKey, receiptSnap, linkedHoldRef, deterministicTarget);
        return;
      }
    } else {
      const parsed = parseHoldRef(use.ref);
      if (!parsed) {
        const legacyCoupons = parseLegacyHoldRef(use.ref);
        if (!legacyCoupons) {
          throw new DeterministicMismatchError("missing_hold", "Malformed hold reference on paid order.");
        }
        await settleLegacyOrder(ctx, use, legacyCoupons, emailHash, at, seen, progress, rKey, receiptSnap);
        return;
      }
      await settleCartEnvelopeOrder(ctx, use, use.ref, parsed, emailHash, at, nowMs, progress, rKey, receiptSnap, null);
      return;
    }
  }

  // 3. Ref-less (and unlinked dkh1:) settlement (Blocker #1, D12, Blocker #5, Blocker #6, and bounded cross-tick checkpointed reconciliation).
  const expectedReceiptRef = use.ref ?? null;
  let snapshot: CouponSnapshot[] = [];
  let receiptRev = receiptSnap?.revision ?? null;
  let alreadyReconciled = false;
  let reconcileState: ReceiptReconcileState | undefined = undefined;
  if (receiptSnap && isReceiptRecord(receiptSnap.value) && !receiptSnap.value.completed && receiptSnap.value.couponSnapshot) {
    if (!receiptMatchesPayload(receiptSnap.value, use.order, expectedReceiptRef, emailHash, use.test)) {
      throw new DeterministicMismatchError("receipt_conflict", "In-flight ref-less receipt payload mismatch.");
    }
    snapshot = receiptSnap.value.couponSnapshot;
    alreadyReconciled = receiptSnap.value.reconciled === true;
    reconcileState = receiptSnap.value.reconcile;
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
      ref: expectedReceiptRef,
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

  // Blocker #1 + P1 #3: Batched + checkpointed over-limit reconciliation check (holds strictly before uses).
  if (!alreadyReconciled && !use.test) {
    const checkpointPending = async (nextState: { reconciled: boolean; reconcile?: ReceiptReconcileState }) => {
      const nextDoc: ReceiptRecord = {
        kind: "receipt",
        completed: false,
        reconciled: nextState.reconciled,
        ...(nextState.reconcile ? { reconcile: nextState.reconcile } : {}),
        orderId: use.order,
        ref: expectedReceiptRef,
        ...(emailHash ? { emailHash } : {}),
        test: use.test,
        couponIds: snapshot.map(s => s.id),
        couponSnapshot: snapshot,
        at,
        until: PINNED_UNTIL,
      };
      const recCas = await guesses.compareAndSet(rKey, receiptRev, nextDoc);
      if (!recCas.applied) throw new TransientSettlementError("CAS contention persisting reconciled receipt state.");
      receiptRev = recCas.revision;
    };

    const heldById = new Map<string, number>();
    const shopperHeldById = new Map<string, number>();
    const usedById = new Map<string, number>();
    const shopperUsedById = new Map<string, number>();
    let globalHoldsExact = false;
    let shopperHoldsExact = false;
    let globalUsesExact = false;
    let shopperUsesExact = false;
    let anyOverflow = Boolean(reconcileState);

    let idx = reconcileState ? Math.max(0, Math.min(reconcileState.idx, snapshot.length)) : 0;
    const overLimitSet = new Set<string>(reconcileState?.overLimit ?? []);

    if (!reconcileState) {
      const limitIds = snapshot.filter(s => s.limit !== undefined).map(s => s.id);
      const shopperIds = emailHash ? snapshot.filter(s => s.oncePerShopper).map(s => s.id) : [];

      // Phase 1 (Holds ONLY): finish batched active-hold queries before any uses query starts.
      const [holdsPage, shopperHoldsPage] = await Promise.all([
        limitIds.length ? holds.query({ where: { coupon: { in: limitIds }, until: { gt: at } }, limit: 100 }) : Promise.resolve(null),
        shopperIds.length ? holds.query({ where: { coupon: { in: shopperIds }, email: emailHash!, until: { gt: at } }, limit: 100 }) : Promise.resolve(null),
      ]);

      if (!limitIds.length || (holdsPage && !holdsPage.hasMore)) {
        globalHoldsExact = true;
        if (holdsPage) {
          const seenCarts = new Set<string>();
          for (const { data } of holdsPage.items) {
            const pair = `${data.coupon}:${data.cart}`;
            if (!seenCarts.has(pair)) {
              seenCarts.add(pair);
              heldById.set(data.coupon, (heldById.get(data.coupon) ?? 0) + 1);
            }
          }
        }
      } else {
        anyOverflow = true;
      }

      if (!shopperIds.length || (shopperHoldsPage && !shopperHoldsPage.hasMore)) {
        shopperHoldsExact = true;
        if (shopperHoldsPage) {
          const seenCarts = new Set<string>();
          for (const { data } of shopperHoldsPage.items) {
            const pair = `${data.coupon}:${data.cart}`;
            if (!seenCarts.has(pair)) {
              seenCarts.add(pair);
              shopperHeldById.set(data.coupon, (shopperHeldById.get(data.coupon) ?? 0) + 1);
            }
          }
        }
      } else {
        anyOverflow = true;
      }

      // Phase 2 (Uses ONLY): only run batched uses queries when ALL holds queries completed without overflow
      // so holds are strictly read before uses for every coupon.
      if (globalHoldsExact && shopperHoldsExact) {
        const [usesPage, shopperUsesPage] = await Promise.all([
          limitIds.length ? uses.query({ where: { coupon: { in: limitIds }, test: false }, limit: 100 }) : Promise.resolve(null),
          shopperIds.length ? uses.query({ where: { coupon: { in: shopperIds }, email: emailHash!, test: false }, limit: 100 }) : Promise.resolve(null),
        ]);
        if (!limitIds.length || (usesPage && !usesPage.hasMore)) {
          globalUsesExact = true;
          if (usesPage) {
            for (const { data } of usesPage.items) usedById.set(data.coupon, (usedById.get(data.coupon) ?? 0) + 1);
          }
        } else {
          anyOverflow = true;
        }
        if (!shopperIds.length || (shopperUsesPage && !shopperUsesPage.hasMore)) {
          shopperUsesExact = true;
          if (shopperUsesPage) {
            for (const { data } of shopperUsesPage.items) shopperUsedById.set(data.coupon, (shopperUsedById.get(data.coupon) ?? 0) + 1);
          }
        } else {
          anyOverflow = true;
        }
      }
    }

    const startIdx = idx;
    while (idx < snapshot.length) {
      const item = snapshot[idx]!;
      const needGlobalHold = item.limit !== undefined && !globalHoldsExact;
      const needShopperHold = Boolean(item.oncePerShopper && emailHash && !shopperHoldsExact);
      const needGlobalUse = item.limit !== undefined && !globalUsesExact;
      const needShopperUse = Boolean(item.oncePerShopper && emailHash && !shopperUsesExact);
      const maxCalls = (needGlobalHold ? 1 : 0) + (needShopperHold ? 1 : 0) + (needGlobalUse ? 1 : 0) + (needShopperUse ? 1 : 0);

      // Reserve 1 call to checkpoint progress before hitting gate.limit so saturated orders always advance forward.
      if (maxCalls > 0 && gate.used + maxCalls + 1 > gate.limit) {
        if (idx > startIdx || (!reconcileState && anyOverflow && gate.used + 1 <= gate.limit)) {
          await checkpointPending({ reconciled: false, reconcile: { idx, overLimit: [...overLimitSet] } });
        }
        throw new OverBudget();
      }

      // Per-coupon holds strictly before uses.
      let held = 0;
      let shopperHeld = 0;
      if (item.limit !== undefined) {
        held = globalHoldsExact
          ? (heldById.get(item.id) ?? 0)
          : await holds.count({ coupon: item.id, until: { gt: at } });
      }
      if (item.oncePerShopper && emailHash) {
        shopperHeld = shopperHoldsExact
          ? (shopperHeldById.get(item.id) ?? 0)
          : await holds.count({ coupon: item.id, email: emailHash, until: { gt: at } });
      }

      let exceeded = false;
      if (item.limit !== undefined) {
        if (held >= item.limit) {
          exceeded = true;
        } else {
          const used = globalUsesExact
            ? (usedById.get(item.id) ?? 0)
            : await uses.count({ coupon: item.id, test: false });
          if (held + used >= item.limit) exceeded = true;
        }
      }
      if (!exceeded && item.oncePerShopper && emailHash) {
        if (shopperHeld > 0) {
          exceeded = true;
        } else {
          const shopperUsed = shopperUsesExact
            ? (shopperUsedById.get(item.id) ?? 0)
            : await uses.count({ coupon: item.id, email: emailHash, test: false });
          if (shopperUsed > 0) exceeded = true;
        }
      }
      if (exceeded) overLimitSet.add(item.id);
      idx++;
    }

    const overLimitIds = [...overLimitSet];
    if (overLimitIds.length) {
      const neededForFinish = anyOverflow ? 3 : 2;
      if (gate.used + neededForFinish > gate.limit) {
        if (anyOverflow && gate.used + 1 <= gate.limit) {
          await checkpointPending({ reconciled: false, reconcile: { idx: snapshot.length, overLimit: overLimitIds } });
        }
        throw new OverBudget();
      }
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
    if (anyOverflow) {
      await checkpointPending({ reconciled: true });
    }
  }

  const couponIds = await writeUsesFromSnapshot(ctx, snapshot, use.order, emailHash, use.test, at, progress);
  const consumedDet = await consumeDeterministicHold(ctx, {
    orderId: use.order,
    generation: deterministicTarget?.generation ?? null,
    holdRef: deterministicTarget?.holdRef ?? null,
    linkedHoldRef: null,
    operationKey: use.order,
    committedAt: at,
  });
  if (consumedDet.linkedHoldRef) {
    await releaseLinkedRefOnReflessSettle(ctx, use.order, consumedDet.linkedHoldRef, at, nowMs);
  }
  const completedReceipt: ReceiptRecord = {
    kind: "receipt",
    completed: true,
    orderId: use.order,
    ref: expectedReceiptRef,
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
  const seen: Seen = { code: new Map(), coupon: new Map() };
  let paused = false;

  for (let index = done; index < items.length; index++) {
    const use = paidUse(items[index]);
    if (use) {
      try {
        await settleOrder(inner, gate, use, now, seen, progress);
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

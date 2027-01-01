// The store's own coupon records, in the plugin's storage (coupons-plugin-home-20261124).
import type { PluginContext } from "emdash/plugin";
import { DEFAULT_ZONE, validZone } from "./dates.js";
import type { DeterministicHoldRecord } from "./holds.js";
import { isCoupon, keyOf, type Coupon, type Terms } from "./terms.js";

/** Sentinel `until` value for pinned holds, receipts, and quarantine records so TTL sweeps retain them. */
export const PINNED_UNTIL = "9999-12-31T23:59:59.999Z";
/** Positive inter-worker clock-skew margin (ms) enforced before committing a pin (D9). */
export const CLOCK_SKEW_MARGIN_MS = 5_000;
/** Lease duration (ms) for transitional CartEnvelope states (`replacing`, `pinning`, `releasing`, `settling`, `aborting`). */
export const TRANSITIONAL_LEASE_MS = 30_000;

/** Snapshot of one held coupon captured on CartEnvelope so settlement never loses renamed/deleted coupons. */
export interface CouponSnapshot {
  id: string;
  code: string;
  version: number;
  limit?: number;
  oncePerShopper: boolean;
}

export interface EnvelopeOwner {
  orderId: string;
  attemptId?: string;
  operationKey?: string;
  deterministicRef?: string;
  deterministicGeneration?: number;
}

export type EnvelopePhase =
  | "idle"
  | "replacing"
  | "open"
  | "pinning"
  | "pinned"
  | "releasing"
  | "settling"
  | "aborting";

/** Authoritative revisioned checkout lifecycle, ownership, and lineage document stored in `guesses['cart:' + cartHash]`. */
export interface CartEnvelope {
  kind: "cart";
  cart: string;
  generation: number;
  lastGen?: number;
  /** True only after pre-upgrade legacy `h_` holds and `lineage:` state have been checked/imported for this cart. */
  legacyImported?: boolean;
  phase: EnvelopePhase;
  nonce: string | null;
  currentRef: string | null;
  pendingRef: string | null;
  emailHash: string | null;
  pendingEmailHash?: string | null;
  holdDeadline: string | null;
  pendingHoldDeadline?: string | null;
  leaseUntil: string | null;
  couponSnapshot: CouponSnapshot[];
  pendingSnapshot?: CouponSnapshot[];
  /** Fixed 60-minute coupon lineage deadlines (Unix seconds) for this cart, mutated only on commit. */
  lineage: Record<string, number>;
  owner: EnvelopeOwner | null;
  abortTarget?: "open" | "idle";
  /** Obsolete hold row IDs awaiting physical deletion after commit or idle transition. */
  pendingCleanup?: string[];
  /** Embedded per-cart wrong-code / email-probe throttling counters. */
  wrong: number;
  blocked: boolean;
  guessUntil?: string;
  emailProbes?: number;
  emails?: string[];
  /** Indexed TTL field for bounded sweep scanning. */
  until: string;
}

/** Legacy pin metadata attached to pre-upgrade `h_` hold rows. */
export interface LegacyHoldPin {
  orderId: string;
  attemptId: string;
  operationKey: string;
  pinnedAt: string;
  holdUntil: string;
  deadlineAt?: number;
  deterministicRef?: string;
  deterministicGeneration?: number;
}

/** Legacy hold lifecycle marker stored in `guesses['marker:' + sha256(ref)]` for pre-upgrade `h_` holds. */
export interface LegacyHoldMarker {
  state: "pinned" | "released" | "settled" | "replaced";
  orderId: string;
  attemptId?: string;
  operationKey?: string;
  at: string;
}

/** Per-connection wrong-code and email-probe throttling document (and legacy lineage/marker rows). */
export interface ConnectionGuess {
  kind?: "connection";
  wrong: number;
  blocked: boolean;
  until: string;
  emailProbes?: number;
  emails?: string[];
  lineage?: Record<string, number>;
  marker?: LegacyHoldMarker;
}

/** Immutable per-ref coupon snapshot persisted on hold commit so late payments survive expiry, sweep, replacement, or release. */
export interface HoldSnapshotRecord {
  kind: "snap";
  ref: string;
  cartHash: string;
  generation: number;
  emailHash: string | null;
  couponSnapshot: CouponSnapshot[];
  until: string;
}

/** Bounded per-coupon checkpoint persisted inside an in-flight ref-less receipt when reconciliation queries overflow. */
export interface ReceiptReconcileState {
  idx: number;
  overLimit: string[];
}

/** Durable settlement completion (or in-flight ref-less snapshot) receipt stored in `guesses['receipt:' + hash]`. */
export interface ReceiptRecord {
  kind: "receipt";
  completed: boolean;
  reconciled?: boolean;
  reconcile?: ReceiptReconcileState;
  orderId: string;
  ref: string | null;
  linkedHoldRef?: string;
  emailHash?: string;
  test: boolean;
  couponIds: string[];
  couponSnapshot?: CouponSnapshot[];
  at: string;
  until: string;
}

export type QuarantineReason =
  | "owner_mismatch"
  | "email_mismatch"
  | "missing_hold"
  | "unresolvable_refless"
  | "receipt_conflict"
  | "refless_over_limit";

/** Durable quarantine/anomaly record stored in `guesses['quarantine:' + hash]`. */
export interface QuarantineRecord {
  kind: "quarantine";
  orderId: string;
  ref: string | null;
  reason: QuarantineReason;
  detail: string;
  couponIds?: string[];
  emailHash?: string;
  test: boolean;
  at: string;
  until: string;
}

export type GuessDoc = CartEnvelope | ConnectionGuess | HoldSnapshotRecord | ReceiptRecord | QuarantineRecord | DeterministicHoldRecord;

/** Generation-scoped capacity projection row in `holds['${ref}:${couponId}']` (D5), or legacy pre-upgrade `holds['${cart}:${couponId}']`. */
export interface Hold {
  coupon: string;
  cart: string;
  ref: string;
  email?: string;
  until: string;
  pinned?: LegacyHoldPin;
}

/** One paid order's use of one coupon. Test orders are kept but never count toward a limit. */
export interface Use {
  coupon: string;
  order: string;
  email?: string;
  test: boolean;
  at: string;
}

interface Collection<T> {
  get(id: string): Promise<T | null>;
  getMany(ids: string[]): Promise<Map<string, T>>;
  put(id: string, data: T): Promise<void>;
  putMany(items: { id: string; data: T }[]): Promise<void>;
  delete(id: string): Promise<boolean>;
  deleteMany(ids: string[]): Promise<number>;
  count(where?: Record<string, unknown>): Promise<number>;
  getVersioned(id: string): Promise<{ value: T; revision: string } | null>;
  compareAndSet(id: string, expectedRevision: string | null, data: T): Promise<{ applied: true; revision: string } | { applied: false }>;
  compareAndDelete(id: string, expectedRevision: string): Promise<{ applied: boolean }>;
  query(options?: { where?: Record<string, unknown>; orderBy?: Record<string, "asc" | "desc">; limit?: number; cursor?: string }):
    Promise<{ items: { id: string; data: T }[]; cursor?: string; hasMore: boolean }>;
}
interface Collections {
  coupons: Collection<Coupon>;
  holds: Collection<Hold>;
  uses: Collection<Use>;
  guesses: Collection<GuessDoc>;
}
export const db = (ctx: PluginContext) => ctx.storage as unknown as Collections;

/** Every call under one invocation counts against its bridge budget, and the call past it stops cleanly. */
export interface Gate { used: number; limit: number; reserve?: () => number }
export class OverBudget extends Error { override name = "OverBudget"; }

export function requireBudget(gate: Gate, calls: number): void {
  const reserved = gate.reserve ? gate.reserve() : 0;
  if (gate.used + calls + reserved > gate.limit) throw new OverBudget();
}

const isCollection = (value: unknown): value is object => {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as { get?: unknown; query?: unknown };
  return typeof candidate.get === "function" && typeof candidate.query === "function";
};

/** The same context counting its own calls, so a tall batch or checkout stops before the bridge cap fails it. */
export function metered(ctx: PluginContext, gate: Gate): PluginContext {
  const hit = (run: () => Promise<unknown>): Promise<unknown> => {
    requireBudget(gate, 1);
    gate.used++;
    return run();
  };
  const wrap = (owner: object): object => new Proxy(owner, {
    get: (target, prop) => {
      const value: unknown = (target as Record<string | symbol, unknown>)[prop];
      return typeof value === "function"
        ? (...args: unknown[]) => hit(() => (value as (...a: unknown[]) => Promise<unknown>).apply(target, args))
        : value;
    },
  });
  const inner = Object.assign(Object.create(Object.getPrototypeOf(ctx)), ctx) as PluginContext;
  // Workerd's storage is a proxy that creates a collection on access and has no enumerable keys.
  // Wrapping each collection the first time it is read keeps symbols and non-collection properties as they are.
  const cached = new Map<string, object>();
  inner.storage = new Proxy(ctx.storage, {
    get: (target, prop) => {
      if (typeof prop === "symbol") return (target as Record<symbol, unknown>)[prop];
      const found = cached.get(prop);
      if (found) return found;
      const value: unknown = (target as Record<string, unknown>)[prop];
      if (!isCollection(value)) return value;
      const wrapped = wrap(value);
      cached.set(prop, wrapped);
      return wrapped;
    },
  }) as PluginContext["storage"];
  inner.kv = wrap(ctx.kv as object) as PluginContext["kv"];
  return inner;
}

export const ZONE_KEY = "settings:timeZone";

/** The store's time zone, which every coupon's days are in; Eastern until the owner picks one. */
export async function storeZone(ctx: PluginContext): Promise<string> {
  const zone = await ctx.kv.get<unknown>(ZONE_KEY);
  return typeof zone === "string" && validZone(zone) ? zone : DEFAULT_ZONE;
}

export async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}
/** An order email as a one-way hash, so one use per shopper is checked without keeping the address. */
export const emailKey = (email: string) => sha256(`email:${email.trim().toLowerCase()}`);

const hexBytes = (n: number) => [...crypto.getRandomValues(new Uint8Array(n))].map(b => b.toString(16).padStart(2, "0")).join("");
const newId = (prefix: string) => `${prefix}_${hexBytes(10)}`;
export const newNonce = () => hexBytes(10);

/** Opaque holdRef encoding `(cartHash, generation)` for zero-lookup addressing (D4). Locator only, never authorization. */
export function makeHoldRef(cartHash: string, generation: number): string {
  return `h1.${cartHash}.${generation}.${hexBytes(8)}`;
}

const HOLD_REF_RE = /^h1\.([0-9a-f]{64})\.([1-9]\d{0,11})\.([0-9a-f]{16})$/;

export function parseHoldRef(ref: string): { cartHash: string; generation: number } | null {
  const match = HOLD_REF_RE.exec(ref);
  if (!match) return null;
  const generation = Number(match[2]);
  if (!Number.isSafeInteger(generation) || generation < 1) return null;
  return { cartHash: match[1]!, generation };
}

export const cartEnvelopeKey = (cartHash: string) => `cart:${cartHash}`;
export const holdSnapshotKey = (ref: string) => `snap:${ref}`;
export const holdRowId = (ref: string, couponId: string) => `${ref}:${couponId}`;
export const legacyLineageKey = (cartHash: string) => `lineage:${cartHash}`;
export const legacyMarkerKey = async (holdRef: string) => `marker:${await sha256(holdRef)}`;

/** Parses pre-upgrade `h_<id>.<couponId>[.<couponId>...]` hold references, returning unique coupon IDs or null. */
export function parseLegacyHoldRef(ref: string): string[] | null {
  if (!ref.startsWith("h_")) return null;
  const parts = ref.split(".");
  if (parts.length < 2 || !parts[0]) return null;
  const coupons = parts.slice(1);
  if (!coupons.every(id => id.length > 0 && id.length <= 64)) return null;
  return [...new Set(coupons)];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const VALID_PHASES = new Set<EnvelopePhase>(["idle", "replacing", "open", "pinning", "pinned", "releasing", "settling", "aborting"]);

export function isCartEnvelope(value: unknown): value is CartEnvelope {
  if (!isRecord(value) || value.kind !== "cart") return false;
  if (typeof value.cart !== "string" || typeof value.generation !== "number" || !Number.isSafeInteger(value.generation) || value.generation < 0) return false;
  if (typeof value.phase !== "string" || !VALID_PHASES.has(value.phase as EnvelopePhase)) return false;
  if (!Array.isArray(value.couponSnapshot) || !isRecord(value.lineage)) return false;
  return typeof value.wrong === "number" && typeof value.blocked === "boolean" && typeof value.until === "string";
}

export function isHoldSnapshotRecord(value: unknown): value is HoldSnapshotRecord {
  return isRecord(value) && value.kind === "snap" &&
    typeof value.ref === "string" &&
    typeof value.cartHash === "string" &&
    typeof value.generation === "number" &&
    Number.isSafeInteger(value.generation) &&
    value.generation >= 1 &&
    (value.emailHash === null || typeof value.emailHash === "string") &&
    Array.isArray(value.couponSnapshot);
}

export function legacyMarkerOf(doc: unknown): LegacyHoldMarker | null {
  if (!doc || !isRecord(doc) || !isRecord(doc.marker)) return null;
  const m = doc.marker;
  if ((m.state === "pinned" || m.state === "released" || m.state === "settled" || m.state === "replaced") && typeof m.orderId === "string") {
    return m as unknown as LegacyHoldMarker;
  }
  return null;
}

export function isReceiptRecord(value: unknown): value is ReceiptRecord {
  return isRecord(value) && value.kind === "receipt" && typeof value.completed === "boolean" &&
    typeof value.orderId === "string" && typeof value.test === "boolean" && Array.isArray(value.couponIds);
}

export function isQuarantineRecord(value: unknown): value is QuarantineRecord {
  return isRecord(value) && value.kind === "quarantine" && typeof value.orderId === "string" && typeof value.reason === "string";
}

const UNSAFE_LINEAGE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function pruneLineage(lineage: Record<string, number> | undefined, nowSec: number): Record<string, number> {
  const out: Record<string, number> = {};
  if (!lineage || !isRecord(lineage)) return out;
  for (const [id, deadline] of Object.entries(lineage)) {
    if (UNSAFE_LINEAGE_KEYS.has(id)) continue;
    if (typeof deadline === "number" && Number.isSafeInteger(deadline) && deadline > nowSec) out[id] = deadline;
  }
  return out;
}

export function maxLineageUntilIso(lineage: Record<string, number>, nowMs: number): string | null {
  const nowSec = Math.floor(nowMs / 1000);
  let maxSec = 0;
  for (const deadline of Object.values(lineage)) {
    if (typeof deadline === "number" && Number.isSafeInteger(deadline) && deadline > nowSec && deadline > maxSec) maxSec = deadline;
  }
  return maxSec > 0 ? new Date(maxSec * 1000).toISOString() : null;
}

export function computeEnvelopeUntil(env: Pick<CartEnvelope, "phase" | "holdDeadline" | "leaseUntil" | "lineage" | "guessUntil">, nowMs = Date.now()): string {
  if (env.phase === "pinned") return PINNED_UNTIL;
  if (env.phase === "replacing" || env.phase === "pinning" || env.phase === "releasing" || env.phase === "settling" || env.phase === "aborting") {
    return env.leaseUntil ?? PINNED_UNTIL;
  }
  if (env.phase === "open") return env.holdDeadline ?? new Date(nowMs).toISOString();
  const lineageIso = maxLineageUntilIso(env.lineage, nowMs);
  const guessLive = env.guessUntil && Date.parse(env.guessUntil) > nowMs ? env.guessUntil : null;
  if (lineageIso && guessLive) return Date.parse(lineageIso) >= Date.parse(guessLive) ? lineageIso : guessLive;
  return lineageIso ?? guessLive ?? "1970-01-01T00:00:00.000Z";
}

export function emptyCartEnvelope(cartHash: string, nowMs = Date.now()): CartEnvelope {
  return {
    kind: "cart",
    cart: cartHash,
    generation: 0,
    legacyImported: false,
    phase: "idle",
    nonce: null,
    currentRef: null,
    pendingRef: null,
    emailHash: null,
    holdDeadline: null,
    leaseUntil: null,
    couponSnapshot: [],
    lineage: {},
    owner: null,
    wrong: 0,
    blocked: false,
    until: new Date(nowMs).toISOString(),
  };
}

export function pendingCleanupOf(env: Pick<CartEnvelope, "pendingCleanup"> | null | undefined): string[] {
  if (!env || !Array.isArray(env.pendingCleanup)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const id of env.pendingCleanup) {
    if (typeof id === "string" && id.length > 0 && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

export function withoutPendingCleanup(env: CartEnvelope): CartEnvelope {
  if (!Object.hasOwn(env, "pendingCleanup")) return env;
  const next: CartEnvelope = { ...env };
  delete next.pendingCleanup;
  return next;
}

export function toIdleEnvelope(env: CartEnvelope, nowMs = Date.now(), pendingCleanup?: readonly string[]): CartEnvelope {
  const nowSec = Math.floor(nowMs / 1000);
  const lineage = pruneLineage(env.lineage, nowSec);
  const guessLive = env.guessUntil && Date.parse(env.guessUntil) > nowMs ? env.guessUntil : undefined;
  const pending = pendingCleanup ? pendingCleanupOf({ pendingCleanup: [...pendingCleanup] }) : [];
  const next: CartEnvelope = {
    kind: "cart",
    cart: env.cart,
    generation: env.generation,
    ...(env.lastGen !== undefined ? { lastGen: env.lastGen } : {}),
    legacyImported: Boolean(env.legacyImported),
    phase: "idle",
    nonce: null,
    currentRef: null,
    pendingRef: null,
    emailHash: null,
    holdDeadline: null,
    leaseUntil: null,
    couponSnapshot: [],
    lineage,
    owner: null,
    ...(pending.length ? { pendingCleanup: pending } : {}),
    wrong: guessLive ? env.wrong : 0,
    blocked: guessLive ? env.blocked : false,
    ...(guessLive ? { guessUntil: guessLive } : {}),
    ...(guessLive && env.emailProbes !== undefined ? { emailProbes: env.emailProbes } : {}),
    ...(guessLive && env.emails !== undefined ? { emails: env.emails } : {}),
    until: "1970-01-01T00:00:00.000Z",
  };
  next.until = computeEnvelopeUntil(next, nowMs);
  return next;
}

export function hasLiveIdleState(env: CartEnvelope, nowMs = Date.now()): boolean {
  const nowSec = Math.floor(nowMs / 1000);
  const hasLineage = Object.keys(pruneLineage(env.lineage, nowSec)).length > 0;
  const hasGuess = Boolean(env.guessUntil && Date.parse(env.guessUntil) > nowMs);
  return hasLineage || hasGuess;
}

export function envelopeRowIds(ref: string | null, snapshot?: CouponSnapshot[]): string[] {
  if (!ref || !snapshot?.length) return [];
  return [...new Set(snapshot.map(item => holdRowId(ref, item.id)))];
}

export async function readCoupon(ctx: PluginContext, id: string): Promise<Coupon | null> {
  const found = id.length <= 64 ? await db(ctx).coupons.get(id) : null;
  return isCoupon(found) ? found : null;
}

/** Batch-loads coupons by id in one bridge call when multiple ids are requested. */
export async function readCoupons(ctx: PluginContext, ids: string[]): Promise<Map<string, Coupon>> {
  const valid = [...new Set(ids)].filter(id => id.length <= 64);
  const out = new Map<string, Coupon>();
  if (!valid.length) return out;
  if (valid.length === 1) {
    const coupon = await readCoupon(ctx, valid[0]!);
    if (coupon) out.set(valid[0]!, coupon);
    return out;
  }
  const found = await db(ctx).coupons.getMany(valid);
  for (const [id, data] of found) if (isCoupon(data)) out.set(id, data);
  return out;
}

/** The coupon a typed code names, whatever its case. */
export async function findCode(ctx: PluginContext, code: string): Promise<{ id: string; coupon: Coupon } | null> {
  const page = await db(ctx).coupons.query({ where: { key: keyOf(code) }, limit: 1 });
  const hit = page.items[0];
  return hit && isCoupon(hit.data) ? { id: hit.id, coupon: hit.data } : null;
}

/** Batch-loads coupons by normalized lookup key in one indexed query. */
export async function findCodes(ctx: PluginContext, keys: string[]): Promise<Map<string, { id: string; coupon: Coupon }>> {
  const unique = [...new Set(keys)];
  const out = new Map<string, { id: string; coupon: Coupon }>();
  if (!unique.length) return out;
  const page = await db(ctx).coupons.query({ where: { key: { in: unique } }, limit: Math.min(unique.length, 100) });
  for (const item of page.items) {
    if (item.id.length <= 64 && isCoupon(item.data)) out.set(item.data.key, { id: item.id, coupon: item.data });
  }
  return out;
}

export async function listCoupons(ctx: PluginContext, cursor?: string, limit = 20) {
  const page = await db(ctx).coupons.query({ orderBy: { createdAt: "desc" }, limit, ...(cursor ? { cursor } : {}) });
  return { items: page.items.filter(item => isCoupon(item.data)), ...(page.hasMore && page.cursor ? { cursor: page.cursor } : {}) };
}

export type Saved = { saved: { id: string; coupon: Coupon } } | { problem: "taken" | "changed" | "gone" };

export async function writeCoupon(ctx: PluginContext, id: string, revision: string | null, coupon: Coupon): Promise<Saved> {
  try {
    const result = await db(ctx).coupons.compareAndSet(id, revision, coupon);
    return result.applied ? { saved: { id, coupon } } : { problem: "changed" };
  } catch (error) {
    // Another save can take the code after findCode. Unlike a stale revision, the unique key index
    // throws. Only report a duplicate if a different coupon now owns the code.
    if (/unique constraint/i.test(String(error))) {
      const other = await findCode(ctx, coupon.code);
      if (other && other.id !== id) return { problem: "taken" };
    }
    throw error;
  }
}

/**
 * Creates a coupon, or changes one when `id` and the version the owner saw are given. An edit keeps the id and only
 * bumps the version; checkouts already started keep the terms they were priced with (coupons-audit-requirements-20261124).
 */
export async function saveCoupon(ctx: PluginContext, terms: Terms, edit?: { id: string; version: number }): Promise<Saved> {
  const other = await findCode(ctx, terms.code);
  if (other && other.id !== edit?.id) return { problem: "taken" };
  const now = new Date().toISOString();
  if (!edit) {
    const id = newId("c");
    const coupon: Coupon = { ...terms, version: 1, createdAt: now, updatedAt: now };
    return writeCoupon(ctx, id, null, coupon);
  }
  const current = await db(ctx).coupons.getVersioned(edit.id);
  if (!current || !isCoupon(current.value)) return { problem: "gone" };
  if (current.value.version !== edit.version) return { problem: "changed" };
  const coupon: Coupon = { ...terms, version: edit.version + 1, createdAt: current.value.createdAt, updatedAt: now };
  if (current.value.lastUpsert) coupon.lastUpsert = current.value.lastUpsert;
  return writeCoupon(ctx, edit.id, current.revision, coupon);
}

/** Turns a coupon on or off; a turned-off code answers shoppers exactly like a code that does not exist. */
export async function turnCoupon(ctx: PluginContext, id: string, on: boolean): Promise<Saved> {
  const current = await db(ctx).coupons.getVersioned(id);
  if (!current || !isCoupon(current.value)) return { problem: "gone" };
  if (current.value.on === on) return { saved: { id, coupon: current.value } };
  const coupon: Coupon = { ...current.value, on, version: current.value.version + 1, updatedAt: new Date().toISOString() };
  return (await db(ctx).coupons.compareAndSet(id, current.revision, coupon)).applied ? { saved: { id, coupon } } : { problem: "changed" };
}

export interface Counts { used: number; held: number }

/** Only paid uses are shown on the Coupons list, not test orders or open checkouts. */
export const paidUsesOf = (ctx: PluginContext, id: string) => db(ctx).uses.count({ coupon: id, test: false });

/** Paid uses and uses held by checkouts still open. */
export async function countsOf(ctx: PluginContext, id: string, now = new Date().toISOString()): Promise<Counts> {
  const [used, held] = await Promise.all([
    paidUsesOf(ctx, id),
    db(ctx).holds.count({ coupon: id, until: { gt: now } }),
  ]);
  return { used, held };
}

const SWEEP_ROWS_PER_ROUND = 5;
const SWEEP_CALL_BUDGET = 28;
const SWEEP_CURSOR_KEYS = {
  holds: "sweep:cursor:holds",
  guesses: "sweep:cursor:guesses",
} as const;

async function sweepEnvelope(
  ctx: PluginContext,
  id: string,
  revision: string,
  env: CartEnvelope,
  nowMs: number,
): Promise<number> {
  const { holds, guesses } = db(ctx);
  // Never touch pinned or settling envelopes (D16).
  if (env.phase === "pinned" || env.phase === "settling") return 0;

  if (env.phase === "idle") {
    const pending = pendingCleanupOf(env);
    let gone = 0;
    if (pending.length) gone += await holds.deleteMany(pending);
    if (!hasLiveIdleState(env, nowMs)) {
      return gone + ((await guesses.compareAndDelete(id, revision)).applied ? 1 : 0);
    }
    const next = toIdleEnvelope(env, nowMs);
    if (pending.length || next.until !== env.until || Object.keys(next.lineage).length !== Object.keys(env.lineage).length) {
      await guesses.compareAndSet(id, revision, next);
    }
    return gone;
  }

  if (env.phase === "open") {
    if (!env.holdDeadline || Date.parse(env.holdDeadline) > nowMs) return 0;
    const sweepNonce = newNonce();
    const shortLease = new Date(nowMs + TRANSITIONAL_LEASE_MS).toISOString();
    const claimed = await guesses.compareAndSet(id, revision, {
      ...env,
      phase: "aborting" as const,
      nonce: sweepNonce,
      leaseUntil: shortLease,
      abortTarget: "idle" as const,
      until: shortLease,
    });
    if (!claimed.applied) return 0;
    const rowIds = [...new Set([...envelopeRowIds(env.currentRef, env.couponSnapshot), ...pendingCleanupOf(env)])];
    let gone = 0;
    if (rowIds.length) gone += await holds.deleteMany(rowIds);
    if (!hasLiveIdleState(env, nowMs)) {
      if ((await guesses.compareAndDelete(id, claimed.revision)).applied) gone++;
    } else {
      await guesses.compareAndSet(id, claimed.revision, toIdleEnvelope(env, nowMs));
    }
    return gone;
  }

  // Transitional phases require an expired lease before sweep intervenes.
  if (!env.leaseUntil || Date.parse(env.leaseUntil) > nowMs) return 0;

  if (env.phase === "pinning") {
    // D10 + D16 alignment (Blocker #4): preserve pinning for matching-owner takeover until holdDeadline - M,
    // then take a named aborting nonce, delete all ref rows, and transition to idle.
    if (env.holdDeadline && nowMs < Date.parse(env.holdDeadline) - CLOCK_SKEW_MARGIN_MS) return 0;
  }

  const sweepNonce = newNonce();
  const shortLease = new Date(nowMs + TRANSITIONAL_LEASE_MS).toISOString();
  const canRestoreOpen =
    env.phase === "replacing" || (env.phase === "aborting" && env.abortTarget === "open")
      ? Boolean(env.currentRef && env.holdDeadline && Date.parse(env.holdDeadline) > nowMs)
      : false;
  const target: "open" | "idle" = canRestoreOpen ? "open" : "idle";

  const claimed = await guesses.compareAndSet(id, revision, {
    ...env,
    phase: "aborting" as const,
    nonce: sweepNonce,
    leaseUntil: shortLease,
    abortTarget: target,
    until: shortLease,
  });
  if (!claimed.applied) return 0;

  let gone = 0;
  const keepRows = target === "open" ? new Set(envelopeRowIds(env.currentRef, env.couponSnapshot)) : new Set<string>();
  const toDelete = [...envelopeRowIds(env.pendingRef ?? null, env.pendingSnapshot), ...pendingCleanupOf(env)];
  if (target === "idle") toDelete.push(...envelopeRowIds(env.currentRef, env.couponSnapshot));
  const uniqueDelete = [...new Set(toDelete)].filter(rowId => !keepRows.has(rowId));
  if (uniqueDelete.length) gone += await holds.deleteMany(uniqueDelete);

  if (target === "open" && env.currentRef && env.holdDeadline) {
    await guesses.compareAndSet(id, claimed.revision, withoutPendingCleanup({
      ...env,
      phase: "open" as const,
      nonce: null,
      pendingRef: null,
      pendingEmailHash: null,
      pendingHoldDeadline: null,
      pendingSnapshot: undefined,
      leaseUntil: null,
      owner: null,
      abortTarget: undefined,
      until: env.holdDeadline,
    }));
  } else if (!hasLiveIdleState(env, nowMs)) {
    if ((await guesses.compareAndDelete(id, claimed.revision)).applied) gone++;
  } else {
    await guesses.compareAndSet(id, claimed.revision, toIdleEnvelope(env, nowMs));
  }
  return gone;
}

/**
 * Scans expired `until <= nowIso` rows ascending across `holds` and `guesses` using CAS-protected persisted
 * cursors with wraparound, bounded by `Gate(30)` (target <= 28 calls). Discriminates `guesses` prefixes so
 * receipts, quarantines, pinned holds, and settling envelopes are never deleted or corrupted.
 */
export async function sweep(ctx: PluginContext, rounds = 1): Promise<number> {
  const gate: Gate = { used: 0, limit: SWEEP_CALL_BUDGET };
  const inner = metered(ctx, gate);
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  let gone = 0;
  const exhausted = new Set<"holds" | "guesses">();
  const cursorState = new Map<"holds" | "guesses", { value: string | null; revision: string | null; needsRev?: boolean }>();

  const loadCursor = async (name: "holds" | "guesses") => {
    const cached = cursorState.get(name);
    if (cached && !cached.needsRev) return cached;
    const snap = await inner.kv.getVersioned<unknown>(SWEEP_CURSOR_KEYS[name]);
    const entry = { value: typeof snap?.value === "string" ? snap.value : null, revision: snap?.revision ?? null, needsRev: false };
    cursorState.set(name, entry);
    return entry;
  };

  const saveCursor = async (name: "holds" | "guesses", nextValue: string | null) => {
    const state = cursorState.get(name);
    if (!state || state.value === nextValue) return;
    if (gate.used + 1 > SWEEP_CALL_BUDGET) return;
    const key = SWEEP_CURSOR_KEYS[name];
    if (nextValue === null) {
      if (state.revision !== null) {
        const res = await inner.kv.compareAndDelete(key, state.revision);
        if (res.applied) { state.value = null; state.revision = null; state.needsRev = false; }
      } else {
        state.value = null;
      }
      return;
    }
    const res = await inner.kv.compareAndSet(key, state.revision, nextValue) as { applied: boolean; revision?: string };
    if (res.applied) {
      state.value = nextValue;
      state.revision = res.revision ?? null;
      state.needsRev = res.revision === undefined;
    }
  };

  try {
    for (let round = 0; round < rounds; round++) {
      for (const name of ["holds", "guesses"] as const) {
        if (exhausted.has(name)) continue;
        requireBudget(gate, 2);
        const cur = await loadCursor(name);
        const collection = db(inner)[name];
        let page: { items: { id: string; data: Hold | GuessDoc }[]; cursor?: string; hasMore: boolean };
        try {
          page = await collection.query({
            where: { until: { lte: now } },
            orderBy: { until: "asc" },
            limit: SWEEP_ROWS_PER_ROUND,
            ...(cur.value ? { cursor: cur.value } : {}),
          });
        } catch (error) {
          if (error instanceof OverBudget) throw error;
          // Invalid or stale cursor wraps cleanly back to the start.
          await saveCursor(name, null);
          exhausted.add(name);
          continue;
        }
        if (!page.items.length) {
          if (cur.value !== null) {
            await saveCursor(name, null);
          } else {
            exhausted.add(name);
          }
          continue;
        }
        for (const { id } of page.items) {
          // Reserve room to complete row handling (<=5 for guesses envelope, <=2 for holds) plus 1 for cursor save.
          requireBudget(gate, name === "guesses" ? 6 : 3);
          const current = await collection.getVersioned(id);
          if (!current) continue;
          if (name === "holds") {
            const hold = current.value as Hold;
            if (hold.until > now || hold.until === PINNED_UNTIL || hold.pinned) continue;
            if ((await db(inner).holds.compareAndDelete(id, current.revision)).applied) gone++;
            continue;
          }
          // Discriminate guesses prefixes (D4, D16, immutable per-ref snapshots, deterministic hold tombstones/owners, and legacy pinned markers).
          if (id.startsWith("receipt:") || id.startsWith("quarantine:") || id.startsWith("snap:") || id.startsWith("dhold:")) continue;
          if (legacyMarkerOf(current.value)?.state === "pinned") continue;
          if (id.startsWith("cart:") && isCartEnvelope(current.value)) {
            if (current.value.until > now) continue;
            gone += await sweepEnvelope(inner, id, current.revision, current.value, nowMs);
            continue;
          }
          if (current.value.until > now) continue;
          // Plain guess rows (e.g. `connection:` or legacy test fixtures) with expired `until`.
          if ((await db(inner).guesses.compareAndDelete(id, current.revision)).applied) gone++;
        }
        if (page.hasMore && page.cursor) {
          await saveCursor(name, page.cursor);
        } else {
          if (cur.value !== null) await saveCursor(name, null);
          exhausted.add(name);
        }
      }
      if (exhausted.size === 2) break;
    }
  } catch (error) {
    if (!(error instanceof OverBudget)) throw error;
  }
  return gone;
}

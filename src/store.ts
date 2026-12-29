// The store's own coupon records, in the plugin's storage (coupons-plugin-home-20261124).
import type { PluginContext } from "emdash/plugin";
import { DEFAULT_ZONE, validZone } from "./dates.js";
import { isCoupon, keyOf, type Coupon, type Terms } from "./terms.js";

/** Sentinel `until` value for pinned holds so limit checks, counts, and sweeps keep them until explicit release or settlement. */
export const PINNED_UNTIL = "9999-12-31T23:59:59.999Z";
/** Pin metadata attached to a hold backing an unresolved checkout liability (D10). */
export interface HoldPin {
  orderId: string;
  attemptId: string;
  operationKey: string;
  pinnedAt: string;
  holdUntil: string;
  /** Fixed 60-minute lineage deadline in Unix seconds for the first claim in this cart epoch. */
  deadlineAt?: number;
}
/** A use held for one cart's checkout until it is paid, or at most 60 minutes (coupons-hold-20261124). */
export interface Hold { coupon: string; cart: string; ref: string; email?: string; until: string; pinned?: HoldPin }
/** One paid order's use of one coupon. Test orders are kept but never count toward a limit. */
export interface Use { coupon: string; order: string; email?: string; test: boolean; at: string }
/** Hold lifecycle marker stored with `guesses` so the 5-minute sweep cleans finished markers while keeping pinned ones. */
export interface HoldMarker {
  state: "pinned" | "released" | "settled" | "replaced";
  orderId: string;
  attemptId?: string;
  operationKey?: string;
  at: string;
}
/** Wrong codes and email probes from one cart or connection, counted for an hour (coupons-guessing-20261124). */
export interface Guess {
  wrong: number;
  until: string;
  blocked: boolean;
  /** Distinct hashed emails that hit `used_by_you` within the current window. */
  emailProbes?: number;
  /** Bounded list of hashed emails already counted on this cart so same-email retries are not penalized. */
  emails?: string[];
  /** Fixed 60-minute coupon lineage deadlines (Unix seconds) for a cart, swept once all epochs expire. */
  lineage?: Record<string, number>;
  /** Hold pin/completion marker, swept after its TTL once no longer pinned. */
  marker?: HoldMarker;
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
interface Collections { coupons: Collection<Coupon>; holds: Collection<Hold>; uses: Collection<Use>; guesses: Collection<Guess> }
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

const newId = (prefix: string) => `${prefix}_${[...crypto.getRandomValues(new Uint8Array(10))].map(b => b.toString(16).padStart(2, "0")).join("")}`;
export const newRef = () => newId("h");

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

async function writeCoupon(ctx: PluginContext, id: string, revision: string | null, coupon: Coupon): Promise<Saved> {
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

const SWEEP_ROWS_PER_ROUND = 6;
const SWEEP_CALL_BUDGET = 28;

/**
 * Deletes up to `rounds` bounded pages of rows whose time has passed from each table: ended holds and finished
 * guess counts. Defaults to one 6-row page per table (at most 26 storage calls total, capped at 28) so each
 * cron tick stays under EmDash's 30-call sandbox bridge cap and neither table starves the other.
 */
export async function sweep(ctx: PluginContext, rounds = 1): Promise<number> {
  const now = new Date().toISOString();
  let gone = 0;
  let calls = 0;
  const exhausted = new Set<"holds" | "guesses">();
  for (let round = 0; round < rounds; round++) {
    for (const name of ["holds", "guesses"] as const) {
      if (exhausted.has(name)) continue;
      if (calls + 1 > SWEEP_CALL_BUDGET) return gone;
      const collection = db(ctx)[name];
      calls++;
      const page = await collection.query({ where: { until: { lte: now } }, limit: SWEEP_ROWS_PER_ROUND });
      if (!page.items.length) {
        exhausted.add(name);
        continue;
      }
      for (const { id } of page.items) {
        if (calls + 2 > SWEEP_CALL_BUDGET) return gone;
        // A checkout can reuse or pin an expired row before the sweep finishes.
        calls++;
        const current = await collection.getVersioned(id);
        if (!current || current.value.until > now) continue;
        if ("pinned" in current.value && current.value.pinned) continue;
        if ("marker" in current.value && current.value.marker?.state === "pinned") continue;
        calls++;
        if ((await collection.compareAndDelete(id, current.revision)).applied) gone++;
      }
      if (!page.hasMore) exhausted.add(name);
    }
    if (exhausted.size === 2) break;
  }
  return gone;
}

// The store's own coupon records, in the plugin's storage (coupons-plugin-home-20261124).
import type { PluginContext } from "emdash/plugin";
import { DEFAULT_ZONE, validZone } from "./dates.js";
import { isCoupon, keyOf, type Coupon, type Terms } from "./terms.js";

/** A use held for one cart's checkout until it is paid, or at most 60 minutes (coupons-hold-20261124). */
export interface Hold { coupon: string; cart: string; ref: string; email?: string; until: string }
/** One paid order's use of one coupon. Test orders are kept but never count toward a limit. */
export interface Use { coupon: string; order: string; email?: string; test: boolean; at: string }
/** Wrong codes from one cart or one connection, counted for an hour (coupons-guessing-20261124). */
export interface Guess { wrong: number; until: string; blocked: boolean }

interface Collection<T> {
  get(id: string): Promise<T | null>;
  put(id: string, data: T): Promise<void>;
  delete(id: string): Promise<boolean>;
  deleteMany(ids: string[]): Promise<number>;
  count(where?: Record<string, unknown>): Promise<number>;
  getVersioned(id: string): Promise<{ value: T; revision: string } | null>;
  compareAndSet(id: string, expectedRevision: string | null, data: T): Promise<{ applied: boolean }>;
  compareAndDelete(id: string, expectedRevision: string): Promise<{ applied: boolean }>;
  query(options?: { where?: Record<string, unknown>; orderBy?: Record<string, "asc" | "desc">; limit?: number; cursor?: string }):
    Promise<{ items: { id: string; data: T }[]; cursor?: string; hasMore: boolean }>;
}
interface Collections { coupons: Collection<Coupon>; holds: Collection<Hold>; uses: Collection<Use>; guesses: Collection<Guess> }
export const db = (ctx: PluginContext) => ctx.storage as unknown as Collections;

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

/** The coupon a typed code names, whatever its case. */
export async function findCode(ctx: PluginContext, code: string): Promise<{ id: string; coupon: Coupon } | null> {
  const page = await db(ctx).coupons.query({ where: { key: keyOf(code) }, limit: 1 });
  const hit = page.items[0];
  return hit && isCoupon(hit.data) ? { id: hit.id, coupon: hit.data } : null;
}

export async function listCoupons(ctx: PluginContext, cursor?: string, limit = 25) {
  const page = await db(ctx).coupons.query({ orderBy: { createdAt: "desc" }, limit, ...(cursor ? { cursor } : {}) });
  return { items: page.items.filter(item => isCoupon(item.data)), ...(page.hasMore && page.cursor ? { cursor: page.cursor } : {}) };
}

export type Saved = { saved: { id: string; coupon: Coupon } } | { problem: "taken" | "changed" | "gone" };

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
    return (await db(ctx).coupons.compareAndSet(id, null, coupon)).applied ? { saved: { id, coupon } } : { problem: "changed" };
  }
  const current = await db(ctx).coupons.getVersioned(edit.id);
  if (!current || !isCoupon(current.value)) return { problem: "gone" };
  if (current.value.version !== edit.version) return { problem: "changed" };
  const coupon: Coupon = { ...terms, version: edit.version + 1, createdAt: current.value.createdAt, updatedAt: now };
  return (await db(ctx).coupons.compareAndSet(edit.id, current.revision, coupon)).applied ? { saved: { id: edit.id, coupon } } : { problem: "changed" };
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

/** Paid uses (test orders left out) and uses held by checkouts still open. */
export async function countsOf(ctx: PluginContext, id: string, now = new Date().toISOString()): Promise<Counts> {
  const [used, held] = await Promise.all([
    db(ctx).uses.count({ coupon: id, test: false }),
    db(ctx).holds.count({ coupon: id, until: { gt: now } }),
  ]);
  return { used, held };
}

/** Deletes up to `rounds` pages of rows whose time has passed: ended holds and finished guess counts. */
export async function sweep(ctx: PluginContext, rounds = 10): Promise<number> {
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  let gone = 0;
  for (let round = 0; round < rounds; round++) {
    const page = await db(ctx).holds.query({ where: { until: { lte: now } }, limit: 100 });
    if (!page.items.length) break;
    let deleted = 0;
    for (const item of page.items) {
      const current = await db(ctx).holds.getVersioned(item.id);
      // A replacement written since this page was read keeps its row and its reservation.
      if (!current || Date.parse(current.value.until) > nowMs) continue;
      if (await releaseHoldRow(ctx, item.id, current.revision, current.value)) deleted += 1;
    }
    gone += deleted;
    if (!page.hasMore || deleted === 0) break;
  }
  for (let round = 0; round < rounds; round++) {
    const page = await db(ctx).guesses.query({ where: { until: { lte: now } }, limit: 100 });
    if (!page.items.length) break;
    gone += await db(ctx).guesses.deleteMany(page.items.map(item => item.id));
    if (!page.hasMore) break;
  }
  return gone;
}

/**
 * One cart's in-flight reservation of a limited coupon, stored together under `limit:<coupon>`.
 * The same cart is one key, so two checkouts of that cart cannot take two slots. `expiresAt` is when the
 * reservation stops counting even if the process died before the hold row was written. A missing key, or a
 * counter left by an older build, is rebuilt from the hold rows inside the same compare-and-set that claims.
 */
export interface LimitReservation { expiresAt: number; ref: string; email?: string }
export type LimitClaim =
  | { ok: false }
  | { ok: true; changed: false }
  | { ok: true; changed: true; previous: LimitReservation | null };

interface LimitBook { carts: Record<string, LimitReservation> }
interface SeenHold { cart: string; ref: string; email?: string; until: number }

const LIMIT_ATTEMPTS = 8;
const limitKey = (coupon: string) => `limit:${coupon}`;
const shopperId = (coupon: string, email: string) => `shopper:${coupon}:${email}`;
const retryable = (error: unknown) => error instanceof Error && error.message.includes("must be retried");

const isReservation = (value: unknown): value is LimitReservation => {
  if (typeof value !== "object" || value === null) return false;
  const row = value as { expiresAt?: unknown; ref?: unknown; email?: unknown };
  return typeof row.expiresAt === "number" && Number.isFinite(row.expiresAt) && typeof row.ref === "string"
    && (row.email === undefined || typeof row.email === "string");
};

const copyReservation = (entry: LimitReservation): LimitReservation => ({
  expiresAt: entry.expiresAt, ref: entry.ref, ...(entry.email ? { email: entry.email } : {}),
});

const equalReservation = (left: LimitReservation, right: LimitReservation) =>
  left.expiresAt === right.expiresAt && left.ref === right.ref && left.email === right.email;

/** The cart map in `value`, or null when the key holds something else (including an older counter). */
function readCarts(value: unknown): Record<string, LimitReservation> | null {
  if (typeof value !== "object" || value === null) return null;
  const carts = (value as { carts?: unknown }).carts;
  if (typeof carts !== "object" || carts === null || Array.isArray(carts)) return null;
  const clean: Record<string, LimitReservation> = {};
  for (const [id, entry] of Object.entries(carts)) if (isReservation(entry)) clean[id] = copyReservation(entry);
  return clean;
}

const booksEqual = (left: Record<string, LimitReservation>, right: Record<string, LimitReservation>) => {
  const ids = Object.keys(left);
  if (ids.length !== Object.keys(right).length) return false;
  return ids.every(id => {
    const a = left[id], b = right[id];
    return a !== undefined && b !== undefined && equalReservation(a, b);
  });
};

/** Hold rows for one coupon. Null when there are too many to account for, which refuses a new claim. */
async function holdsOf(ctx: PluginContext, coupon: string): Promise<SeenHold[] | null> {
  const rows: SeenHold[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 20; page++) {
    const found = await db(ctx).holds.query({ where: { coupon }, limit: 100, ...(cursor ? { cursor } : {}) });
    for (const item of found.items) {
      const data = item.data;
      rows.push({ cart: data.cart, ref: data.ref, ...(data.email ? { email: data.email } : {}), until: Date.parse(data.until) });
    }
    if (!found.hasMore || !found.cursor) return rows;
    cursor = found.cursor;
  }
  return null;
}

/**
 * Reservations that still occupy a slot. Expired timestamps are dropped. A hold row whose time has passed
 * drops that cart too, which is how a checkout reclaims a lapsed hold. A reservation with no hold row stays
 * until `expiresAt`, so a crash between the claim and the hold write cannot free the slot early. Live hold
 * rows missing from the book are added, which is how a store upgrades and how a release that lost the race
 * to delete the row is counted again.
 */
function assemble(stored: Record<string, LimitReservation>, holds: SeenHold[], now: number): Record<string, LimitReservation> {
  const live = new Map<string, SeenHold>();
  const expired = new Set<string>();
  for (const hold of holds) {
    if (hold.until > now) {
      live.set(hold.cart, hold);
      expired.delete(hold.cart);
    } else if (!live.has(hold.cart)) expired.add(hold.cart);
  }
  const carts: Record<string, LimitReservation> = {};
  for (const [id, entry] of Object.entries(stored)) {
    if (entry.expiresAt <= now || expired.has(id)) continue;
    carts[id] = copyReservation(entry);
  }
  for (const [id, hold] of live) {
    if (carts[id]) continue;
    carts[id] = { expiresAt: hold.until, ref: hold.ref, ...(hold.email ? { email: hold.email } : {}) };
  }
  return carts;
}

async function writeBook(ctx: PluginContext, key: string, revision: string | null, carts: Record<string, LimitReservation>, attempt: number): Promise<boolean> {
  try {
    return (await ctx.kv.compareAndSet(key, revision, { carts } satisfies LimitBook)).applied;
  } catch (error) {
    if (attempt === LIMIT_ATTEMPTS - 1 || !retryable(error)) throw error;
    return false;
  }
}

/**
 * Reserves this cart's one slot of a limited coupon. False when the paid uses and live reservations already
 * fill `limit`. The same cart refreshes its reservation in place and does not take a second slot.
 */
export async function claimLimit(ctx: PluginContext, coupon: string, cart: string, limit: number, desired: LimitReservation, now: number): Promise<LimitClaim> {
  const key = limitKey(coupon);
  for (let attempt = 0; attempt < LIMIT_ATTEMPTS; attempt++) {
    const holds = await holdsOf(ctx, coupon);
    if (!holds) return { ok: false };
    const used = await db(ctx).uses.count({ coupon, test: false });
    const current = await ctx.kv.getVersioned<unknown>(key);
    const parsed = current ? readCarts(current.value) : {};
    const legacy = Boolean(current) && parsed === null;
    const stored = parsed ?? {};
    const carts = assemble(stored, holds, now);
    const dirty = !current || legacy || !booksEqual(stored, carts);
    const own = carts[cart];
    const room = limit - used;
    if (!own && (room <= 0 || Object.keys(carts).length >= room)) {
      if (dirty && !await writeBook(ctx, key, current?.revision ?? null, carts, attempt)) continue;
      return { ok: false };
    }
    const next = own && equalReservation(own, desired) ? carts : { ...carts, [cart]: copyReservation(desired) };
    const changed = next !== carts;
    if (!changed && !dirty) return { ok: true, changed: false };
    if (!await writeBook(ctx, key, current?.revision ?? null, next, attempt)) continue;
    return changed ? { ok: true, changed: true, previous: own ? copyReservation(own) : null } : { ok: true, changed: false };
  }
  return { ok: false };
}

/**
 * Puts this cart's reservation back when a later step in the same checkout did not finish.
 * A reservation another checkout has already replaced is left alone.
 */
export async function restoreLimit(ctx: PluginContext, coupon: string, cart: string, desired: LimitReservation, previous: LimitReservation | null): Promise<void> {
  const key = limitKey(coupon);
  const now = Date.now();
  for (let attempt = 0; attempt < LIMIT_ATTEMPTS; attempt++) {
    const current = await ctx.kv.getVersioned<unknown>(key);
    const stored = current ? readCarts(current.value) : null;
    const entry = stored?.[cart];
    if (!current || !stored || !entry || !equalReservation(entry, desired)) return;
    const carts: Record<string, LimitReservation> = {};
    for (const [id, row] of Object.entries(stored)) {
      if (id === cart || row.expiresAt <= now) continue;
      carts[id] = copyReservation(row);
    }
    if (previous && previous.expiresAt > now) carts[cart] = copyReservation(previous);
    if (await writeBook(ctx, key, current.revision, carts, attempt)) return;
  }
}

/**
 * Drops this cart from the coupon's reservation book. Throws when compare-and-set keeps losing, so the
 * caller can leave the hold row in place and try again. A cart that is already absent is success.
 */
async function releaseLimit(ctx: PluginContext, hold: Hold): Promise<void> {
  const key = limitKey(hold.coupon);
  const now = Date.now();
  for (let attempt = 0; attempt < LIMIT_ATTEMPTS; attempt++) {
    const current = await ctx.kv.getVersioned<unknown>(key);
    if (!current) return;
    const parsed = readCarts(current.value);
    const holds = await holdsOf(ctx, hold.coupon);
    const expired = new Set((holds ?? []).filter(row => row.until <= now).map(row => row.cart));
    const carts: Record<string, LimitReservation> = {};
    if (parsed) {
      for (const [id, entry] of Object.entries(parsed)) {
        if (id === hold.cart || entry.expiresAt <= now || expired.has(id)) continue;
        carts[id] = copyReservation(entry);
      }
    } else if (holds) {
      for (const row of holds) {
        if (row.cart === hold.cart || row.until <= now) continue;
        carts[row.cart] = { expiresAt: row.until, ref: row.ref, ...(row.email ? { email: row.email } : {}) };
      }
    } else throw new Error("The coupon reservation could not be released and must be retried.");
    // Already gone, and nothing else expired, so the hold row can be deleted without another write.
    if (parsed && !parsed[hold.cart] && booksEqual(parsed, carts)) return;
    if (await writeBook(ctx, key, current.revision, carts, attempt)) return;
  }
  throw new Error("The coupon reservation could not be released and must be retried.");
}

/**
 * Gives back the reservation, then deletes the hold row, then the shopper slot. The reservation is updated
 * first so a compare-and-set that cannot land leaves the row for a later release or the sweep. A row that
 * changed since `revision` is left untouched, including its reservation.
 */
export async function releaseHoldRow(ctx: PluginContext, id: string, revision: string, hold: Hold): Promise<boolean> {
  const current = await db(ctx).holds.getVersioned(id);
  if (!current || current.revision !== revision || current.value.ref !== hold.ref) return false;
  await releaseLimit(ctx, current.value);
  if (!(await db(ctx).holds.compareAndDelete(id, current.revision)).applied) return false;
  if (current.value.email) await releaseShopper(ctx, current.value.coupon, current.value.email, current.value);
  return true;
}

export interface ShopperSlot { cart: string; ref: string; until: string }
export interface ShopperUndo { revision: string; value: ShopperSlot }

const isSlot = (value: unknown): value is ShopperSlot => {
  if (typeof value !== "object" || value === null) return false;
  const slot = value as Record<string, unknown>;
  return typeof slot.cart === "string" && typeof slot.ref === "string" && typeof slot.until === "string";
};

const slotOf = (slot: ShopperSlot): ShopperSlot => ({ cart: slot.cart, ref: slot.ref, until: slot.until });

/**
 * Reserves this shopper's one use. Two checkouts compare-and-set the same slot; the loser is `used_by_you`.
 * An expired slot can be replaced, and only one replacement lands.
 */
export async function claimShopper(ctx: PluginContext, coupon: string, email: string, desired: ShopperSlot, now: number): Promise<{ ok: true; changed: boolean; previous: ShopperUndo | null } | { ok: false }> {
  const key = shopperId(coupon, email);
  const used = await db(ctx).uses.count({ coupon, email, test: false });
  for (let attempt = 0; attempt < 8; attempt++) {
    const current = await ctx.kv.getVersioned<unknown>(key);
    if (used > 0 && !(current && isSlot(current.value) && current.value.cart === desired.cart && Date.parse(current.value.until) > now)) return { ok: false };
    if (!current) {
      if ((await ctx.kv.compareAndSet(key, null, slotOf(desired))).applied) return { ok: true, changed: true, previous: null };
      continue;
    }
    if (!isSlot(current.value)) {
      if ((await ctx.kv.compareAndSet(key, current.revision, slotOf(desired))).applied) return { ok: true, changed: true, previous: null };
      continue;
    }
    const slot = current.value;
    const live = Date.parse(slot.until) > now;
    if (live && slot.cart === desired.cart && slot.ref === desired.ref && slot.until === desired.until) return { ok: true, changed: false, previous: null };
    if (live && slot.cart !== desired.cart) return { ok: false };
    if ((await ctx.kv.compareAndSet(key, current.revision, slotOf(desired))).applied) {
      return { ok: true, changed: true, previous: { revision: current.revision, value: slotOf(slot) } };
    }
  }
  return { ok: false };
}

/** Puts a shopper slot back when a later code in the same checkout did not get a hold. */
export async function restoreShopper(ctx: PluginContext, coupon: string, email: string, desired: ShopperSlot, previous: ShopperUndo | null): Promise<void> {
  const key = shopperId(coupon, email);
  for (let attempt = 0; attempt < 4; attempt++) {
    const current = await ctx.kv.getVersioned<unknown>(key);
    if (!current || !isSlot(current.value) || current.value.cart !== desired.cart || current.value.ref !== desired.ref) return;
    const wrote = previous
      ? await ctx.kv.compareAndSet(key, current.revision, previous.value)
      : await ctx.kv.compareAndDelete(key, current.revision);
    if (wrote.applied) return;
  }
}

/** Drops the shopper slot when this hold is the one it names. A newer hold for the same shopper stays. */
export async function releaseShopper(ctx: PluginContext, coupon: string, email: string, hold: { cart: string; ref: string }): Promise<void> {
  const key = shopperId(coupon, email);
  for (let attempt = 0; attempt < 4; attempt++) {
    const current = await ctx.kv.getVersioned<unknown>(key);
    if (!current || !isSlot(current.value) || current.value.cart !== hold.cart || current.value.ref !== hold.ref) return;
    if ((await ctx.kv.compareAndDelete(key, current.revision)).applied) return;
  }
}

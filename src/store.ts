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
 * reservation stops counting even if the process died before the hold row was written. `ref` is that
 * attempt's generation: an older hold row cannot cancel a newer one. A missing key, or a counter left by
 * an older build (`{ active }`), is rebuilt from hold rows that are still present. A cart-keyed book is
 * already initialized (`version` 2); once it is, the book is the list of live reservations and a stale
 * copy of the hold rows cannot put a released cart back.
 */
export interface LimitReservation { expiresAt: number; ref: string; email?: string }
export type LimitClaim =
  | { ok: false }
  | { ok: true; changed: false }
  | { ok: true; changed: true; previous: LimitReservation | null };

interface LimitBook { version: 2; carts: Record<string, LimitReservation> }
interface ReadBook { version: 2 | 0; carts: Record<string, LimitReservation> }
interface SeenHold { id: string; cart: string; ref: string; email?: string; until: number }

const LIMIT_ATTEMPTS = 8;
const BOOK_VERSION = 2;
const limitKey = (coupon: string) => `limit:${coupon}`;
const shopperId = (coupon: string, email: string) => `shopper:${coupon}:${email}`;
const retryable = (error: unknown) => error instanceof Error && error.message.includes("must be retried");
const RETRY_ERROR = "The coupon reservation could not be released and must be retried.";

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

/**
 * The cart map in `value`, or null when the key is missing that map (including an older `{ active }` counter).
 * A map without `version` 2 was written by the first cart-keyed build; it is still initialized.
 */
function readBook(value: unknown): ReadBook | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const body = value as { version?: unknown; carts?: unknown };
  if (typeof body.carts !== "object" || body.carts === null || Array.isArray(body.carts)) return null;
  const carts: Record<string, LimitReservation> = {};
  for (const [id, entry] of Object.entries(body.carts)) if (isReservation(entry)) carts[id] = copyReservation(entry);
  return { version: body.version === BOOK_VERSION ? BOOK_VERSION : 0, carts };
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
      rows.push({ id: item.id, cart: data.cart, ref: data.ref, ...(data.email ? { email: data.email } : {}), until: Date.parse(data.until) });
    }
    if (!found.hasMore || !found.cursor) return rows;
    cursor = found.cursor;
  }
  return null;
}

/**
 * True when a hold row names this exact reservation and that row has ended.
 * A newer `ref` for the same cart is a replacement and stays until its own `expiresAt`.
 */
function lapsedByHold(entry: LimitReservation, holds: SeenHold[], cart: string, now: number): boolean {
  let named = false;
  for (const hold of holds) {
    if (hold.cart !== cart || hold.ref !== entry.ref) continue;
    named = true;
    if (hold.until > now) return false;
  }
  return named;
}

/** Drops reservations whose own time has passed, and reservations whose matching hold row has ended. */
function withoutLapsed(stored: Record<string, LimitReservation>, holds: SeenHold[], now: number): Record<string, LimitReservation> {
  const carts: Record<string, LimitReservation> = {};
  for (const [id, entry] of Object.entries(stored)) {
    if (entry.expiresAt <= now || lapsedByHold(entry, holds, id, now)) continue;
    carts[id] = copyReservation(entry);
  }
  return carts;
}

/** Live hold rows copied into a book. Used only while a missing or legacy key is first upgraded. */
function fromLiveHolds(holds: SeenHold[]): Record<string, LimitReservation> {
  const carts: Record<string, LimitReservation> = {};
  for (const hold of holds) {
    carts[hold.cart] = { expiresAt: hold.until, ref: hold.ref, ...(hold.email ? { email: hold.email } : {}) };
  }
  return carts;
}

/**
 * Hold rows from `seen` that are still stored and still live. A checkout that released its row after the
 * first read is left out, so the upgrade does not put that cart back.
 */
async function confirmLive(ctx: PluginContext, coupon: string, seen: SeenHold[], now: number): Promise<SeenHold[]> {
  const live: SeenHold[] = [];
  for (const hold of seen) {
    if (hold.until <= now) continue;
    const row = await db(ctx).holds.getVersioned(hold.id);
    if (!row || row.value.coupon !== coupon || row.value.ref !== hold.ref || Date.parse(row.value.until) <= now) continue;
    live.push({
      id: hold.id,
      cart: row.value.cart,
      ref: row.value.ref,
      ...(row.value.email ? { email: row.value.email } : {}),
      until: Date.parse(row.value.until),
    });
  }
  return live;
}

async function writeBook(ctx: PluginContext, key: string, revision: string | null, carts: Record<string, LimitReservation>, attempt: number): Promise<boolean> {
  try {
    return (await ctx.kv.compareAndSet(key, revision, { version: BOOK_VERSION, carts } satisfies LimitBook)).applied;
  } catch (error) {
    if (attempt === LIMIT_ATTEMPTS - 1 || !retryable(error)) throw error;
    return false;
  }
}

/**
 * Reserves this cart's one slot of a limited coupon. False when the paid uses and live reservations already
 * fill `limit`. The same cart refreshes its reservation in place and does not take a second slot.
 * An initialized book is not filled back in from the hold snapshot: that snapshot can be older than a
 * release that already removed the cart. A missing or legacy key is filled from hold rows re-read just
 * before the write, which is the upgrade from a store that only had hold rows.
 */
export async function claimLimit(ctx: PluginContext, coupon: string, cart: string, limit: number, desired: LimitReservation, now: number): Promise<LimitClaim> {
  const key = limitKey(coupon);
  for (let attempt = 0; attempt < LIMIT_ATTEMPTS; attempt++) {
    const holds = await holdsOf(ctx, coupon);
    if (!holds) return { ok: false };
    const used = await db(ctx).uses.count({ coupon, test: false });
    const current = await ctx.kv.getVersioned<unknown>(key);
    const parsed = current ? readBook(current.value) : null;
    const base = parsed
      ? withoutLapsed(parsed.carts, holds, now)
      : fromLiveHolds(await confirmLive(ctx, coupon, holds, now));
    const dirty = !parsed || parsed.version !== BOOK_VERSION || !booksEqual(parsed.carts, base);
    const own = base[cart];
    const room = limit - used;
    if (!own && (room <= 0 || Object.keys(base).length >= room)) {
      if (dirty && !await writeBook(ctx, key, current?.revision ?? null, base, attempt)) continue;
      return { ok: false };
    }
    const next = own && equalReservation(own, desired) ? base : { ...base, [cart]: copyReservation(desired) };
    const changed = next !== base;
    if (!changed && !dirty) return { ok: true, changed: false };
    if (!await writeBook(ctx, key, current?.revision ?? null, next, attempt)) continue;
    return changed ? { ok: true, changed: true, previous: own ? copyReservation(own) : null } : { ok: true, changed: false };
  }
  return { ok: false };
}

/** True when this cart still has a live hold row for `ref`. An uncommitted claim has none. */
async function persistedHold(ctx: PluginContext, coupon: string, cart: string, ref: string, now: number): Promise<boolean> {
  const page = await db(ctx).holds.query({ where: { coupon, cart }, limit: 5 });
  return page.items.some(item => item.data.ref === ref && Date.parse(item.data.until) > now);
}

/**
 * Puts this cart's reservation back when a later step in the same checkout did not finish.
 * A reservation another checkout has already replaced is left alone. The remembered previous reservation
 * is restored only when a live hold row still names that same `ref`. Two overlapping attempts can each
 * remember the other's uncommitted claim; putting that claim back would leave a slot with no hold row.
 */
export async function restoreLimit(ctx: PluginContext, coupon: string, cart: string, desired: LimitReservation, previous: LimitReservation | null): Promise<void> {
  const key = limitKey(coupon);
  const now = Date.now();
  for (let attempt = 0; attempt < LIMIT_ATTEMPTS; attempt++) {
    const current = await ctx.kv.getVersioned<unknown>(key);
    const stored = current ? readBook(current.value) : null;
    const entry = stored?.carts[cart];
    if (!current || !stored || !entry || !equalReservation(entry, desired)) return;
    const carts: Record<string, LimitReservation> = {};
    for (const [id, row] of Object.entries(stored.carts)) {
      if (id === cart || row.expiresAt <= now) continue;
      carts[id] = copyReservation(row);
    }
    if (previous && previous.expiresAt > now && await persistedHold(ctx, coupon, cart, previous.ref, now)) {
      carts[cart] = copyReservation(previous);
    }
    if (await writeBook(ctx, key, current.revision, carts, attempt)) return;
  }
}

/**
 * Drops the reservation named by `expectedRef` from the coupon's book. A newer reservation for the same
 * cart, written while this hold was being released, stays. Throws when compare-and-set keeps losing, so
 * the caller can leave the hold row in place and try again. A matching entry that is already absent is success.
 */
async function releaseLimit(ctx: PluginContext, hold: Hold, expectedRef: string): Promise<void> {
  const key = limitKey(hold.coupon);
  const now = Date.now();
  for (let attempt = 0; attempt < LIMIT_ATTEMPTS; attempt++) {
    const current = await ctx.kv.getVersioned<unknown>(key);
    if (!current) return;
    const parsed = readBook(current.value);
    if (parsed) {
      const holds = await holdsOf(ctx, hold.coupon);
      const carts: Record<string, LimitReservation> = {};
      for (const [id, entry] of Object.entries(parsed.carts)) {
        if (entry.expiresAt <= now) continue;
        if (id === hold.cart && entry.ref === expectedRef) continue;
        if (holds && lapsedByHold(entry, holds, id, now)) continue;
        carts[id] = copyReservation(entry);
      }
      if (parsed.version === BOOK_VERSION && booksEqual(parsed.carts, carts)) return;
      if (await writeBook(ctx, key, current.revision, carts, attempt)) return;
      continue;
    }
    const holds = await holdsOf(ctx, hold.coupon);
    if (!holds) throw new Error(RETRY_ERROR);
    const confirmed = await confirmLive(ctx, hold.coupon, holds, now);
    const carts = fromLiveHolds(confirmed.filter(row => !(row.cart === hold.cart && row.ref === expectedRef)));
    if (await writeBook(ctx, key, current.revision, carts, attempt)) return;
  }
  throw new Error(RETRY_ERROR);
}

/**
 * Gives back this hold's coupon reservation and, when the hold names a shopper, that shopper's slot.
 * Both are released before the hold row is deleted. A compare-and-set that cannot land throws while the
 * row is still there, so a later release or the sweep can try again. A row that changed since `revision`
 * is left untouched, including a replacement reservation.
 */
export async function releaseHoldRow(ctx: PluginContext, id: string, revision: string, hold: Hold): Promise<boolean> {
  const current = await db(ctx).holds.getVersioned(id);
  if (!current || current.revision !== revision || current.value.ref !== hold.ref) return false;
  await releaseLimit(ctx, current.value, current.value.ref);
  if (current.value.email) await releaseShopper(ctx, current.value.coupon, current.value.email, current.value);
  return (await db(ctx).holds.compareAndDelete(id, current.revision)).applied;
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

/**
 * Drops the shopper slot when this hold is the one it names. A newer hold for the same shopper stays.
 * When the matching slot is still there and the delete cannot land, throws so the caller can keep the
 * hold row and retry. A slot that is already gone is success.
 */
export async function releaseShopper(ctx: PluginContext, coupon: string, email: string, hold: { cart: string; ref: string }): Promise<void> {
  const key = shopperId(coupon, email);
  for (let attempt = 0; attempt < LIMIT_ATTEMPTS; attempt++) {
    const current = await ctx.kv.getVersioned<unknown>(key);
    if (!current || !isSlot(current.value) || current.value.cart !== hold.cart || current.value.ref !== hold.ref) return;
    try {
      if ((await ctx.kv.compareAndDelete(key, current.revision)).applied) return;
    } catch (error) {
      if (attempt === LIMIT_ATTEMPTS - 1 || !retryable(error)) throw error;
    }
  }
  throw new Error("The shopper reservation could not be released and must be retried.");
}

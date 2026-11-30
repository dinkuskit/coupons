// The store's own coupon records, in the plugin's storage (coupons-plugin-home-20261124).
import type { PluginContext } from "emdash/plugin";
import { DEFAULT_ZONE, validZone } from "./dates.js";
import { isCoupon, keyOf, type Coupon, type Terms } from "./terms.js";

/** A use held for one cart's checkout until it is paid, or at most 60 minutes (coupons-hold-20261124). */
export interface Hold { coupon: string; cart: string; ref: string; email?: string; until: string; committed?: boolean }
export const isCommittedHold = (hold: Hold): boolean => hold.committed !== false;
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

/**
 * Deletes up to `rounds` pages of rows whose time has passed: ended holds and finished guess counts.
 * An ended hold also drops its generation record when that record still names the hold.
 */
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
 * attempt's generation: an older hold row cannot cancel a newer one. A missing key, a counter left by an
 * older build (`{ active }`), or a cart-keyed book without a paid count (`version` 2), is rebuilt from
 * hold rows that are still present plus the recorded paid uses. Once a book is initialized, the book is
 * the list of live reservations and a stale copy of the hold rows cannot put a released cart back. The
 * book also carries `paid`, the non-test paid-use count settlement keeps current under the same revision,
 * so a claim fences its paid-use observation with the revision it compare-and-sets.
 */
export interface LimitReservation { expiresAt: number; ref: string; email?: string }
export type LimitClaim =
  | { ok: false }
  | { ok: true; changed: false }
  | { ok: true; changed: true; previous: LimitReservation | null };

interface LimitBook { version: 3; carts: Record<string, LimitReservation>; paid: number }
interface ReadBook { version: 3 | 2 | 0; carts: Record<string, LimitReservation>; paid: number | null }
interface SeenHold { id: string; cart: string; ref: string; email?: string; until: number }

const LIMIT_ATTEMPTS = 8;
const BOOK_VERSION = 3;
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
  const body = value as { version?: unknown; carts?: unknown; paid?: unknown };
  if (typeof body.carts !== "object" || body.carts === null || Array.isArray(body.carts)) return null;
  const carts: Record<string, LimitReservation> = {};
  for (const [id, entry] of Object.entries(body.carts)) if (isReservation(entry)) carts[id] = copyReservation(entry);
  const paid = body.version === BOOK_VERSION && typeof body.paid === "number" && Number.isFinite(body.paid) && body.paid >= 0 ? body.paid : null;
  return { version: body.version === BOOK_VERSION ? BOOK_VERSION : body.version === 2 ? 2 : 0, carts, paid };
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
      if (data.committed === false) continue;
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
    if (!row || row.value.coupon !== coupon || row.value.ref !== hold.ref || Date.parse(row.value.until) <= now || row.value.committed === false) continue;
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

async function writeBook(ctx: PluginContext, key: string, revision: string | null, carts: Record<string, LimitReservation>, paid: number, attempt: number): Promise<boolean> {
  try {
    return (await ctx.kv.compareAndSet(key, revision, { version: BOOK_VERSION, carts, paid } satisfies LimitBook)).applied;
  } catch (error) {
    if (attempt === LIMIT_ATTEMPTS - 1 || !retryable(error)) throw error;
    return false;
  }
}

/** Non-test paid uses recorded for one coupon. The book caches this count so a claim can fence it by revision. */
const paidUses = (ctx: PluginContext, coupon: string) => db(ctx).uses.count({ coupon, test: false });

/**
 * True when the book still names this cart's reservation as `ref`.
 * `ref` is the attempt's generation. A hold row may be published only while this stays true: the row's own
 * revision can still match after a same-cart attempt replaced the reservation and rolled it back.
 * A one-use-per-shopper code with no total limit has no book entry; that fence is `shopperStands`.
 */
export async function reservationStands(ctx: PluginContext, coupon: string, cart: string, ref: string, now: number): Promise<boolean> {
  const current = await ctx.kv.getVersioned<unknown>(limitKey(coupon));
  const stored = current ? readBook(current.value) : null;
  const entry = stored?.carts[cart];
  return entry !== undefined && entry.ref === ref && entry.expiresAt > now;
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
    // The revision is read first, the paid count second, and the claim compare-and-sets that revision.
    // Settling a payment writes the paid use and then this book, so a payment that lands while this claim
    // is in flight either is counted by the read below or changes the revision and makes the claim retry.
    const current = await ctx.kv.getVersioned<unknown>(key);
    const parsed = current ? readBook(current.value) : null;
    const holds = await holdsOf(ctx, coupon);
    if (!holds) return { ok: false };
    const used = await paidUses(ctx, coupon);
    const base = parsed
      ? withoutLapsed(parsed.carts, holds, now)
      : fromLiveHolds(await confirmLive(ctx, coupon, holds, now));
    const paid = parsed?.paid === null || parsed?.paid === undefined ? used : Math.max(parsed.paid, used);
    const dirty = !parsed || parsed.version !== BOOK_VERSION || parsed.paid !== paid || !booksEqual(parsed.carts, base);
    const own = base[cart];
    const room = limit - paid;
    if (!own && (room <= 0 || Object.keys(base).length >= room)) {
      if (dirty && !await writeBook(ctx, key, current?.revision ?? null, base, paid, attempt)) continue;
      return { ok: false };
    }
    const next = own && equalReservation(own, desired) ? base : { ...base, [cart]: copyReservation(desired) };
    const changed = next !== base;
    if (!changed && !dirty) return { ok: true, changed: false };
    if (!await writeBook(ctx, key, current?.revision ?? null, next, paid, attempt)) continue;
    if (changed && !own) {
      // A paid use written after the count above but before its settlement could change this revision is
      // caught here: this brand-new slot is the marginal one, so it goes back instead of over-granting.
      // The reservation is already stored, and the caller has no undo until this function returns. A throw
      // from the recheck has to drop this attempt's slot first, or the next cart sees used_up until it expires.
      let usedNow: number;
      try {
        usedNow = await paidUses(ctx, coupon);
      } catch (error) {
        await restoreLimit(ctx, coupon, cart, desired, null);
        throw error;
      }
      if (usedNow > paid && usedNow + Object.keys(next).length - 1 >= limit) {
        await restoreLimit(ctx, coupon, cart, desired, null);
        return { ok: false };
      }
    }
    return changed ? { ok: true, changed: true, previous: own ? copyReservation(own) : null } : { ok: true, changed: false };
  }
  return { ok: false };
}

/**
 * Records a newly counted paid use in the coupon's book, under the same revision claims compare-and-set.
 * The courier writes the paid use first and settles here second; a claim holding the older revision then
 * fails its write and retries with the paid use counted. A missing or legacy key is initialized here too,
 * from live hold rows, so settlement and first-claim initialization cannot pass each other by.
 */
export async function settleLimitPaid(ctx: PluginContext, coupon: string): Promise<void> {
  const key = limitKey(coupon);
  const now = Date.now();
  for (let attempt = 0; attempt < LIMIT_ATTEMPTS; attempt++) {
    const current = await ctx.kv.getVersioned<unknown>(key);
    const parsed = current ? readBook(current.value) : null;
    const holds = await holdsOf(ctx, coupon);
    if (!holds) throw new Error(RETRY_ERROR);
    const used = await paidUses(ctx, coupon);
    const carts = parsed
      ? withoutLapsed(parsed.carts, holds, now)
      : fromLiveHolds(await confirmLive(ctx, coupon, holds, now));
    const paid = parsed?.paid === null || parsed?.paid === undefined ? used : Math.max(parsed.paid, used);
    if (parsed?.version === BOOK_VERSION && parsed.paid === paid && booksEqual(parsed.carts, carts)) return;
    if (await writeBook(ctx, key, current?.revision ?? null, carts, paid, attempt)) return;
  }
  throw new Error(RETRY_ERROR);
}

/** True when this cart still has a live hold row for `ref`, pending or committed. */
async function persistedHold(ctx: PluginContext, coupon: string, cart: string, ref: string, now: number): Promise<boolean> {
  const page = await db(ctx).holds.query({ where: { coupon, cart }, limit: 5 });
  return page.items.some(item => item.data.ref === ref && Date.parse(item.data.until) > now);
}

/**
 * Puts this cart's reservation back when a later step in the same checkout did not finish.
 * A reservation another checkout has already replaced is left alone. The remembered previous reservation
 * is restored only when a live hold row still names that same `ref`. Two overlapping attempts can each
 * remember the other's uncommitted claim; putting that claim back would leave a slot with no hold row.
 * The restore is checked again after it lands. A release can remove that hold after the check and still
 * leave the book revision unchanged, because the replacement ref is the one release compares. Putting the
 * old generation back then would block the coupon until it expires, with no row for release or the sweep.
 */
export async function restoreLimit(ctx: PluginContext, coupon: string, cart: string, desired: LimitReservation, previous: LimitReservation | null): Promise<void> {
  const key = limitKey(coupon);
  const now = Date.now();
  const keptCarts = (stored: Record<string, LimitReservation>, at: number): Record<string, LimitReservation> => {
    const carts: Record<string, LimitReservation> = {};
    for (const [id, row] of Object.entries(stored)) {
      if (id === cart || row.expiresAt <= at) continue;
      carts[id] = copyReservation(row);
    }
    return carts;
  };
  let restored: LimitReservation | null = null;
  for (let attempt = 0; attempt < LIMIT_ATTEMPTS; attempt++) {
    const current = await ctx.kv.getVersioned<unknown>(key);
    const stored = current ? readBook(current.value) : null;
    const entry = stored?.carts[cart];
    if (!current || !stored || !entry || !equalReservation(entry, desired)) return;
    const carts = keptCarts(stored.carts, now);
    let kept: LimitReservation | null = null;
    if (previous && previous.expiresAt > now && await persistedHold(ctx, coupon, cart, previous.ref, now)) {
      kept = copyReservation(previous);
      carts[cart] = kept;
    }
    const paid = Math.max(stored.paid ?? 0, await paidUses(ctx, coupon));
    if (await writeBook(ctx, key, current.revision, carts, paid, attempt)) {
      restored = kept;
      break;
    }
  }
  if (!restored) return;
  if (await persistedHold(ctx, coupon, cart, restored.ref, Date.now())) return;
  for (let attempt = 0; attempt < LIMIT_ATTEMPTS; attempt++) {
    const fresh = Date.now();
    const current = await ctx.kv.getVersioned<unknown>(key);
    const stored = current ? readBook(current.value) : null;
    const entry = stored?.carts[cart];
    if (!current || !stored || !entry || !equalReservation(entry, restored)) return;
    const paid = Math.max(stored.paid ?? 0, await paidUses(ctx, coupon));
    if (await writeBook(ctx, key, current.revision, keptCarts(stored.carts, fresh), paid, attempt)) return;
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
    const parsed = current ? readBook(current.value) : null;
    if (parsed) {
      const holds = await holdsOf(ctx, hold.coupon);
      const carts: Record<string, LimitReservation> = {};
      for (const [id, entry] of Object.entries(parsed.carts)) {
        if (entry.expiresAt <= now) continue;
        if (id === hold.cart && entry.ref === expectedRef) continue;
        if (holds && lapsedByHold(entry, holds, id, now)) continue;
        carts[id] = copyReservation(entry);
      }
      const used = await paidUses(ctx, hold.coupon);
      const paid = parsed.paid === null ? used : Math.max(parsed.paid, used);
      if (parsed.version === BOOK_VERSION && parsed.paid === paid && booksEqual(parsed.carts, carts)) return;
      if (await writeBook(ctx, key, current!.revision, carts, paid, attempt)) return;
      continue;
    }
    // No initialized book yet: this release takes part in first initialization instead of stepping aside.
    // It writes the book, without the hold being released, before that hold's row is deleted. A claim that
    // initializes first wins the compare-and-set and this loop retries against that book, removing the
    // released entry there; a claim that arrives after this write uses the initialized book as-is. Either
    // way the released cart cannot reappear as a phantom entry copied from its still-live row.
    if (!current) {
      const coupon = await readCoupon(ctx, hold.coupon);
      if (!coupon || coupon.limit === undefined) return;
    }
    const holds = await holdsOf(ctx, hold.coupon);
    if (!holds) throw new Error(RETRY_ERROR);
    const confirmed = await confirmLive(ctx, hold.coupon, holds, now);
    const carts = fromLiveHolds(confirmed.filter(row => !(row.cart === hold.cart && row.ref === expectedRef)));
    const paid = await paidUses(ctx, hold.coupon);
    if (await writeBook(ctx, key, current?.revision ?? null, carts, paid, attempt)) return;
  }
  throw new Error(RETRY_ERROR);
}

/**
 * Gives back this hold's coupon reservation and, when the hold names a shopper, that shopper's slot.
 * Both are released before the hold row is deleted. A compare-and-set that cannot land throws while the
 * row is still there, so a later release or the sweep can try again. A row that changed since `revision`
 * is left untouched, including a replacement reservation. Settlement, explicit release and the sweep all
 * come through here; once the row is gone, the cart's generation record goes with it when that record
 * still names this hold.
 */
export async function releaseHoldRow(ctx: PluginContext, id: string, revision: string, hold: Hold): Promise<boolean> {
  const current = await db(ctx).holds.getVersioned(id);
  if (!current || current.revision !== revision || current.value.ref !== hold.ref) return false;
  await releaseLimit(ctx, current.value, current.value.ref);
  if (current.value.email) await releaseShopper(ctx, current.value.coupon, current.value.email, current.value);
  const removed = (await db(ctx).holds.compareAndDelete(id, current.revision)).applied;
  if (removed) await releaseGen(ctx, current.value.cart, current.value.ref);
  return removed;
}

export interface ShopperSlot { cart: string; ref: string; until: string }
export interface ShopperUndo { revision: string; value: ShopperSlot }

const isSlot = (value: unknown): value is ShopperSlot => {
  if (typeof value !== "object" || value === null) return false;
  const slot = value as Record<string, unknown>;
  return typeof slot.cart === "string" && typeof slot.ref === "string" && typeof slot.until === "string";
};

/**
 * True when this shopper's slot still names this cart's reservation as `ref`.
 * `ref` is the attempt's generation. A hold for one use per shopper may be published only while this stays
 * true, including when the code has no total limit and therefore no reservation book. A same-cart attempt
 * can replace the slot and roll it back while this cart's row is still absent.
 */
export async function shopperStands(ctx: PluginContext, coupon: string, email: string, cart: string, ref: string, now: number): Promise<boolean> {
  const current = await ctx.kv.getVersioned<unknown>(shopperId(coupon, email));
  if (!current || !isSlot(current.value)) return false;
  const slot = current.value;
  return slot.cart === cart && slot.ref === ref && Date.parse(slot.until) > now;
}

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

/** True when a live hold row still names this shopper slot's cart, ref and email, pending or committed. */
async function persistedShopperHold(ctx: PluginContext, coupon: string, email: string, slot: ShopperSlot, now: number): Promise<boolean> {
  const page = await db(ctx).holds.query({ where: { coupon, cart: slot.cart }, limit: 5 });
  return page.items.some(item => item.data.ref === slot.ref && item.data.email === email && Date.parse(item.data.until) > now);
}

const sameSlot = (left: ShopperSlot, right: ShopperSlot) => left.cart === right.cart && left.ref === right.ref && left.until === right.until;

/**
 * Puts a shopper slot back when a later code in the same checkout did not get a hold. The remembered
 * previous slot is restored only when a live hold row still names it: two overlapping attempts can each
 * remember the other's uncommitted claim, and putting that claim back would refuse this shopper for up to
 * an hour with no hold behind it. The restore is checked again after it lands, so a hold that ends while
 * the slot is being put back does not leave the slot behind either.
 */
export async function restoreShopper(ctx: PluginContext, coupon: string, email: string, desired: ShopperSlot, previous: ShopperUndo | null): Promise<void> {
  const key = shopperId(coupon, email);
  let restored: ShopperSlot | null = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    const current = await ctx.kv.getVersioned<unknown>(key);
    if (!current || !isSlot(current.value) || current.value.cart !== desired.cart || current.value.ref !== desired.ref) return;
    const now = Date.now();
    const keep = previous && Date.parse(previous.value.until) > now && await persistedShopperHold(ctx, coupon, email, previous.value, now)
      ? previous.value
      : null;
    const wrote = keep
      ? await ctx.kv.compareAndSet(key, current.revision, keep)
      : await ctx.kv.compareAndDelete(key, current.revision);
    if (wrote.applied) {
      restored = keep;
      break;
    }
  }
  if (!restored) return;
  if (await persistedShopperHold(ctx, coupon, email, restored, Date.now())) return;
  for (let attempt = 0; attempt < 4; attempt++) {
    const current = await ctx.kv.getVersioned<unknown>(key);
    if (!current || !isSlot(current.value) || !sameSlot(current.value, restored)) return;
    if ((await ctx.kv.compareAndDelete(key, current.revision)).applied) return;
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

/** One cart's committed generation: the single decision that makes its hold rows adoptable. */
export interface GenCommit { ref: string; until: string }
/** Unix second the record expires, and the seconds of life left until the hold's `until`. */
interface GenExpiry { expiration: number; ttl: number }
interface GenWriter {
  compareAndSet(key: string, expectedRevision: string | null, value: GenCommit, options: GenExpiry): Promise<{ applied: boolean }>;
}
const genKey = (cart: string) => `holdgen:${cart}`;

/** The same instant a hold stops counting. `expiration` is that unix second; `ttl` is the seconds left. */
const genExpiry = (until: string, now = Date.now()): GenExpiry => {
  const at = Date.parse(until);
  return { expiration: Math.ceil(at / 1000), ttl: Math.max(1, Math.ceil((at - now) / 1000)) };
};

const genWriter = (ctx: PluginContext): GenWriter => ctx.kv;

const isGenCommit = (value: unknown): value is GenCommit => {
  if (typeof value !== "object" || value === null) return false;
  const body = value as { ref?: unknown; until?: unknown };
  return typeof body.ref === "string" && typeof body.until === "string";
};

/** The committed generation record for one cart, if present. */
export async function readGenCommit(ctx: PluginContext, cart: string): Promise<GenCommit | null> {
  const current = await ctx.kv.getVersioned<unknown>(genKey(cart));
  return current && isGenCommit(current.value) ? { ref: current.value.ref, until: current.value.until } : null;
}

/** True when the committed generation record still names this cart's `ref`. */
export async function genStands(ctx: PluginContext, cart: string, ref: string, now: number): Promise<boolean> {
  const gen = await readGenCommit(ctx, cart);
  return gen !== null && gen.ref === ref && Date.parse(gen.until) > now;
}

/** Records `ref` as this cart's committed generation. The single coherent commit for stacked rows.
 * The write carries the hold's expiry, so the key ends with the hold when nothing releases it first.
 */
export async function commitGen(ctx: PluginContext, cart: string, ref: string, until: string): Promise<boolean> {
  const key = genKey(cart);
  const expiry = genExpiry(until);
  for (let attempt = 0; attempt < 4; attempt++) {
    const current = await ctx.kv.getVersioned<unknown>(key);
    if (current && isGenCommit(current.value) && current.value.ref === ref) return true;
    if ((await genWriter(ctx).compareAndSet(key, current?.revision ?? null, { ref, until }, expiry)).applied) return true;
  }
  return (await readGenCommit(ctx, cart))?.ref === ref;
}

/**
 * Drops this cart's generation record after its hold is gone. The record is removed only when its ref is
 * still `ref` and the revision just read still matches, and only when no hold row of that generation remains.
 * A newer generation for the same cart has another ref, or a newer revision, and stays.
 */
async function releaseGen(ctx: PluginContext, cart: string, ref: string): Promise<void> {
  const key = genKey(cart);
  for (let attempt = 0; attempt < LIMIT_ATTEMPTS; attempt++) {
    const current = await ctx.kv.getVersioned<unknown>(key);
    if (!current || !isGenCommit(current.value) || current.value.ref !== ref) return;
    const page = await db(ctx).holds.query({ where: { cart, ref }, limit: 1 });
    if (page.items.length > 0) return;
    if ((await ctx.kv.compareAndDelete(key, current.revision)).applied) return;
  }
}

/**
 * Whether a live hold row can be adopted as this cart's committed hold. Pending rows never can.
 * A row marked true needs its generation record to name the same ref, so a partial commit that
 * marked one row and then failed on a later row is not adoptable. Rows from a store before the
 * generation record existed carry no marker field and count as committed when no record names
 * a different generation.
 */
export const isAdoptableHold = (hold: Hold, gen: GenCommit | null): boolean => {
  if (hold.committed === false) return false;
  if (hold.committed === true) return gen !== null && gen.ref === hold.ref;
  return gen === null || gen.ref === hold.ref;
};

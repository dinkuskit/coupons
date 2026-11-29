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
      // A replacement written since this page was read keeps its row and its counted slot.
      if (!current || Date.parse(current.value.until) > nowMs) continue;
      if (!(await db(ctx).holds.compareAndDelete(item.id, current.revision)).applied) continue;
      deleted += 1;
      await releaseHeld(ctx, current.value);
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
 * Active reservations of one limited coupon, in one versioned counter. The count grows only by a
 * compare-and-set that still sees room, so two checkouts cannot both take the last use. Expired rows
 * stay counted until a checkout reclaims one or the sweep releases it.
 */
interface LimitCounter { active: number }
const limitKey = (coupon: string) => `limit:${coupon}`;
const shopperId = (coupon: string, email: string) => `shopper:${coupon}:${email}`;

const isCounter = (value: unknown): value is LimitCounter =>
  typeof value === "object" && value !== null && typeof (value as { active?: unknown }).active === "number";

export interface ShopperSlot { cart: string; ref: string; until: string }
export interface ShopperUndo { revision: string; value: ShopperSlot }

const isSlot = (value: unknown): value is ShopperSlot => {
  if (typeof value !== "object" || value === null) return false;
  const slot = value as Record<string, unknown>;
  return typeof slot.cart === "string" && typeof slot.ref === "string" && typeof slot.until === "string";
};

const slotOf = (slot: ShopperSlot): ShopperSlot => ({ cart: slot.cart, ref: slot.ref, until: slot.until });

async function countCouponHolds(ctx: PluginContext, coupon: string): Promise<number> {
  let total = 0;
  let cursor: string | undefined;
  for (let page = 0; page < 20; page++) {
    const found = await db(ctx).holds.query({ where: { coupon }, limit: 100, ...(cursor ? { cursor } : {}) });
    total += found.items.length;
    if (!found.hasMore || !found.cursor) return total;
    cursor = found.cursor;
  }
  return Number.POSITIVE_INFINITY;
}

const retryable = (error: unknown) => error instanceof Error && error.message.includes("must be retried");

/** Creates the counter from the hold rows already stored. A lost create means another checkout wrote it. */
async function prepareLimit(ctx: PluginContext, coupon: string): Promise<boolean> {
  const key = limitKey(coupon);
  const current = await ctx.kv.getVersioned<unknown>(key);
  if (current && isCounter(current.value)) return true;
  const active = await countCouponHolds(ctx, coupon);
  if (!Number.isFinite(active)) return false;
  await ctx.kv.compareAndSet(key, current?.revision ?? null, { active });
  return true;
}

/** Grants one counted hold while the counter is still below `room`. False when the coupon is already full. */
export async function guardLimit(ctx: PluginContext, coupon: string, room: number): Promise<boolean> {
  if (!(room > 0)) return false;
  const key = limitKey(coupon);
  for (let attempt = 0; attempt < 8; attempt++) {
    if (!await prepareLimit(ctx, coupon)) return false;
    const current = await ctx.kv.getVersioned<unknown>(key);
    if (!current || !isCounter(current.value)) continue;
    if (current.value.active >= room) return false;
    try {
      if ((await ctx.kv.compareAndSet(key, current.revision, { active: current.value.active + 1 })).applied) return true;
    } catch (error) {
      if (attempt === 7 || !retryable(error)) throw error;
    }
  }
  return false;
}

/** Gives back one counted hold. A missing counter, or one already at zero, is left as it is. */
export async function releaseLimit(ctx: PluginContext, coupon: string): Promise<void> {
  const key = limitKey(coupon);
  for (let attempt = 0; attempt < 8; attempt++) {
    const current = await ctx.kv.getVersioned<unknown>(key);
    if (!current || !isCounter(current.value) || current.value.active <= 0) return;
    try {
      if ((await ctx.kv.compareAndSet(key, current.revision, { active: current.value.active - 1 })).applied) return;
    } catch (error) {
      if (attempt === 7 || !retryable(error)) throw error;
    }
  }
}

/** Takes one expired hold row for this coupon. The caller keeps its counted slot and writes the new row. */
export async function takeExpiredHold(ctx: PluginContext, coupon: string, now: number): Promise<boolean> {
  const at = new Date(now).toISOString();
  let cursor: string | undefined;
  for (let page = 0; page < 20; page++) {
    const found = await db(ctx).holds.query({ where: { coupon, until: { lte: at } }, limit: 100, ...(cursor ? { cursor } : {}) });
    for (const item of found.items) {
      const current = await db(ctx).holds.getVersioned(item.id);
      if (!current || Date.parse(current.value.until) > now) continue;
      if ((await db(ctx).holds.compareAndDelete(item.id, current.revision)).applied) return true;
    }
    if (!found.hasMore || !found.cursor) return false;
    cursor = found.cursor;
  }
  return false;
}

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

/** Returns the counted slot and, when the hold names a shopper, that shopper's slot. */
export async function releaseHeld(ctx: PluginContext, hold: Hold): Promise<void> {
  await releaseLimit(ctx, hold.coupon);
  if (hold.email) await releaseShopper(ctx, hold.coupon, hold.email, hold);
}

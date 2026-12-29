import type { PluginContext, SandboxedRouteContext } from "emdash/plugin";
import { ADDON, markHoldSettled, PluginRouteError } from "./checkout.js";
import { db, emailKey, findCode, findCodes, readCoupons, sha256 } from "./store.js";
import { keyOf } from "./terms.js";

/**
 * Coupons' courier inbox (dinkuskit/courier docs/doors.md). Commerce's `order.paid` news, carried by the store's
 * courier about once a minute, turns a checkout's held use into a counted use, once per order and coupon
 * (coupons-hold-20261124). A payment that arrives after its hold lapsed still counts, even over a coupon's limit.
 */
export const COURIER = 1;
export const SENDER = "dinkus-commerce";
export const TOPIC = "order.paid";
const BATCH = 50;
const MAX_ITEMS = 100;
const LAST_VISIT = "courier:last-visit";
const BOOKMARK = `courier:after:${encodeURIComponent(SENDER)}:${encodeURIComponent(TOPIC)}`;
const LATE_AFTER_MS = 5 * 60_000;
/** EmDash's sandbox bridge caps invocations at 30 storage+kv calls; 28 leaves headroom (26 for orders + 2 for cursor/bookmark). */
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

/** Every call under one invocation counts against its D1 budget, and the call past the budget stops the batch, not the process. */
interface Gate { used: number; limit: number }
class OverBudget extends Error { override name = "OverBudget"; }

const isCollection = (value: unknown): value is object => {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as { get?: unknown; query?: unknown };
  return typeof candidate.get === "function" && typeof candidate.query === "function";
};

/** The same context counting its own calls, so a tall batch pauses before the budget fails it. */
function metered(ctx: PluginContext, gate: Gate): PluginContext {
  const hit = (run: () => Promise<unknown>): Promise<unknown> => {
    if (gate.used >= gate.limit) throw new OverBudget();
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

/** What one batch learned about its coupons, so the ninth order does not re-read what the first read. */
interface Seen {
  coupon: Map<string, boolean>;
  code: Map<string, string | null>;
}

/** Uses persisted so far in this delivery, counted as each write lands so a budget pause mid-order still reports them. */
interface Progress { saved: number }

/** Records one paid order's uses and drops its holds; a repeated delivery changes nothing. */
async function count(ctx: PluginContext, use: NonNullable<ReturnType<typeof paidUse>>, at: string, seen: Seen, progress: Progress): Promise<void> {
  const email = use.email ? await emailKey(use.email) : undefined;
  // The coupons the hold named, so an edit, rename or turn-off since checkout never loses the use; else the codes.
  const named = (use.ref?.split(".").slice(1) ?? []).filter(id => /^c_[0-9a-f]{20}$/.test(id));
  let ids: string[];
  if (named.length) {
    ids = named;
    const unseen = [...new Set(ids)].filter(id => !seen.coupon.has(id));
    if (unseen.length) {
      const found = await readCoupons(ctx, unseen);
      for (const id of unseen) seen.coupon.set(id, found.has(id));
    }
  } else {
    ids = [];
    const unseenKeys = [...new Set(use.codes.map(keyOf))].filter(key => !seen.code.has(key));
    if (unseenKeys.length === 1) {
      const key = unseenKeys[0]!;
      const code = use.codes.find(c => keyOf(c) === key)!;
      const hit = await findCode(ctx, code);
      const id = hit && hit.id.length <= 64 ? hit.id : null;
      seen.code.set(key, id);
      if (id) seen.coupon.set(id, true);
    } else if (unseenKeys.length > 1) {
      const found = await findCodes(ctx, unseenKeys);
      for (const key of unseenKeys) {
        const id = found.get(key)?.id ?? null;
        seen.code.set(key, id);
        if (id) seen.coupon.set(id, true);
      }
    }
    for (const code of use.codes) {
      const id = seen.code.get(keyOf(code));
      if (id) ids.push(id);
    }
  }
  for (const id of new Set(ids)) {
    if (!seen.coupon.get(id)) continue;
    const row = { coupon: id, order: use.order, ...(email ? { email } : {}), test: use.test, at };
    if ((await db(ctx).uses.compareAndSet(`${use.order}:${id}`, null, row)).applied) progress.saved++;
  }
  if (use.ref) {
    const holds = db(ctx).holds;
    const page = await holds.query({ where: { ref: use.ref }, limit: 20 });
    let markedSettled = false;
    for (const { id } of page.items) {
      // A newer checkout can reuse this cart/coupon key after the old hold expires.
      const current = await holds.getVersioned(id);
      if (current?.value.ref === use.ref) {
        if (current.value.pinned && !markedSettled) {
          await markHoldSettled(ctx, use.ref, use.order, at);
          markedSettled = true;
        }
        await holds.compareAndDelete(id, current.revision);
      }
    }
  }
}

/** A fingerprint of a finished prefix. Orders appended after it do not change it; an edit inside it does. */
async function tagOf(items: unknown[]): Promise<string> {
  return sha256(JSON.stringify(items));
}

/**
 * How many leading orders of this page the last tick finished, or 0 when there is nothing to resume,
 * alongside the KV revision of the partial cursor for compare-and-set updates and deletes.
 * The cursor stores that prefix. A cursor written before then stores `tag` for the whole page and is
 * kept only when the page is still the same.
 */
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
  if (input.op === "wants") {
    await ctx.kv.set(LAST_VISIT, new Date().toISOString());
    const after = await ctx.kv.get<unknown>(BOOKMARK);
    return { courier: COURIER, wants: [{ from: SENDER, topic: TOPIC, after: typeof after === "string" ? after : null, limit: BATCH }] };
  }
  if (input.op !== "deliver") throw new PluginRouteError("BAD_COURIER_REQUEST", "An inbox answers \"wants\" and \"deliver\".", 400);
  const { from, topic, items } = input;
  if (from !== SENDER || topic !== TOPIC) throw new PluginRouteError("UNWANTED_TOPIC", "Coupons only takes paid orders from Commerce.", 400);
  if (!Array.isArray(items) || items.length > MAX_ITEMS) throw new PluginRouteError("BAD_COURIER_REQUEST", "A delivery needs at most 100 items.", 400);
  const after = typeof input.after === "string" ? input.after : null, next = typeof input.next === "string" ? input.next : null;
  // Two calls stay in hand for the page's own bookkeeping, after the orders stop the budget.
  const gate: Gate = { used: 0, limit: OPS - 2 };
  const inner = metered(ctx, gate);
  const before = await inner.kv.getVersioned<unknown>(BOOKMARK);
  const now = new Date().toISOString();
  const progress: Progress = { saved: 0 };
  const partial = await partialOf(inner, after, items);
  let done = partial.done;
  const partialRev = partial.revision;
  const seen: Seen = { coupon: new Map(), code: new Map() };
  let over = false;
  for (let index = done; index < items.length; index++) {
    const use = paidUse(items[index]);
    try {
      if (use) await count(inner, use, now, seen, progress);
    } catch (error) {
      if (!(error instanceof OverBudget)) throw error;
      over = true;
      break;
    }
    done = index + 1;
  }
  const saved = progress.saved;
  // The bookmark moves only after the uses are saved, and only from the bookmark this batch was asked from.
  // The partial cursor belongs to that same page: a later, stale, or CAS-losing delivery must not write or clear it.
  const current = typeof before?.value === "string" ? before.value : null;
  const owns = current === after;
  gate.limit = OPS;
  if (over || done < items.length) {
    if (owns) await inner.kv.compareAndSet(PARTIAL, partialRev, { after, done, prefixTag: await tagOf(items.slice(0, done)) });
    return { courier: COURIER, saved, moved: false };
  }
  const wantsMove = next !== null && next !== after;
  let moved = false;
  if (owns && wantsMove) moved = (await inner.kv.compareAndSet(BOOKMARK, before?.revision ?? null, next)).applied;
  if (owns && partialRev !== null && (!wantsMove || moved)) await inner.kv.compareAndDelete(PARTIAL, partialRev);
  return { courier: COURIER, saved, moved };
}

export interface CourierState { state: "visiting" | "late" | "missing"; lastVisit: string | null }

/** Whether the store's courier is coming by, for the owner's page: without it, paid uses are not counted. */
export async function courierState(ctx: PluginContext, now = Date.now()): Promise<CourierState> {
  const lastVisit = await ctx.kv.get<unknown>(LAST_VISIT);
  if (typeof lastVisit !== "string" || Number.isNaN(Date.parse(lastVisit))) return { state: "missing", lastVisit: null };
  return { state: now - Date.parse(lastVisit) > LATE_AFTER_MS ? "late" : "visiting", lastVisit };
}

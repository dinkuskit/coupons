// The store's checkout asks Coupons here, from its own server code with nobody signed in, then hands the answer
// to Commerce's add-ons door, `checkout/addons/start` (commerce-addons-door-20261124). EmDash plugins cannot call
// each other, so the store carries the answer; Commerce checks every price again and does the totals itself.
import type { PluginContext, SandboxedRouteContext } from "emdash/plugin";
import { usd } from "./dates.js";
import { price, unmet, type Line } from "./pricing.js";
import { db, emailKey, metered, newRef, OverBudget, PINNED_UNTIL, requireBudget, sha256, type Gate, type Guess, type Hold, type HoldMarker, type HoldPin, type Use } from "./store.js";
import { CODE_MAX, isCheckoutCode, isCoupon, keyOf, kindOf, type Coupon } from "./terms.js";

/** The name the add-ons door, the order and Commerce's paid news know this plugin's answers by. */
export const ADDON = "dinkus-coupons";
/** Up to 5 product or order codes and 1 shipping code on one order (coupons-combining-20261124). */
export const MONEY_CODES = 5;
const CODES_MAX = 6;
const LINES_MAX = 100;
/** A hold lasts until the order is paid or the payment page closes, at most 60 minutes (coupons-hold-20261124). */
export const HOLD_MS = 60 * 60_000;
/** 10 wrong codes on one cart, or 50 from one connection, then a one-hour wait (coupons-guessing-20261124). */
export const CART_TRIES = 10;
export const CONNECTION_TRIES = 50;
/** Distinct `used_by_you` email probes before a one-hour wait (5 on one cart, 25 across carts from one connection). */
export const CART_EMAIL_TRIES = 5;
export const CONNECTION_EMAIL_TRIES = 25;
const WAIT_MS = 60 * 60_000;

export type Reason = "not_found" | "not_started" | "expired" | "minimum" | "no_items" | "used_up" | "used_by_you" | "not_combinable" | "needs_email" | "try_later" | "unsupported";

/**
 * A refusal, in the shape of EmDash's own route error. EmDash's sandbox passes only the words of a thrown error back
 * to the caller (as ROUTE_ERROR, status 400), so the code leads the words as well.
 */
export class PluginRouteError extends Error {
  override name = "PluginRouteError";
  readonly retryable?: boolean;
  constructor(readonly code: string, message: string, readonly status: number, options?: { retryable?: boolean }) {
    super(`${code}: ${message}`);
    if (options?.retryable !== undefined) this.retryable = options.retryable;
  }
}

const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max && !/[\u0000-\u001f\u007f-\u009f]/.test(value);
const cents = (value: unknown): value is string => typeof value === "string" && /^\d{1,10}$/.test(value) && Number(value) <= 1e9;
const keysAre = (value: Record<string, unknown>, allowed: string[], needed: string[]) =>
  Object.keys(value).every(key => allowed.includes(key)) && needed.every(key => Object.hasOwn(value, key));

interface Ask { cart: string; connection?: string; email?: string; codes: string[]; lines: Line[]; hold: boolean }

function bad(words: string): never {
  throw new PluginRouteError("BAD_REQUEST", words, 400);
}

/** Only the store's own code: over HTTP a private route always carries a signed-in person. */
export function storeOnly(route: SandboxedRouteContext): Record<string, unknown> {
  if (route.user) throw new PluginRouteError("STORE_ONLY", "Only the store's own code may use this door.", 403);
  if (!record(route.input)) bad("Send a JSON object.");
  return route.input;
}

function ask(input: Record<string, unknown>): Ask {
  if (!keysAre(input, ["cart", "connection", "email", "codes", "lines", "hold"], ["cart", "codes", "lines"])) bad("Unknown or missing fields.");
  const { cart, connection, email, codes, lines, hold } = input;
  if (!text(cart, 200)) bad("cart is the cart's key, 1 to 200 characters.");
  if (connection !== undefined && !text(connection, 200)) bad("connection is 1 to 200 characters.");
  if (email !== undefined && !(text(email, 254) && /^[^\s@]+@[^\s@]+$/.test(email))) bad("email is the order's email address.");
  if (!Array.isArray(codes) || codes.length > CODES_MAX || !codes.every(code => typeof code === "string" && code.trim().length > 0 && code.trim().length <= CODE_MAX)) {
    bad(`codes holds up to ${CODES_MAX} codes of 1 to ${CODE_MAX} characters.`);
  }
  if (!Array.isArray(lines) || !lines.length || lines.length > LINES_MAX) bad(`lines holds 1 to ${LINES_MAX} checkout lines.`);
  const seen = new Set<string>();
  const checked = lines.map((line: unknown): Line => {
    if (!record(line) || !keysAre(line, ["item", "product", "price", "quantity", "sale", "categories"], ["item", "price", "quantity"])) bad("A line is { item, product, price, quantity, sale, categories }.");
    const { item, product, price: unit, quantity, sale, categories } = line;
    if (!text(item, 200) || seen.has(item)) bad("Each line names a different item, 1 to 200 characters.");
    seen.add(item);
    if (product !== undefined && !text(product, 200)) bad("A line's product is 1 to 200 characters.");
    if (!cents(unit)) bad("A line's price is whole cents as a string, at most 1000000000.");
    if (!Number.isSafeInteger(quantity) || (quantity as number) < 1 || (quantity as number) > 10_000) bad("A line's quantity is 1 to 10000.");
    if (sale !== undefined && typeof sale !== "boolean") bad("A line's sale is true or false.");
    if (categories !== undefined && !(Array.isArray(categories) && categories.length <= 50 && categories.every(slug => text(slug, 200)))) bad("A line's categories are up to 50 slugs.");
    return { item, product: (product as string | undefined) ?? item, price: unit, quantity: quantity as number, sale: sale === true, categories: (categories as string[] | undefined) ?? [] };
  });
  if (hold !== undefined && typeof hold !== "boolean") bad("hold is true or false.");
  return { cart, ...(connection ? { connection } : {}), ...(email ? { email } : {}), codes: codes.map(code => code.trim()), lines: checked, hold: hold === true };
}

const MESSAGES: Record<Reason, (coupon?: Coupon) => string> = {
  not_found: () => "This code isn't valid.",
  not_started: () => "This code can't be used yet.",
  expired: () => "This code has expired.",
  minimum: coupon => coupon?.minimum.type === "amount" ? `This code needs an order of ${usd(coupon.minimum.cents)} or more.`
    : coupon?.minimum.type === "items" ? `This code needs ${coupon.minimum.count} or more items.` : "Your order doesn't meet this code's minimum.",
  no_items: () => "This code doesn't apply to anything in your cart.",
  used_up: () => "This code has been used up.",
  used_by_you: () => "You've already used this code.",
  not_combinable: () => "This code can't be used with your other codes.",
  needs_email: () => "Enter your email to use this code.",
  try_later: () => "Too many codes were tried. Try again in an hour.",
  unsupported: () => "This code uses characters checkout can't use. Ask the store for a code that uses only English letters, numbers, dashes and underscores.",
};
const DISPLACED_MESSAGE = "Another code already covers these items.";

export type CodeResult =
  | { code: string; ok: true; off: string; freeShipping: boolean; reason?: "displaced"; message?: string }
  | { code: string; ok: false; reason: Reason; message: string };
export interface AddonAnswer { from: string; ref?: string; codes: string[]; ship?: "free"; lines: { item: string; price: string; qty: number; off: string }[] }

const blocked = (guess: Guess | null, now: number) => Boolean(guess?.blocked && Date.parse(guess.until) > now);

function nextGuessState(live: Guess | null, now: number, patch: Partial<Guess>, reachBlock: boolean): Guess {
  const isBlocked = Boolean(live?.blocked) || reachBlock;
  const until = live?.blocked
    ? live.until
    : isBlocked
      ? new Date(now + WAIT_MS).toISOString()
      : (live?.until ?? new Date(now + WAIT_MS).toISOString());
  return {
    wrong: live?.wrong ?? 0,
    ...(live?.emailProbes !== undefined ? { emailProbes: live.emailProbes } : {}),
    ...(live?.emails !== undefined ? { emails: live.emails } : {}),
    ...patch,
    until,
    blocked: isBlocked,
  };
}

async function updateGuess<T>(
  ctx: PluginContext,
  id: string,
  now: number,
  mutate: (live: Guess | null) => { write: false; result: T } | { write: true; next: Guess; result: T },
  initial?: { value: Guess; revision: string } | null,
): Promise<T> {
  for (let tries = 0; tries < 4; tries++) {
    const current = tries === 0 && initial !== undefined ? initial : await db(ctx).guesses.getVersioned(id);
    const live = current && Date.parse(current.value.until) > now ? current.value : null;
    const step = mutate(live);
    if (!step.write) return step.result;
    if ((await db(ctx).guesses.compareAndSet(id, current?.revision ?? null, step.next)).applied) return step.result;
  }
  contention();
}

/** Counts `delta` wrong codes in one atomic write; true when that reached or passed the limit. */
function wrong(ctx: PluginContext, id: string, allowed: number, delta: number, now: number): Promise<boolean> {
  return updateGuess(ctx, id, now, live => {
    const count = (live?.wrong ?? 0) + delta;
    const next = nextGuessState(live, now, { wrong: count }, count >= allowed);
    return { write: true, next, result: next.blocked };
  });
}

/** Counts one distinct `used_by_you` email probe per cart and connection; true when blocked. */
async function recordEmailProbe(
  ctx: PluginContext,
  cartGuess: string,
  connectionGuess: string | null,
  email: string,
  now: number,
  gate?: Gate,
): Promise<boolean> {
  if (gate) requireBudget(gate, connectionGuess ? 4 : 2);
  let cartInitial: { value: Guess; revision: string } | null | undefined;
  let connBlocked = false;
  if (connectionGuess) {
    cartInitial = await db(ctx).guesses.getVersioned(cartGuess);
    const liveCart = cartInitial && Date.parse(cartInitial.value.until) > now ? cartInitial.value : null;
    if (Array.isArray(liveCart?.emails) && liveCart.emails.includes(email)) return Boolean(liveCart.blocked);
    connBlocked = await updateGuess(ctx, connectionGuess, now, live => {
      const probes = (live?.emailProbes ?? 0) + 1;
      const next = nextGuessState(live, now, { emailProbes: probes }, probes >= CONNECTION_EMAIL_TRIES);
      return { write: true, next, result: next.blocked };
    });
  }
  const cartBlocked = await updateGuess(ctx, cartGuess, now, live => {
    const seen = Array.isArray(live?.emails) ? live.emails : [];
    if (seen.includes(email)) return { write: false, result: Boolean(live?.blocked) };
    const probes = (live?.emailProbes ?? 0) + 1;
    const emails = seen.length < CART_EMAIL_TRIES ? [...seen, email] : seen;
    const next = nextGuessState(live, now, { emailProbes: probes, emails }, probes >= CART_EMAIL_TRIES);
    return { write: true, next, result: next.blocked };
  }, cartInitial);
  return cartBlocked || connBlocked;
}

interface Entry { id: string; coupon: Coupon; at: number }
interface Claim { id: string; revision: string }

// Longer than the sandbox's default 30-second wall time, not the shopper's 60-minute payment window.
const CLAIM_MS = 60_000;
/** EmDash's sandbox bridge caps one route invocation at 30 storage+kv calls. */
const BRIDGE_CAP = 30;

function contention(): never {
  // An unavailable check, not a refused code: the store must keep the codes for retry.
  throw new PluginRouteError("CONTENTION", "Check the codes again.", 409);
}

function budgetExceeded(): never {
  // Deterministic 30-call bridge budget admission failure, distinct from transient CAS contention.
  // Do not auto-retry the unchanged request; the condition can clear as active holds expire or with fewer codes.
  throw new PluginRouteError("CHECKOUT_BUDGET_EXCEEDED", "Try fewer discount codes or check again later.", 409, { retryable: false });
}

// A cart-specific hold alone cannot exclude another cart between counting and writing. Claim the
// limited use while deciding Pay. Empty fields cannot match a coupon id, cart hash or payment ref.
// A stopped worker leaves only a short-lived row for the existing hold sweep, not a permanent lock.
async function claim(ctx: PluginContext, key: string, now: number): Promise<Claim> {
  const holds = db(ctx).holds;
  const id = `claim:${key}`;
  const until = new Date(now + CLAIM_MS).toISOString();
  const result = await holds.compareAndSet(id, null, { coupon: "", cart: "", ref: "", until });
  if (result.applied) return { id, revision: result.revision };
  // Clear an abandoned claim for the next try if budget allows. Never spin or take another checkout's place.
  try {
    const current = await holds.getVersioned(id);
    if (current && Date.parse(current.value.until) <= now) await holds.compareAndDelete(id, current.revision);
  } catch (error) {
    if (!(error instanceof OverBudget)) throw error;
  }
  contention();
}

interface OwnHolds { items: { id: string; data: Hold }[]; hasMore: boolean }

/** Read active holds before paid uses: the courier saves a use before removing its hold. */
async function checkLimits(
  ctx: PluginContext,
  entries: Entry[],
  cart: string,
  email: string | undefined,
  at: string,
  hold: boolean,
  cachedOwn: OwnHolds | null = null,
) {
  const taken = new Map<number, Reason | null>();
  if (!entries.length) return { taken, own: cachedOwn && !cachedOwn.hasMore ? cachedOwn.items : null, ownCache: cachedOwn };
  const { holds, uses } = db(ctx);
  const couponById = new Map(entries.map(e => [e.id, e.coupon]));
  const limitIds = [...new Set(entries.filter(e => e.coupon.limit !== undefined).map(e => e.id))];
  const shopperOnlyIds = email
    ? [...new Set(entries.filter(e => e.coupon.limit === undefined && e.coupon.oncePerShopper).map(e => e.id))]
    : [];
  const shopperLimitIds = email
    ? [...new Set(entries.filter(e => e.coupon.limit !== undefined && e.coupon.oncePerShopper).map(e => e.id))]
    : [];

  // Phase 1 (Holds ONLY): finish every active-hold read and fallback before any paid-use read starts,
  // because the courier writes a paid use before deleting its hold (a413d223).
  let ownCache = cachedOwn;
  const [holdsPage, shopperOnlyHoldsPage, loadedOwn] = await Promise.all([
    limitIds.length ? holds.query({ where: { coupon: { in: limitIds }, until: { gt: at } }, limit: 100 }) : Promise.resolve(null),
    shopperOnlyIds.length ? holds.query({ where: { coupon: { in: shopperOnlyIds }, email: email!, until: { gt: at } }, limit: 100 }) : Promise.resolve(null),
    hold && !ownCache ? holds.query({ where: { cart }, limit: 20 }) : Promise.resolve(ownCache),
  ]);
  ownCache = loadedOwn;

  const mine = async (id: string, forEmail?: string) => {
    if (!ownCache) ownCache = await holds.query({ where: { cart }, limit: 20 });
    if (ownCache.hasMore) return holds.count({ coupon: id, cart, until: { gt: at }, ...(forEmail ? { email: forEmail } : {}) });
    return ownCache.items.filter(({ data }) => data.coupon === id && data.until > at && (!forEmail || data.email === forEmail)).length;
  };

  // Pre-aggregate active holds for limited coupons, or fall back when >100 rows exist.
  const otherHeldById = new Map<string, number>();
  const otherShopperHeldById = new Map<string, number>();
  if (limitIds.length && holdsPage && !holdsPage.hasMore) {
    const totals = new Map<string, number>();
    const mineTotals = new Map<string, number>();
    const shopperTotals = new Map<string, number>();
    const mineShoppers = new Map<string, number>();
    for (const { data } of holdsPage.items) {
      totals.set(data.coupon, (totals.get(data.coupon) ?? 0) + 1);
      if (data.cart === cart) mineTotals.set(data.coupon, (mineTotals.get(data.coupon) ?? 0) + 1);
      if (email && data.email === email) {
        shopperTotals.set(data.coupon, (shopperTotals.get(data.coupon) ?? 0) + 1);
        if (data.cart === cart) mineShoppers.set(data.coupon, (mineShoppers.get(data.coupon) ?? 0) + 1);
      }
    }
    for (const id of limitIds) {
      otherHeldById.set(id, Math.max(0, (totals.get(id) ?? 0) - (mineTotals.get(id) ?? 0)));
    }
    for (const id of shopperLimitIds) {
      otherShopperHeldById.set(id, Math.max(0, (shopperTotals.get(id) ?? 0) - (mineShoppers.get(id) ?? 0)));
    }
  } else if (limitIds.length) {
    const totals = await Promise.all(limitIds.map(async id => ({ id, total: await holds.count({ coupon: id, until: { gt: at } }) })));
    for (const { id, total } of totals) {
      const mineTotal = total ? await mine(id) : 0;
      otherHeldById.set(id, Math.max(0, total - mineTotal));
    }
    const shopperFallbackIds = shopperLimitIds.filter(id => {
      const held = otherHeldById.get(id) ?? 0;
      return held > 0 && held < couponById.get(id)!.limit!;
    });
    if (email && shopperFallbackIds.length) {
      const shopperPage = await holds.query({ where: { coupon: { in: shopperFallbackIds }, email, until: { gt: at } }, limit: 100 });
      if (!shopperPage.hasMore) {
        for (const { data } of shopperPage.items) {
          if (data.cart !== cart) otherShopperHeldById.set(data.coupon, (otherShopperHeldById.get(data.coupon) ?? 0) + 1);
        }
      } else {
        for (const id of shopperFallbackIds) {
          const shopperTotal = await holds.count({ coupon: id, email, until: { gt: at } });
          otherShopperHeldById.set(id, Math.max(0, shopperTotal - await mine(id, email)));
        }
      }
    }
  }

  // Unlimited oncePerShopper coupons are always queried filtered by email so global volume never triggers hasMore.
  if (shopperOnlyIds.length && shopperOnlyHoldsPage && !shopperOnlyHoldsPage.hasMore) {
    for (const { data } of shopperOnlyHoldsPage.items) {
      if (data.cart !== cart) otherShopperHeldById.set(data.coupon, (otherShopperHeldById.get(data.coupon) ?? 0) + 1);
    }
  } else if (email && shopperOnlyIds.length) {
    for (const id of shopperOnlyIds) {
      const shopperTotal = await holds.count({ coupon: id, email, until: { gt: at } });
      otherShopperHeldById.set(id, Math.max(0, shopperTotal - await mine(id, email)));
    }
  }

  // Phase 2 (Uses ONLY): all authoritative hold counts are complete; skip coupons already refused by holds.
  const limitUseIds = limitIds.filter(id => (otherHeldById.get(id) ?? 0) < couponById.get(id)!.limit!);
  const shopperLimitUseIds = shopperLimitIds.filter(
    id => (otherHeldById.get(id) ?? 0) < couponById.get(id)!.limit! && (otherShopperHeldById.get(id) ?? 0) === 0,
  );
  const shopperOnlyUseIds = shopperOnlyIds.filter(id => (otherShopperHeldById.get(id) ?? 0) === 0);

  const [usesPage, shopperOnlyUsesPage] = await Promise.all([
    limitUseIds.length ? uses.query({ where: { coupon: { in: limitUseIds }, test: false }, limit: 100 }) : Promise.resolve(null),
    shopperOnlyUseIds.length ? uses.query({ where: { coupon: { in: shopperOnlyUseIds }, email: email!, test: false }, limit: 100 }) : Promise.resolve(null),
  ]);

  const usedTotalById = new Map<string, number>();
  const usedShopperById = new Map<string, number>();
  const limitUsesExact = Boolean(usesPage && !usesPage.hasMore);
  let shopperLimitUsesExact = limitUsesExact;
  if (limitUseIds.length && usesPage && limitUsesExact) {
    for (const { data } of usesPage.items) {
      usedTotalById.set(data.coupon, (usedTotalById.get(data.coupon) ?? 0) + 1);
      if (email && data.email === email) usedShopperById.set(data.coupon, (usedShopperById.get(data.coupon) ?? 0) + 1);
    }
  } else if (email && shopperLimitUseIds.length) {
    const shopperUsesPage = await uses.query({ where: { coupon: { in: shopperLimitUseIds }, email, test: false }, limit: 100 });
    if (!shopperUsesPage.hasMore) {
      shopperLimitUsesExact = true;
      for (const { data } of shopperUsesPage.items) usedShopperById.set(data.coupon, (usedShopperById.get(data.coupon) ?? 0) + 1);
    }
  }

  const shopperOnlyUsesExact = Boolean(shopperOnlyUsesPage && !shopperOnlyUsesPage.hasMore);
  if (shopperOnlyUseIds.length && shopperOnlyUsesPage && shopperOnlyUsesExact) {
    for (const { data } of shopperOnlyUsesPage.items) usedShopperById.set(data.coupon, (usedShopperById.get(data.coupon) ?? 0) + 1);
  }

  for (const { id, coupon, at: index } of entries) {
    const otherHeld = otherHeldById.get(id) ?? 0;
    if (coupon.limit !== undefined) {
      if (otherHeld >= coupon.limit) {
        taken.set(index, "used_up");
        continue;
      }
      const used = limitUsesExact ? (usedTotalById.get(id) ?? 0) : await uses.count({ coupon: id, test: false });
      if (otherHeld + used >= coupon.limit) {
        taken.set(index, "used_up");
        continue;
      }
    }
    if (coupon.oncePerShopper && email) {
      const otherShopper = otherShopperHeldById.get(id) ?? 0;
      if (otherShopper > 0) {
        taken.set(index, "used_by_you");
        continue;
      }
      const exact = coupon.limit !== undefined ? shopperLimitUsesExact : shopperOnlyUsesExact;
      const usedByYou = exact ? (usedShopperById.get(id) ?? 0) : await uses.count({ coupon: id, email, test: false });
      if (usedByYou > 0) {
        taken.set(index, "used_by_you");
        continue;
      }
    }
    taken.set(index, coupon.oncePerShopper && hold && !email ? "needs_email" : null);
  }
  return { taken, own: ownCache && !ownCache.hasMore ? ownCache.items : null, ownCache };
}

/**
 * `POST checkout/answer`: checks the typed codes against the cart's lines and prices them. With `hold`, which the
 * store sends as checkout starts, it holds a use of each code that applies and names the hold in `ref`. A money
 * code that takes $0 — wholly displaced by a better product code, fully covered by earlier order codes, or
 * rounding to $0 on lines that small — and does not waive shipping, stays non-blocking (`ok: true`, `off: "0"`) so
 * checkout proceeds, and is left out of `answer.codes` and holds so it is not held or counted; its own limit and
 * combining slot are settled only on the codes that actually price. The displaced ones also carry
 * `reason: "displaced"` and a message. A refused checkout still gets the per-code results, but no answer.
 */
/** Completion markers outlive delayed retries of `holds/pin`, then age out via the 5-minute sweep. */
const MARKER_TTL_MS = 2 * HOLD_MS;

const lineageKey = (cart: string) => `lineage:${cart}`;
const holdRefMarkerKey = async (holdRef: string) => `marker:${await sha256(holdRef)}`;

const markerRow = (marker: HoldMarker, until: string): Guess => ({ wrong: 0, blocked: false, until, marker });

/** Shared marker helper so `order.paid` settlement fences delayed `holds/pin` retries without touching unpinned rows. */
export async function markHoldSettled(ctx: PluginContext, holdRef: string, orderId: string, at: string): Promise<void> {
  const base = Number.isNaN(Date.parse(at)) ? Date.now() : Date.parse(at);
  const until = new Date(base + MARKER_TTL_MS).toISOString();
  await db(ctx).guesses.put(await holdRefMarkerKey(holdRef), markerRow({ state: "settled", orderId, at }, until));
}

const isHoldMarker = (value: unknown): value is HoldMarker =>
  record(value) && (value.state === "pinned" || value.state === "released" || value.state === "settled" || value.state === "replaced") && typeof value.orderId === "string";

const markerOf = (row: Guess | null | undefined): HoldMarker | null => (row?.marker && isHoldMarker(row.marker) ? row.marker : null);

function liveLineage(row: Guess | null | undefined, nowSec: number): Record<string, number> {
  const out: Record<string, number> = Object.create(null) as Record<string, number>;
  if (!row || !record(row.lineage)) return out;
  for (const [id, deadline] of Object.entries(row.lineage)) {
    if (typeof deadline === "number" && Number.isSafeInteger(deadline) && deadline > nowSec) out[id] = deadline;
  }
  return out;
}

/**
 * Ensures a fixed, non-sliding 60-minute lineage deadline (Unix seconds) for each coupon claimed on this cart.
 * Stored with `guesses` using the latest live deadline as `until` so the existing 5-minute sweep removes
 * abandoned carts once every coupon epoch expires.
 */
async function ensureLineage(
  ctx: PluginContext,
  cart: string,
  coupons: string[],
  now: number,
  seedDeadlines: ReadonlyMap<string, number> = new Map(),
  gate?: Gate,
  reserveAfter = 0,
): Promise<Map<string, number>> {
  const key = lineageKey(cart);
  const guesses = db(ctx).guesses;
  const nowSec = Math.floor(now / 1000);
  const fresh = Math.floor((now + HOLD_MS) / 1000);
  for (let tries = 0; tries < 4; tries++) {
    const current = await guesses.getVersioned(key);
    const map = liveLineage(current?.value, nowSec);
    let dirty = record(current?.value?.lineage)
      ? Object.keys(current.value.lineage).length !== Object.keys(map).length
      : false;
    for (const id of coupons) {
      if (map[id] === undefined) {
        const seeded = seedDeadlines.get(id);
        map[id] = seeded !== undefined && seeded > nowSec ? Math.min(fresh, seeded) : fresh;
        dirty = true;
      }
    }
    if (!dirty) return new Map(coupons.map(id => [id, map[id]!]));
    if (gate) requireBudget(gate, 1 + reserveAfter);
    const values = Object.values(map);
    const maxDeadline = values.length ? Math.max(...values) : fresh;
    const next: Guess = { wrong: 0, blocked: false, until: new Date(maxDeadline * 1000).toISOString(), lineage: { ...map } };
    if ((await guesses.compareAndSet(key, current?.revision ?? null, next)).applied) {
      return new Map(coupons.map(id => [id, map[id]!]));
    }
  }
  contention();
}

const earliestDeadline = (deadlines: Iterable<number>): number | undefined => {
  let min: number | undefined;
  for (const value of deadlines) if (min === undefined || value < min) min = value;
  return min;
};

const holdPinnedError = (): never => {
  throw new PluginRouteError("HOLD_PINNED", "This checkout's coupon hold is pinned until released.", 409);
};

export async function answerCheckout(route: SandboxedRouteContext, ctx: PluginContext): Promise<{ codes: CodeResult[]; answer: AddonAnswer | null; couponDeadlineAt?: number }> {
  const input = ask(storeOnly(route));
  const claims: Claim[] = [];
  let releasing = false;
  const gate: Gate = { used: 0, limit: BRIDGE_CAP, reserve: () => (releasing ? 0 : claims.length) };
  const inner = metered(ctx, gate);
  let result: { codes: CodeResult[]; answer: AddonAnswer | null; couponDeadlineAt?: number } | undefined;
  let overBudget = false;
  try {
    result = await check(inner, input, claims, gate);
  } catch (error) {
    if (error instanceof OverBudget) overBudget = true;
    else throw error;
  } finally {
    releasing = true;
    const released = await Promise.all(claims.map(c => db(inner).holds.compareAndDelete(c.id, c.revision)));
    if (!overBudget && result?.answer && released.some(r => !r.applied)) contention();
  }
  if (overBudget) budgetExceeded();
  return result!;
}

async function check(ctx: PluginContext, input: Ask, claims: Claim[], gate: Gate) {
  const now = Date.now(), at = new Date(now).toISOString();
  const cart = await sha256(`cart:${input.cart}`);
  const email = input.email ? await emailKey(input.email) : undefined;
  const cartGuess = `cart:${cart}`, connectionGuess = input.connection ? `connection:${await sha256(`connection:${input.connection}`)}` : null;
  const guessKeys = connectionGuess ? [cartGuess, connectionGuess] : [cartGuess];
  const guessRows = guessKeys.length > 1
    ? await db(ctx).guesses.getMany(guessKeys)
    : await db(ctx).guesses.get(cartGuess).then(row => {
        const map = new Map<string, Guess>();
        if (row) map.set(cartGuess, row);
        return map;
      });
  const cartRow = guessRows.get(cartGuess) ?? null;
  const connRow = connectionGuess ? (guessRows.get(connectionGuess) ?? null) : null;
  let waiting = blocked(cartRow, now) || blocked(connRow, now);
  const cartWrong = cartRow && Date.parse(cartRow.until) > now ? cartRow.wrong : 0;
  const connWrong = connRow && Date.parse(connRow.until) > now ? connRow.wrong : 0;
  let cartDelta = 0;
  let connDelta = 0;

  const results: (CodeResult | null)[] = [];
  let pool: Entry[] = [];
  // One indexed lookup instead of six leaves room for the conditional writes and cleanup on Pay.
  const typed = new Map<string, string>();
  for (const code of input.codes) if (!typed.has(keyOf(code))) typed.set(keyOf(code), code);
  const matches = waiting || !typed.size ? [] : (await db(ctx).coupons.query({ where: { key: { in: [...typed.keys()] } }, limit: typed.size })).items;
  for (const [key, code] of typed) {
    const refuse = (reason: Reason, coupon?: Coupon) => results.push({ code, ok: false, reason, message: MESSAGES[reason](coupon) });
    if (waiting) { refuse("try_later"); continue; }
    const found = matches.find(item => item.data?.key === key);
    // A turned-off code answers exactly like a code that does not exist, and counts as a wrong guess.
    if (!found || !isCoupon(found.data) || !found.data.on) {
      cartDelta++;
      if (connectionGuess) connDelta++;
      const cartDone = cartWrong + cartDelta >= CART_TRIES;
      const connectionDone = connectionGuess ? connWrong + connDelta >= CONNECTION_TRIES : false;
      waiting = cartDone || connectionDone;
      refuse("not_found");
      continue;
    }
    const { id, data: coupon } = found;
    if (!isCheckoutCode(coupon.code)) { refuse("unsupported"); continue; }
    if (Date.parse(coupon.starts) > now) { refuse("not_started"); continue; }
    if (coupon.ends && Date.parse(coupon.ends) <= now) { refuse("expired"); continue; }
    const short = unmet(coupon, input.lines);
    if (short) { refuse(short, coupon); continue; }
    pool.push({ id, coupon, at: results.length });
    results.push(null);
  }
  if (cartDelta > 0) {
    const cartBlocked = await wrong(ctx, cartGuess, CART_TRIES, cartDelta, now);
    const connBlocked = connectionGuess && connDelta > 0
      ? await wrong(ctx, connectionGuess, CONNECTION_TRIES, connDelta, now)
      : false;
    if (cartBlocked || connBlocked) {
      for (const entry of pool) {
        results[entry.at] = { code: entry.coupon.code, ok: false, reason: "try_later", message: MESSAGES.try_later() };
      }
      pool = [];
    }
  }

  // Limits and combining are settled on the coupons that actually price something (or waive shipping):
  // a code wholly displaced by a better product code, fully covered by earlier order codes, or rounding
  // to $0 neither blocks checkout with its own limit nor takes a combining slot from a later code.
  // Removing a refused code can revive a displaced one, and when a provisional blocker is later removed,
  // earlier combining refusals that fit the settled effective set are reconsidered until stable.
  // Keep each claim through the final hold write, including when stacking needs another pricing pass.
  const takenOnce = new Map<number, Reason | null>();
  const fitsWith = (accepted: typeof pool, entry: (typeof pool)[number]) => {
    const kind = kindOf(entry.coupon);
    const sameKind = accepted.filter(other => (kindOf(other.coupon) === "shipping") === (kind === "shipping")).length;
    return sameKind < (kind === "shipping" ? 1 : MONEY_CODES) &&
      accepted.every(other => other.coupon.combines[kind] && entry.coupon.combines[kindOf(other.coupon)]);
  };
  const allFit = (entries: typeof pool) => {
    const accepted: typeof pool = [];
    for (const entry of entries) {
      if (!fitsWith(accepted, entry)) return false;
      accepted.push(entry);
    }
    return true;
  };
  let lastOwn: { id: string; data: Hold }[] | null = null;
  let ownCache: OwnHolds | null = null;
  let recordedEmailProbe = false;
  let available = pool;
  let priced = price(pool.map(entry => entry.coupon), input.lines);
  for (;;) {
    const effective = pool.filter((_entry, index) => !priced.displaced[index] && !priced.empty[index]);
    const fresh = effective.filter(entry => !takenOnce.has(entry.at));
    if (input.hold && !results.some(result => result && !result.ok)) {
      // Acquisition order must not depend on the order shoppers entered their codes.
      for (const { id, coupon } of fresh.sort((a, b) => a.id.localeCompare(b.id))) {
        const key = coupon.limit !== undefined ? id : coupon.oncePerShopper && email ? `${id}:${email}` : null;
        if (!key) continue;
        // Require room for both acquiring this claim and releasing it in finally.
        requireBudget(gate, 2);
        claims.push(await claim(ctx, key, now));
      }
    }
    const { taken: checked, own, ownCache: nextOwnCache } = await checkLimits(ctx, fresh, cart, email, at, input.hold, ownCache);
    if (nextOwnCache) ownCache = nextOwnCache;
    if (own) lastOwn = own;
    let sawUsedByYou = false;
    for (const [index, reason] of checked) {
      takenOnce.set(index, reason);
      if (reason === "used_by_you") sawUsedByYou = true;
    }
    if (sawUsedByYou && email && !recordedEmailProbe) {
      recordedEmailProbe = true;
      const cartEmailSeen = Boolean(cartRow && Date.parse(cartRow.until) > now && Array.isArray(cartRow.emails) && cartRow.emails.includes(email));
      if (!cartEmailSeen && await recordEmailProbe(ctx, cartGuess, connectionGuess, email, now, gate)) {
        for (const entry of available) {
          if (results[entry.at] === null || results[entry.at]?.ok || takenOnce.get(entry.at) === "used_by_you") {
            results[entry.at] = { code: entry.coupon.code, ok: false, reason: "try_later", message: MESSAGES.try_later() };
          }
        }
        pool = [];
        break;
      }
    }
    const takenRefused = new Set<number>();
    for (const entry of effective) {
      const gone = takenOnce.get(entry.at) ?? null;
      if (gone) {
        takenRefused.add(entry.at);
        results[entry.at] = { code: entry.coupon.code, ok: false, reason: gone, message: MESSAGES[gone]() };
      }
    }
    if (takenRefused.size) {
      available = available.filter(entry => !takenRefused.has(entry.at));
      pool = pool.filter(entry => !takenRefused.has(entry.at));
      priced = price(pool.map(entry => entry.coupon), input.lines);
      continue;
    }
    const acceptedHere: typeof pool = [];
    const fitsRefused = new Set<number>();
    for (const entry of effective) {
      if (fitsWith(acceptedHere, entry)) acceptedHere.push(entry);
      else fitsRefused.add(entry.at);
    }
    if (fitsRefused.size) {
      pool = pool.filter(entry => !fitsRefused.has(entry.at));
      priced = price(pool.map(entry => entry.coupon), input.lines);
      continue;
    }
    const inPool = new Set(pool.map(entry => entry.at));
    let revivedPool: typeof pool | null = null;
    let revivedPriced: ReturnType<typeof price> | null = null;
    for (const candidate of available) {
      if (inPool.has(candidate.at)) continue;
      const trialPool = available.filter(entry => inPool.has(entry.at) || entry.at === candidate.at);
      const trialPriced = price(trialPool.map(entry => entry.coupon), input.lines);
      const trialEffective = trialPool.filter((_entry, index) => !trialPriced.displaced[index] && !trialPriced.empty[index]);
      if (allFit(trialEffective)) {
        revivedPool = trialPool;
        revivedPriced = trialPriced;
        break;
      }
    }
    if (revivedPool && revivedPriced) {
      pool = revivedPool;
      priced = revivedPriced;
      continue;
    }
    for (const entry of available) {
      if (!inPool.has(entry.at)) {
        results[entry.at] = { code: entry.coupon.code, ok: false, reason: "not_combinable", message: MESSAGES.not_combinable() };
      }
    }
    break;
  }
  const kept: typeof pool = [];
  pool.forEach((entry, index) => {
    if (priced.displaced[index]) {
      results[entry.at] = { code: entry.coupon.code, ok: true, off: "0", freeShipping: false, reason: "displaced", message: DISPLACED_MESSAGE };
      return;
    }
    if (priced.empty[index]) {
      results[entry.at] = { code: entry.coupon.code, ok: true, off: "0", freeShipping: false };
      return;
    }
    results[entry.at] = { code: entry.coupon.code, ok: true, off: String(priced.byCoupon[index]), freeShipping: entry.coupon.freeShipping };
    kept.push(entry);
  });
  const codes = results as CodeResult[];
  // A refusal stops checkout. Keep the preview, but don't acquire or replace a hold for a payment that won't start.
  if (input.hold && codes.some(result => !result.ok)) return { codes, answer: null };
  if (!kept.length) {
    if (input.hold) await releaseCart(ctx, cart);
    return { codes, answer: null };
  }
  const answer: AddonAnswer = {
    from: ADDON,
    codes: kept.map(entry => entry.coupon.code),
    ...(kept.some(entry => entry.coupon.freeShipping) ? { ship: "free" as const } : {}),
    lines: input.lines.map((line, index) => ({ item: line.item, price: line.price, qty: line.quantity, off: String(priced.lines[index]) })),
  };
  if (claims.length && Date.now() >= now + CLAIM_MS) contention();
  let couponDeadlineAt: number | undefined;
  if (input.hold) {
    const held = await hold(ctx, cart, kept.map(entry => entry.id), email, now, lastOwn, gate);
    answer.ref = held.ref;
    couponDeadlineAt = held.couponDeadlineAt;
  }
  return { codes, answer, ...(couponDeadlineAt !== undefined ? { couponDeadlineAt } : {}) };
}

/** Holds one use of each coupon for this cart. The same codes again keep the hold, its ref and its end time. */
async function hold(
  ctx: PluginContext,
  cart: string,
  coupons: string[],
  email: string | undefined,
  now: number,
  prefetched: { id: string; data: Hold }[] | null = null,
  gate?: Gate,
): Promise<{ ref: string; couponDeadlineAt?: number }> {
  const items = prefetched ?? (await db(ctx).holds.query({ where: { cart }, limit: 20 })).items;
  const live = items.filter(item => item.data.pinned || Date.parse(item.data.until) > now);
  const hasPinned = live.some(item => item.data.pinned);
  // Expiry or a partial release can leave just the requested rows under a larger ref.
  // Pinning and paid orders use the ids in that ref, not just the rows still here.
  const priorRef = live[0]?.data.ref;
  const named = priorRef?.split(".").slice(1) ?? [];
  const same = live.length === coupons.length && named.length === coupons.length &&
    coupons.every(id => named.includes(id) && live.some(item => item.data.coupon === id)) &&
    live.every(item => item.data.ref === priorRef && item.data.email === email);
  if (same && hasPinned) {
    const pinnedDeadline = earliestDeadline(live.flatMap(item => item.data.pinned?.deadlineAt !== undefined ? [item.data.pinned.deadlineAt] : []));
    return { ref: live[0]!.data.ref, ...(pinnedDeadline !== undefined ? { couponDeadlineAt: pinnedDeadline } : {}) };
  }
  if (hasPinned) holdPinnedError();
  const oldRefs = !same && items.length ? [...new Set(items.map(item => item.data.ref))] : [];
  // Reserve 1 CAS per outgoing ref, 1 batched getMany for any already-present markers, deleteMany, and putMany.
  const mutationCalls = same ? 0 : oldRefs.length + (oldRefs.length ? 1 : 0) + (items.length ? 1 : 0) + 1;
  if (gate && !same) requireBudget(gate, 1 + mutationCalls);
  // Seed missing lineage entries for both incoming and outgoing live holds so legacy deadlines survive replacement.
  const seedDeadlines = new Map<string, number>();
  for (const item of live) {
    const untilMs = Date.parse(item.data.until);
    if (!Number.isNaN(untilMs) && untilMs > now) seedDeadlines.set(item.data.coupon, Math.floor(untilMs / 1000));
  }
  const lineageCoupons = same ? coupons : [...new Set([...coupons, ...live.map(item => item.data.coupon)])];
  const deadlines = await ensureLineage(ctx, cart, lineageCoupons, now, seedDeadlines, gate, mutationCalls);
  const couponDeadlineAt = earliestDeadline(coupons.flatMap(id => deadlines.has(id) ? [deadlines.get(id)!] : []));
  if (same) return { ref: live[0]!.data.ref, couponDeadlineAt };
  // Never start fencing/deleting prior holds unless the full replacement plus claim cleanup fits in budget.
  if (gate) requireBudget(gate, mutationCalls);
  if (items.length) {
    // Fence each outgoing ref via one optimistic CAS on `guesses` before deleteMany so a concurrent holds/pin
    // cannot pin a row we delete, and the marker ages out automatically via the 5-minute sweep.
    const guesses = db(ctx).guesses;
    const nowIso = new Date(now).toISOString();
    const markerUntil = new Date(now + MARKER_TTL_MS).toISOString();
    const unapplied: string[] = [];
    for (const oldRef of oldRefs) {
      const refKey = await holdRefMarkerKey(oldRef);
      const fenced = await guesses.compareAndSet(refKey, null, markerRow({ state: "replaced", orderId: cart, at: nowIso }, markerUntil));
      if (!fenced.applied) unapplied.push(refKey);
    }
    if (unapplied.length) {
      const existing = await guesses.getMany(unapplied);
      for (const row of existing.values()) {
        if (markerOf(row)?.state === "pinned") holdPinnedError();
      }
    }
    if (gate) requireBudget(gate, 2);
    await db(ctx).holds.deleteMany(items.map(item => item.id));
  }
  // The ref names the coupons too, so the paid order is counted against them even after a rename.
  const ref = [newRef(), ...coupons].join(".");
  const defaultUntil = now + HOLD_MS;
  await db(ctx).holds.putMany(coupons.map(coupon => {
    const deadlineAt = deadlines.get(coupon);
    const capMs = deadlineAt !== undefined ? Math.min(defaultUntil, deadlineAt * 1000) : defaultUntil;
    const until = new Date(capMs).toISOString();
    return { id: `${cart}:${coupon}`, data: { coupon, cart, ref, ...(email ? { email } : {}), until } };
  }));
  return { ref, couponDeadlineAt };
}

async function seedLiveHoldLineage(ctx: PluginContext, items: { id: string; data: Hold }[], now: number): Promise<void> {
  const live = items.filter(item => !item.data.pinned && Date.parse(item.data.until) > now);
  if (!live.length) return;
  const byCart = new Map<string, { ids: Set<string>; seeds: Map<string, number> }>();
  for (const item of live) {
    let bucket = byCart.get(item.data.cart);
    if (!bucket) { bucket = { ids: new Set(), seeds: new Map() }; byCart.set(item.data.cart, bucket); }
    bucket.ids.add(item.data.coupon);
    bucket.seeds.set(item.data.coupon, Math.floor(Date.parse(item.data.until) / 1000));
  }
  for (const [cart, { ids, seeds }] of byCart) {
    await ensureLineage(ctx, cart, [...ids], now, seeds);
  }
}

async function releaseCart(ctx: PluginContext, cart: string): Promise<number> {
  const holds = db(ctx).holds;
  const page = await holds.query({ where: { cart }, limit: 20 });
  // Persist outgoing legacy deadlines before deleting their rows so a later reclaim cannot extend the epoch.
  await seedLiveHoldLineage(ctx, page.items, Date.now());
  let released = 0;
  for (const { id, data } of page.items) {
    if (data.pinned) continue;
    // Re-read and delete conditionally so a concurrent holds/pin that wins is preserved.
    const current = await holds.getVersioned(id);
    if (!current || current.value.pinned) continue;
    if ((await holds.compareAndDelete(id, current.revision)).applied) released++;
  }
  return released;
}

/** `POST checkout/release`: the payment page closed without a payment, so the cart's unpinned held uses go back. */
export async function releaseCheckout(route: SandboxedRouteContext, ctx: PluginContext): Promise<{ released: number }> {
  const input = storeOnly(route);
  if (!keysAre(input, ["cart"], ["cart"]) || !text(input.cart, 200)) bad("Send { cart }.");
  return { released: await releaseCart(ctx, await sha256(`cart:${input.cart}`)) };
}

interface HoldControlInput { orderId: string; attemptId: string; operationKey: string; holdRef: string }

function parseHoldControl(route: SandboxedRouteContext): HoldControlInput {
  const input = storeOnly(route);
  if (!keysAre(input, ["orderId", "attemptId", "operationKey", "holdRef"], ["orderId", "attemptId", "operationKey", "holdRef"])) {
    bad("Send { orderId, attemptId, operationKey, holdRef }.");
  }
  const { orderId, attemptId, operationKey, holdRef } = input;
  if (!text(orderId, 200) || !text(attemptId, 200) || !text(operationKey, 200) || !text(holdRef, 200)) {
    bad("orderId, attemptId, operationKey, and holdRef are 1 to 200 characters.");
  }
  return { orderId, attemptId, operationKey, holdRef };
}

function expectedRefCoupons(holdRef: string): string[] {
  const parts = holdRef.split(".");
  if (parts.length < 2 || !parts[0]) {
    throw new PluginRouteError("HOLD_PIN_FAILED", "Invalid hold reference.", 409);
  }
  const coupons = parts.slice(1);
  if (!coupons.every(id => id.length > 0)) {
    throw new PluginRouteError("HOLD_PIN_FAILED", "Invalid hold reference.", 409);
  }
  return [...new Set(coupons)];
}

async function deleteHoldRows(ctx: PluginContext, holdRef: string, orderId: string, attemptId: string, now = Date.now()): Promise<number> {
  const holds = db(ctx).holds;
  const page = await holds.query({ where: { ref: holdRef }, limit: 20 });
  // Persist outgoing legacy deadlines before exact-ref release removes their last copy.
  await seedLiveHoldLineage(ctx, page.items, now);
  let released = 0;
  for (const { id } of page.items) {
    let settled = false;
    for (let tries = 0; tries < 3; tries++) {
      const current = await holds.getVersioned(id);
      if (current?.value.ref !== holdRef) { settled = true; break; }
      if (current.value.pinned && (current.value.pinned.orderId !== orderId || current.value.pinned.attemptId !== attemptId)) {
        settled = true;
        break;
      }
      if ((await holds.compareAndDelete(id, current.revision)).applied) {
        released++;
        settled = true;
        break;
      }
    }
    if (!settled) {
      throw new PluginRouteError("HOLD_RELEASE_FAILED", "Hold changed while releasing; retry cleanup.", 409);
    }
  }
  return released;
}

/**
 * `POST holds/pin`: pins an exact coupon hold before payment issuance so TTL sweeps and limit checks retain
 * the liability past the normal 60-minute hold expiry until explicit `holds/release` or `order.paid` settlement.
 */
export async function pinHold(route: SandboxedRouteContext, ctx: PluginContext): Promise<{
  ok: true;
  holdRef: string;
  pinned: true;
  couponDeadlineAt: number | null;
  alreadyPinned: boolean;
}> {
  const { orderId, attemptId, operationKey, holdRef } = parseHoldControl(route);
  const expectedCoupons = expectedRefCoupons(holdRef);
  const expectedSet = new Set(expectedCoupons);
  const now = Date.now(), nowIso = new Date(now).toISOString();
  const guesses = db(ctx).guesses;
  const refKey = await holdRefMarkerKey(holdRef);
  const markerRecord = await guesses.getVersioned(refKey);
  const marker = markerOf(markerRecord?.value);
  if (marker?.state === "released" || marker?.state === "settled" || marker?.state === "replaced") {
    throw new PluginRouteError("HOLD_PIN_FAILED", "This hold has already ended.", 409);
  }
  if (marker?.state === "pinned" && (marker.orderId !== orderId || marker.attemptId !== attemptId || marker.operationKey !== operationKey)) {
    throw new PluginRouteError("HOLD_PIN_FAILED", "This hold is already pinned to another checkout operation.", 409);
  }

  const holds = db(ctx).holds;
  const page = await holds.query({ where: { ref: holdRef }, limit: 20 });
  if (!page.items.length) {
    throw new PluginRouteError("HOLD_PIN_FAILED", "No matching hold found to pin.", 409);
  }
  const presentCoupons = new Set(page.items.map(({ data }) => data.coupon));
  if (expectedCoupons.some(id => !presentCoupons.has(id)) || page.items.some(({ data }) => !expectedSet.has(data.coupon))) {
    throw new PluginRouteError("HOLD_PIN_FAILED", "One or more coupons in this hold reference are no longer held.", 409);
  }
  for (const { data } of page.items) {
    if (data.pinned) {
      if (data.pinned.orderId !== orderId || data.pinned.attemptId !== attemptId || data.pinned.operationKey !== operationKey) {
        throw new PluginRouteError("HOLD_PIN_FAILED", "This hold is already pinned to another checkout operation.", 409);
      }
    } else if (Date.parse(data.until) <= now) {
      throw new PluginRouteError("HOLD_PIN_FAILED", "This hold expired before it could be pinned.", 409);
    }
  }

  const cart = page.items[0]!.data.cart;
  const seedDeadlines = new Map<string, number>();
  for (const { data } of page.items) {
    if (data.pinned?.deadlineAt !== undefined) {
      seedDeadlines.set(data.coupon, data.pinned.deadlineAt);
    } else {
      const untilMs = Date.parse(data.until);
      if (!Number.isNaN(untilMs) && untilMs > now) seedDeadlines.set(data.coupon, Math.floor(untilMs / 1000));
    }
  }
  const allAlreadyPinned = marker?.state === "pinned" && page.items.every(({ data }) => data.pinned !== undefined);
  // Seed missing lineage KV when pinning a pre-upgrade hold directly so later release/reclaim cycles cannot extend it.
  const lineage = allAlreadyPinned
    ? new Map(page.items.map(({ data }) => [data.coupon, seedDeadlines.get(data.coupon)]).filter((entry): entry is [string, number] => entry[1] !== undefined))
    : await ensureLineage(ctx, cart, page.items.map(({ data }) => data.coupon), now, seedDeadlines);
  const deadlineFor = (couponId: string, existing?: HoldPin, fallbackUntil?: string): number | undefined => {
    if (existing?.deadlineAt !== undefined) return existing.deadlineAt;
    const fromLineage = lineage.get(couponId);
    if (fromLineage !== undefined) return fromLineage;
    if (fallbackUntil && !Number.isNaN(Date.parse(fallbackUntil))) return Math.floor(Date.parse(fallbackUntil) / 1000);
    return undefined;
  };
  const deadlines = page.items
    .map(({ data }) => deadlineFor(data.coupon, data.pinned, data.until))
    .filter((value): value is number => value !== undefined);
  const couponDeadlineAt = earliestDeadline(deadlines) ?? null;

  if (allAlreadyPinned) {
    return { ok: true, holdRef, pinned: true, couponDeadlineAt, alreadyPinned: true };
  }

  // Acquire the hold marker by CAS before pinning rows so concurrent release/settlement wins cleanly.
  let markerRev = markerRecord?.revision ?? null;
  if (marker?.state !== "pinned") {
    const claimed = await guesses.compareAndSet(refKey, markerRev, markerRow({
      state: "pinned", orderId, attemptId, operationKey, at: nowIso,
    }, PINNED_UNTIL));
    if (!claimed.applied) {
      const latest = await guesses.getVersioned(refKey);
      const latestMarker = markerOf(latest?.value);
      if (latestMarker?.state === "pinned" && latestMarker.orderId === orderId && latestMarker.attemptId === attemptId && latestMarker.operationKey === operationKey) {
        markerRev = latest?.revision ?? null;
      } else {
        throw new PluginRouteError("HOLD_PIN_FAILED", "This hold changed while pinning.", 409);
      }
    }
  }

  const pinnedRows: { id: string; priorUntil: string }[] = [];
  let alreadyPinned = marker?.state === "pinned";
  try {
    for (const { id } of page.items) {
      const current = await holds.getVersioned(id);
      if (!current || current.value.ref !== holdRef) {
        throw new PluginRouteError("HOLD_PIN_FAILED", "Hold vanished before pinning completed.", 409);
      }
      if (current.value.pinned) {
        if (current.value.pinned.orderId !== orderId || current.value.pinned.attemptId !== attemptId || current.value.pinned.operationKey !== operationKey) {
          throw new PluginRouteError("HOLD_PIN_FAILED", "This hold is already pinned to another checkout operation.", 409);
        }
        alreadyPinned = true;
        continue;
      }
      if (Date.parse(current.value.until) <= now) {
        throw new PluginRouteError("HOLD_PIN_FAILED", "This hold expired before it could be pinned.", 409);
      }
      const deadlineAt = deadlineFor(current.value.coupon, undefined, current.value.until);
      const pin: HoldPin = {
        orderId, attemptId, operationKey, pinnedAt: nowIso, holdUntil: current.value.until,
        ...(deadlineAt !== undefined ? { deadlineAt } : {}),
      };
      const updated = await holds.compareAndSet(id, current.revision, { ...current.value, until: PINNED_UNTIL, pinned: pin });
      if (!updated.applied) {
        throw new PluginRouteError("HOLD_PIN_FAILED", "This hold changed before pinning completed.", 409);
      }
      pinnedRows.push({ id, priorUntil: pin.holdUntil });
      alreadyPinned = false;
    }
  } catch (error) {
    // Best-effort rollback of rows pinned by this failed call and release the marker if we created it.
    for (const { id, priorUntil } of pinnedRows) {
      const current = await holds.getVersioned(id);
      if (current?.value.pinned?.operationKey === operationKey && current.value.ref === holdRef) {
        const { pinned: _removed, ...rest } = current.value;
        await holds.compareAndSet(id, current.revision, { ...rest, until: priorUntil });
      }
    }
    if (marker?.state !== "pinned") {
      const currentMarker = await guesses.getVersioned(refKey);
      const value = markerOf(currentMarker?.value);
      if (currentMarker && value?.state === "pinned" && value.operationKey === operationKey) {
        await guesses.compareAndDelete(refKey, currentMarker.revision);
      }
    }
    throw error;
  }

  return { ok: true, holdRef, pinned: true, couponDeadlineAt, alreadyPinned };
}

/**
 * `POST holds/release`: idempotently releases a pinned (or unpinned) hold by exact `holdRef` and records
 * a bounded completion marker in `guesses` so delayed retries of `holds/pin` cannot resurrect it while the
 * 5-minute sweep cleans up finished markers. Does not reset the 60-minute lineage deadline for the cart epoch.
 */
export async function releaseHold(route: SandboxedRouteContext, ctx: PluginContext): Promise<{
  ok: true;
  holdRef: string;
  released: number;
  alreadyReleased: boolean;
  settled?: boolean;
}> {
  const { orderId, attemptId, operationKey, holdRef } = parseHoldControl(route);
  const now = Date.now(), nowIso = new Date(now).toISOString();
  const markerUntil = new Date(now + MARKER_TTL_MS).toISOString();
  const guesses = db(ctx).guesses;
  const refKey = await holdRefMarkerKey(holdRef);

  const refRecord = await guesses.getVersioned(refKey);
  const refMarker = markerOf(refRecord?.value);
  const expireMarker = async (expectedRev: string, marker: HoldMarker) => {
    if ((await guesses.compareAndSet(refKey, expectedRev, markerRow(marker, markerUntil))).applied) return;
    const latest = await guesses.getVersioned(refKey);
    const latestMarker = markerOf(latest?.value);
    if (latest && latestMarker?.state === "released" && latest.value.until === PINNED_UNTIL) {
      await guesses.compareAndSet(refKey, latest.revision, markerRow(latestMarker, markerUntil));
    }
  };
  if (refMarker?.state === "settled") {
    return { ok: true, holdRef, released: 0, alreadyReleased: true, settled: true };
  }
  if (refMarker?.state === "released" || refMarker?.state === "replaced") {
    if (refMarker.state === "released" && (refMarker.orderId !== orderId || (refMarker.attemptId !== undefined && refMarker.attemptId !== attemptId))) {
      throw new PluginRouteError("HOLD_RELEASE_FAILED", "This hold belongs to a different checkout.", 409);
    }
    // Resume deleting any hold rows left behind if an earlier release/replace failed after persisting the marker.
    const released = await deleteHoldRows(ctx, holdRef, orderId, attemptId, now);
    if (refRecord && refRecord.value.until === PINNED_UNTIL) await expireMarker(refRecord.revision, refMarker);
    return { ok: true, holdRef, released, alreadyReleased: released === 0 };
  }

  const holds = db(ctx).holds;
  const page = await holds.query({ where: { ref: holdRef }, limit: 20 });
  for (const { data } of page.items) {
    if (data.pinned && (data.pinned.orderId !== orderId || data.pinned.attemptId !== attemptId)) {
      throw new PluginRouteError("HOLD_RELEASE_FAILED", "This hold belongs to a different checkout.", 409);
    }
  }
  if (refMarker?.state === "pinned" && (refMarker.orderId !== orderId || refMarker.attemptId !== attemptId)) {
    throw new PluginRouteError("HOLD_RELEASE_FAILED", "This hold belongs to a different checkout.", 409);
  }

  // Keep the release fence pinned (unswept) until matching hold rows are gone, then start the bounded retention TTL.
  const marker: HoldMarker = { state: "released", orderId, attemptId, operationKey, at: nowIso };
  const marked = await guesses.compareAndSet(refKey, refRecord?.revision ?? null, markerRow(marker, PINNED_UNTIL));
  if (!marked.applied) {
    const latest = await guesses.getVersioned(refKey);
    const latestMarker = markerOf(latest?.value);
    if (latestMarker?.state === "settled") {
      return { ok: true, holdRef, released: 0, alreadyReleased: true, settled: true };
    }
    if (latestMarker?.state === "released" || latestMarker?.state === "replaced") {
      if (latestMarker.state === "released" && (latestMarker.orderId !== orderId || (latestMarker.attemptId !== undefined && latestMarker.attemptId !== attemptId))) {
        throw new PluginRouteError("HOLD_RELEASE_FAILED", "This hold belongs to a different checkout.", 409);
      }
      const released = await deleteHoldRows(ctx, holdRef, orderId, attemptId, now);
      if (latest && latest.value.until === PINNED_UNTIL) await expireMarker(latest.revision, latestMarker);
      return { ok: true, holdRef, released, alreadyReleased: released === 0 };
    }
    throw new PluginRouteError("HOLD_RELEASE_FAILED", "This hold changed while releasing.", 409);
  }

  const released = await deleteHoldRows(ctx, holdRef, orderId, attemptId, now);
  await expireMarker(marked.revision, marker);
  return { ok: true, holdRef, released, alreadyReleased: false };
}


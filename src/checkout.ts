// The store's checkout asks Coupons here, from its own server code with nobody signed in, then hands the answer
// to Commerce's add-ons door, `checkout/addons/start` (commerce-addons-door-20261124). EmDash plugins cannot call
// each other, so the store carries the answer; Commerce checks every price again and does the totals itself.
import type { PluginContext, SandboxedRouteContext } from "emdash/plugin";
import { usd } from "./dates.js";
import {
  buildNotHeldReceipt,
  buildPinReceipt,
  buildReleaseReceipt,
  deterministicHoldKey,
  findDeterministicSlot,
  isDeterministicHoldInput,
  isDeterministicHoldRecord,
  markDeterministicHoldConsumed,
  negotiateCheckoutHoldCapabilities,
  normalizePinDeterministicHoldInput,
  normalizeReleaseDeterministicHoldInput,
  PluginRouteError,
  upsertDeterministicSlot,
  withoutPendingLink,
  type CheckoutHoldCapabilitiesResponse,
  type CheckoutHoldNotHeldReceipt,
  type CheckoutHoldPinReceipt,
  type CheckoutHoldReleaseReceipt,
  type DeterministicHoldRecord,
  type DeterministicHoldSlot,
  type NormalizedDeterministicHoldInput,
} from "./holds.js";
import { price, unmet, type Line } from "./pricing.js";
import {
  cartEnvelopeKey,
  CLOCK_SKEW_MARGIN_MS,
  computeEnvelopeUntil,
  db,
  emailKey,
  emptyCartEnvelope,
  envelopeRowIds,
  hasLiveIdleState,
  holdRowId,
  holdSnapshotKey,
  isCartEnvelope,
  isHoldSnapshotRecord,
  isReceiptRecord,
  legacyLineageKey,
  legacyMarkerKey,
  legacyMarkerOf,
  makeHoldRef,
  maxLineageUntilIso,
  metered,
  newNonce,
  OverBudget,
  parseHoldRef,
  parseLegacyHoldRef,
  pendingCleanupOf,
  PINNED_UNTIL,
  pruneLineage,
  requireBudget,
  sha256,
  toIdleEnvelope,
  TRANSITIONAL_LEASE_MS,
  withoutPendingCleanup,
  type CartEnvelope,
  type ConnectionGuess,
  type CouponSnapshot,
  type Gate,
  type GuessDoc,
  type Hold,
  type HoldSnapshotRecord,
  type LegacyHoldMarker,
  type LegacyHoldPin,
} from "./store.js";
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

/** EmDash's sandbox bridge caps one route invocation at 30 storage+kv calls; checkout/answer caps normal/saturated work at 27 (+3 reserved). */
const BRIDGE_CAP = 30;
const ANSWER_WORK_LIMIT = 27;
const PIN_WORK_LIMIT = 26;

export type Reason = "not_found" | "not_started" | "expired" | "minimum" | "no_items" | "used_up" | "used_by_you" | "not_combinable" | "needs_email" | "try_later" | "unsupported";

export { PluginRouteError };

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

function contention(): never {
  throw new PluginRouteError("CONTENTION", "Check the codes again.", 409, { retryable: true });
}

function budgetExceeded(): never {
  throw new PluginRouteError("CHECKOUT_BUDGET_EXCEEDED", "Try fewer discount codes or check again later.", 409, { retryable: false });
}

function holdPinnedError(): never {
  throw new PluginRouteError("HOLD_PINNED", "This checkout's coupon hold is pinned until released.", 409);
}

export function normalizeCartEnvelope(doc: GuessDoc | null | undefined, cartHash: string, nowMs: number): CartEnvelope {
  if (isCartEnvelope(doc)) return doc;
  const base = emptyCartEnvelope(cartHash, nowMs);
  if (doc && record(doc) && typeof doc.wrong === "number" && typeof doc.until === "string") {
    const live = Date.parse(doc.until) > nowMs;
    if (live) {
      base.wrong = doc.wrong;
      base.blocked = Boolean(doc.blocked);
      base.guessUntil = doc.until;
      if (typeof doc.emailProbes === "number") base.emailProbes = doc.emailProbes;
      if (Array.isArray(doc.emails)) base.emails = doc.emails.filter((e): e is string => typeof e === "string");
      base.until = doc.until;
    }
  }
  return base;
}

const isGuessBlocked = (doc: GuessDoc | null | undefined, nowMs: number): boolean => {
  if (!doc) return false;
  if (isCartEnvelope(doc)) return Boolean(doc.blocked && doc.guessUntil && Date.parse(doc.guessUntil) > nowMs);
  return Boolean((doc as ConnectionGuess).blocked && Date.parse(doc.until) > nowMs);
};

const guessWrongCount = (doc: GuessDoc | null | undefined, nowMs: number): number => {
  if (!doc) return 0;
  if (isCartEnvelope(doc)) return doc.guessUntil && Date.parse(doc.guessUntil) > nowMs ? doc.wrong : 0;
  return Date.parse(doc.until) > nowMs ? (doc as ConnectionGuess).wrong : 0;
};

const guessEmailsSeen = (doc: GuessDoc | null | undefined, nowMs: number): string[] => {
  if (!doc) return [];
  if (isCartEnvelope(doc)) return doc.guessUntil && Date.parse(doc.guessUntil) > nowMs && Array.isArray(doc.emails) ? doc.emails : [];
  return Date.parse(doc.until) > nowMs && Array.isArray((doc as ConnectionGuess).emails) ? (doc as ConnectionGuess).emails! : [];
};

function applyCartGuessPatch(
  existing: GuessDoc | null,
  cartHash: string,
  nowMs: number,
  mutate: (live: { wrong: number; blocked: boolean; guessUntil?: string; emailProbes?: number; emails?: string[] } | null) =>
    { write: false; blocked: boolean } | { write: true; wrong: number; blocked: boolean; guessUntil: string; emailProbes?: number; emails?: string[] },
): { write: false; result: boolean; doc?: CartEnvelope } | { write: true; next: CartEnvelope; result: boolean } {
  const env = normalizeCartEnvelope(existing, cartHash, nowMs);
  const live = env.guessUntil && Date.parse(env.guessUntil) > nowMs
    ? { wrong: env.wrong, blocked: env.blocked, guessUntil: env.guessUntil, emailProbes: env.emailProbes, emails: env.emails }
    : null;
  const step = mutate(live);
  if (!step.write) return { write: false, result: step.blocked, doc: env };
  const next: CartEnvelope = {
    ...env,
    wrong: step.wrong,
    blocked: step.blocked,
    guessUntil: step.guessUntil,
    ...(step.emailProbes !== undefined ? { emailProbes: step.emailProbes } : {}),
    ...(step.emails !== undefined ? { emails: step.emails } : {}),
    until: "1970-01-01T00:00:00.000Z",
  };
  if (step.emailProbes === undefined) delete next.emailProbes;
  if (step.emails === undefined) delete next.emails;
  next.until = computeEnvelopeUntil(next, nowMs);
  return { write: true, next, result: step.blocked };
}

async function updateCartGuess(
  ctx: PluginContext,
  cartKey: string,
  cartHash: string,
  nowMs: number,
  mutate: Parameters<typeof applyCartGuessPatch>[3],
  initial?: { value: GuessDoc; revision: string } | null,
): Promise<{ blocked: boolean; revision: string | null; envelope: CartEnvelope | null }> {
  for (let tries = 0; tries < 4; tries++) {
    const current = tries === 0 && initial !== undefined ? initial : await db(ctx).guesses.getVersioned(cartKey);
    const step = applyCartGuessPatch(current?.value ?? null, cartHash, nowMs, mutate);
    if (!step.write) return { blocked: step.result, revision: current?.revision ?? null, envelope: step.doc ?? null };
    const cas = await db(ctx).guesses.compareAndSet(cartKey, current?.revision ?? null, step.next);
    if (cas.applied) return { blocked: step.result, revision: cas.revision, envelope: step.next };
  }
  contention();
}

async function updateConnectionGuess(
  ctx: PluginContext,
  connKey: string,
  nowMs: number,
  mutate: (live: ConnectionGuess | null) => { write: false; result: boolean } | { write: true; next: ConnectionGuess; result: boolean },
): Promise<boolean> {
  for (let tries = 0; tries < 4; tries++) {
    const current = await db(ctx).guesses.getVersioned(connKey);
    const raw = current?.value as ConnectionGuess | undefined;
    const live = raw && Date.parse(raw.until) > nowMs ? raw : null;
    const step = mutate(live);
    if (!step.write) return step.result;
    if ((await db(ctx).guesses.compareAndSet(connKey, current?.revision ?? null, step.next)).applied) return step.result;
  }
  contention();
}

function nextConnState(live: ConnectionGuess | null, nowMs: number, patch: Partial<ConnectionGuess>, reachBlock: boolean): ConnectionGuess {
  const isBlocked = Boolean(live?.blocked) || reachBlock;
  const until = live?.blocked
    ? live.until
    : isBlocked
      ? new Date(nowMs + WAIT_MS).toISOString()
      : (live?.until ?? new Date(nowMs + WAIT_MS).toISOString());
  return {
    kind: "connection",
    wrong: live?.wrong ?? 0,
    ...(live?.emailProbes !== undefined ? { emailProbes: live.emailProbes } : {}),
    ...(live?.emails !== undefined ? { emails: live.emails } : {}),
    ...patch,
    until,
    blocked: isBlocked,
  };
}

function wrongCart(
  ctx: PluginContext,
  cartKey: string,
  cartHash: string,
  delta: number,
  nowMs: number,
  initial?: { value: GuessDoc; revision: string } | null,
) {
  return updateCartGuess(ctx, cartKey, cartHash, nowMs, live => {
    const count = (live?.wrong ?? 0) + delta;
    const reachBlock = count >= CART_TRIES;
    const isBlocked = Boolean(live?.blocked) || reachBlock;
    const guessUntil = live?.blocked
      ? live.guessUntil!
      : isBlocked
        ? new Date(nowMs + WAIT_MS).toISOString()
        : (live?.guessUntil ?? new Date(nowMs + WAIT_MS).toISOString());
    return {
      write: true,
      wrong: count,
      blocked: isBlocked,
      guessUntil,
      ...(live?.emailProbes !== undefined ? { emailProbes: live.emailProbes } : {}),
      ...(live?.emails !== undefined ? { emails: live.emails } : {}),
    };
  }, initial);
}

function wrongConnection(ctx: PluginContext, connKey: string, delta: number, nowMs: number): Promise<boolean> {
  return updateConnectionGuess(ctx, connKey, nowMs, live => {
    const count = (live?.wrong ?? 0) + delta;
    const next = nextConnState(live, nowMs, { wrong: count }, count >= CONNECTION_TRIES);
    return { write: true, next, result: next.blocked };
  });
}

async function recordEmailProbe(
  ctx: PluginContext,
  cartKey: string,
  cartHash: string,
  connKey: string | null,
  email: string,
  nowMs: number,
  gate?: Gate,
  cartInitial?: { value: GuessDoc; revision: string } | null,
): Promise<{ blocked: boolean; revision: string | null; envelope: CartEnvelope | null }> {
  if (gate) requireBudget(gate, connKey ? 4 : 2);
  let initial = cartInitial;
  let connBlocked = false;
  if (connKey) {
    if (initial === undefined) initial = await db(ctx).guesses.getVersioned(cartKey);
    const seen = guessEmailsSeen(initial?.value ?? null, nowMs);
    if (seen.includes(email)) {
      return { blocked: isGuessBlocked(initial?.value ?? null, nowMs), revision: initial?.revision ?? null, envelope: isCartEnvelope(initial?.value) ? initial.value : null };
    }
    connBlocked = await updateConnectionGuess(ctx, connKey, nowMs, live => {
      const probes = (live?.emailProbes ?? 0) + 1;
      const next = nextConnState(live, nowMs, { emailProbes: probes }, probes >= CONNECTION_EMAIL_TRIES);
      return { write: true, next, result: next.blocked };
    });
  }
  const cartResult = await updateCartGuess(ctx, cartKey, cartHash, nowMs, live => {
    const seen = Array.isArray(live?.emails) ? live.emails : [];
    if (seen.includes(email)) return { write: false, blocked: Boolean(live?.blocked) };
    const probes = (live?.emailProbes ?? 0) + 1;
    const emails = seen.length < CART_EMAIL_TRIES ? [...seen, email] : seen;
    const reachBlock = probes >= CART_EMAIL_TRIES;
    const isBlocked = Boolean(live?.blocked) || reachBlock;
    const guessUntil = live?.blocked
      ? live.guessUntil!
      : isBlocked
        ? new Date(nowMs + WAIT_MS).toISOString()
        : (live?.guessUntil ?? new Date(nowMs + WAIT_MS).toISOString());
    return {
      write: true,
      wrong: live?.wrong ?? 0,
      blocked: isBlocked,
      guessUntil,
      emailProbes: probes,
      emails,
    };
  }, initial);
  return { blocked: cartResult.blocked || connBlocked, revision: cartResult.revision, envelope: cartResult.envelope };
}

interface Entry { id: string; coupon: Coupon; at: number }

function priorOpenHoldsGlobal(prior: CartEnvelope | null, couponId: string, nowMs: number): boolean {
  if (!prior || !prior.currentRef) return false;
  if (prior.phase === "open") {
    if (!prior.holdDeadline || Date.parse(prior.holdDeadline) <= nowMs) return false;
  } else if (prior.phase !== "pinned") {
    return false;
  }
  return prior.couponSnapshot.some(c => c.id === couponId);
}

function priorOpenHoldsShopper(prior: CartEnvelope | null, couponId: string, emailHash: string, nowMs: number): boolean {
  if (!priorOpenHoldsGlobal(prior, couponId, nowMs)) return false;
  return prior!.emailHash === emailHash;
}

function isLiveLegacyHold(row: Hold, cartHash: string, couponId: string, nowMs: number, atIso: string): boolean {
  if (row.cart !== cartHash || row.coupon !== couponId) return false;
  const legacyCoupons = parseLegacyHoldRef(row.ref);
  if (!legacyCoupons || !legacyCoupons.includes(couponId)) return false;
  const untilMs = Date.parse(row.until);
  return !Number.isNaN(untilMs) && untilMs > nowMs && row.until > atIso;
}

function legacyHoldsGlobal(legacyHolds: readonly Hold[], cartHash: string, couponId: string, nowMs: number, atIso: string): boolean {
  return legacyHolds.some(row => isLiveLegacyHold(row, cartHash, couponId, nowMs, atIso));
}

function legacyHoldsShopper(legacyHolds: readonly Hold[], cartHash: string, couponId: string, emailHash: string, nowMs: number, atIso: string): boolean {
  return legacyHolds.some(row => row.email === emailHash && isLiveLegacyHold(row, cartHash, couponId, nowMs, atIso));
}

type HoldRefStatus = "committed" | "staged";

function classifyHoldRef(ref: string, otherEnv: GuessDoc | undefined): HoldRefStatus {
  if (parseHoldRef(ref) === null) return "committed";
  if (otherEnv && isCartEnvelope(otherEnv) && otherEnv.phase === "replacing" && otherEnv.pendingRef === ref) {
    return "staged";
  }
  return "committed";
}

const isPotentiallyStagedCart = (refs: ReadonlySet<string>): boolean => {
  for (const ref of refs) if (parseHoldRef(ref) === null) return false;
  return refs.size > 0;
};

const definiteCommittedCount = (byCart: Map<string, Set<string>> | undefined): number => {
  if (!byCart) return 0;
  let committed = 0;
  for (const refs of byCart.values()) if (!isPotentiallyStagedCart(refs)) committed++;
  return committed;
};

/**
 * Authoritative post-stage recount (`D2`, `D8`, Blocker #2):
 * Reads all active `holds` strictly before any `uses` read; in saturated `holds.count()` fallbacks,
 * subtracts at most `1` for the prior generation ONLY when the already-read `CartEnvelope` is `open`/`pinned`
 * or an unimported pre-upgrade legacy `h_` hold for this cart is unexpired and unequivocally holds that exact scope.
 * When live `h1.` holds push a coupon to/over limit while paid uses are still below limit (including after a combined
 * `holds.query` overflows `hasMore`), resolves competing holds via budget-checked targeted `holds.query` and one
 * batched `guesses.getMany` against each cart's `CartEnvelope` authority so in-flight staged (`replacing`) holds or
 * unproven targeted overflows yield retryable `CONTENTION` rather than false permanent `used_up` / `used_by_you`.
 */
async function checkLimits(
  ctx: PluginContext,
  entries: Entry[],
  cartHash: string,
  priorOpenEnv: CartEnvelope | null,
  email: string | undefined,
  checkNowMs: number,
  hold: boolean,
  stagedIds: ReadonlySet<string>,
  getLegacyHolds: () => Promise<readonly Hold[]>,
  gate: Gate,
): Promise<Map<number, Reason | null>> {
  const taken = new Map<number, Reason | null>();
  if (!entries.length) return taken;
  const { holds, uses } = db(ctx);
  const at = new Date(checkNowMs).toISOString();
  const couponById = new Map(entries.map(e => [e.id, e.coupon]));
  const limitIds = [...new Set(entries.filter(e => e.coupon.limit !== undefined).map(e => e.id))];
  const shopperIds = email
    ? [...new Set(entries.filter(e => e.coupon.oncePerShopper).map(e => e.id))]
    : [];
  const remainingBudget = (): number => gate.limit - gate.used - (gate.reserve ? gate.reserve() : 0);

  // Phase 1 (Holds ONLY): finish every active-hold read and fallback before any paid-use read starts.
  const [holdsPage, shopperHoldsPage] = await Promise.all([
    limitIds.length ? holds.query({ where: { coupon: { in: limitIds }, until: { gt: at } }, limit: 100 }) : Promise.resolve(null),
    shopperIds.length ? holds.query({ where: { coupon: { in: shopperIds }, email: email!, until: { gt: at } }, limit: 100 }) : Promise.resolve(null),
  ]);

  const otherHeldById = new Map<string, number>();
  const otherShopperHeldById = new Map<string, number>();
  const otherRefsById = new Map<string, Map<string, Set<string>>>();
  const otherShopperRefsById = new Map<string, Map<string, Set<string>>>();
  const creditedGlobalSelf = new Map<string, number>();
  const uncreditedSelfById = new Map<string, number>();
  const uncreditedSelfShopperById = new Map<string, number>();
  const overflowedGlobalIds = new Set<string>();
  const overflowedShopperIds = new Set<string>();
  const addOtherRef = (map: Map<string, Map<string, Set<string>>>, couponId: string, otherCart: string, ref: string) => {
    let byCart = map.get(couponId);
    if (!byCart) { byCart = new Map(); map.set(couponId, byCart); }
    let refs = byCart.get(otherCart);
    if (!refs) { refs = new Set(); byCart.set(otherCart, refs); }
    refs.add(ref);
  };

  const inspectTargetedHolds = async (
    scope: "global" | "shopper",
    id: string,
    targetCount: number,
    creditedSelf: number,
    initialPage: { items: { id: string; data: Hold }[]; cursor?: string; hasMore: boolean } | null,
    minReserveAfter: number,
  ): Promise<void> => {
    const refsMap = scope === "global" ? otherRefsById : otherShopperRefsById;
    const uncreditedMap = scope === "global" ? uncreditedSelfById : uncreditedSelfShopperById;
    const overflowSet = scope === "global" ? overflowedGlobalIds : overflowedShopperIds;
    const byCart = new Map<string, Set<string>>();
    refsMap.set(id, byCart);
    let selfRows = 0;

    const consume = (items: { id: string; data: Hold }[]) => {
      for (const { data } of items) {
        if (data.coupon !== id) continue;
        if (data.cart === cartHash) {
          selfRows++;
          continue;
        }
        let refs = byCart.get(data.cart);
        if (!refs) { refs = new Set(); byCart.set(data.cart, refs); }
        refs.add(data.ref);
      }
    };

    const where = scope === "global"
      ? { coupon: id, until: { gt: at } }
      : { coupon: id, email: email!, until: { gt: at } };

    let page = initialPage;
    if (page) {
      consume(page.items);
    } else {
      if (remainingBudget() < 1 + minReserveAfter) {
        overflowSet.add(id);
        return;
      }
      page = await holds.query({ where, limit: 100 });
      consume(page.items);
    }

    let pages = 1;
    while (pages < 2 && page.hasMore && page.cursor) {
      const uncreditedNow = Math.max(0, selfRows - creditedSelf);
      if (definiteCommittedCount(byCart) + uncreditedNow >= targetCount) break;
      if (scope === "shopper" && byCart.size > 0) break;
      if (byCart.size + uncreditedNow >= targetCount) break;
      if (remainingBudget() < 1 + minReserveAfter) break;
      page = await holds.query({ where, limit: 100, cursor: page.cursor });
      consume(page.items);
      pages++;
    }

    uncreditedMap.set(id, Math.max(0, selfRows - creditedSelf));
    if (page.hasMore) overflowSet.add(id);
  };

  if (limitIds.length && holdsPage && !holdsPage.hasMore) {
    for (const id of limitIds) otherRefsById.set(id, new Map());
    for (const { data } of holdsPage.items) {
      if (data.cart === cartHash) continue;
      addOtherRef(otherRefsById, data.coupon, data.cart, data.ref);
    }
    for (const [id, byCart] of otherRefsById) otherHeldById.set(id, byCart.size);
  } else if (limitIds.length) {
    const totals = await Promise.all(limitIds.map(async id => ({ id, total: await holds.count({ coupon: id, until: { gt: at } }) })));
    for (const { id, total } of totals) {
      const stagedSelf = stagedIds.has(id) ? 1 : 0;
      if (total < stagedSelf) contention();
    }
    const needsLegacyGlobal = totals.some(({ id, total }) =>
      total > (stagedIds.has(id) ? 1 : 0) && !priorOpenHoldsGlobal(priorOpenEnv, id, checkNowMs),
    );
    const legacyHolds = needsLegacyGlobal ? await getLegacyHolds() : [];
    for (const { id, total } of totals) {
      const stagedSelf = stagedIds.has(id) ? 1 : 0;
      const priorSelf =
        priorOpenHoldsGlobal(priorOpenEnv, id, checkNowMs) || legacyHoldsGlobal(legacyHolds, cartHash, id, checkNowMs, at)
          ? 1
          : 0;
      creditedGlobalSelf.set(id, stagedSelf + priorSelf);
      otherHeldById.set(id, Math.max(0, total - stagedSelf - priorSelf));
    }
    const phase1GlobalReserve = 2 + (shopperIds.length > 0 ? 1 : 0);
    for (const { id, total } of totals) {
      const limit = couponById.get(id)!.limit!;
      const otherHeld = otherHeldById.get(id) ?? 0;
      if (otherHeld === 0) continue;
      if (otherHeld >= limit || (limitIds.length === 1 && total <= 200)) {
        await inspectTargetedHolds(
          "global",
          id,
          limit,
          creditedGlobalSelf.get(id) ?? 0,
          limitIds.length === 1 ? holdsPage : null,
          phase1GlobalReserve,
        );
      }
    }
  }

  if (shopperIds.length && shopperHoldsPage && !shopperHoldsPage.hasMore) {
    for (const id of shopperIds) otherShopperRefsById.set(id, new Map());
    for (const { data } of shopperHoldsPage.items) {
      if (data.cart === cartHash) continue;
      addOtherRef(otherShopperRefsById, data.coupon, data.cart, data.ref);
    }
    for (const [id, byCart] of otherShopperRefsById) otherShopperHeldById.set(id, byCart.size);
  } else if (email && shopperIds.length) {
    const creditedShopperSelf = new Map<string, number>();
    for (const id of shopperIds) {
      const coupon = couponById.get(id)!;
      if (coupon.limit !== undefined && (otherHeldById.get(id) ?? 0) >= coupon.limit) continue;
      const total = await holds.count({ coupon: id, email, until: { gt: at } });
      const stagedSelf = stagedIds.has(id) ? 1 : 0;
      if (total < stagedSelf) contention();
      const priorShopper = priorOpenHoldsShopper(priorOpenEnv, id, email, checkNowMs);
      const priorSelf =
        priorShopper || (total > stagedSelf && legacyHoldsShopper(await getLegacyHolds(), cartHash, id, email, checkNowMs, at))
          ? 1
          : 0;
      creditedShopperSelf.set(id, stagedSelf + priorSelf);
      otherShopperHeldById.set(id, Math.max(0, total - stagedSelf - priorSelf));
    }
    const phase1ShopperReserve = 2 + (limitIds.length > 0 ? 1 : 0);
    for (const id of shopperIds) {
      const otherShopper = otherShopperHeldById.get(id) ?? 0;
      if (otherShopper === 0) continue;
      await inspectTargetedHolds(
        "shopper",
        id,
        1,
        creditedShopperSelf.get(id) ?? 0,
        shopperIds.length === 1 ? shopperHoldsPage : null,
        phase1ShopperReserve,
      );
    }
  }

  // Phase 2 (Uses ONLY): all authoritative hold counts are complete; skip coupons already refused by proven committed holds.
  const limitUseIds = limitIds.filter(id => {
    const limit = couponById.get(id)!.limit!;
    const byCart = otherRefsById.get(id);
    if (byCart) return definiteCommittedCount(byCart) + (uncreditedSelfById.get(id) ?? 0) < limit;
    return (otherHeldById.get(id) ?? 0) < limit || overflowedGlobalIds.has(id);
  });
  const shopperUseIds = shopperIds.filter(id => {
    const coupon = couponById.get(id)!;
    if (coupon.limit !== undefined) {
      const byCart = otherRefsById.get(id);
      if (byCart) {
        if (definiteCommittedCount(byCart) + (uncreditedSelfById.get(id) ?? 0) >= coupon.limit) return false;
      } else if ((otherHeldById.get(id) ?? 0) >= coupon.limit && !overflowedGlobalIds.has(id)) {
        return false;
      }
    }
    const shopperByCart = otherShopperRefsById.get(id);
    if (shopperByCart) return definiteCommittedCount(shopperByCart) + (uncreditedSelfShopperById.get(id) ?? 0) === 0;
    return (otherShopperHeldById.get(id) ?? 0) === 0 || overflowedShopperIds.has(id);
  });
  const limitUseSet = new Set(limitUseIds);
  const shopperUseSet = new Set(shopperUseIds);

  const [usesPage, shopperUsesPage] = await Promise.all([
    limitUseIds.length ? uses.query({ where: { coupon: { in: limitUseIds }, test: false }, limit: 100 }) : Promise.resolve(null),
    shopperUseIds.length ? uses.query({ where: { coupon: { in: shopperUseIds }, email: email!, test: false }, limit: 100 }) : Promise.resolve(null),
  ]);

  const usedTotalById = new Map<string, number>();
  const usedShopperById = new Map<string, number>();
  const limitUsesExact = Boolean(usesPage && !usesPage.hasMore);
  if (limitUseIds.length && usesPage && limitUsesExact) {
    for (const { data } of usesPage.items) {
      usedTotalById.set(data.coupon, (usedTotalById.get(data.coupon) ?? 0) + 1);
      if (email && data.email === email) usedShopperById.set(data.coupon, (usedShopperById.get(data.coupon) ?? 0) + 1);
    }
  }
  const shopperUsesExact = Boolean(shopperUsesPage && !shopperUsesPage.hasMore);
  if (shopperUseIds.length && shopperUsesPage && shopperUsesExact) {
    for (const { data } of shopperUsesPage.items) {
      usedShopperById.set(data.coupon, (usedShopperById.get(data.coupon) ?? 0) + 1);
    }
  }

  // Resolve known paid-use counts and gather competing carts whose h1. holds push any coupon to/over limit.
  const resolvedUsed = new Map<string, number>();
  const resolvedShopperUsed = new Map<string, number>();
  const cartsToInspect = new Set<string>();

  for (const { id, coupon } of entries) {
    const otherHeld = otherHeldById.get(id) ?? 0;
    if (coupon.limit !== undefined) {
      let used: number | undefined;
      if (limitUsesExact && limitUseSet.has(id)) {
        used = usedTotalById.get(id) ?? 0;
        resolvedUsed.set(id, used);
      } else if (otherHeld < coupon.limit) {
        used = await uses.count({ coupon: id, test: false });
        resolvedUsed.set(id, used);
      } else if (definiteCommittedCount(otherRefsById.get(id)) + (uncreditedSelfById.get(id) ?? 0) < coupon.limit && remainingBudget() >= 2) {
        used = await uses.count({ coupon: id, test: false });
        resolvedUsed.set(id, used);
      }
      if (used !== undefined && used >= coupon.limit) continue;
      if (!otherRefsById.has(id) && otherHeld > 0 && used !== undefined && otherHeld + used >= coupon.limit) {
        await inspectTargetedHolds(
          "global",
          id,
          coupon.limit - used,
          creditedGlobalSelf.get(id) ?? 0,
          limitIds.length === 1 ? holdsPage : null,
          1,
        );
      }
      const byCart = otherRefsById.get(id);
      if (byCart && byCart.size > 0 && (used === undefined || otherHeld + used >= coupon.limit)) {
        if (definiteCommittedCount(byCart) + (uncreditedSelfById.get(id) ?? 0) + (used ?? 0) < coupon.limit) {
          for (const [otherCart, refs] of byCart) {
            if (isPotentiallyStagedCart(refs)) cartsToInspect.add(cartEnvelopeKey(otherCart));
          }
        }
      }
      if (otherHeld + (used ?? 0) >= coupon.limit) continue;
    }
    if (coupon.oncePerShopper && email) {
      const otherShopper = otherShopperHeldById.get(id) ?? 0;
      let usedByYou: number | undefined;
      if (shopperUsesExact && shopperUseSet.has(id)) {
        usedByYou = usedShopperById.get(id) ?? 0;
        resolvedShopperUsed.set(id, usedByYou);
      } else if (limitUsesExact && limitUseSet.has(id) && coupon.limit !== undefined) {
        usedByYou = usedShopperById.get(id) ?? 0;
        resolvedShopperUsed.set(id, usedByYou);
      } else if (otherShopper === 0) {
        usedByYou = await uses.count({ coupon: id, email, test: false });
        resolvedShopperUsed.set(id, usedByYou);
      } else if (definiteCommittedCount(otherShopperRefsById.get(id)) + (uncreditedSelfShopperById.get(id) ?? 0) === 0 && remainingBudget() >= 2) {
        usedByYou = await uses.count({ coupon: id, email, test: false });
        resolvedShopperUsed.set(id, usedByYou);
      }
      const byCart = otherShopperRefsById.get(id);
      if (byCart && byCart.size > 0 && (usedByYou === undefined || usedByYou === 0)) {
        if (definiteCommittedCount(byCart) + (uncreditedSelfShopperById.get(id) ?? 0) === 0) {
          for (const [otherCart, refs] of byCart) {
            if (isPotentiallyStagedCart(refs)) cartsToInspect.add(cartEnvelopeKey(otherCart));
          }
        }
      }
    }
  }

  // Phase 3 (Authority check): single batched CartEnvelope read ONLY when competing h1. holds push a coupon to/over limit.
  const canInspectEnvs = cartsToInspect.size > 0 && remainingBudget() >= 1;
  const otherEnvs = canInspectEnvs
    ? await db(ctx).guesses.getMany([...cartsToInspect])
    : new Map<string, GuessDoc>();
  const inspectedCartKeys: ReadonlySet<string> = canInspectEnvs ? cartsToInspect : new Set<string>();

  const splitOtherHolds = (byCart: Map<string, Set<string>>): { committed: number; staged: number } => {
    let committed = 0;
    let staged = 0;
    for (const [otherCart, refs] of byCart) {
      const otherCartKey = cartEnvelopeKey(otherCart);
      const otherEnv = otherEnvs.get(otherCartKey);
      const inspected = inspectedCartKeys.has(otherCartKey);
      let isCommitted = false;
      for (const ref of refs) {
        if (parseHoldRef(ref) === null) {
          isCommitted = true;
          break;
        }
        if (inspected && classifyHoldRef(ref, otherEnv) === "committed") {
          isCommitted = true;
          break;
        }
      }
      if (isCommitted) committed++;
      else staged++;
    }
    return { committed, staged };
  };

  let stagedContention = false;
  for (const { id, coupon, at: index } of entries) {
    const otherHeld = otherHeldById.get(id) ?? 0;
    if (coupon.limit !== undefined) {
      const byCart = otherRefsById.get(id);
      const uncreditedSelf = uncreditedSelfById.get(id) ?? 0;
      let committedOther = otherHeld;
      let stagedOther = 0;
      if (byCart) {
        const preUsed = resolvedUsed.get(id);
        if (preUsed !== undefined && preUsed >= coupon.limit) {
          taken.set(index, "used_up");
          continue;
        }
        if (preUsed === undefined || otherHeld + preUsed >= coupon.limit) {
          const split = splitOtherHolds(byCart);
          committedOther = split.committed + uncreditedSelf;
          stagedOther = split.staged;
        }
      }
      if (committedOther >= coupon.limit) {
        taken.set(index, "used_up");
        continue;
      }
      let used: number;
      if (resolvedUsed.has(id)) {
        used = resolvedUsed.get(id)!;
      } else if (otherHeld >= coupon.limit && remainingBudget() < 1) {
        stagedContention = true;
        continue;
      } else {
        used = await uses.count({ coupon: id, test: false });
      }
      if (committedOther + used >= coupon.limit) {
        taken.set(index, "used_up");
        continue;
      }
      if (committedOther + used + stagedOther >= coupon.limit || otherHeld + used >= coupon.limit) {
        stagedContention = true;
        continue;
      }
    }
    if (coupon.oncePerShopper && email) {
      const otherShopper = otherShopperHeldById.get(id) ?? 0;
      const byCart = otherShopperRefsById.get(id);
      const uncreditedSelf = uncreditedSelfShopperById.get(id) ?? 0;
      let committedShopper = otherShopper;
      let stagedShopper = 0;
      if (byCart) {
        const preUsed = resolvedShopperUsed.get(id);
        if (preUsed !== undefined && preUsed > 0) {
          taken.set(index, "used_by_you");
          continue;
        }
        if (otherShopper > 0) {
          const split = splitOtherHolds(byCart);
          committedShopper = split.committed + uncreditedSelf;
          stagedShopper = split.staged;
        }
      }
      if (committedShopper > 0) {
        taken.set(index, "used_by_you");
        continue;
      }
      let usedByYou: number;
      if (resolvedShopperUsed.has(id)) {
        usedByYou = resolvedShopperUsed.get(id)!;
      } else if (otherShopper > 0 && remainingBudget() < 1) {
        stagedContention = true;
        continue;
      } else {
        usedByYou = await uses.count({ coupon: id, email, test: false });
      }
      if (usedByYou > 0) {
        taken.set(index, "used_by_you");
        continue;
      }
      if (stagedShopper > 0 || otherShopper > 0) {
        stagedContention = true;
        continue;
      }
    }
    taken.set(index, coupon.oncePerShopper && hold && !email ? "needs_email" : null);
  }
  if (stagedContention) contention();
  return taken;
}

const earliestDeadline = (deadlines: Iterable<number>): number | undefined => {
  let min: number | undefined;
  for (const value of deadlines) if (min === undefined || value < min) min = value;
  return min;
};

const snapshotOf = (entries: Entry[]): CouponSnapshot[] =>
  entries.map(e => ({
    id: e.id,
    code: e.coupon.code,
    version: e.coupon.version,
    ...(e.coupon.limit !== undefined ? { limit: e.coupon.limit } : {}),
    oncePerShopper: e.coupon.oncePerShopper,
  }));

const sameSnapshot = (a: CouponSnapshot[], entries: Entry[], emailHash: string | undefined, envEmail: string | null): boolean => {
  if ((emailHash ?? null) !== envEmail) return false;
  if (a.length !== entries.length) return false;
  const ids = new Set(entries.map(e => e.id));
  return a.every(item => ids.has(item.id));
};

const deadlineFromEnvelope = (env: CartEnvelope, nowMs: number): number | undefined => {
  const fromLineage = earliestDeadline(env.couponSnapshot.flatMap(c => {
    const d = Object.hasOwn(env.lineage, c.id) ? env.lineage[c.id] : undefined;
    return typeof d === "number" ? [d] : [];
  }));
  if (fromLineage !== undefined) return fromLineage;
  if (env.holdDeadline && !Number.isNaN(Date.parse(env.holdDeadline))) return Math.floor(Date.parse(env.holdDeadline) / 1000);
  return Math.floor((nowMs + HOLD_MS) / 1000);
};

export async function answerCheckout(route: SandboxedRouteContext, ctx: PluginContext): Promise<{ codes: CodeResult[]; answer: AddonAnswer | null; couponDeadlineAt?: number }> {
  const input = ask(storeOnly(route));
  const activeState: ActiveReplaceState = {
    finalizing: false,
    claimedReplacing: false,
    stagedRowIds: new Set<string>(),
    staleRowIds: new Set<string>(),
    cartKey: "",
    replaceNonce: "",
    restoreOpen: null,
    latestRev: null,
    latestEnv: null,
    writtenSnapKey: null,
  };
  const gate: Gate = {
    used: 0,
    limit: ANSWER_WORK_LIMIT,
    reserve: () => {
      if (activeState.finalizing) return 0;
      if (activeState.stagedRowIds.size > 0) return 3;
      if (activeState.claimedReplacing) return 2;
      return 0;
    },
  };
  const inner = metered(ctx, gate);
  let overBudget = false;
  try {
    return await check(inner, input, gate, activeState);
  } catch (error) {
    if (error instanceof OverBudget) {
      overBudget = true;
    } else {
      throw error;
    }
  } finally {
    if (activeState.claimedReplacing) {
      activeState.finalizing = true;
      gate.limit = BRIDGE_CAP;
      await abortReplacingIfOwner(inner, activeState, gate).catch(() => {});
    }
  }
  if (overBudget) budgetExceeded();
  contention();
}

async function drainPendingCleanup(
  ctx: PluginContext,
  cartKey: string,
  envRev: string | null,
  env: CartEnvelope,
  gate: Gate,
  maxLimit: number,
): Promise<number> {
  const liveRows = new Set([
    ...envelopeRowIds(env.currentRef, env.couponSnapshot),
    ...envelopeRowIds(env.pendingRef ?? null, env.pendingSnapshot),
  ]);
  const pending = pendingCleanupOf(env).filter(id => !liveRows.has(id));
  if (!pending.length) return 0;
  const reserved = gate.reserve ? gate.reserve() : 0;
  if (gate.used + 1 + reserved > maxLimit) return 0;
  const deleted = await db(ctx).holds.deleteMany(pending);
  if (
    envRev !== null &&
    (env.phase === "idle" || env.phase === "open" || env.phase === "pinned") &&
    gate.used + 1 + (gate.reserve ? gate.reserve() : 0) <= maxLimit
  ) {
    await db(ctx).guesses.compareAndSet(cartKey, envRev, withoutPendingCleanup(env)).catch(() => {});
  }
  return deleted;
}

interface ActiveReplaceState {
  finalizing: boolean;
  claimedReplacing: boolean;
  stagedRowIds: Set<string>;
  staleRowIds: Set<string>;
  cartKey: string;
  replaceNonce: string;
  restoreOpen: CartEnvelope | null;
  latestRev: string | null;
  latestEnv: CartEnvelope | null;
  writtenSnapKey: string | null;
}

async function abortReplacingIfOwner(ctx: PluginContext, state: ActiveReplaceState, gate: Gate): Promise<void> {
  if (!state.claimedReplacing) return;
  state.claimedReplacing = false;
  const nowMs = Date.now();
  const { guesses, holds } = db(ctx);
  let rev = state.latestRev;
  let env = state.latestEnv;
  if (!rev || !env || env.phase !== "replacing" || env.nonce !== state.replaceNonce) {
    const snap = await guesses.getVersioned(state.cartKey);
    if (!snap || !isCartEnvelope(snap.value) || snap.value.phase !== "replacing" || snap.value.nonce !== state.replaceNonce) return;
    rev = snap.revision;
    env = snap.value;
  }
  const restoreOpen = Boolean(
    state.restoreOpen &&
    state.restoreOpen.currentRef &&
    state.restoreOpen.holdDeadline &&
    Date.parse(state.restoreOpen.holdDeadline) > nowMs,
  );
  const cleanupFor = (base: CartEnvelope): string[] => {
    const keepRows = restoreOpen ? new Set(envelopeRowIds(base.currentRef, base.couponSnapshot)) : new Set<string>();
    return [...new Set([...pendingCleanupOf(base), ...state.stagedRowIds, ...state.staleRowIds])].filter(id => !keepRows.has(id));
  };
  const buildRestored = (base: CartEnvelope): { next: CartEnvelope; toDelete: string[] } => {
    const toDelete = cleanupFor(base);
    if (!restoreOpen) {
      return { next: toIdleEnvelope(base, nowMs, toDelete), toDelete };
    }
    const next: CartEnvelope = {
      ...base,
      phase: "open",
      nonce: null,
      pendingRef: null,
      pendingEmailHash: null,
      pendingHoldDeadline: null,
      pendingSnapshot: undefined,
      leaseUntil: null,
      owner: null,
      abortTarget: undefined,
      until: state.restoreOpen!.holdDeadline!,
    };
    if (toDelete.length) next.pendingCleanup = toDelete;
    else delete next.pendingCleanup;
    return { next, toDelete };
  };
  let restored = buildRestored(env);
  let cas = await guesses.compareAndSet(state.cartKey, rev, restored.next);
  if (!cas.applied) {
    // Re-read once in case an updateGuess bumped revision while preserving replacing + replaceNonce.
    const latest = await guesses.getVersioned(state.cartKey);
    if (!latest || !isCartEnvelope(latest.value) || latest.value.phase !== "replacing" || latest.value.nonce !== state.replaceNonce) return;
    restored = buildRestored(latest.value);
    cas = await guesses.compareAndSet(state.cartKey, latest.revision, restored.next);
    if (!cas.applied) return; // CAS loser touches zero capacity rows.
  }
  if (restored.toDelete.length > 0) {
    await holds.deleteMany(restored.toDelete);
    if (gate.used + 1 + (state.writtenSnapKey ? 1 : 0) <= BRIDGE_CAP) {
      await guesses.compareAndSet(state.cartKey, cas.revision, withoutPendingCleanup(restored.next)).catch(() => {});
    }
  }
  if (state.writtenSnapKey) {
    await guesses.delete(state.writtenSnapKey).catch(() => {});
  }
}

async function check(ctx: PluginContext, input: Ask, gate: Gate, activeState: ActiveReplaceState) {
  const now = Date.now();
  const cartHash = await sha256(`cart:${input.cart}`);
  const email = input.email ? await emailKey(input.email) : undefined;
  const cartKey = cartEnvelopeKey(cartHash);
  const connKey = input.connection ? `connection:${await sha256(`connection:${input.connection}`)}` : null;
  activeState.cartKey = cartKey;

  let cartInitial: { value: GuessDoc; revision: string } | null | undefined = undefined;
  let cartDoc: GuessDoc | null = null;
  let connDoc: GuessDoc | null = null;
  let legacyLineageDoc: GuessDoc | null = null;
  if (input.hold || !connKey) {
    cartInitial = await db(ctx).guesses.getVersioned(cartKey);
    cartDoc = cartInitial?.value ?? null;
    const needsLegacyLineage = input.hold && (!isCartEnvelope(cartDoc) || !cartDoc.legacyImported);
    if (connKey && needsLegacyLineage) {
      const extra = await db(ctx).guesses.getMany([connKey, legacyLineageKey(cartHash)]);
      connDoc = extra.get(connKey) ?? null;
      legacyLineageDoc = extra.get(legacyLineageKey(cartHash)) ?? null;
    } else if (connKey) {
      connDoc = await db(ctx).guesses.get(connKey);
    } else if (needsLegacyLineage) {
      legacyLineageDoc = await db(ctx).guesses.get(legacyLineageKey(cartHash));
    }
  } else {
    const guessRows = await db(ctx).guesses.getMany([cartKey, connKey]);
    cartDoc = guessRows.get(cartKey) ?? null;
    connDoc = guessRows.get(connKey) ?? null;
  }

  let env = normalizeCartEnvelope(cartDoc, cartHash, now);
  let envRev = cartInitial?.revision ?? null;

  let waiting = isGuessBlocked(cartDoc, now) || isGuessBlocked(connDoc, now);
  const cartWrong = guessWrongCount(cartDoc, now);
  const connWrong = guessWrongCount(connDoc, now);
  let cartDelta = 0;
  let connDelta = 0;

  const results: (CodeResult | null)[] = [];
  let pool: Entry[] = [];
  const typed = new Map<string, string>();
  for (const code of input.codes) if (!typed.has(keyOf(code))) typed.set(keyOf(code), code);
  const matches = waiting || !typed.size ? [] : (await db(ctx).coupons.query({ where: { key: { in: [...typed.keys()] } }, limit: typed.size })).items;
  for (const [key, code] of typed) {
    const refuse = (reason: Reason, coupon?: Coupon) => results.push({ code, ok: false, reason, message: MESSAGES[reason](coupon) });
    if (waiting) { refuse("try_later"); continue; }
    const found = matches.find(item => item.data?.key === key);
    if (!found || !isCoupon(found.data) || !found.data.on) {
      cartDelta++;
      if (connKey) connDelta++;
      const cartDone = cartWrong + cartDelta >= CART_TRIES;
      const connectionDone = connKey ? connWrong + connDelta >= CONNECTION_TRIES : false;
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
    const cartUpdated = await wrongCart(ctx, cartKey, cartHash, cartDelta, now, cartInitial);
    if (cartUpdated.revision !== null) envRev = cartUpdated.revision;
    if (cartUpdated.envelope) env = cartUpdated.envelope;
    const connBlocked = connKey && connDelta > 0 ? await wrongConnection(ctx, connKey, connDelta, now) : false;
    if (cartUpdated.blocked || connBlocked) {
      for (const entry of pool) {
        results[entry.at] = { code: entry.coupon.code, ok: false, reason: "try_later", message: MESSAGES.try_later() };
      }
      pool = [];
    }
  }

  // Only acquire/replace holds when hold:true AND no code already failed synchronously.
  // Still run pricing & limit checks read-only so `codes` returns per-code reasons for every item.
  const willHold = input.hold && !results.some(result => result && !result.ok);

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

  let priced = price(pool.map(entry => entry.coupon), input.lines);
  let available = pool;
  const takenOnce = new Map<number, Reason | null>();
  let recordedEmailProbe = false;

  // Check CartEnvelope phase before mutating anything on hold:true.
  let reuseExistingHold = false;
  let staleCleanupRowIds: string[] = [];
  let legacyOldRefs: string[] = [];
  let legacyRowIds: string[] = [];
  let loadedLegacyHolds: readonly Hold[] | null = env.legacyImported ? [] : null;
  const legacySeedDeadlines = new Map<string, number>();
  let pendingRef = "";
  let newGen = env.generation;
  const stagedIds = new Set<string>();
  // Supply verified own-reservation state independently of `willHold` so saturated `hold: false` previews
  // preserve this cart's own reservation credit (both global limit and matching-email shopper scope).
  let priorOpenEnv: CartEnvelope | null =
    (env.phase === "open" && Boolean(env.currentRef && env.holdDeadline && Date.parse(env.holdDeadline) > now)) ||
    (env.phase === "pinned" && Boolean(env.currentRef))
      ? env
      : null;
  let restoreOpenEnv: CartEnvelope | null = null;

  if (willHold && pool.length > 0) {
    // One-time upgrade transition: check pre-upgrade legacy `h_` holds independently of whether a guess
    // envelope was already created by `updateCartGuess` / wrong-code preview.
    if (!env.legacyImported) {
      const legacyPage = await db(ctx).holds.query({ where: { cart: cartHash }, limit: 20 });
      const legacyRows = legacyPage.items.filter(item => parseLegacyHoldRef(item.data.ref) !== null);
      loadedLegacyHolds = legacyRows.map(item => item.data);
      if (legacyRows.length) {
        const pinnedLegacy = legacyRows.filter(item => item.data.pinned !== undefined);
        if (pinnedLegacy.length) {
          const initialEffective = pool.filter((_e, i) => !priced.displaced[i] && !priced.empty[i]);
          const refs = new Set(pinnedLegacy.map(item => item.data.ref));
          const sameIds =
            refs.size === 1 &&
            pinnedLegacy.length === legacyRows.length &&
            pinnedLegacy.length === initialEffective.length &&
            initialEffective.every(e => pinnedLegacy.some(r => r.data.coupon === e.id && (r.data.email ?? null) === (email ?? null)));
          if (allFit(initialEffective) && sameIds) {
            const legacyRef = pinnedLegacy[0]!.data.ref;
            const pinnedDeadline = earliestDeadline(pinnedLegacy.flatMap(r => r.data.pinned?.deadlineAt !== undefined ? [r.data.pinned.deadlineAt] : []));
            const answer: AddonAnswer = {
              from: ADDON,
              ref: legacyRef,
              codes: initialEffective.map(e => e.coupon.code),
              ...(initialEffective.some(e => e.coupon.freeShipping) ? { ship: "free" as const } : {}),
              lines: input.lines.map((line, index) => ({ item: line.item, price: line.price, qty: line.quantity, off: String(priced.lines[index]) })),
            };
            initialEffective.forEach(entry => {
              const idx = pool.findIndex(p => p.at === entry.at);
              results[entry.at] = { code: entry.coupon.code, ok: true, off: String(priced.byCoupon[idx]), freeShipping: entry.coupon.freeShipping };
            });
            pool.forEach((entry, idx) => {
              if (priced.displaced[idx]) results[entry.at] = { code: entry.coupon.code, ok: true, off: "0", freeShipping: false, reason: "displaced", message: DISPLACED_MESSAGE };
              else if (priced.empty[idx]) results[entry.at] = { code: entry.coupon.code, ok: true, off: "0", freeShipping: false };
            });
            return { codes: results as CodeResult[], answer, ...(pinnedDeadline !== undefined ? { couponDeadlineAt: pinnedDeadline } : {}) };
          }
          holdPinnedError();
        }
        legacyOldRefs = [...new Set(legacyRows.map(item => item.data.ref))];
        legacyRowIds = legacyRows.map(item => item.id);
        for (const { data } of legacyRows) {
          const untilMs = Date.parse(data.until);
          if (!Number.isNaN(untilMs) && untilMs > now) {
            legacySeedDeadlines.set(data.coupon, Math.floor(untilMs / 1000));
          }
        }
      }
    }

    // Handle inline recovery of expired transitional phases if needed (D4).
    if (env.phase === "pinned") {
      const initialEffective = pool.filter((_e, i) => !priced.displaced[i] && !priced.empty[i]);
      if (allFit(initialEffective) && sameSnapshot(env.couponSnapshot, initialEffective, email, env.emailHash) && env.currentRef) {
        const answer: AddonAnswer = {
          from: ADDON,
          ref: env.currentRef,
          codes: initialEffective.map(e => e.coupon.code),
          ...(initialEffective.some(e => e.coupon.freeShipping) ? { ship: "free" as const } : {}),
          lines: input.lines.map((line, index) => ({ item: line.item, price: line.price, qty: line.quantity, off: String(priced.lines[index]) })),
        };
        initialEffective.forEach((entry, _i) => {
          const idx = pool.findIndex(p => p.at === entry.at);
          results[entry.at] = { code: entry.coupon.code, ok: true, off: String(priced.byCoupon[idx]), freeShipping: entry.coupon.freeShipping };
        });
        pool.forEach((entry, idx) => {
          if (priced.displaced[idx]) results[entry.at] = { code: entry.coupon.code, ok: true, off: "0", freeShipping: false, reason: "displaced", message: DISPLACED_MESSAGE };
          else if (priced.empty[idx]) results[entry.at] = { code: entry.coupon.code, ok: true, off: "0", freeShipping: false };
        });
        await drainPendingCleanup(ctx, cartKey, envRev, env, gate, ANSWER_WORK_LIMIT).catch(() => {});
        return { codes: results as CodeResult[], answer, couponDeadlineAt: deadlineFromEnvelope(env, now) };
      }
      holdPinnedError();
    }

    if (env.phase === "settling") holdPinnedError();
    if (env.phase === "pinning") {
      if (!env.leaseUntil || now < Date.parse(env.leaseUntil) || (env.holdDeadline && now < Date.parse(env.holdDeadline) - CLOCK_SKEW_MARGIN_MS)) {
        holdPinnedError();
      }
      // Expired pinning lease past holdDeadline - M: clean up expired pinning hold on commit OR abort.
      staleCleanupRowIds.push(...envelopeRowIds(env.currentRef, env.couponSnapshot));
    }
    if (env.phase === "replacing" || env.phase === "releasing" || env.phase === "aborting") {
      if (env.leaseUntil && now < Date.parse(env.leaseUntil)) contention();
      staleCleanupRowIds.push(...envelopeRowIds(env.pendingRef ?? null, env.pendingSnapshot));
      const canPreserveOpen =
        (env.phase === "replacing" || (env.phase === "aborting" && env.abortTarget === "open")) &&
        Boolean(env.currentRef && env.holdDeadline && Date.parse(env.holdDeadline) > now);
      if (canPreserveOpen) {
        // Preserve unexpired prior hold on abort and delete it on commit (D6), while keeping priorOpenEnv=null
        // so saturated count() fallback remains fail-closed (Blocker #2).
        restoreOpenEnv = env;
      } else {
        staleCleanupRowIds.push(...envelopeRowIds(env.currentRef, env.couponSnapshot));
      }
    }

    if (env.phase === "open" && env.holdDeadline && Date.parse(env.holdDeadline) > now) {
      priorOpenEnv = env;
      restoreOpenEnv = env;
      const initialEffective = pool.filter((_e, i) => !priced.displaced[i] && !priced.empty[i]);
      if (allFit(initialEffective) && sameSnapshot(env.couponSnapshot, initialEffective, email, env.emailHash) && env.currentRef) {
        reuseExistingHold = true;
      }
    } else if (env.phase === "open" && env.currentRef) {
      // Expired open hold: clean up old rows on commit OR abort (D6/D4).
      staleCleanupRowIds.push(...envelopeRowIds(env.currentRef, env.couponSnapshot));
    }

    if (!reuseExistingHold) {
      staleCleanupRowIds.push(...pendingCleanupOf(env));
      // Claim `replacing` via CartEnvelope CAS while keeping prior generation intact (D6).
      // `generation` stays at the committed generation until commit; `lastGen` ensures aborted candidates are never reused.
      newGen = Math.max(env.generation, env.lastGen ?? env.generation) + 1;
      pendingRef = makeHoldRef(cartHash, newGen);
      const replaceNonce = newNonce();
      const leaseUntil = new Date(now + TRANSITIONAL_LEASE_MS).toISOString();
      const initialEffective = pool.filter((_e, i) => !priced.displaced[i] && !priced.empty[i]);
      const replacingEnv: CartEnvelope = {
        ...env,
        lastGen: newGen,
        phase: "replacing",
        nonce: replaceNonce,
        pendingRef,
        pendingEmailHash: email ?? null,
        pendingSnapshot: snapshotOf(initialEffective),
        leaseUntil,
        owner: null,
        abortTarget: restoreOpenEnv ? "open" : "idle",
        until: leaseUntil,
      };
      requireBudget(gate, 1);
      const claimed = await db(ctx).guesses.compareAndSet(cartKey, envRev, replacingEnv);
      if (!claimed.applied) contention();
      envRev = claimed.revision;
      env = replacingEnv;
      activeState.claimedReplacing = true;
      activeState.replaceNonce = replaceNonce;
      activeState.restoreOpen = restoreOpenEnv;
      for (const staleId of staleCleanupRowIds) activeState.staleRowIds.add(staleId);
      activeState.latestRev = envRev;
      activeState.latestEnv = env;
    }
  }

  const nowSec = Math.floor(now / 1000);
  const inheritedLegacyLineage = pruneLineage(
    legacyLineageDoc && "lineage" in legacyLineageDoc ? legacyLineageDoc.lineage : undefined,
    nowSec,
  );
  const existingLineage: Record<string, number> = { ...inheritedLegacyLineage, ...pruneLineage(env.lineage, nowSec) };
  for (const [id, deadline] of legacySeedDeadlines) {
    if (deadline > nowSec && (!Object.hasOwn(existingLineage, id) || deadline < existingLineage[id]!)) {
      existingLineage[id] = deadline;
    }
  }
  const freshEpochSec = Math.floor((now + HOLD_MS) / 1000);
  const rowUntilFor = (couponId: string): string => {
    const deadlineSec = Object.hasOwn(existingLineage, couponId) ? existingLineage[couponId]! : freshEpochSec;
    const capMs = Math.min(now + HOLD_MS, deadlineSec * 1000);
    return new Date(Math.max(now + 1000, capMs)).toISOString();
  };

  const getLegacyHolds = async (): Promise<readonly Hold[]> => {
    if (loadedLegacyHolds !== null) return loadedLegacyHolds;
    requireBudget(gate, 1);
    const legacyPage = await db(ctx).holds.query({ where: { cart: cartHash }, limit: 20 });
    loadedLegacyHolds = legacyPage.items
      .filter(item => parseLegacyHoldRef(item.data.ref) !== null)
      .map(item => item.data);
    return loadedLegacyHolds;
  };

  for (;;) {
    const effective = pool.filter((_entry, index) => !priced.displaced[index] && !priced.empty[index]);
    const fresh = effective.filter(entry => !takenOnce.has(entry.at));

    if (willHold && !reuseExistingHold && fresh.length > 0) {
      // Stage candidate rows under pendingRef BEFORE recounting (D2, D6, D7, D8).
      requireBudget(gate, 1);
      await db(ctx).holds.putMany(fresh.map(entry => {
        const id = holdRowId(pendingRef, entry.id);
        stagedIds.add(entry.id);
        activeState.stagedRowIds.add(id);
        return {
          id,
          data: {
            coupon: entry.id,
            cart: cartHash,
            ref: pendingRef,
            ...(email ? { email } : {}),
            until: rowUntilFor(entry.id),
          },
        };
      }));
    }

    const checkNowMs = Date.now();
    const checked = await checkLimits(ctx, fresh, cartHash, priorOpenEnv, email, checkNowMs, input.hold, stagedIds, getLegacyHolds, gate);

    let sawUsedByYou = false;
    for (const [index, reason] of checked) {
      takenOnce.set(index, reason);
      if (reason === "used_by_you") sawUsedByYou = true;
    }
    if (sawUsedByYou && email && !recordedEmailProbe) {
      recordedEmailProbe = true;
      const cartEmailSeen = guessEmailsSeen(env, now).includes(email);
      if (!cartEmailSeen) {
        const probeRes = await recordEmailProbe(ctx, cartKey, cartHash, connKey, email, now, gate, envRev !== null ? { value: env, revision: envRev } : undefined);
        if (probeRes.revision !== null) envRev = probeRes.revision;
        if (probeRes.envelope) {
          env = probeRes.envelope;
          activeState.latestRev = envRev;
          activeState.latestEnv = env;
        }
        if (probeRes.blocked) {
          for (const entry of available) {
            if (results[entry.at] === null || results[entry.at]?.ok || takenOnce.get(entry.at) === "used_by_you") {
              results[entry.at] = { code: entry.coupon.code, ok: false, reason: "try_later", message: MESSAGES.try_later() };
            }
          }
          pool = [];
          break;
        }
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
  if (input.hold && codes.some(result => !result.ok)) {
    // Refusal leaves prior valid hold intact (handled by finally abortReplacingIfOwner);
    // drain any pre-existing pendingCleanup when we did not claim replacing.
    if (!activeState.claimedReplacing) {
      await drainPendingCleanup(ctx, cartKey, envRev, env, gate, ANSWER_WORK_LIMIT).catch(() => {});
    }
    return { codes, answer: null };
  }

  if (!kept.length) {
    if (input.hold) {
      activeState.finalizing = true;
      gate.limit = BRIDGE_CAP;
      if (activeState.claimedReplacing) {
        await abortReplacingIfOwner(ctx, activeState, gate);
      }
      await releaseCart(ctx, cartHash);
    } else {
      await drainPendingCleanup(ctx, cartKey, envRev, env, gate, ANSWER_WORK_LIMIT).catch(() => {});
    }
    return { codes, answer: null };
  }

  const answer: AddonAnswer = {
    from: ADDON,
    codes: kept.map(entry => entry.coupon.code),
    ...(kept.some(entry => entry.coupon.freeShipping) ? { ship: "free" as const } : {}),
    lines: input.lines.map((line, index) => ({ item: line.item, price: line.price, qty: line.quantity, off: String(priced.lines[index]) })),
  };

  if (!input.hold) {
    await drainPendingCleanup(ctx, cartKey, envRev, env, gate, ANSWER_WORK_LIMIT).catch(() => {});
    return { codes, answer };
  }

  if (reuseExistingHold && priorOpenEnv) {
    // Verify kept still matches priorOpenEnv (e.g. if a code was displaced/refused, it wouldn't, though !ok already returned).
    if (sameSnapshot(priorOpenEnv.couponSnapshot, kept, email, priorOpenEnv.emailHash) && priorOpenEnv.currentRef) {
      await drainPendingCleanup(ctx, cartKey, envRev, env, gate, ANSWER_WORK_LIMIT).catch(() => {});
      answer.ref = priorOpenEnv.currentRef;
      return { codes, answer, couponDeadlineAt: deadlineFromEnvelope(priorOpenEnv, now) };
    }
    // Fell through (rare edge where kept shrunk without !ok): cannot commit without staging; ask caller to retry.
    contention();
  }

  // Commit CartEnvelope (replacing -> open) and update lineage ONLY on commit (D6, D18).
  const updatedLineage: Record<string, number> = { ...existingLineage };
  for (const entry of kept) {
    if (!Object.hasOwn(updatedLineage, entry.id)) updatedLineage[entry.id] = freshEpochSec;
  }
  const couponDeadlineAt = earliestDeadline(kept.map(entry => updatedLineage[entry.id]!));
  const holdDeadlineMs = Math.min(
    now + HOLD_MS,
    ...kept.map(entry => Math.min(now + HOLD_MS, (updatedLineage[entry.id] ?? freshEpochSec) * 1000)),
  );
  const holdDeadline = new Date(holdDeadlineMs).toISOString();

  // Compute cleanup list up front so budget preflight reserves exact finalization calls (snap CAS + commit CAS + deleteMany),
  // and persist pendingCleanup on committedEnv so a failed deleteMany is never forgotten.
  const keptRowSet = new Set(kept.map(e => holdRowId(pendingRef, e.id)));
  const refusedStagedIds = [...activeState.stagedRowIds].filter(id => !keptRowSet.has(id));
  const priorRowIds = restoreOpenEnv ? envelopeRowIds(restoreOpenEnv.currentRef, restoreOpenEnv.couponSnapshot) : [];
  const toDelete = [
    ...new Set([...pendingCleanupOf(env), ...priorRowIds, ...staleCleanupRowIds, ...refusedStagedIds, ...legacyRowIds]),
  ].filter(id => !keptRowSet.has(id));
  const finalizationCalls = 2 + (toDelete.length ? 1 : 0);

  const committedEnv: CartEnvelope = {
    ...env,
    generation: newGen,
    lastGen: newGen,
    legacyImported: true,
    phase: "open",
    nonce: null,
    currentRef: pendingRef,
    pendingRef: null,
    emailHash: email ?? null,
    pendingEmailHash: null,
    holdDeadline,
    pendingHoldDeadline: null,
    leaseUntil: null,
    couponSnapshot: snapshotOf(kept),
    pendingSnapshot: undefined,
    lineage: updatedLineage,
    owner: null,
    abortTarget: undefined,
    until: holdDeadline,
  };
  if (toDelete.length) committedEnv.pendingCleanup = toDelete;
  else delete committedEnv.pendingCleanup;

  // Fence any outgoing pre-upgrade legacy `h_` refs before committing so a concurrent holds/pin cannot pin rows we delete.
  if (legacyOldRefs.length) {
    // Preflight every outgoing legacy fence write + potential batched marker read + finalization calls
    // BEFORE writing the first irreversible `replaced:` marker so OverBudget never partially fences legacy holds.
    const reservedNow = gate.reserve ? gate.reserve() : 0;
    requireBudget(gate, legacyOldRefs.length + 1 + Math.max(0, finalizationCalls - reservedNow));
    const guesses = db(ctx).guesses;
    const nowIso = new Date(now).toISOString();
    const markerUntil = new Date(now + LEGACY_MARKER_TTL_MS).toISOString();
    const markerKeys = await Promise.all(legacyOldRefs.map(oldRef => legacyMarkerKey(oldRef)));
    const unapplied: string[] = [];
    for (const mKey of markerKeys) {
      const fenced = await guesses.compareAndSet(mKey, null, legacyMarkerRow({ state: "replaced", orderId: cartHash, at: nowIso }, markerUntil));
      if (!fenced.applied) unapplied.push(mKey);
    }
    if (unapplied.length) {
      const existing = await guesses.getMany(unapplied);
      for (const row of existing.values()) {
        if (legacyMarkerOf(row)?.state === "pinned") holdPinnedError();
      }
    }
  }

  // Switch gate to finalization mode (limit = 30) for the reserved finalization calls (snap CAS + commit CAS + deleteMany).
  if (gate.used + finalizationCalls > BRIDGE_CAP) throw new OverBudget();
  activeState.finalizing = true;
  gate.limit = BRIDGE_CAP;

  // Persist immutable per-ref coupon snapshot BEFORE committing the open CartEnvelope so a reusable/pinnable
  // generation can never be published without a durable snap:<ref> record.
  const snapKey = holdSnapshotKey(pendingRef);
  const snapDoc: HoldSnapshotRecord = {
    kind: "snap",
    ref: pendingRef,
    cartHash,
    generation: newGen,
    emailHash: email ?? null,
    couponSnapshot: committedEnv.couponSnapshot,
    until: PINNED_UNTIL,
  };
  const snapCas = await db(ctx).guesses.compareAndSet(snapKey, null, snapDoc);
  if (!snapCas.applied) {
    contention();
  }
  activeState.writtenSnapKey = snapKey;

  const cas = await db(ctx).guesses.compareAndSet(cartKey, envRev, committedEnv);
  if (!cas.applied) {
    activeState.latestRev = null;
    contention();
  }
  activeState.claimedReplacing = false;

  // Delete prior generation rows + any stale expired-lease rows + staged-then-refused rows + replaced legacy rows in one deleteMany call.
  // Clear pendingCleanup immediately only when budget has comfortable room; otherwise subsequent check/release drains it idempotently.
  if (toDelete.length) {
    await db(ctx).holds.deleteMany(toDelete);
    if (gate.used + 1 <= ANSWER_WORK_LIMIT) {
      await db(ctx).guesses.compareAndSet(cartKey, cas.revision, withoutPendingCleanup(committedEnv)).catch(() => {});
    }
  }

  answer.ref = pendingRef;
  return { codes, answer, ...(couponDeadlineAt !== undefined ? { couponDeadlineAt } : {}) };
}

const LEGACY_MARKER_TTL_MS = 2 * HOLD_MS;
const legacyMarkerRow = (marker: LegacyHoldMarker, until: string): ConnectionGuess => ({ wrong: 0, blocked: false, until, marker });

async function ensureLegacyLineage(
  ctx: PluginContext,
  cartHash: string,
  coupons: string[],
  nowMs: number,
  seedDeadlines: ReadonlyMap<string, number> = new Map(),
): Promise<Map<string, number>> {
  const key = legacyLineageKey(cartHash);
  const guesses = db(ctx).guesses;
  const nowSec = Math.floor(nowMs / 1000);
  const fresh = Math.floor((nowMs + HOLD_MS) / 1000);
  for (let tries = 0; tries < 4; tries++) {
    const current = await guesses.getVersioned(key);
    const rawLineage = current?.value && "lineage" in current.value ? current.value.lineage : undefined;
    const map = pruneLineage(rawLineage, nowSec);
    let dirty = rawLineage ? Object.keys(rawLineage).length !== Object.keys(map).length : false;
    for (const id of coupons) {
      if (!Object.hasOwn(map, id)) {
        const seeded = seedDeadlines.get(id);
        map[id] = seeded !== undefined && seeded > nowSec ? Math.min(fresh, seeded) : fresh;
        dirty = true;
      }
    }
    if (!dirty) return new Map(coupons.map(id => [id, map[id]!]));
    const values = Object.values(map);
    const maxDeadline = values.length ? Math.max(...values) : fresh;
    const next: ConnectionGuess = { wrong: 0, blocked: false, until: new Date(maxDeadline * 1000).toISOString(), lineage: { ...map } };
    if ((await guesses.compareAndSet(key, current?.revision ?? null, next)).applied) {
      return new Map(coupons.map(id => [id, map[id]!]));
    }
  }
  contention();
}

async function seedLegacyHoldLineage(ctx: PluginContext, items: { id: string; data: Hold }[], nowMs: number): Promise<void> {
  const live = items.filter(item => !item.data.pinned && Date.parse(item.data.until) > nowMs);
  if (!live.length) return;
  const byCart = new Map<string, { ids: Set<string>; seeds: Map<string, number> }>();
  for (const item of live) {
    let bucket = byCart.get(item.data.cart);
    if (!bucket) { bucket = { ids: new Set(), seeds: new Map() }; byCart.set(item.data.cart, bucket); }
    bucket.ids.add(item.data.coupon);
    bucket.seeds.set(item.data.coupon, Math.floor(Date.parse(item.data.until) / 1000));
  }
  for (const [cartHash, { ids, seeds }] of byCart) {
    await ensureLegacyLineage(ctx, cartHash, [...ids], nowMs, seeds);
  }
}

async function deleteLegacyHoldRows(
  ctx: PluginContext,
  holdRef: string,
  items: { id: string; data: Hold }[],
  orderId: string,
  attemptId: string | null,
  nowMs: number,
): Promise<string[]> {
  const holds = db(ctx).holds;
  await seedLegacyHoldLineage(ctx, items, nowMs);
  const deletedRowIds: string[] = [];
  for (const { id } of items) {
    let settled = false;
    for (let tries = 0; tries < 3; tries++) {
      const current = await holds.getVersioned(id);
      if (current?.value.ref !== holdRef) { settled = true; break; }
      if (
        current.value.pinned &&
        (current.value.pinned.orderId !== orderId ||
          (attemptId !== null && current.value.pinned.attemptId !== "" && current.value.pinned.attemptId !== attemptId))
      ) {
        settled = true;
        break;
      }
      if ((await holds.compareAndDelete(id, current.revision)).applied) {
        deletedRowIds.push(id);
        settled = true;
        break;
      }
    }
    if (!settled) {
      throw new PluginRouteError("HOLD_RELEASE_FAILED", "Hold changed while releasing; retry cleanup.", 409, { retryable: true });
    }
  }
  return deletedRowIds;
}

interface DeterministicMeta { holdRef: string; generation: number; strictPart2: boolean }
interface LinkedPinRollbackState { confirmedClean: boolean }

async function pinLegacyHold(
  ctx: PluginContext,
  input: { orderId: string; attemptId: string | null; operationKey: string; holdRef: string },
  legacyCoupons: string[],
  deterministicMeta?: DeterministicMeta,
  sharedGate?: Gate,
  extraReserve = 0,
  rollbackState?: LinkedPinRollbackState,
): Promise<{ ok: true; holdRef: string; pinned: true; couponDeadlineAt: number | null; alreadyPinned: boolean }> {
  const { orderId, attemptId, operationKey, holdRef } = input;
  const strictPart2 = Boolean(deterministicMeta?.strictPart2);
  const effectiveAttemptId = attemptId ?? "";
  let aborting = false;
  let claimedMarkerRev: string | null = null;
  const pinnedRows: { id: string; priorRow: Hold; newRevision: string }[] = [];
  const prevReserve = sharedGate?.reserve;
  const gate: Gate = sharedGate ?? { used: 0, limit: BRIDGE_CAP };
  gate.reserve = () => (aborting ? 0 : pinnedRows.length + (claimedMarkerRev ? 1 : 0) + extraReserve);
  const inner = sharedGate ? ctx : metered(ctx, gate);
  const { guesses, holds } = db(inner);
  const expectedSet = new Set(legacyCoupons);
  const now = Date.now(), nowIso = new Date(now).toISOString();
  const reject: (code: string, message: string, confirmedClean?: boolean) => never = (code, message, confirmedClean = false) => {
    if (rollbackState && confirmedClean) rollbackState.confirmedClean = true;
    if (strictPart2) throw new PluginRouteError(code, message, 409);
    pinFailed(message);
  };

  try {
    const refKey = await legacyMarkerKey(holdRef);
    const markerRecord = await guesses.getVersioned(refKey);
    const marker = legacyMarkerOf(markerRecord?.value);
    if (marker?.state === "settled") {
      reject("ALREADY_CONSUMED", "This hold has already been consumed.", true);
    }
    if (marker?.state === "released" || marker?.state === "replaced") {
      reject("HOLD_FENCED_RELEASED", "This hold has already ended.", true);
    }
    if (
      marker?.state === "pinned" &&
      (marker.orderId !== orderId || (marker.attemptId ?? "") !== effectiveAttemptId || marker.operationKey !== operationKey)
    ) {
      reject("HOLD_CONFLICT", "This hold is already pinned to another checkout operation.", true);
    }

    const page = await holds.query({ where: { ref: holdRef }, limit: 20 });
    const markerPinnedByUs = marker?.state === "pinned";
    if (!page.items.length || page.hasMore) reject("HOLD_CONFLICT", "No matching hold found to pin.", !markerPinnedByUs);
    const anyRowPinnedByUs = page.items.some(({ data }) =>
      Boolean(
        data.pinned &&
          data.pinned.orderId === orderId &&
          data.pinned.attemptId === effectiveAttemptId &&
          data.pinned.operationKey === operationKey,
      ),
    );
    const hadPriorPinnedState = markerPinnedByUs || anyRowPinnedByUs;
    const presentCoupons = new Set(page.items.map(({ data }) => data.coupon));
    if (legacyCoupons.some(id => !presentCoupons.has(id)) || page.items.some(({ data }) => !expectedSet.has(data.coupon))) {
      reject("HOLD_CONFLICT", "One or more coupons in this hold reference are no longer held.", !hadPriorPinnedState);
    }
    for (const { data } of page.items) {
      if (data.pinned) {
        if (
          data.pinned.orderId !== orderId ||
          data.pinned.attemptId !== effectiveAttemptId ||
          data.pinned.operationKey !== operationKey ||
          (strictPart2 && data.pinned.deterministicRef !== undefined && data.pinned.deterministicRef !== deterministicMeta?.holdRef)
        ) {
          reject("HOLD_CONFLICT", "This hold is already pinned to another checkout operation.", !hadPriorPinnedState);
        }
      } else if (Date.parse(data.until) <= now) {
        reject("HOLD_CONFLICT", "This hold expired before it could be pinned.", !hadPriorPinnedState);
      }
    }

    const cartHash = page.items[0]!.data.cart;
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
    const lineage = allAlreadyPinned
      ? new Map(page.items.map(({ data }) => [data.coupon, seedDeadlines.get(data.coupon)]).filter((entry): entry is [string, number] => entry[1] !== undefined))
      : await ensureLegacyLineage(inner, cartHash, page.items.map(({ data }) => data.coupon), now, seedDeadlines);
    const deadlineFor = (couponId: string, existing?: LegacyHoldPin, fallbackUntil?: string): number | undefined => {
      if (existing?.deadlineAt !== undefined) return existing.deadlineAt;
      const fromLineage = lineage.get(couponId);
      if (fromLineage !== undefined) return fromLineage;
      if (fallbackUntil && !Number.isNaN(Date.parse(fallbackUntil))) return Math.floor(Date.parse(fallbackUntil) / 1000);
      return undefined;
    };
    const couponDeadlineAt = earliestDeadline(
      page.items.map(({ data }) => deadlineFor(data.coupon, data.pinned, data.until)).filter((v): v is number => v !== undefined),
    ) ?? null;

    if (allAlreadyPinned) {
      if (strictPart2 && deterministicMeta) {
        for (const { id, data } of page.items) {
          if (data.pinned && !data.pinned.deterministicRef) {
            const current = await holds.getVersioned(id);
            if (current?.value.pinned && !current.value.pinned.deterministicRef) {
              await holds.compareAndSet(id, current.revision, {
                ...current.value,
                pinned: {
                  ...current.value.pinned,
                  deterministicRef: deterministicMeta.holdRef,
                  deterministicGeneration: deterministicMeta.generation,
                },
              });
            }
          }
        }
      }
      return { ok: true, holdRef, pinned: true, couponDeadlineAt, alreadyPinned: true };
    }

    const markerRev = markerRecord?.revision ?? null;
    if (marker?.state !== "pinned") {
      const claimed = await guesses.compareAndSet(refKey, markerRev, legacyMarkerRow({
        state: "pinned", orderId, attemptId: effectiveAttemptId, operationKey, at: nowIso,
      }, PINNED_UNTIL));
      if (!claimed.applied) {
        const latest = await guesses.getVersioned(refKey);
        const latestMarker = legacyMarkerOf(latest?.value);
        if (!(latestMarker?.state === "pinned" && latestMarker.orderId === orderId && (latestMarker.attemptId ?? "") === effectiveAttemptId && latestMarker.operationKey === operationKey)) {
          reject("HOLD_CONFLICT", "This hold changed while pinning.");
        }
      } else {
        claimedMarkerRev = claimed.revision;
      }
    }

    let alreadyPinned = marker?.state === "pinned";
    try {
      for (const { id } of page.items) {
        const current = await holds.getVersioned(id);
        if (!current || current.value.ref !== holdRef) return reject("HOLD_CONFLICT", "Hold vanished before pinning completed.");
        if (current.value.pinned) {
          if (current.value.pinned.orderId !== orderId || current.value.pinned.attemptId !== effectiveAttemptId || current.value.pinned.operationKey !== operationKey) {
            reject("HOLD_CONFLICT", "This hold is already pinned to another checkout operation.");
          }
          if (strictPart2 && deterministicMeta && !current.value.pinned.deterministicRef) {
            const attached = await holds.compareAndSet(id, current.revision, {
              ...current.value,
              pinned: {
                ...current.value.pinned,
                deterministicRef: deterministicMeta.holdRef,
                deterministicGeneration: deterministicMeta.generation,
              },
            });
            if (!attached.applied) return reject("HOLD_CONFLICT", "This hold changed before pinning completed.");
          }
          alreadyPinned = true;
          continue;
        }
        if (Date.parse(current.value.until) <= now) reject("HOLD_CONFLICT", "This hold expired before it could be pinned.");
        const deadlineAt = deadlineFor(current.value.coupon, undefined, current.value.until);
        const pinMeta: LegacyHoldPin = {
          orderId, attemptId: effectiveAttemptId, operationKey, pinnedAt: nowIso, holdUntil: current.value.until,
          ...(deadlineAt !== undefined ? { deadlineAt } : {}),
          ...(deterministicMeta ? { deterministicRef: deterministicMeta.holdRef, deterministicGeneration: deterministicMeta.generation } : {}),
        };
        const updated = await holds.compareAndSet(id, current.revision, { ...current.value, until: PINNED_UNTIL, pinned: pinMeta });
        if (!updated.applied) return reject("HOLD_CONFLICT", "This hold changed before pinning completed.");
        pinnedRows.push({ id, priorRow: current.value, newRevision: updated.revision });
        alreadyPinned = false;
      }
    } catch (error) {
      aborting = true;
      let rollbackClean = !hadPriorPinnedState;
      for (const { id, priorRow, newRevision } of pinnedRows) {
        let rowRestored = false;
        const res = await holds.compareAndSet(id, newRevision, priorRow).catch(() => ({ applied: false }));
        if (res.applied) {
          rowRestored = true;
        } else {
          const current = await holds.getVersioned(id).catch(() => null);
          if (current?.value.pinned?.operationKey === operationKey && current.value.ref === holdRef) {
            const { pinned: _removed, ...rest } = current.value;
            const retry = await holds.compareAndSet(id, current.revision, { ...rest, until: priorRow.until }).catch(() => ({ applied: false }));
            if (retry.applied) rowRestored = true;
          } else if (!current || !current.value.pinned) {
            rowRestored = true;
          }
        }
        if (!rowRestored) rollbackClean = false;
      }
      if (claimedMarkerRev !== null) {
        let markerCleared = false;
        const del = await guesses.compareAndDelete(refKey, claimedMarkerRev).catch(() => ({ applied: false }));
        if (del.applied) {
          markerCleared = true;
        } else {
          const currentMarker = await guesses.getVersioned(refKey).catch(() => null);
          const value = legacyMarkerOf(currentMarker?.value);
          if (!currentMarker || value?.state !== "pinned") {
            markerCleared = true;
          } else if (value.operationKey === operationKey) {
            const del2 = await guesses.compareAndDelete(refKey, currentMarker.revision).catch(() => ({ applied: false }));
            if (del2.applied) markerCleared = true;
          }
        }
        if (!markerCleared) rollbackClean = false;
      }
      if (rollbackState) rollbackState.confirmedClean = rollbackClean;
      throw error;
    }

    return { ok: true, holdRef, pinned: true, couponDeadlineAt, alreadyPinned };
  } catch (error) {
    if (error instanceof OverBudget) {
      if (rollbackState) rollbackState.confirmedClean = false;
      if (strictPart2) throw new PluginRouteError("HOLD_PIN_IN_PROGRESS", "Pinning exceeded bridge call budget.", 409, { retryable: true });
      pinFailed("Pinning exceeded bridge call budget.");
    }
    throw error;
  } finally {
    if (sharedGate) gate.reserve = prevReserve;
  }
}

async function releaseLegacyHold(
  ctx: PluginContext,
  input: { orderId: string; attemptId: string | null; operationKey: string; holdRef: string },
  checkReceiptSettled: () => Promise<boolean>,
  strictPart2 = false,
  onBeforeDeletePinned?: () => Promise<void>,
): Promise<{ ok: true; holdRef: string; released: number; alreadyReleased: boolean; settled?: boolean; releasedRowIds?: string[] }> {
  const { orderId, attemptId, operationKey, holdRef } = input;
  const effectiveAttemptId = attemptId ?? "";
  const now = Date.now(), nowIso = new Date(now).toISOString();
  const markerUntil = new Date(now + LEGACY_MARKER_TTL_MS).toISOString();
  const { guesses, holds } = db(ctx);
  const refKey = await legacyMarkerKey(holdRef);
  const conflictCode = strictPart2 ? "HOLD_CONFLICT" : "HOLD_RELEASE_FAILED";
  const ownerMismatch = (pinnedOrder: string, pinnedAttempt?: string) =>
    pinnedOrder !== orderId || (attemptId !== null && pinnedAttempt !== undefined && pinnedAttempt !== "" && pinnedAttempt !== attemptId);

  const expireMarker = async (expectedRev: string, marker: LegacyHoldMarker) => {
    if ((await guesses.compareAndSet(refKey, expectedRev, legacyMarkerRow(marker, markerUntil))).applied) return;
    const latest = await guesses.getVersioned(refKey);
    const latestMarker = legacyMarkerOf(latest?.value);
    if (latest && latestMarker?.state === "released" && latest.value.until === PINNED_UNTIL) {
      await guesses.compareAndSet(refKey, latest.revision, legacyMarkerRow(latestMarker, markerUntil));
    }
  };

  try {
    const refRecord = await guesses.getVersioned(refKey);
    const refMarker = legacyMarkerOf(refRecord?.value);
    if (refMarker?.state === "settled") {
      return { ok: true, holdRef, released: 0, alreadyReleased: true, settled: true, releasedRowIds: [] };
    }
    if (refMarker?.state === "released" || refMarker?.state === "replaced") {
      if (refMarker.state === "released" && ownerMismatch(refMarker.orderId, refMarker.attemptId)) {
        throw new PluginRouteError(conflictCode, "This hold belongs to a different checkout.", 409);
      }
      const page = await holds.query({ where: { ref: holdRef }, limit: 20 });
      if (page.items.some(({ data }) => data.pinned)) await onBeforeDeletePinned?.();
      const deletedIds = page.items.length ? await deleteLegacyHoldRows(ctx, holdRef, page.items, orderId, attemptId, now) : [];
      if (refRecord && refRecord.value.until === PINNED_UNTIL) await expireMarker(refRecord.revision, refMarker);
      return { ok: true, holdRef, released: deletedIds.length, alreadyReleased: deletedIds.length === 0, releasedRowIds: deletedIds };
    }

    const page = await holds.query({ where: { ref: holdRef }, limit: 20 });
    if (!page.items.length && !refMarker && await checkReceiptSettled()) {
      return { ok: true, holdRef, released: 0, alreadyReleased: true, settled: true, releasedRowIds: [] };
    }
    for (const { data } of page.items) {
      if (data.pinned && ownerMismatch(data.pinned.orderId, data.pinned.attemptId)) {
        throw new PluginRouteError(conflictCode, "This hold belongs to a different checkout.", 409);
      }
    }
    if (refMarker?.state === "pinned" && ownerMismatch(refMarker.orderId, refMarker.attemptId)) {
      throw new PluginRouteError(conflictCode, "This hold belongs to a different checkout.", 409);
    }

    const hasPinned = refMarker?.state === "pinned" || page.items.some(({ data }) => Boolean(data.pinned));
    if (hasPinned) await onBeforeDeletePinned?.();

    const marker: LegacyHoldMarker = { state: "released", orderId, attemptId: effectiveAttemptId, operationKey, at: nowIso };
    const marked = await guesses.compareAndSet(refKey, refRecord?.revision ?? null, legacyMarkerRow(marker, PINNED_UNTIL));
    if (!marked.applied) {
      const latest = await guesses.getVersioned(refKey);
      const latestMarker = legacyMarkerOf(latest?.value);
      if (latestMarker?.state === "settled") {
        return { ok: true, holdRef, released: 0, alreadyReleased: true, settled: true, releasedRowIds: [] };
      }
      if (latestMarker?.state === "released" || latestMarker?.state === "replaced") {
        if (latestMarker.state === "released" && ownerMismatch(latestMarker.orderId, latestMarker.attemptId)) {
          throw new PluginRouteError(conflictCode, "This hold belongs to a different checkout.", 409);
        }
        const deletedIds = page.items.length ? await deleteLegacyHoldRows(ctx, holdRef, page.items, orderId, attemptId, now) : [];
        if (latest && latest.value.until === PINNED_UNTIL) await expireMarker(latest.revision, latestMarker);
        return { ok: true, holdRef, released: deletedIds.length, alreadyReleased: deletedIds.length === 0, releasedRowIds: deletedIds };
      }
      throw new PluginRouteError("HOLD_RELEASE_FAILED", "This hold changed while releasing.", 409, { retryable: true });
    }

    const deletedIds = page.items.length ? await deleteLegacyHoldRows(ctx, holdRef, page.items, orderId, attemptId, now) : [];
    await expireMarker(marked.revision, marker);
    return { ok: true, holdRef, released: deletedIds.length, alreadyReleased: false, releasedRowIds: deletedIds };
  } catch (error) {
    if (error instanceof OverBudget) {
      throw new PluginRouteError("HOLD_RELEASE_FAILED", "Hold release exceeded bridge call budget.", 409, { retryable: true });
    }
    throw error;
  }
}

function isPinnedEnvelope(env: CartEnvelope, nowMs: number): boolean {
  if (env.phase === "pinned" || env.phase === "settling") return true;
  if (env.phase === "pinning") {
    return !env.leaseUntil || nowMs < Date.parse(env.leaseUntil) || Boolean(env.holdDeadline && nowMs < Date.parse(env.holdDeadline) - CLOCK_SKEW_MARGIN_MS);
  }
  return false;
}

async function releaseLegacyCartHolds(ctx: PluginContext, cartHash: string, nowMs: number): Promise<number> {
  const { holds } = db(ctx);
  const page = await holds.query({ where: { cart: cartHash }, limit: 20 });
  const unpinned = page.items.filter(item => parseLegacyHoldRef(item.data.ref) !== null && !item.data.pinned);
  if (!unpinned.length) return 0;
  await seedLegacyHoldLineage(ctx, unpinned, nowMs);
  let released = 0;
  for (const { id } of unpinned) {
    const current = await holds.getVersioned(id);
    if (!current || current.value.pinned) continue;
    if ((await holds.compareAndDelete(id, current.revision)).applied) released++;
  }
  return released;
}

async function releaseCart(ctx: PluginContext, cartHash: string): Promise<number> {
  const nowMs = Date.now();
  const cartKey = cartEnvelopeKey(cartHash);
  const { guesses, holds } = db(ctx);
  const snap = await guesses.getVersioned(cartKey);
  if (!snap || !isCartEnvelope(snap.value)) {
    return releaseLegacyCartHolds(ctx, cartHash, nowMs);
  }
  const env = snap.value;
  if (isPinnedEnvelope(env, nowMs)) {
    const liveRows = new Set([
      ...envelopeRowIds(env.currentRef, env.couponSnapshot),
      ...envelopeRowIds(env.pendingRef ?? null, env.pendingSnapshot),
    ]);
    const pending = pendingCleanupOf(env).filter(id => !liveRows.has(id));
    if (pending.length) {
      await holds.deleteMany(pending);
      if (env.phase === "pinned") {
        await guesses.compareAndSet(cartKey, snap.revision, withoutPendingCleanup(env)).catch(() => {});
      }
    }
    return 0;
  }
  if ((env.phase === "replacing" || env.phase === "releasing" || env.phase === "aborting") && env.leaseUntil && nowMs < Date.parse(env.leaseUntil)) {
    contention();
  }
  let legacyReleased = 0;
  if (!env.legacyImported) {
    legacyReleased = await releaseLegacyCartHolds(ctx, cartHash, nowMs);
  }
  if (env.phase === "idle") {
    const pending = pendingCleanupOf(env);
    if (!pending.length) return legacyReleased;
    const drained = await holds.deleteMany(pending);
    if (!hasLiveIdleState(env, nowMs)) {
      await guesses.compareAndDelete(cartKey, snap.revision).catch(() => {});
    } else {
      await guesses.compareAndSet(cartKey, snap.revision, toIdleEnvelope(env, nowMs)).catch(() => {});
    }
    return legacyReleased + drained;
  }

  const relNonce = newNonce();
  const leaseUntil = new Date(nowMs + TRANSITIONAL_LEASE_MS).toISOString();
  const claimed = await guesses.compareAndSet(cartKey, snap.revision, {
    ...env,
    phase: "releasing" as const,
    nonce: relNonce,
    leaseUntil,
    until: leaseUntil,
  });
  if (!claimed.applied) {
    const latest = await guesses.getVersioned(cartKey);
    if (latest && isCartEnvelope(latest.value) && isPinnedEnvelope(latest.value, nowMs)) return legacyReleased;
    contention();
  }

  const rowIds = [...new Set([
    ...envelopeRowIds(env.currentRef, env.couponSnapshot),
    ...envelopeRowIds(env.pendingRef ?? null, env.pendingSnapshot),
    ...pendingCleanupOf(env),
  ])];
  const released = rowIds.length ? await holds.deleteMany(rowIds) : 0;

  if (!env.guessUntil && !maxLineageUntilIso(env.lineage, nowMs)) {
    const del = await guesses.compareAndDelete(cartKey, claimed.revision);
    if (!del.applied) contention();
  } else {
    const idleCas = await guesses.compareAndSet(cartKey, claimed.revision, toIdleEnvelope(env, nowMs));
    if (!idleCas.applied) contention();
  }
  return released + legacyReleased;
}

/** `POST checkout/release`: the payment page closed without a payment, so the cart's unpinned held uses go back. */
export async function releaseCheckout(route: SandboxedRouteContext, ctx: PluginContext): Promise<{ released: number }> {
  const input = storeOnly(route);
  if (!keysAre(input, ["cart"], ["cart"]) || !text(input.cart, 200)) bad("Send { cart }.");
  const gate: Gate = { used: 0, limit: BRIDGE_CAP };
  const inner = metered(ctx, gate);
  const cartHash = await sha256(`cart:${input.cart}`);
  return { released: await releaseCart(inner, cartHash) };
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

const sameOwner = (
  owner: CartEnvelope["owner"],
  orderId: string,
  attemptId: string | null,
  operationKey: string,
  deterministicRef?: string,
): boolean =>
  Boolean(
    owner &&
      owner.orderId === orderId &&
      (owner.attemptId ?? null) === attemptId &&
      owner.operationKey === operationKey &&
      (deterministicRef === undefined || owner.deterministicRef === undefined || owner.deterministicRef === deterministicRef),
  );

function pinFailed(message = "No matching hold found to pin."): never {
  throw new PluginRouteError("HOLD_PIN_FAILED", message, 409);
}

function pinInProgress(): never {
  throw new PluginRouteError("HOLD_PIN_IN_PROGRESS", "Pinning is already in progress for this hold.", 409, { retryable: true });
}

/** `POST holds/capabilities`: negotiates versioned Part 2 checkout hold capabilities and schemas (D5). */
export async function capabilitiesHold(route: SandboxedRouteContext): Promise<CheckoutHoldCapabilitiesResponse> {
  if (route.user) throw new PluginRouteError("STORE_ONLY", "Only the store's own code may use this door.", 403);
  return negotiateCheckoutHoldCapabilities(route.input);
}

async function checkLinkedReceiptSettled(ctx: PluginContext, orderId: string, holdRef: string): Promise<boolean> {
  const rKey = `receipt:${await sha256(`${orderId}${String.fromCharCode(0)}${holdRef}`)}`;
  const rec = await db(ctx).guesses.get(rKey);
  return isReceiptRecord(rec) && rec.completed && rec.orderId === orderId && rec.ref === holdRef;
}

async function pinCartHoldCore(
  ctx: PluginContext,
  input: { orderId: string; attemptId: string | null; operationKey: string; holdRef: string },
  deterministicMeta?: DeterministicMeta,
  sharedGate?: Gate,
  extraReserve = 0,
  rollbackState?: LinkedPinRollbackState,
): Promise<{ ok: true; holdRef: string; pinned: true; couponDeadlineAt: number | null; alreadyPinned: boolean }> {
  const { orderId, attemptId, operationKey, holdRef } = input;
  const strictPart2 = Boolean(deterministicMeta?.strictPart2);
  const parsed = parseHoldRef(holdRef);
  if (!parsed) {
    const legacyCoupons = parseLegacyHoldRef(holdRef);
    if (!legacyCoupons) {
      if (rollbackState) rollbackState.confirmedClean = true;
      if (strictPart2) throw new PluginRouteError("HOLD_CONFLICT", "Invalid linked hold reference.", 409);
      pinFailed("Invalid hold reference.");
    }
    return pinLegacyHold(ctx, input, legacyCoupons, deterministicMeta, sharedGate, extraReserve, rollbackState);
  }

  let aborting = false;
  const pinState = {
    claimed: false,
    pinNonce: "",
    pinRev: "",
    cartKey: cartEnvelopeKey(parsed.cartHash),
    rowIds: [] as string[],
  };
  const prevReserve = sharedGate?.reserve;
  const gate: Gate = sharedGate ?? {
    used: 0,
    limit: PIN_WORK_LIMIT,
  };
  gate.reserve = () => (aborting ? 0 : (pinState.claimed ? 4 : 0) + extraReserve);
  const inner = sharedGate ? ctx : metered(ctx, gate);
  const { guesses, holds } = db(inner);
  const now = Date.now();
  const reject: (code: string, message: string, confirmedClean?: boolean) => never = (code, message, confirmedClean = false) => {
    if (rollbackState && confirmedClean) rollbackState.confirmedClean = true;
    if (strictPart2) throw new PluginRouteError(code, message, 409);
    pinFailed(message);
  };
  try {
    const snap = await guesses.getVersioned(pinState.cartKey);
    if (!snap || !isCartEnvelope(snap.value)) {
      if (strictPart2) {
        if (await checkLinkedReceiptSettled(inner, orderId, holdRef)) return reject("ALREADY_CONSUMED", "The linked hold has already been consumed.", true);
        const snapDoc = await guesses.get(holdSnapshotKey(holdRef));
        if (isHoldSnapshotRecord(snapDoc)) return reject("HOLD_FENCED_RELEASED", "The linked hold has already been released.", true);
      }
      return reject("HOLD_CONFLICT", "No matching hold found to pin.", true);
    }
    const env = snap.value;

    if (env.generation !== parsed.generation || env.currentRef !== holdRef || !env.couponSnapshot.length) {
      if (strictPart2) {
        if (await checkLinkedReceiptSettled(inner, orderId, holdRef)) return reject("ALREADY_CONSUMED", "The linked hold has already been consumed.", true);
        const snapDoc = await guesses.get(holdSnapshotKey(holdRef));
        if (isHoldSnapshotRecord(snapDoc)) return reject("HOLD_FENCED_RELEASED", "This hold is no longer active.", true);
      }
      return reject("HOLD_CONFLICT", "This hold is no longer active.", true);
    }

    if (env.phase === "settling") {
      if (strictPart2 && env.owner?.orderId === orderId) {
        return reject("ALREADY_CONSUMED", "The linked hold is already settling payment.", true);
      }
      return reject("HOLD_CONFLICT", "This hold cannot be pinned in its current state.", true);
    }

    if (env.phase === "pinned") {
      if (!sameOwner(env.owner, orderId, attemptId, operationKey, deterministicMeta?.holdRef)) {
        return reject("HOLD_CONFLICT", "This hold is already pinned to another checkout operation.", true);
      }
      if (strictPart2 && deterministicMeta && env.owner && !env.owner.deterministicRef) {
        const attached = await guesses.compareAndSet(pinState.cartKey, snap.revision, {
          ...env,
          owner: {
            ...env.owner,
            deterministicRef: deterministicMeta.holdRef,
            deterministicGeneration: deterministicMeta.generation,
          },
        });
        if (!attached.applied) {
          return reject("HOLD_CONFLICT", "This hold changed while attaching deterministic ownership.", false);
        }
      }
      return {
        ok: true,
        holdRef,
        pinned: true,
        couponDeadlineAt: deadlineFromEnvelope(env, now) ?? null,
        alreadyPinned: true,
      };
    }

    if (env.phase === "pinning") {
      if (!sameOwner(env.owner, orderId, attemptId, operationKey, deterministicMeta?.holdRef)) {
        return reject("HOLD_CONFLICT", "This hold is already being pinned by another checkout operation.", true);
      }
      if (env.leaseUntil && now < Date.parse(env.leaseUntil)) {
        pinInProgress();
      }
      // Expired pinning lease takeover (D10, Blocker #4).
      if (!env.holdDeadline || now >= Date.parse(env.holdDeadline) - CLOCK_SKEW_MARGIN_MS) {
        // Past skew-adjusted deadline: fence abort -> idle + delete rows.
        const abortNonce = newNonce();
        const shortLease = new Date(now + TRANSITIONAL_LEASE_MS).toISOString();
        if (!sharedGate) gate.limit = BRIDGE_CAP;
        const claimedAbort = await guesses.compareAndSet(pinState.cartKey, snap.revision, {
          ...env,
          phase: "aborting" as const,
          nonce: abortNonce,
          leaseUntil: shortLease,
          abortTarget: "idle" as const,
          until: shortLease,
        });
        let cleaned = false;
        if (claimedAbort.applied) {
          const rows = [...new Set([...envelopeRowIds(holdRef, env.couponSnapshot), ...pendingCleanupOf(env)])];
          if (rows.length) await holds.deleteMany(rows);
          const idled = await guesses.compareAndSet(pinState.cartKey, claimedAbort.revision, toIdleEnvelope(env, now));
          cleaned = idled.applied;
        }
        return reject("HOLD_CONFLICT", "This hold expired before it could be pinned.", cleaned);
      }
    } else if (env.phase === "open") {
      if (!env.holdDeadline || now >= Date.parse(env.holdDeadline) - CLOCK_SKEW_MARGIN_MS) {
        return reject("HOLD_CONFLICT", "This hold expired before it could be pinned.", true);
      }
    } else {
      return reject("HOLD_CONFLICT", "This hold cannot be pinned in its current state.", true);
    }

    const deadlineMs = Date.parse(env.holdDeadline!);
    const couponDeadlineAt = deadlineFromEnvelope(env, now) ?? null;
    const pinNonce = newNonce();
    const leaseUntil = new Date(now + TRANSITIONAL_LEASE_MS).toISOString();
    const pinningEnv: CartEnvelope = {
      ...env,
      phase: "pinning",
      nonce: pinNonce,
      leaseUntil,
      owner: {
        orderId,
        ...(attemptId !== null ? { attemptId } : {}),
        operationKey,
        ...(deterministicMeta ? { deterministicRef: deterministicMeta.holdRef, deterministicGeneration: deterministicMeta.generation } : {}),
      },
      abortTarget: "idle",
      until: leaseUntil,
    };

    const claimed = await guesses.compareAndSet(pinState.cartKey, snap.revision, pinningEnv);
    if (!claimed.applied) return reject("HOLD_CONFLICT", "This hold changed while pinning.");

    pinState.claimed = true;
    pinState.pinNonce = pinNonce;
    pinState.pinRev = claimed.revision;
    pinState.rowIds = envelopeRowIds(holdRef, env.couponSnapshot);

    try {
      // Freeze every expected capacity row to PINNED_UNTIL without recreating missing rows (D9, D10).
      for (const coupon of env.couponSnapshot) {
        const rowId = holdRowId(holdRef, coupon.id);
        const rowSnap = await holds.getVersioned(rowId);
        if (!rowSnap || rowSnap.value.ref !== holdRef || rowSnap.value.coupon !== coupon.id || rowSnap.value.cart !== parsed.cartHash) {
          return reject("HOLD_CONFLICT", "One or more capacity rows for this hold are missing.");
        }
        if (rowSnap.value.until === PINNED_UNTIL) continue;
        if (Date.parse(rowSnap.value.until) <= Date.now()) {
          return reject("HOLD_CONFLICT", "This hold expired before it could be pinned.");
        }
        const froze = await holds.compareAndSet(rowId, rowSnap.revision, { ...rowSnap.value, until: PINNED_UNTIL });
        if (!froze.applied) {
          // Re-check once in case a concurrent matching takeover already froze it to PINNED_UNTIL.
          const retrySnap = await holds.getVersioned(rowId);
          if (!retrySnap || retrySnap.value.ref !== holdRef || retrySnap.value.until !== PINNED_UNTIL) {
            return reject("HOLD_CONFLICT", "This hold changed before pinning completed.");
          }
        }
      }

      // Blocker #3: Exact 1:1 count and presence verification of frozen PINNED_UNTIL rows before committing pinned.
      const verifiedPage = await holds.query({ where: { ref: holdRef }, limit: 20 });
      const expectedIds = new Set(env.couponSnapshot.map(c => c.id));
      if (verifiedPage.hasMore || verifiedPage.items.length !== expectedIds.size) {
        return reject("HOLD_CONFLICT", "Hold capacity rows failed 1:1 verification before pin commit.");
      }
      const seenCoupons = new Set<string>();
      for (const item of verifiedPage.items) {
        if (
          item.id !== holdRowId(holdRef, item.data.coupon) ||
          !expectedIds.has(item.data.coupon) ||
          item.data.cart !== parsed.cartHash ||
          item.data.ref !== holdRef ||
          (item.data.email ?? null) !== env.emailHash ||
          item.data.until !== PINNED_UNTIL ||
          seenCoupons.has(item.data.coupon)
        ) {
          return reject("HOLD_CONFLICT", "Hold capacity rows failed 1:1 verification before pin commit.");
        }
        seenCoupons.add(item.data.coupon);
      }
      if (seenCoupons.size !== expectedIds.size) {
        return reject("HOLD_CONFLICT", "Hold capacity rows failed 1:1 verification before pin commit.");
      }

      // D9: Fresh clock check right before committing pinned.
      const freshNow = Date.now();
      if (freshNow >= deadlineMs - CLOCK_SKEW_MARGIN_MS || freshNow >= Date.parse(leaseUntil)) {
        return reject("HOLD_CONFLICT", "This hold expired before pinning could commit.");
      }

      const committed = await guesses.compareAndSet(pinState.cartKey, pinState.pinRev, {
        ...pinningEnv,
        phase: "pinned" as const,
        nonce: null,
        leaseUntil: null,
        abortTarget: undefined,
        until: PINNED_UNTIL,
      });
      if (!committed.applied) {
        return reject("HOLD_CONFLICT", "This hold changed before pinning could commit.");
      }
      pinState.claimed = false;
      return { ok: true, holdRef, pinned: true, couponDeadlineAt, alreadyPinned: false };
    } catch (error) {
      // Blocker #4: Nonce-gated abort. CAS losers touch zero capacity rows.
      if (pinState.claimed) {
        aborting = true;
        if (!sharedGate) gate.limit = BRIDGE_CAP;
        const rolledBack = await abortPinningIfOwner(inner, pinState).catch(() => false);
        if (rollbackState) rollbackState.confirmedClean = rolledBack;
      }
      if (error instanceof OverBudget) {
        if (rollbackState) rollbackState.confirmedClean = false;
        if (strictPart2) throw new PluginRouteError("HOLD_PIN_IN_PROGRESS", "Pinning exceeded bridge call budget.", 409, { retryable: true });
        pinFailed("Pinning exceeded bridge call budget.");
      }
      throw error;
    }
  } finally {
    if (sharedGate) gate.reserve = prevReserve;
  }
}

async function abortPinningIfOwner(
  ctx: PluginContext,
  state: { cartKey: string; pinNonce: string; pinRev: string; rowIds: string[] },
): Promise<boolean> {
  const { guesses, holds } = db(ctx);
  const nowMs = Date.now();
  const snap = await guesses.getVersioned(state.cartKey);
  if (!snap || !isCartEnvelope(snap.value)) return false;
  const env = snap.value;
  if (env.phase !== "pinning" || env.nonce !== state.pinNonce) return false;

  const abortNonce = newNonce();
  const shortLease = new Date(nowMs + TRANSITIONAL_LEASE_MS).toISOString();
  const claimedAbort = await guesses.compareAndSet(state.cartKey, snap.revision, {
    ...env,
    phase: "aborting" as const,
    nonce: abortNonce,
    leaseUntil: shortLease,
    abortTarget: "idle" as const,
    until: shortLease,
  });
  if (!claimedAbort.applied) return false; // CAS loser touches zero capacity rows.

  const rows = [...new Set([...state.rowIds, ...pendingCleanupOf(env)])];
  if (rows.length) await holds.deleteMany(rows);
  const idled = await guesses.compareAndSet(state.cartKey, claimedAbort.revision, toIdleEnvelope(env, nowMs));
  return idled.applied;
}

async function releaseCartHoldCore(
  ctx: PluginContext,
  input: { orderId: string; attemptId: string | null; operationKey: string; holdRef: string },
  strictPart2 = false,
  sharedGate?: Gate,
  onBeforeDeletePinned?: () => Promise<void>,
): Promise<{
  ok: true;
  holdRef: string;
  released: number;
  alreadyReleased: boolean;
  settled?: boolean;
  releasedRowIds: string[];
}> {
  const { orderId, attemptId, operationKey, holdRef } = input;
  const inner = sharedGate ? ctx : metered(ctx, { used: 0, limit: BRIDGE_CAP });
  const { guesses, holds } = db(inner);

  const checkReceiptSettled = () => checkLinkedReceiptSettled(inner, orderId, holdRef);

  const parsed = parseHoldRef(holdRef);
  if (!parsed) {
    const legacyCoupons = parseLegacyHoldRef(holdRef);
    if (legacyCoupons) {
      const legacyRes = await releaseLegacyHold(inner, input, checkReceiptSettled, strictPart2, onBeforeDeletePinned);
      return { ...legacyRes, releasedRowIds: legacyRes.releasedRowIds ?? [] };
    }
    if (await checkReceiptSettled()) return { ok: true, holdRef, released: 0, alreadyReleased: true, settled: true, releasedRowIds: [] };
    return { ok: true, holdRef, released: 0, alreadyReleased: true, releasedRowIds: [] };
  }

  const cartKey = cartEnvelopeKey(parsed.cartHash);
  const snap = await guesses.getVersioned(cartKey);
  if (!snap || !isCartEnvelope(snap.value)) {
    if (await checkReceiptSettled()) return { ok: true, holdRef, released: 0, alreadyReleased: true, settled: true, releasedRowIds: [] };
    return { ok: true, holdRef, released: 0, alreadyReleased: true, releasedRowIds: [] };
  }

  const env = snap.value;
  if (env.phase === "idle" || env.generation !== parsed.generation || env.currentRef !== holdRef) {
    const liveRows = new Set([
      ...envelopeRowIds(env.currentRef, env.couponSnapshot),
      ...envelopeRowIds(env.pendingRef ?? null, env.pendingSnapshot),
    ]);
    const pending = pendingCleanupOf(env).filter(id => !liveRows.has(id));
    let drained = 0;
    if (pending.length) {
      drained = await holds.deleteMany(pending);
      if (env.phase === "idle" && !hasLiveIdleState(env, Date.now())) {
        await guesses.compareAndDelete(cartKey, snap.revision).catch(() => {});
      } else if (env.phase === "idle" || env.phase === "open" || env.phase === "pinned") {
        await guesses.compareAndSet(cartKey, snap.revision, withoutPendingCleanup(env)).catch(() => {});
      }
    }
    if (await checkReceiptSettled()) return { ok: true, holdRef, released: 0, alreadyReleased: true, settled: true, releasedRowIds: [] };
    return { ok: true, holdRef, released: drained, alreadyReleased: drained === 0, releasedRowIds: drained ? pending : [] };
  }

  if (env.owner && (env.owner.orderId !== orderId || (attemptId !== null && env.owner.attemptId !== undefined && env.owner.attemptId !== attemptId))) {
    throw new PluginRouteError(strictPart2 ? "HOLD_CONFLICT" : "HOLD_RELEASE_FAILED", "This hold belongs to a different checkout.", 409);
  }

  if (env.phase === "settling") {
    return { ok: true, holdRef, released: 0, alreadyReleased: true, settled: true, releasedRowIds: [] };
  }

  const nowMs = Date.now();
  if (env.phase === "releasing" && env.leaseUntil && nowMs < Date.parse(env.leaseUntil)) {
    throw new PluginRouteError("HOLD_RELEASE_FAILED", "Hold release is already in progress.", 409, { retryable: true });
  }

  if (env.phase === "pinned" || env.phase === "pinning") {
    await onBeforeDeletePinned?.();
  }

  const relNonce = newNonce();
  const leaseUntil = new Date(nowMs + TRANSITIONAL_LEASE_MS).toISOString();
  const claimed = await guesses.compareAndSet(cartKey, snap.revision, {
    ...env,
    phase: "releasing" as const,
    nonce: relNonce,
    leaseUntil,
    owner: env.owner ?? { orderId, ...(attemptId !== null ? { attemptId } : {}), operationKey },
    until: leaseUntil,
  });
  if (!claimed.applied) {
    throw new PluginRouteError("HOLD_RELEASE_FAILED", "This hold changed while releasing.", 409, { retryable: true });
  }

  const rowIds = [...new Set([
    ...envelopeRowIds(holdRef, env.couponSnapshot),
    ...envelopeRowIds(env.pendingRef ?? null, env.pendingSnapshot),
    ...pendingCleanupOf(env),
  ])];
  const released = rowIds.length ? await holds.deleteMany(rowIds) : 0;

  const idleCas = await guesses.compareAndSet(cartKey, claimed.revision, toIdleEnvelope(env, nowMs));
  if (!idleCas.applied) {
    throw new PluginRouteError("HOLD_RELEASE_FAILED", "Hold changed while finishing release.", 409, { retryable: true });
  }
  return { ok: true, holdRef, released, alreadyReleased: released === 0, releasedRowIds: released ? rowIds : [] };
}

function rejectDeterministic(code: string, message: string): never {
  throw new PluginRouteError(code, message, 409);
}

function evaluateDeterministicPin(
  existing: DeterministicHoldRecord | null,
  norm: NormalizedDeterministicHoldInput,
):
  | { kind: "idempotent"; slot: DeterministicHoldSlot; consumed: boolean }
  | { kind: "proceed" } {
  const existingSlot = findDeterministicSlot(existing, norm.generation);
  if (existingSlot !== null) {
    if (existingSlot.status === "not_held") {
      rejectDeterministic("HOLD_FENCED_NOT_HELD", "This checkout hold generation was already fenced by a prior not-held release.");
    }
    if (existingSlot.status === "released") {
      rejectDeterministic("HOLD_FENCED_RELEASED", "This checkout hold generation was already released.");
    }
    const exactRetry =
      existingSlot.pinOperationKey === norm.operationKey &&
      existingSlot.holdRef === norm.holdRef &&
      existingSlot.attemptId === norm.attemptId &&
      existingSlot.linkedHoldRef === norm.linkedHoldRef;
    if (existingSlot.status === "consumed") {
      if (exactRetry && existingSlot.pinReceipt !== null) {
        return { kind: "idempotent", slot: existingSlot, consumed: true };
      }
      rejectDeterministic("ALREADY_CONSUMED", "This checkout hold generation was already consumed.");
    }
    if (exactRetry && existingSlot.pinReceipt !== null) {
      return { kind: "idempotent", slot: existingSlot, consumed: false };
    }
    rejectDeterministic("HOLD_CONFLICT", "This checkout hold generation is already pinned with different parameters.");
  }

  if (existing !== null) {
    if (existing.pendingLinks?.some(p => p.generation < norm.generation)) {
      rejectDeterministic(
        "UNRESOLVED_RELEASE_OBLIGATION",
        "Cannot supersede ownership while an earlier generation has an unresolved pending pin obligation.",
      );
    }
    const samePending = existing.pendingLinks?.find(p => p.generation === norm.generation);
    if (
      samePending &&
      (samePending.holdRef !== norm.holdRef ||
        samePending.linkedHoldRef !== norm.linkedHoldRef ||
        samePending.attemptId !== norm.attemptId ||
        samePending.operationKey !== norm.operationKey)
    ) {
      rejectDeterministic("HOLD_CONFLICT", "Another pin with different parameters is already pending for this generation.");
    }
    if (existing.currentGeneration >= 0 && norm.generation < existing.currentGeneration) {
      rejectDeterministic("STALE_GENERATION", "A newer generation already owns this checkout hold.");
    }
    if (existing.currentGeneration >= 0 && norm.generation > existing.currentGeneration) {
      if (existing.status === "consumed") {
        rejectDeterministic("ALREADY_CONSUMED", "Cannot supersede a checkout hold that was already consumed by payment.");
      }
      if (existing.status === "pinned" || existing.releaseObligated) {
        rejectDeterministic(
          "UNRESOLVED_RELEASE_OBLIGATION",
          "Cannot supersede ownership while an earlier generation has unresolved release obligations.",
        );
      }
    }
  }
  return { kind: "proceed" };
}

async function pinDeterministicHold(ctx: PluginContext, gate: Gate, norm: NormalizedDeterministicHoldInput) {
  const dKey = await deterministicHoldKey(norm.orderId, norm.holdKind);
  const { guesses } = db(ctx);

  const initialSnap = await guesses.getVersioned(dKey);
  const initialRecord = initialSnap && isDeterministicHoldRecord(initialSnap.value) ? initialSnap.value : null;
  const evalInit = evaluateDeterministicPin(initialRecord, norm);
  if (evalInit.kind === "idempotent") {
    return {
      ok: true as const,
      outcome: "pinned" as const,
      orderId: norm.orderId,
      generation: norm.generation,
      holdKind: norm.holdKind,
      holdRef: evalInit.slot.holdRef,
      alreadyPinned: true,
      ...(evalInit.consumed ? { consumed: true } : {}),
      couponDeadlineAt: evalInit.slot.couponDeadlineAt,
      receipt: evalInit.slot.pinReceipt!,
    };
  }

  if (norm.linkedHoldRef !== null && parseHoldRef(norm.linkedHoldRef) === null && parseLegacyHoldRef(norm.linkedHoldRef) === null) {
    bad("linkedHoldRef must be a valid coupon hold reference.");
  }

  let couponDeadlineAt: number | null = null;
  let didPinLinked = false;
  let pendingRecordedRev: string | null = null;
  let pendingCreatedNew = false;

  if (norm.linkedHoldRef !== null) {
    // Record pending link before pinning linked CartEnvelope so crash recovery or concurrent release discovers it.
    let linkedRecorded = false;
    for (let tries = 0; tries < 4; tries++) {
      const snap = tries === 0 ? initialSnap : await guesses.getVersioned(dKey);
      const rec = snap && isDeterministicHoldRecord(snap.value) ? snap.value : null;
      const evaluated = evaluateDeterministicPin(rec, norm);
      if (evaluated.kind === "idempotent") {
        return {
          ok: true as const,
          outcome: "pinned" as const,
          orderId: norm.orderId,
          generation: norm.generation,
          holdKind: norm.holdKind,
          holdRef: evaluated.slot.holdRef,
          alreadyPinned: true,
          ...(evaluated.consumed ? { consumed: true } : {}),
          couponDeadlineAt: evaluated.slot.couponDeadlineAt,
          receipt: evaluated.slot.pinReceipt!,
        };
      }
      const existingPending = rec?.pendingLinks?.find(p => p.generation === norm.generation);
      if (existingPending) {
        if (
          existingPending.holdRef !== norm.holdRef ||
          existingPending.linkedHoldRef !== norm.linkedHoldRef ||
          existingPending.attemptId !== norm.attemptId ||
          existingPending.operationKey !== norm.operationKey
        ) {
          rejectDeterministic("HOLD_CONFLICT", "Another pin with different parameters is already pending for this generation.");
        }
        linkedRecorded = true;
        break;
      }
      const nextPending = [
        ...(rec?.pendingLinks ?? []),
        {
          generation: norm.generation,
          holdRef: norm.holdRef,
          linkedHoldRef: norm.linkedHoldRef,
          attemptId: norm.attemptId,
          operationKey: norm.operationKey,
        },
      ];
      const base: DeterministicHoldRecord = rec ?? {
        kind: "dhold",
        orderId: norm.orderId,
        holdKind: norm.holdKind,
        currentGeneration: -1,
        holdRef: norm.holdRef,
        attemptId: norm.attemptId,
        operationKey: norm.operationKey,
        linkedHoldRef: null,
        status: "not_held",
        releaseObligated: false,
        version: 0,
        updatedAt: new Date().toISOString(),
        slots: [],
        until: PINNED_UNTIL,
      };
      const cas = await guesses.compareAndSet(dKey, snap?.revision ?? null, { ...base, pendingLinks: nextPending });
      if (cas.applied) {
        linkedRecorded = true;
        pendingRecordedRev = cas.revision;
        pendingCreatedNew = rec === null;
        break;
      }
    }
    if (!linkedRecorded) contention();

    const rollbackState: LinkedPinRollbackState = { confirmedClean: false };
    try {
      const linkedPin = await pinCartHoldCore(
        ctx,
        {
          orderId: norm.orderId,
          attemptId: norm.attemptId,
          operationKey: norm.operationKey,
          holdRef: norm.linkedHoldRef,
        },
        { holdRef: norm.holdRef, generation: norm.generation, strictPart2: true },
        gate,
        pendingRecordedRev ? (pendingCreatedNew ? 1 : 2) : 0,
        rollbackState,
      );
      couponDeadlineAt = linkedPin.couponDeadlineAt;
      didPinLinked = !linkedPin.alreadyPinned;
    } catch (error) {
      // Remove pending link ONLY when the linked pin was definitively rejected before pinning or rolled back cleanly.
      // Preserve pendingLink on HOLD_PIN_IN_PROGRESS, OverBudget, CONTENTION, retryable errors, or incomplete rollbacks.
      gate.reserve = undefined;
      const retryableOrInProgress =
        error instanceof OverBudget ||
        (error instanceof PluginRouteError &&
          (error.retryable === true || error.code === "HOLD_PIN_IN_PROGRESS" || error.code === "CONTENTION"));
      const canClearPendingLink = rollbackState.confirmedClean && !retryableOrInProgress && error instanceof PluginRouteError;
      if (!canClearPendingLink) throw error;
      if (pendingCreatedNew && pendingRecordedRev) {
        const del = await guesses.compareAndDelete(dKey, pendingRecordedRev).catch(() => ({ applied: false }));
        if (del.applied) throw error;
      }
      for (let tries = 0; tries < 3; tries++) {
        const snap = await guesses.getVersioned(dKey);
        const rec = snap && isDeterministicHoldRecord(snap.value) ? snap.value : null;
        if (!rec) break;
        const cleaned = withoutPendingLink(rec.pendingLinks, norm.generation);
        if (rec.version === 0 && rec.slots.length === 0 && !cleaned) {
          if ((await guesses.compareAndDelete(dKey, snap!.revision)).applied) break;
        } else {
          const next: DeterministicHoldRecord = { ...rec };
          if (cleaned) next.pendingLinks = cleaned;
          else delete next.pendingLinks;
          if ((await guesses.compareAndSet(dKey, snap!.revision, next)).applied) break;
        }
      }
      throw error;
    }
  }

  for (let tries = 0; tries < 4; tries++) {
    const snap = tries === 0 && norm.linkedHoldRef === null ? initialSnap : await guesses.getVersioned(dKey);
    const rec = snap && isDeterministicHoldRecord(snap.value) ? snap.value : null;
    try {
      const evaluated = evaluateDeterministicPin(rec, norm);
      if (evaluated.kind === "idempotent") {
        return {
          ok: true as const,
          outcome: "pinned" as const,
          orderId: norm.orderId,
          generation: norm.generation,
          holdKind: norm.holdKind,
          holdRef: evaluated.slot.holdRef,
          alreadyPinned: true,
          ...(evaluated.consumed ? { consumed: true } : {}),
          couponDeadlineAt: evaluated.slot.couponDeadlineAt,
          receipt: evaluated.slot.pinReceipt!,
        };
      }
    } catch (rejection) {
      if (didPinLinked && norm.linkedHoldRef !== null) {
        await releaseCartHoldCore(ctx, {
          orderId: norm.orderId,
          attemptId: norm.attemptId,
          operationKey: norm.operationKey,
          holdRef: norm.linkedHoldRef,
        }, true, gate).catch(() => {});
      }
      throw rejection;
    }

    const committedAt = new Date().toISOString();
    const ownershipVersion = (rec?.version ?? 0) + 1;
    const pinReceipt: CheckoutHoldPinReceipt = buildPinReceipt(norm, committedAt, ownershipVersion);
    const nextSlot: DeterministicHoldSlot = {
      generation: norm.generation,
      holdRef: norm.holdRef,
      attemptId: norm.attemptId,
      linkedHoldRef: norm.linkedHoldRef,
      couponDeadlineAt,
      pinOperationKey: norm.operationKey,
      releaseOperationKey: null,
      consumeOperationKey: null,
      status: "pinned",
      pinReceipt,
      terminalReceipt: null,
    };
    const cleanedPending = withoutPendingLink(rec?.pendingLinks, norm.generation);
    const nextRecord: DeterministicHoldRecord = {
      kind: "dhold",
      orderId: norm.orderId,
      holdKind: norm.holdKind,
      currentGeneration: norm.generation,
      holdRef: norm.holdRef,
      attemptId: norm.attemptId,
      operationKey: norm.operationKey,
      linkedHoldRef: norm.linkedHoldRef,
      status: "pinned",
      releaseObligated: true,
      version: ownershipVersion,
      updatedAt: committedAt,
      slots: upsertDeterministicSlot(rec?.slots ?? [], nextSlot),
      ...(cleanedPending ? { pendingLinks: cleanedPending } : {}),
      until: PINNED_UNTIL,
    };
    const cas = await guesses.compareAndSet(dKey, snap?.revision ?? null, nextRecord);
    if (cas.applied) {
      return {
        ok: true as const,
        outcome: "pinned" as const,
        orderId: norm.orderId,
        generation: norm.generation,
        holdKind: norm.holdKind,
        holdRef: norm.holdRef,
        alreadyPinned: false,
        couponDeadlineAt,
        receipt: pinReceipt,
      };
    }
  }
  if (didPinLinked && norm.linkedHoldRef !== null) {
    await releaseCartHoldCore(ctx, {
      orderId: norm.orderId,
      attemptId: norm.attemptId,
      operationKey: norm.operationKey,
      holdRef: norm.linkedHoldRef,
    }, true, gate).catch(() => {});
  }
  contention();
}

async function releaseDeterministicHold(ctx: PluginContext, gate: Gate, norm: NormalizedDeterministicHoldInput) {
  const dKey = await deterministicHoldKey(norm.orderId, norm.holdKind);
  const { guesses } = db(ctx);

  for (let tries = 0; tries < 4; tries++) {
    let snap = await guesses.getVersioned(dKey);
    const existing = snap && isDeterministicHoldRecord(snap.value) ? snap.value : null;

    const hasPendingForGen = Boolean(existing?.pendingLinks?.some(p => p.generation === norm.generation));
    if (existing !== null && !hasPendingForGen && existing.currentGeneration >= 0 && norm.generation < existing.currentGeneration) {
      rejectDeterministic("STALE_GENERATION", "Cannot release a stale checkout hold generation.");
    }

    const existingSlot = findDeterministicSlot(existing, norm.generation);
    if (existingSlot !== null) {
      if (existingSlot.holdRef !== norm.holdRef) {
        rejectDeterministic("HOLD_CONFLICT", "Release holdRef does not match the recorded hold.");
      }
      if (norm.attemptId !== null && existingSlot.attemptId !== null && existingSlot.attemptId !== norm.attemptId) {
        rejectDeterministic("HOLD_CONFLICT", "Release attemptId does not match the recorded hold.");
      }
      if (existingSlot.status === "consumed") {
        rejectDeterministic("ALREADY_CONSUMED", "Cannot release a hold that has already been consumed by payment.");
      }
      if (existingSlot.status === "released" || existingSlot.status === "not_held") {
        const terminal = existingSlot.terminalReceipt;
        if (!terminal || (terminal.outcome !== "released" && terminal.outcome !== "not-held")) {
          throw new Error("Released checkout hold slot is missing its durable receipt.");
        }
        return {
          ok: true as const,
          outcome: terminal.outcome,
          orderId: norm.orderId,
          generation: norm.generation,
          holdKind: norm.holdKind,
          holdRef: existingSlot.holdRef,
          alreadyReleased: true,
          notHeld: terminal.outcome === "not-held",
          released: 0,
          receipt: terminal as CheckoutHoldReleaseReceipt | CheckoutHoldNotHeldReceipt,
        };
      }

      // Slot is `pinned`: release any linked CartEnvelope/legacy hold rows first, checking for concurrent settlement.
      let releasedCount = 0;
      let releasedRowIds: string[] = [];
      if (existingSlot.linkedHoldRef !== null) {
        const linkedRel = await releaseCartHoldCore(ctx, {
          orderId: norm.orderId,
          attemptId: norm.attemptId,
          operationKey: norm.operationKey,
          holdRef: existingSlot.linkedHoldRef,
        }, true, gate);
        if (linkedRel.settled) {
          await markDeterministicHoldConsumed(ctx, {
            orderId: norm.orderId,
            generation: norm.generation,
            holdRef: existingSlot.holdRef,
            linkedHoldRef: existingSlot.linkedHoldRef,
            operationKey: norm.orderId,
            committedAt: new Date().toISOString(),
          });
          rejectDeterministic("ALREADY_CONSUMED", "Cannot release a hold that has already been consumed by payment.");
        }
        releasedCount = linkedRel.released;
        releasedRowIds = linkedRel.releasedRowIds;
      }

      const releasedAt = new Date().toISOString();
      const nextVersion = (existing?.version ?? 0) + 1;
      const releaseReceipt = buildReleaseReceipt(norm, existingSlot.linkedHoldRef, releasedRowIds, releasedAt, nextVersion);
      const nextSlot: DeterministicHoldSlot = {
        ...existingSlot,
        releaseOperationKey: norm.operationKey,
        status: "released",
        terminalReceipt: releaseReceipt,
      };
      const cleanedPending = withoutPendingLink(existing?.pendingLinks, norm.generation);
      const nextRecord: DeterministicHoldRecord = {
        kind: "dhold",
        orderId: norm.orderId,
        holdKind: norm.holdKind,
        currentGeneration: norm.generation,
        holdRef: existingSlot.holdRef,
        attemptId: existingSlot.attemptId ?? norm.attemptId,
        operationKey: norm.operationKey,
        linkedHoldRef: existingSlot.linkedHoldRef,
        status: "released",
        releaseObligated: false,
        version: nextVersion,
        updatedAt: releasedAt,
        slots: upsertDeterministicSlot(existing?.slots ?? [], nextSlot),
        ...(cleanedPending ? { pendingLinks: cleanedPending } : {}),
        until: PINNED_UNTIL,
      };
      const cas = await guesses.compareAndSet(dKey, snap?.revision ?? null, nextRecord);
      if (cas.applied) {
        return {
          ok: true as const,
          outcome: "released" as const,
          orderId: norm.orderId,
          generation: norm.generation,
          holdKind: norm.holdKind,
          holdRef: existingSlot.holdRef,
          alreadyReleased: false,
          notHeld: false,
          released: releasedCount,
          receipt: releaseReceipt,
        };
      }
      continue;
    }

    // No slot exists yet for `(orderId, generation, kind)`.
    if (existing !== null && existing.currentGeneration >= 0 && existing.status === "consumed") {
      rejectDeterministic("ALREADY_CONSUMED", "Cannot release a hold for an order that was already consumed.");
    }

    const pendingLink = existing?.pendingLinks?.find(p => p.generation === norm.generation);
    let pendingWasPinned = Boolean(pendingLink?.wasPinned);
    let releasedCount = 0;
    let releasedRowIds: string[] = [];
    if (pendingLink && existing) {
      class PendingLinkContentionError extends Error {}
      const markPendingPinned = async () => {
        if (pendingLink.wasPinned) return;
        if (!snap) throw new PendingLinkContentionError();
        const latestRec = isDeterministicHoldRecord(snap.value) ? snap.value : null;
        if (!latestRec?.pendingLinks) throw new PendingLinkContentionError();
        const updatedLinks = latestRec.pendingLinks.map(link =>
          link.generation === norm.generation ? { ...link, wasPinned: true } : link,
        );
        const marked = await guesses.compareAndSet(dKey, snap.revision, { ...latestRec, pendingLinks: updatedLinks });
        if (!marked.applied) throw new PendingLinkContentionError();
        snap = { value: { ...latestRec, pendingLinks: updatedLinks }, revision: marked.revision };
        pendingWasPinned = true;
      };
      let linkedRel: Awaited<ReturnType<typeof releaseCartHoldCore>>;
      try {
        linkedRel = await releaseCartHoldCore(ctx, {
          orderId: norm.orderId,
          attemptId: norm.attemptId,
          operationKey: norm.operationKey,
          holdRef: pendingLink.linkedHoldRef,
        }, true, gate, markPendingPinned);
      } catch (error) {
        if (error instanceof PendingLinkContentionError) continue;
        throw error;
      }
      if (linkedRel.settled) {
        await markDeterministicHoldConsumed(ctx, {
          orderId: norm.orderId,
          generation: norm.generation,
          holdRef: norm.holdRef,
          linkedHoldRef: pendingLink.linkedHoldRef,
          operationKey: norm.orderId,
          committedAt: new Date().toISOString(),
        });
        rejectDeterministic("ALREADY_CONSUMED", "Cannot release a hold that has already been consumed by payment.");
      }
      if (linkedRel.released > 0) {
        pendingWasPinned = true;
        releasedCount = linkedRel.released;
        releasedRowIds = linkedRel.releasedRowIds;
      }
    }

    const latestRec = snap && isDeterministicHoldRecord(snap.value) ? snap.value : existing;
    const recordedAt = new Date().toISOString();
    const hasEarlierPending = Boolean(latestRec?.pendingLinks?.some(p => p.generation < norm.generation));
    const keepPinnedOwner =
      latestRec !== null &&
      ((latestRec.currentGeneration >= 0 && (latestRec.status === "pinned" || latestRec.releaseObligated)) ||
        hasEarlierPending);
    const nextVersion = keepPinnedOwner ? latestRec.version : (latestRec?.version ?? 0) + 1;
    const cleanedPending = withoutPendingLink(latestRec?.pendingLinks, norm.generation);

    if (pendingWasPinned && pendingLink) {
      const releaseReceipt = buildReleaseReceipt(norm, pendingLink.linkedHoldRef, releasedRowIds, recordedAt, nextVersion);
      const nextSlot: DeterministicHoldSlot = {
        generation: norm.generation,
        holdRef: norm.holdRef,
        attemptId: norm.attemptId,
        linkedHoldRef: pendingLink.linkedHoldRef,
        couponDeadlineAt: null,
        pinOperationKey: pendingLink.operationKey,
        releaseOperationKey: norm.operationKey,
        consumeOperationKey: null,
        status: "released",
        pinReceipt: null,
        terminalReceipt: releaseReceipt,
      };
      const nextRecord: DeterministicHoldRecord = keepPinnedOwner
        ? {
            ...latestRec,
            slots: upsertDeterministicSlot(latestRec.slots, nextSlot),
            ...(cleanedPending ? { pendingLinks: cleanedPending } : {}),
          }
        : {
            kind: "dhold",
            orderId: norm.orderId,
            holdKind: norm.holdKind,
            currentGeneration: norm.generation,
            holdRef: norm.holdRef,
            attemptId: norm.attemptId,
            operationKey: norm.operationKey,
            linkedHoldRef: pendingLink.linkedHoldRef,
            status: "released",
            releaseObligated: false,
            version: nextVersion,
            updatedAt: recordedAt,
            slots: upsertDeterministicSlot(latestRec?.slots ?? [], nextSlot),
            ...(cleanedPending ? { pendingLinks: cleanedPending } : {}),
            until: PINNED_UNTIL,
          };
      if ("pendingLinks" in nextRecord && !cleanedPending) delete nextRecord.pendingLinks;
      const cas = await guesses.compareAndSet(dKey, snap?.revision ?? null, nextRecord);
      if (cas.applied) {
        return {
          ok: true as const,
          outcome: "released" as const,
          orderId: norm.orderId,
          generation: norm.generation,
          holdKind: norm.holdKind,
          holdRef: norm.holdRef,
          alreadyReleased: false,
          notHeld: false,
          released: releasedCount,
          receipt: releaseReceipt,
        };
      }
      continue;
    }

    // Durable `not-held` tombstone fencing late `holds/pin` for this exact `(orderId, generation, kind)`.
    const notHeldReceipt: CheckoutHoldNotHeldReceipt = buildNotHeldReceipt(norm, recordedAt, nextVersion);
    const nextSlot: DeterministicHoldSlot = {
      generation: norm.generation,
      holdRef: norm.holdRef,
      attemptId: norm.attemptId,
      linkedHoldRef: null,
      couponDeadlineAt: null,
      pinOperationKey: null,
      releaseOperationKey: norm.operationKey,
      consumeOperationKey: null,
      status: "not_held",
      pinReceipt: null,
      terminalReceipt: notHeldReceipt,
    };
    const nextRecord: DeterministicHoldRecord = keepPinnedOwner
      ? {
          ...latestRec,
          slots: upsertDeterministicSlot(latestRec.slots, nextSlot),
          ...(cleanedPending ? { pendingLinks: cleanedPending } : {}),
        }
      : {
          kind: "dhold",
          orderId: norm.orderId,
          holdKind: norm.holdKind,
          currentGeneration: norm.generation,
          holdRef: norm.holdRef,
          attemptId: norm.attemptId,
          operationKey: norm.operationKey,
          linkedHoldRef: null,
          status: "not_held",
          releaseObligated: false,
          version: nextVersion,
          updatedAt: recordedAt,
          slots: upsertDeterministicSlot(latestRec?.slots ?? [], nextSlot),
          ...(cleanedPending ? { pendingLinks: cleanedPending } : {}),
          until: PINNED_UNTIL,
        };
    if ("pendingLinks" in nextRecord && !cleanedPending) delete nextRecord.pendingLinks;
    const cas = await guesses.compareAndSet(dKey, snap?.revision ?? null, nextRecord);
    if (cas.applied) {
      return {
        ok: true as const,
        outcome: "not-held" as const,
        orderId: norm.orderId,
        generation: norm.generation,
        holdKind: norm.holdKind,
        holdRef: norm.holdRef,
        alreadyReleased: false,
        notHeld: true,
        released: 0,
        receipt: notHeldReceipt,
      };
    }
  }
  contention();
}

/**
 * `POST holds/pin`: supports both Part 2 deterministic `(orderId, generation, kind)` hold refs (`dkh1:coupon:...`)
 * with monotonic generation fencing and Part 1 CartEnvelope (`h1.`) / legacy (`h_`) hold refs.
 */
export async function pinHold(route: SandboxedRouteContext, ctx: PluginContext): Promise<unknown> {
  const input = storeOnly(route);
  if (isDeterministicHoldInput(input)) {
    const norm = normalizePinDeterministicHoldInput(input);
    const gate: Gate = { used: 0, limit: BRIDGE_CAP };
    const inner = metered(ctx, gate);
    try {
      return await pinDeterministicHold(inner, gate, norm);
    } catch (error) {
      if (error instanceof OverBudget) {
        throw new PluginRouteError("HOLD_PIN_IN_PROGRESS", "Pinning exceeded bridge call budget.", 409, { retryable: true });
      }
      throw error;
    }
  }
  const parsedControl = parseHoldControl({ ...route, input });
  return pinCartHoldCore(ctx, parsedControl);
}

/**
 * `POST holds/release`: supports both Part 2 deterministic `(orderId, generation, kind)` hold refs (`dkh1:coupon:...`)
 * with durable `not-held` tombstones / `STALE_GENERATION` / `ALREADY_CONSUMED` fencing and Part 1 CartEnvelope / legacy hold refs.
 */
export async function releaseHold(route: SandboxedRouteContext, ctx: PluginContext): Promise<unknown> {
  const input = storeOnly(route);
  if (isDeterministicHoldInput(input)) {
    const norm = normalizeReleaseDeterministicHoldInput(input);
    const gate: Gate = { used: 0, limit: BRIDGE_CAP };
    const inner = metered(ctx, gate);
    try {
      return await releaseDeterministicHold(inner, gate, norm);
    } catch (error) {
      if (error instanceof OverBudget) {
        throw new PluginRouteError("HOLD_RELEASE_FAILED", "Hold release exceeded bridge call budget.", 409, { retryable: true });
      }
      throw error;
    }
  }
  const parsedControl = parseHoldControl({ ...route, input });
  const { releasedRowIds: _omit, ...legacyResponse } = await releaseCartHoldCore(ctx, parsedControl);
  return legacyResponse;
}

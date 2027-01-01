// A coupon's terms: what the owner types on the Coupons page or an agent sends to a tool, checked into the
// record the store keeps (coupons-v1-settings-20261124, coupons-combining-20261124). Plain data: no storage.
import { cents, dayEdge, dayIn, dollarsText, usd, when } from "./dates.js";

export const CODE_MAX = 64;
export const IDS_MAX = 100;
export const ID_MAX = 200;
const IDS_TEXT_MAX = IDS_MAX * ID_MAX + (IDS_MAX - 1) * 2;
export const USES_MAX = 999_999_999;

export type Amount =
  | { type: "percent"; basisPoints: number }
  | { type: "order" | "each"; cents: string }
  | { type: "none" };

/** Shopify's three classes: what a coupon takes money off decides which others it may be used with. */
export type Kind = "product" | "order" | "shipping";

export interface Coupon {
  /** As the owner typed it; shoppers may type it in any case. */
  code: string;
  /** The code in capitals, which is how it is looked up. */
  key: string;
  on: boolean;
  /** Starts at 1 and goes up on every change; the id never changes. */
  version: number;
  amount: Amount;
  freeShipping: boolean;
  appliesTo: "all" | "products" | "categories";
  /** The chosen catalog product ids or category slugs; empty for every product. */
  ids: string[];
  excludeSale: boolean;
  minimum: { type: "none" } | { type: "amount"; cents: string } | { type: "items"; count: number };
  starts: string;
  ends?: string;
  /** Total uses across all shoppers; absent for no limit. */
  limit?: number;
  oncePerShopper: boolean;
  combines: Record<Kind, boolean>;
  createdAt: string;
  updatedAt: string;
  /** Last successful agent write, committed with the rule. Never part of the editable terms. */
  lastUpsert?: { key: string; digest: string; version: number };
}

export const keyOf = (code: string) => code.trim().toUpperCase();

/**
 * The class a coupon counts as when codes are combined: free shipping with nothing else is a shipping discount;
 * money off chosen products or off each item is a product discount; money off the whole order is an order discount.
 */
export function kindOf(coupon: Pick<Coupon, "amount" | "appliesTo">): Kind {
  if (coupon.amount.type === "none") return "shipping";
  return coupon.appliesTo !== "all" || coupon.amount.type === "each" ? "product" : "order";
}

/** The form's text, field by field, so a refused form comes back as the owner left it. Agents send the same names. */
export interface Draft {
  code: string;
  discount: "percent" | "order" | "each" | "none";
  percent: string;
  dollars: string;
  freeShipping: boolean;
  appliesTo: "all" | "products" | "categories";
  ids: string;
  excludeSale: boolean;
  minimum: "none" | "amount" | "items";
  minimumDollars: string;
  minimumItems: string;
  startsOn: string;
  endsOn: string;
  limit: string;
  oncePerShopper: boolean;
  combinesWithProduct: boolean;
  combinesWithOrder: boolean;
  combinesWithShipping: boolean;
  on: boolean;
}

export const blankDraft = (): Draft => ({
  code: "", discount: "percent", percent: "", dollars: "", freeShipping: false, appliesTo: "all", ids: "",
  excludeSale: false, minimum: "none", minimumDollars: "", minimumItems: "", startsOn: "", endsOn: "", limit: "",
  oncePerShopper: false, combinesWithProduct: false, combinesWithOrder: false, combinesWithShipping: false, on: true,
});

export function draftOf(coupon: Coupon, zone: string): Draft {
  const amount = coupon.amount, minimum = coupon.minimum;
  return {
    code: coupon.code,
    discount: amount.type,
    percent: amount.type === "percent" ? String(amount.basisPoints / 100) : "",
    dollars: amount.type === "order" || amount.type === "each" ? dollarsText(amount.cents) : "",
    freeShipping: coupon.freeShipping,
    appliesTo: coupon.appliesTo,
    ids: coupon.ids.join(", "),
    excludeSale: coupon.excludeSale,
    minimum: minimum.type,
    minimumDollars: minimum.type === "amount" ? dollarsText(minimum.cents) : "",
    minimumItems: minimum.type === "items" ? String(minimum.count) : "",
    startsOn: dayIn(coupon.starts, zone),
    endsOn: coupon.ends ? dayIn(coupon.ends, zone) : "",
    limit: coupon.limit === undefined ? "" : String(coupon.limit),
    oncePerShopper: coupon.oncePerShopper,
    combinesWithProduct: coupon.combines.product,
    combinesWithOrder: coupon.combines.order,
    combinesWithShipping: coupon.combines.shipping,
    on: coupon.on,
  };
}

const plainText = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? String(value)
  : typeof value === "string" ? value.trim() : "";
const text = (value: unknown) => plainText(value).slice(0, 4000);

function draftIds(value: unknown): string {
  const ids = Array.isArray(value) ? value.map(text).join(", ") : plainText(value);
  // Keep one character beyond the limit so an oversized paste is refused, not saved as a prefix.
  return ids.slice(0, IDS_TEXT_MAX + 1);
}

export const RULE_CHOICES = {
  discount: ["percent", "order", "each", "none"],
  appliesTo: ["all", "products", "categories"],
  minimum: ["none", "amount", "items"],
} as const;

const pick = <T extends string>(value: unknown, choices: readonly T[], fallback: T): T =>
  choices.includes(value as T) ? value as T : fallback;

/** A submitted form or a tool's input, read field by field; a missing field takes the blank form's value. */
export function draftFrom(values: Record<string, unknown>, base: Draft = blankDraft()): Draft {
  const has = (key: string) => Object.hasOwn(values, key);
  const flag = (key: keyof Draft) => has(key) ? values[key] === true : base[key] as boolean;
  const field = (key: keyof Draft) => has(key) ? text(values[key]) : base[key] as string;
  return {
    code: field("code"),
    discount: has("discount") ? pick(values.discount, RULE_CHOICES.discount, "percent") : base.discount,
    percent: field("percent"),
    dollars: field("dollars"),
    freeShipping: flag("freeShipping"),
    appliesTo: has("appliesTo") ? pick(values.appliesTo, RULE_CHOICES.appliesTo, "all") : base.appliesTo,
    ids: has("ids") ? draftIds(values.ids) : base.ids,
    excludeSale: flag("excludeSale"),
    minimum: has("minimum") ? pick(values.minimum, RULE_CHOICES.minimum, "none") : base.minimum,
    minimumDollars: field("minimumDollars"),
    minimumItems: field("minimumItems"),
    startsOn: field("startsOn"),
    endsOn: field("endsOn"),
    limit: field("limit"),
    oncePerShopper: flag("oncePerShopper"),
    combinesWithProduct: flag("combinesWithProduct"),
    combinesWithOrder: flag("combinesWithOrder"),
    combinesWithShipping: flag("combinesWithShipping"),
    on: flag("on"),
  };
}

const PERCENT = /^(\d{1,3})(?:\.(\d{1,2}))?\s*%?$/;
const CODE = /^[A-Za-z0-9_-]+$/;
export const isCheckoutCode = (code: string): boolean => CODE.test(code);
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

export type Terms = Omit<Coupon, "version" | "createdAt" | "updatedAt" | "lastUpsert">;

/**
 * A draft as the coupon's terms in the store's time zone, or what to fix in plain words. A blank first day starts
 * now (or keeps an edited coupon's start); a blank last day never ends. A day the owner left alone keeps its exact time.
 */
export function termsFrom(draft: Draft, zone: string, current?: Coupon, now = Date.now()): { terms: Terms } | { problems: string[] } {
  const problems: string[] = [];
  const code = draft.code.trim();
  if (!code) problems.push("Enter a code.");
  else if (code.length > CODE_MAX) problems.push(`Keep the code to ${CODE_MAX} characters or fewer.`);
  else if (!CODE.test(code)) problems.push("A code is English letters, numbers, dashes and underscores, with no spaces. Use only ASCII letters (A-Z), numbers (0-9), dashes (-) and underscores (_).");

  let amount: Amount | null = null;
  if (draft.discount === "percent") {
    const match = PERCENT.exec(draft.percent);
    const basisPoints = match ? Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0")) : 0;
    if (basisPoints > 0 && basisPoints <= 10_000) amount = { type: "percent", basisPoints };
    else problems.push("Enter a percent off from 0.01 to 100, such as 15 or 12.5.");
  } else if (draft.discount === "none") {
    if (!draft.freeShipping) problems.push("Pick a discount, free shipping, or both.");
    else amount = { type: "none" };
  } else {
    const value = cents(draft.dollars);
    if (value && value > 0n) amount = { type: draft.discount, cents: String(value) };
    else problems.push("Enter the dollars off in US dollars, such as 5 or 12.50.");
  }

  // A shipping-only coupon reaches the whole cart. The form can still send the
  // old scope after switching from a product or category discount.
  const appliesTo = draft.discount === "none" ? "all" : draft.appliesTo;
  let ids: string[] = [];
  if (appliesTo !== "all") {
    const what = appliesTo === "products" ? "product" : "category";
    if (draft.ids.length > IDS_TEXT_MAX) {
      problems.push(`Use at most ${IDS_MAX} IDs of up to ${ID_MAX} characters each, separated by commas.`);
    } else {
      ids = [...new Set(draft.ids.split(",").map(id => id.trim()).filter(Boolean))];
      if (!ids.length) problems.push(`List at least one ${what}, or pick every product.`);
      if (ids.length > IDS_MAX) problems.push(`List at most ${IDS_MAX} ${what === "product" ? "products" : "categories"}.`);
      if (ids.some(id => id.length > ID_MAX || CONTROL.test(id))) problems.push(`A ${what} id is too long; copy it from its page.`);
    }
  }

  let minimum: Coupon["minimum"] | null = { type: "none" };
  if (draft.minimum === "amount") {
    const value = cents(draft.minimumDollars);
    minimum = value && value > 0n ? { type: "amount", cents: String(value) } : null;
    if (!minimum) problems.push("Enter the minimum order amount in US dollars, such as 12.50 or 50.");
  } else if (draft.minimum === "items") {
    const count = /^\d{1,4}$/.test(draft.minimumItems) ? Number(draft.minimumItems) : 0;
    minimum = count >= 1 ? { type: "items", count } : null;
    if (!minimum) problems.push("Enter the minimum number of items, 1 or more.");
  }

  const kept = (day: string, instant: string | undefined) => current && instant && day === dayIn(instant, zone) ? instant : null;
  let starts: string | null = new Date(now).toISOString();
  if (draft.startsOn) {
    starts = kept(draft.startsOn, current?.starts) ?? dayEdge(draft.startsOn, "start", zone);
    if (!starts) problems.push("Pick a real first day, or leave it blank to start now.");
  } else if (current) starts = current.starts;
  let ends: string | null | undefined;
  if (draft.endsOn) {
    ends = kept(draft.endsOn, current?.ends) ?? dayEdge(draft.endsOn, "end", zone);
    if (!ends) problems.push("Pick a real last day, or leave it blank for no end.");
    else if (starts && Date.parse(ends) <= Date.parse(starts)) problems.push("The last day must come after the first day.");
    else if (ends !== current?.ends && Date.parse(ends) <= now) problems.push("The last day has already passed; pick a later one.");
  }

  let limit: number | undefined;
  if (draft.limit) {
    limit = /^\d{1,9}$/.test(draft.limit) ? Number(draft.limit) : 0;
    if (!(limit >= 1 && limit <= USES_MAX)) problems.push("Enter the total uses as a whole number, 1 or more, or leave it blank for no limit.");
  }

  if (problems.length || !amount || !minimum || !starts || ends === null) return { problems };
  return { terms: {
    code, key: keyOf(code), on: draft.on, amount, freeShipping: draft.freeShipping || amount.type === "none",
    appliesTo, ids, excludeSale: amount.type !== "none" && draft.excludeSale,
    minimum, starts, ...(ends ? { ends } : {}), ...(limit ? { limit } : {}),
    oncePerShopper: draft.oncePerShopper,
    combines: { product: draft.combinesWithProduct, order: draft.combinesWithOrder, shipping: draft.combinesWithShipping },
  } };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isCentsText = (value: unknown): value is string =>
  typeof value === "string" && /^\d{1,10}$/.test(value) && Number(value) >= 1 && Number(value) <= 1_000_000_000;
const isInstant = (value: unknown): value is string => typeof value === "string" && !Number.isNaN(Date.parse(value));

/**
 * A saved coupon read back: anything that is not exactly what termsFrom writes is not a coupon, so a damaged or
 * older row answers as a code that does not exist instead of crashing checkout while pricing it. The code's
 * letters are not checked here: a legacy non-ASCII code still loads so checkout can refuse it as unsupported.
 */
export function isCoupon(value: unknown): value is Coupon {
  if (!isRecord(value)) return false;
  const c = value as Record<string, unknown>;
  if (typeof c.code !== "string" || c.code.length < 1 || c.code.length > CODE_MAX || c.key !== keyOf(c.code)) return false;
  if (typeof c.on !== "boolean" || typeof c.freeShipping !== "boolean" || typeof c.excludeSale !== "boolean" ||
    typeof c.oncePerShopper !== "boolean") return false;
  if (!Number.isSafeInteger(c.version) || (c.version as number) < 1) return false;
  if (!isRecord(c.amount)) return false;
  if (c.amount.type === "percent") {
    if (!Number.isSafeInteger(c.amount.basisPoints) || (c.amount.basisPoints as number) < 1 || (c.amount.basisPoints as number) > 10_000) return false;
  } else if (c.amount.type === "order" || c.amount.type === "each") {
    if (!isCentsText(c.amount.cents)) return false;
  } else if (c.amount.type !== "none") return false;
  if (c.appliesTo !== "all" && c.appliesTo !== "products" && c.appliesTo !== "categories") return false;
  if (!Array.isArray(c.ids) || c.ids.length > IDS_MAX ||
    !c.ids.every(id => typeof id === "string" && id.length >= 1 && id.length <= ID_MAX && !CONTROL.test(id))) return false;
  if (!isRecord(c.minimum)) return false;
  if (c.minimum.type === "amount") { if (!isCentsText(c.minimum.cents)) return false; }
  else if (c.minimum.type === "items") {
    if (!Number.isSafeInteger(c.minimum.count) || (c.minimum.count as number) < 1 || (c.minimum.count as number) > 9999) return false;
  } else if (c.minimum.type !== "none") return false;
  if (!isInstant(c.starts) || (c.ends !== undefined && !isInstant(c.ends))) return false;
  if (c.limit !== undefined && (!Number.isSafeInteger(c.limit) || (c.limit as number) < 1 || (c.limit as number) > USES_MAX)) return false;
  if (!isRecord(c.combines) || typeof c.combines.product !== "boolean" || typeof c.combines.order !== "boolean" ||
    typeof c.combines.shipping !== "boolean") return false;
  return typeof c.createdAt === "string" && typeof c.updatedAt === "string";
}

const PLAIN: Record<Kind, string> = { product: "product discounts", order: "order discounts", shipping: "shipping discounts" };

export function discountText(coupon: Pick<Coupon, "amount" | "freeShipping" | "appliesTo">): string {
  const amount = coupon.amount;
  const off = amount.type === "percent" ? `${amount.basisPoints / 100}% off` : amount.type === "order" ? `${usd(amount.cents)} off the order`
    : amount.type === "each" ? `${usd(amount.cents)} off each item` : "";
  const scope = amount.type === "percent" && coupon.appliesTo === "all" ? " the order" : "";
  return [off && off + scope, coupon.freeShipping ? "free shipping" : ""].filter(Boolean).join(" and ").replace(/^./, c => c.toUpperCase());
}

/** Whether shoppers can use the coupon right now, and if not, why. */
export function stateOf(coupon: Pick<Coupon, "on" | "starts" | "ends">, now = Date.now()): "On" | "Off" | "Scheduled" | "Ended" {
  if (!coupon.on) return "Off";
  if (coupon.ends && Date.parse(coupon.ends) <= now) return "Ended";
  return Date.parse(coupon.starts) > now ? "Scheduled" : "On";
}

/** The facts an owner reads on a coupon's page, in reading order. */
export function factsOf(coupon: Coupon, zone: string): Array<[string, string]> {
  const min = coupon.minimum;
  const combines = (Object.keys(PLAIN) as Kind[]).filter(kind => coupon.combines[kind]).map(kind => PLAIN[kind]);
  return [
    ["Code", coupon.code],
    ["Discount", discountText(coupon)],
    ["Applies to", coupon.appliesTo === "all" ? "Every product" : `${coupon.appliesTo === "products" ? "Products" : "Categories"}: ${coupon.ids.join(", ")}`],
    ...(coupon.amount.type === "none" ? [] : [["Sale items", coupon.excludeSale ? "Not discounted" : "Discounted too"]] as [string, string][]),
    ["Minimum", min.type === "amount" ? `${usd(min.cents)} order` : min.type === "items" ? `${min.count} ${min.count === 1 ? "item" : "items"}` : "None"],
    ["Starts", when(coupon.starts, zone)],
    ["Ends", coupon.ends ? when(coupon.ends, zone) : "Never"],
    ["Total uses", coupon.limit === undefined ? "No limit" : coupon.limit.toLocaleString("en-US")],
    ["One use per shopper", coupon.oncePerShopper ? "Yes, by order email" : "No"],
    ["Combines with", combines.length ? combines.join(", ") : "No other codes"],
  ];
}

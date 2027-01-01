import type { PluginContext, SandboxedRouteContext } from "emdash/plugin";
import { PluginRouteError } from "./checkout.js";
import { countsOf, findCode, listCoupons, readCoupon, storeZone } from "./store.js";
import { draftOf, factsOf, ID_MAX, IDS_MAX, RULE_CHOICES, stateOf, type Coupon, type Draft } from "./terms.js";

const EDITOR = 40;
export const ADMINISTRATOR = 50;

export function denied(): never {
  const error = new PluginRouteError("FORBIDDEN", "Not authorized", 403);
  // Unlike checkout codes, the sandbox-visible authorization message is opaque.
  error.message = "Not authorized";
  throw error;
}

function input(route: SandboxedRouteContext): Record<string, unknown> {
  if (route.user?.role !== EDITOR && route.user?.role !== ADMINISTRATOR) denied();
  const value = route.input ?? {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new PluginRouteError("BAD_REQUEST", "Send a JSON object.", 400);
  return value as Record<string, unknown>;
}

async function view(ctx: PluginContext, id: string, coupon: Coupon, timeZone?: string) {
  const [counts, zone] = await Promise.all([countsOf(ctx, id), timeZone ?? storeZone(ctx)]);
  const status = { On: "active", Off: "disabled", Scheduled: "scheduled", Ended: "expired" }[stateOf(coupon)];
  return { id, status, version: coupon.version, on: coupon.on, code: coupon.code, used: counts.used, held: counts.held,
    terms: Object.fromEntries(factsOf(coupon, zone)), fields: { ...draftOf(coupon, zone), ids: [...coupon.ids] }, timeZone: zone };
}

// One page read, one time-zone read and two counts per coupon: 26 of the default 30 bridge calls.
const TOOL_PAGE_SIZE = 12;
export async function listTool(route: SandboxedRouteContext, ctx: PluginContext) {
  const values = input(route);
  const { cursor } = values;
  if (Object.keys(values).some(key => key !== "cursor") || (cursor !== undefined && (typeof cursor !== "string" || cursor.length > 2000))) {
    throw new PluginRouteError("BAD_REQUEST", "Send only an optional cursor.", 400);
  }
  const [page, zone] = await Promise.all([listCoupons(ctx, cursor, TOOL_PAGE_SIZE), storeZone(ctx)]);
  return { timeZone: zone, coupons: await Promise.all(page.items.map(({ id, data }) => view(ctx, id, data, zone))), ...(page.cursor ? { cursor: page.cursor } : {}) };
}

/** `tools/get`: one coupon by its id or its code. */
export async function getTool(route: SandboxedRouteContext, ctx: PluginContext) {
  const values = input(route);
  const { id, code } = values;
  if (Object.keys(values).length !== 1 || (typeof id !== "string" && typeof code !== "string")) {
    throw new PluginRouteError("BAD_REQUEST", "Send one coupon id or code.", 400);
  }
  const found = typeof id === "string" ? await readCoupon(ctx, id).then(coupon => (coupon ? { id, coupon } : null))
    : typeof code === "string" && code.length <= 64 ? await findCode(ctx, code) : null;
  if (!found) throw new PluginRouteError("NOT_FOUND", "No coupon has that id or code.", 404);
  return { coupon: await view(ctx, found.id, found.coupon) };
}

const FIELDS = {
  code: { type: "string", description: "The code shoppers type, 1 to 64 English letters, numbers, dashes or underscores. Use only ASCII letters (A-Z), numbers (0-9), dashes (-) and underscores (_). Not case-sensitive." },
  discount: { type: "string", enum: RULE_CHOICES.discount, description: "percent off; dollars off the order; dollars off each item; or none (free shipping only)." },
  percent: { type: "string", description: "Percent off, such as \"15\" or \"12.5\", when discount is percent." },
  dollars: { type: "string", description: "Dollars off in US dollars, such as \"10\", \"12.50\" or \"1,200.50\", when discount is order or each. Commas only as thousands separators." },
  freeShipping: { type: "boolean" },
  appliesTo: { type: "string", enum: RULE_CHOICES.appliesTo },
  ids: { type: "array", items: { type: "string", maxLength: ID_MAX }, maxItems: IDS_MAX, description: "Catalog product ids or category slugs, when appliesTo is not all." },
  excludeSale: { type: "boolean", description: "Leave items already on sale undiscounted. Off by default." },
  minimum: { type: "string", enum: RULE_CHOICES.minimum },
  minimumDollars: { type: "string", description: "Minimum order in US dollars, such as \"12.50\" or \"50\", when minimum is amount. Commas only as thousands separators." },
  minimumItems: { type: "string" },
  startsOn: { type: "string", description: "First day as YYYY-MM-DD in the store's time zone; blank starts now on creation or keeps the current start on edit." },
  endsOn: { type: "string", description: "Last day as YYYY-MM-DD; blank never ends." },
  limit: { type: "string", description: "Total uses across all shoppers; blank for no limit." },
  oncePerShopper: { type: "boolean", description: "One use per order email." },
  combinesWithProduct: { type: "boolean" },
  combinesWithOrder: { type: "boolean" },
  combinesWithShipping: { type: "boolean" },
  on: { type: "boolean", description: "Whether the coupon is enabled. Defaults to true on creation; unchanged if omitted on edit." },
} satisfies Record<keyof Draft, unknown>;

/** Build-only: the manifest's MCP tools. The Registry build strips this from the runtime. */
export const mcp = {
  tools: {
    coupons_list: { description: "List the store's coupons, newest first, with status, rules, paid uses and live holds.", route: "tools/list",
      input: { type: "object", properties: { cursor: { type: "string", maxLength: 2000 } }, additionalProperties: false } },
    coupons_show: { description: "Read one coupon by id or by code.", route: "tools/get",
      input: { type: "object", properties: { id: { type: "string", maxLength: 64 }, code: { type: "string", maxLength: 64 } }, additionalProperties: false } },
    coupons_upsert: {
      description: "Administrator only. Create (version 0) or edit (id and current version) with independent signed human approval. Retry unchanged with the same idempotency key. Read back with coupons_show.",
      route: "tools/upsert", destructive: true,
      input: {
        type: "object", additionalProperties: false, required: ["version", "rule", "idempotencyKey", "timeZone", "approval"],
        properties: {
          id: { type: "string", maxLength: 64 }, version: { type: "integer", minimum: 0 },
          rule: { type: "object", properties: FIELDS, additionalProperties: false },
          idempotencyKey: { type: "string", pattern: "^[A-Za-z0-9_-]{16,128}$" },
          timeZone: { type: "string", description: "The store time zone reviewed by the signer." },
          approval: {
            type: "object", additionalProperties: false, required: ["issuedAt", "expiresAt", "signature"],
            properties: {
              issuedAt: { type: "integer", description: "Unix seconds." },
              expiresAt: { type: "integer", description: "Unix seconds, at most 300 seconds after issue." },
              signature: { type: "string", description: "Store signer's P-256 signature, lowercase hex." },
            },
          },
        },
      },
    },
  },
};

import type { PluginContext, SandboxedRouteContext } from "emdash/plugin";
import { PROBLEM } from "./admin.js";
import { PluginRouteError } from "./checkout.js";
import { db, findCode, sha256, storeZone, writeCoupon } from "./store.js";
import { blankDraft, draftFrom, draftOf, ID_MAX, IDS_MAX, isCoupon, RULE_CHOICES, termsFrom, type Coupon } from "./terms.js";
import { ADMINISTRATOR, denied } from "./tools.js";

const PUBLIC_KEY = "state:coupons:approval-p256";
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const integer = (v: unknown): v is number => Number.isSafeInteger(v);
const bytes = (hex: string) => Uint8Array.from(hex.match(/../g)!, pair => parseInt(pair, 16));

function checkExpiry(expiresAt: number) {
  if (Date.now() >= expiresAt * 1000) {
    throw new PluginRouteError("APPROVAL_EXPIRED", "Approval expired; review and reapprove.", 403);
  }
}

// Private routes can also be called without MCP schema validation. Don't let an
// invalid enum or a mistyped flag silently select a more generous form default.
// Reuse the form's shape and choices without shipping manifest descriptions.
const defaults = blankDraft();
const choices: Partial<Record<string, readonly string[]>> = RULE_CHOICES;
function validField([name, value]: [string, unknown]): boolean {
  if (!Object.hasOwn(defaults, name)) return false;
  if (name === "ids") return Array.isArray(value) && value.length <= IDS_MAX &&
    value.every(id => typeof id === "string" && id.length <= ID_MAX && !id.includes(","));
  if (typeof defaults[name as keyof typeof defaults] === "boolean") return typeof value === "boolean";
  if (typeof value !== "string" || value.length > 4000) return false;
  return choices[name]?.includes(value) ?? true;
}

async function approve(route: SandboxedRouteContext, ctx: PluginContext) {
  const user = route.user, input = route.input;
  if (user?.role !== ADMINISTRATOR || typeof user.id !== "string" || !user.id || !record(input)) denied();
  const { id, version, rule, timeZone, idempotencyKey, approval } = input;
  if (Object.keys(input).some(k => !["id", "version", "rule", "timeZone", "idempotencyKey", "approval"].includes(k)) ||
      !integer(version) || version < 0 || version >= Number.MAX_SAFE_INTEGER ||
      (version === 0 ? id !== undefined : typeof id !== "string" || !id.length || id.length > 64) ||
      typeof timeZone !== "string" || typeof idempotencyKey !== "string" || !/^[A-Za-z0-9_-]{16,128}$/.test(idempotencyKey) ||
      !record(rule) || !Object.keys(rule).length || !Object.entries(rule).every(validField) ||
      !record(approval) || Object.keys(approval).length !== 3) denied();
  const { issuedAt, expiresAt, signature } = approval;
  if (!integer(issuedAt) || !integer(expiresAt) || issuedAt < 0 || expiresAt <= issuedAt || expiresAt - issuedAt > 300 ||
      typeof signature !== "string" || !/^[a-f0-9]{128}$/.test(signature)) denied();

  // Only the store's separate human review surface holds the private key.
  // Reapproval changes the time window, not the identity of the operation.
  const operation = ["dinkus-coupons/coupons_upsert/v1", ctx.site.url, user.id, id ?? null, version,
    idempotencyKey, timeZone, Object.keys(rule).sort().map(k => [k, rule[k]])];
  const payload = new TextEncoder().encode(JSON.stringify([operation, issuedAt, expiresAt]));
  let verified = false;
  try {
    const raw = await ctx.kv.get<unknown>(PUBLIC_KEY);
    if (typeof raw === "string" && /^04[a-f0-9]{128}$/.test(raw)) {
      const key = await crypto.subtle.importKey("raw", bytes(raw), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
      verified = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, bytes(signature), payload);
    }
  } catch { denied(); }
  if (!verified || issuedAt * 1000 > Date.now()) denied();
  checkExpiry(expiresAt);
  const key = await sha256(idempotencyKey);
  return { id: typeof id === "string" ? id : `c_${key.slice(0, 20)}`, version, rule, timeZone, expiresAt,
    key, digest: await sha256(JSON.stringify(operation)) };
}

const receiptKey = (key: string) => `state:coupons:upsert:${key}`;
const success = (id: string, version: number) => ({ saved: true, coupon: { id, version } });
type ApprovedRequest = Awaited<ReturnType<typeof approve>>;

/**
 * Read the coupon BEFORE KV: if a later edit has replaced our marker it must
 * already have archived it. An unfinished reservation is never proof of a save.
 */
async function inspect(ctx: PluginContext, request: ApprovedRequest) {
  const { id, key, digest } = request;
  const row = await db(ctx).coupons.getVersioned(id);
  const claim = await ctx.kv.get<{ digest: string; version?: number }>(receiptKey(key));
  const marker = row?.value.lastUpsert;
  if ((claim && claim.digest !== digest) || (marker?.key === key && marker.digest !== digest)) {
    throw new PluginRouteError("IDEMPOTENCY_CONFLICT", "Use a new key for a different operation.", 409);
  }
  return { row, reserved: !!claim, committed: marker?.key === key ? marker.version : claim?.version };
}

async function race(ctx: PluginContext, request: ApprovedRequest) {
  const { committed } = await inspect(ctx, request);
  if (committed) return success(request.id, committed);
  throw new PluginRouteError("CONFLICT", PROBLEM.changed, 409);
}

export async function upsertTool(route: SandboxedRouteContext, ctx: PluginContext) {
  const request = await approve(route, ctx);
  const { id, key, digest, version, rule, timeZone, expiresAt } = request;
  const { row, reserved, committed } = await inspect(ctx, request);
  if (committed) return success(id, committed);
  const current = row?.value;
  if ((row && !isCoupon(current)) || (current?.version ?? 0) !== version || timeZone !== await storeZone(ctx)) {
    throw new PluginRouteError("CONFLICT", "Review the current coupon version and store time zone, then reapprove.", 409);
  }
  const checked = termsFrom(draftFrom(rule, current && draftOf(current, timeZone)), timeZone, current);
  if ("problems" in checked) return { saved: false, problems: checked.problems };
  const other = await findCode(ctx, checked.terms.code);
  if (other && other.id !== id) return { saved: false, problems: [PROBLEM.taken] };

  // Claim the key across all coupons. A retry after interruption resumes the
  // same target, even for a create whose code has since been renamed.
  checkExpiry(expiresAt);
  if (!reserved && !(await ctx.kv.compareAndSet(receiptKey(key), null, { digest })).applied) {
    // An identical in-flight request may finish first. Only a matching claim
    // can proceed, and both contenders must use their original row revision.
    const concurrent = await inspect(ctx, request);
    if (concurrent.committed) return success(id, concurrent.committed);
    if (!concurrent.reserved) throw new PluginRouteError("CONFLICT", PROBLEM.changed, 409);
  }
  const prior = current?.lastUpsert;
  if (prior) {
    // Only archive an already committed result. Concurrent contenders archive
    // identical data. UI edits/toggles preserve the marker instead.
    await ctx.kv.set(receiptKey(prior.key), { digest: prior.digest, version: prior.version });
  }
  const now = new Date().toISOString();
  const coupon: Coupon = { ...checked.terms, createdAt: current?.createdAt ?? now, updatedAt: now,
    version: version + 1, lastUpsert: { key, digest, version: version + 1 } };
  checkExpiry(expiresAt);
  const saved = await writeCoupon(ctx, id, row?.revision ?? null, coupon);
  if ("saved" in saved) return success(id, coupon.version);
  if (saved.problem === "taken") return { saved: false, problems: [PROBLEM.taken] };
  return race(ctx, request);
}

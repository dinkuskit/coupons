import plugin from "../dist/plugin.mjs";
import { owner } from "./store.mjs";

// Independent test signer. Only the ephemeral public point reaches store KV.
const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
const hex = bytes => Buffer.from(bytes).toString("hex");
const publicKey = hex(await crypto.subtle.exportKey("raw", keys.publicKey));
export const provision = ctx => ctx.kv.set("state:coupons:approval-p256", publicKey);
let sequence = 0;

export async function signed(ctx, { id, version = 0, ...rule }, {
  actor = "u1", issuedAt = Math.floor(Date.now() / 1000), expiresAt = issuedAt + 120,
  idempotencyKey = `test-operation-${++sequence}`, timeZone,
} = {}) {
  timeZone ??= await ctx.kv.get("settings:timeZone") ?? "America/New_York";
  const operation = ["dinkus-coupons/coupons_upsert/v1", ctx.site.url, actor, id ?? null, version,
    idempotencyKey, timeZone, Object.keys(rule).sort().map(key => [key, rule[key]])];
  const payload = Buffer.from(JSON.stringify([operation, issuedAt, expiresAt]));
  const signature = hex(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.privateKey, payload));
  return { ...(id === undefined ? {} : { id }), version, rule, idempotencyKey, timeZone, approval: { issuedAt, expiresAt, signature } };
}

/** Set up checkout fixtures through the actual signed write and read routes. */
export async function approvedSave(ctx, fields) {
  await provision(ctx);
  const result = await plugin.routes["tools/upsert"].handler(owner(await signed(ctx, fields)), ctx);
  if (!result.saved) return result;
  const { coupon } = await plugin.routes["tools/get"].handler(owner({ id: result.coupon.id }), ctx);
  return { saved: true, coupon };
}

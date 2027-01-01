import type { SandboxedPlugin } from "emdash/plugin";
import { couponsAdmin } from "./admin.js";
import { answerCheckout, capabilitiesHold, pinHold, releaseCheckout, releaseHold } from "./checkout.js";
import { courierInbox } from "./inbox.js";
import { sweep } from "./store.js";
import { getTool, listTool, mcp } from "./tools.js";
import { upsertTool } from "./upsert.js";

export const SWEEP_TASK = "sweep";
export const SWEEP_SCHEDULE = "*/5 * * * *";

function privatePost<T>(handler: T, permission: "plugins:read" | "plugins:manage" = "plugins:manage") {
  return { public: false, permission, methods: ["POST" as const], handler };
}

/**
 * DinkusKit Coupons: discount codes shoppers type at checkout, kept in the store's own database.
 * The store's own checkout code asks `checkout/answer` and hands the answer to Commerce's add-ons door;
 * Commerce's paid news, carried by the store's courier, counts each use. Owners use the Coupons page, and
 * agents use private EmDash MCP routes.
 */
const plugin = {
  hooks: {
    "plugin:activate": async (_event, ctx) => {
      await ctx.cron?.schedule(SWEEP_TASK, { schedule: SWEEP_SCHEDULE });
    },
    // Every 5 minutes: ended holds and finished guess counts are deleted, so history stays bounded.
    cron: async (event, ctx) => {
      if (event.name === SWEEP_TASK) await sweep(ctx);
    },
  },
  routes: {
    admin: privatePost(couponsAdmin),
    // The store's own code only (commerce-addons-door-20261124): private, and each refuses any signed-in caller.
    "checkout/answer": privatePost(answerCheckout),
    "checkout/release": privatePost(releaseCheckout),
    "holds/capabilities": privatePost(capabilitiesHold),
    "holds/pin": privatePost(pinHold),
    "holds/release": privatePost(releaseHold),
    "courier/inbox": privatePost(courierInbox),
    // EmDash checks the route permission before dispatch; each handler also checks the caller.
    "tools/list": privatePost(listTool, "plugins:read"),
    "tools/get": privatePost(getTool, "plugins:read"),
    "tools/upsert": privatePost(upsertTool),
  },
  // Plain JSON Schema, which EmDash's build accepts as well as Zod.
  mcp: mcp as unknown as SandboxedPlugin["mcp"],
} satisfies SandboxedPlugin;

export default plugin;

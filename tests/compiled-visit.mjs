// One compiled-runtime visit in its own process: loads the built plugin bundle fresh, runs one
// route against a persisted backing store read from disk, writes the store back, and exits.
// A parent test spawns this once per visit, so nothing in memory can carry progress between
// visits — resumed work can only come from the persisted rows and keys, as after a restart.
// Usage: node tests/compiled-visit.mjs <state-file> <bundle-path>   (request JSON on stdin)
import { readFile, rename, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { assertPlainPrototypes } from "./store.mjs";

const CAP = 30;

function matches(data, where = {}) {
  return Object.entries(where).every(([key, want]) => {
    const value = data[key];
    if (want !== null && typeof want === "object") {
      if ("in" in want) return want.in.includes(value);
      if (value === undefined) return false;
      return (want.gt === undefined || value > want.gt) && (want.gte === undefined || value >= want.gte) &&
        (want.lt === undefined || value < want.lt) && (want.lte === undefined || value <= want.lte);
    }
    return value === want;
  });
}

const [stateFile, bundlePath] = process.argv.slice(2);
const request = JSON.parse(await new Promise((resolve, reject) => {
  let text = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", chunk => { text += chunk; });
  process.stdin.on("end", () => resolve(text));
  process.stdin.on("error", reject);
}));
const state = JSON.parse(await readFile(stateFile, "utf8"));
const persisted = () => writeFile(`${stateFile}.next`, `${JSON.stringify(state)}\n`).then(() => rename(`${stateFile}.next`, stateFile));

// Hard cap, like an exhausted per-invocation storage budget: the call past the cap fails.
// The plugin must pause on its own before this ever fires.
let calls = 0;
const touched = [];
function counted(fn, touchedOrder) {
  return async (...args) => {
    if (++calls > CAP) throw new Error("storage budget exceeded");
    if (touchedOrder) touched.push(touchedOrder(args));
    return fn(...args);
  };
}

function collection(name) {
  const rows = state.collections[name];
  const raw = {
    async get(id) { return structuredClone(rows[id]?.data ?? null); },
    async getMany(ids) {
      const out = new Map();
      for (const id of ids) if (id in rows) out.set(id, structuredClone(rows[id].data));
      return out;
    },
    async put(id, data) {
      assertPlainPrototypes(data);
      rows[id] = { data: structuredClone(data), revision: String(++state.clock) };
    },
    async putMany(items) {
      for (const item of items) assertPlainPrototypes(item.data);
      for (const item of items) rows[item.id] = { data: structuredClone(item.data), revision: String(++state.clock) };
    },
    async delete(id) { const hit = id in rows; delete rows[id]; return hit; },
    async deleteMany(ids) { let gone = 0; for (const id of ids) if (id in rows) { delete rows[id]; gone++; } return gone; },
    async count(where) {
      assertPlainPrototypes(where);
      return Object.values(rows).filter(row => matches(row.data, where)).length;
    },
    async query(options = {}) {
      assertPlainPrototypes(options);
      const { where, orderBy, limit = 50, cursor } = options;
      let all = Object.entries(rows).filter(([, row]) => matches(row.data, where));
      const [[field, direction] = []] = Object.entries(orderBy ?? {});
      if (field) all.sort(([, a], [, b]) => String(a.data[field]).localeCompare(String(b.data[field])) * (direction === "desc" ? -1 : 1));
      const start = cursor ? Number(cursor) : 0;
      const items = all.slice(start, start + limit).map(([id, row]) => ({ id, data: structuredClone(row.data) }));
      const hasMore = start + limit < all.length;
      return { items, hasMore, ...(hasMore ? { cursor: String(start + limit) } : {}) };
    },
    async getVersioned(id) { const row = rows[id]; return row ? { value: structuredClone(row.data), revision: row.revision } : null; },
    async compareAndSet(id, expected, data) {
      assertPlainPrototypes(data);
      if ((rows[id]?.revision ?? null) !== expected) return { applied: false };
      rows[id] = { data: structuredClone(data), revision: String(++state.clock) };
      return { applied: true, revision: String(state.clock) };
    },
    async compareAndDelete(id, expected) {
      if (rows[id]?.revision !== expected) return { applied: false };
      delete rows[id];
      return { applied: true };
    },
  };
  const api = {};
  for (const [key, fn] of Object.entries(raw)) {
    api[key] = counted(fn, name === "uses" && key === "compareAndSet" ? args => args[2]?.order : undefined);
  }
  return api;
}

const kvRaw = {
  async get(key) { return structuredClone(state.kv[key]?.value ?? null); },
  async set(key, value) {
    assertPlainPrototypes(value);
    state.kv[key] = { value: structuredClone(value), revision: String(++state.clock) };
  },
  async delete(key) { const hit = key in state.kv; delete state.kv[key]; return hit; },
  async getVersioned(key) { const row = state.kv[key]; return row ? { value: structuredClone(row.value), revision: row.revision } : null; },
  async compareAndSet(key, expected, value) {
    assertPlainPrototypes(value);
    if ((state.kv[key]?.revision ?? null) !== expected) return { applied: false };
    state.kv[key] = { value: structuredClone(value), revision: String(++state.clock) };
    return { applied: true };
  },
  async compareAndDelete(key, expected) {
    if (state.kv[key]?.revision !== expected) return { applied: false };
    delete state.kv[key];
    return { applied: true };
  },
};
const kv = {};
for (const [key, fn] of Object.entries(kvRaw)) kv[key] = counted(fn);

const backing = { coupons: collection("coupons"), holds: collection("holds"), uses: collection("uses"), guesses: collection("guesses") };
// Workerd-shaped storage: collections appear when read and are not enumerable own keys.
const storage = new Proxy(Object.create(null), {
  get: (_target, prop) => backing[prop],
  has: (_target, prop) => prop in backing,
  ownKeys: () => [],
  getOwnPropertyDescriptor: () => undefined,
});
const tasks = new Map();
const ctx = {
  site: { name: "Camp Store", url: "https://store.example.test", locale: "en" },
  url: path => `https://store.example.test${path}`,
  log: { warn() {}, info() {}, error() {}, debug() {} },
  tasks,
  cron: {
    async schedule(name, opts) { tasks.set(name, opts.schedule); },
    async cancel(name) { tasks.delete(name); },
    async list() { return [...tasks].map(([name, schedule]) => ({ name, schedule, nextRunAt: "", lastRunAt: null })); },
  },
  storage,
  kv,
};
const owner = input => ({
  input, ui: { surface: "admin-page", locale: "en", direction: "ltr" },
  user: { id: "u1", email: "owner@example.test", name: "Owner", role: 50, createdAt: "" },
  request: { url: "", method: "POST", headers: {} },
});
const storeCode = input => ({ input, request: { url: "", method: "POST", headers: {} } });

const plugin = (await import(pathToFileURL(bundlePath).href)).default;
const route = (name) => plugin.routes[name].handler;
let result;
let failure = null;
try {
  if (request.op === "deliver" || request.op === "wants") {
    result = await route("courier/inbox")(storeCode({ courier: 1, ...request.input }), ctx);
  } else if (request.op === "getCoupon") {
    result = await route("tools/get")(owner({ id: request.id }), ctx);
  } else if (request.op === "checkout") {
    result = await route("checkout/answer")(storeCode(request.input), ctx);
  } else if (request.op === "pin") {
    result = await route("holds/pin")(storeCode(request.input), ctx);
  } else if (request.op === "releaseHold") {
    result = await route("holds/release")(storeCode(request.input), ctx);
  } else if (request.op === "releaseCheckout") {
    result = await route("checkout/release")(storeCode(request.input), ctx);
  } else if (request.op === "sweep") {
    result = await plugin.hooks.cron({ name: "sweep" }, ctx);
  } else {
    throw new Error(`unknown visit op ${request.op}`);
  }
} catch (error) {
  failure = error instanceof Error ? error.message : String(error);
}
await persisted();
process.stdout.write(`${JSON.stringify({ pid: process.pid, calls, cap: CAP, touched, result: result ?? null, error: failure })}\n`);

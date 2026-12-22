// The Node client. Two ways to use it:
//   node --import architura/auto app.js          no code change
//   import { step } from "architura/client"      name your own steps
// It never breaks the application: if Architura is not running, nothing is sent. In production
// it is off unless ARCHITURA_URL is set.

import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";

const env = process.env;
const URL_ = (env.ARCHITURA_URL ?? "http://localhost:4780").replace(/\/$/, "");
export const enabled = env.ARCHITURA !== "off" && (env.NODE_ENV !== "production" || !!env.ARCHITURA_URL);
export const here = new AsyncLocalStorage();
export const plainFetch = globalThis.fetch;
const id = (n) => randomBytes(n).toString("hex");

export let service = env.ARCHITURA_NAME ?? env.OTEL_SERVICE_NAME ?? (() => { try { return JSON.parse(readFileSync("package.json", "utf8")).name; } catch { return null; } })() ?? "app";
export const nameService = (name) => { service = name; };

let queue = [], timer = null, quietUntil = 0;
async function flush() {
  timer = null;
  const batch = queue;
  queue = [];
  if (!batch.length || Date.now() < quietUntil) return;
  try {
    await plainFetch(`${URL_}/steps`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(batch), signal: AbortSignal.timeout(2000) });
  } catch { quietUntil = Date.now() + 5000; }
}
export function report(e) {
  if (!enabled) return;
  if (queue.length < 5000) queue.push({ at: Date.now(), brake: true, ...e });
  timer ??= setTimeout(flush, 40).unref();
}
process.once("beforeExit", flush);

let hold = {}, askedAt = 0;
/** Waits as long as the brake on the page says. */
export async function brake(ctx, block) {
  if (!enabled) return;
  if (Date.now() - askedAt > 1000) {
    askedAt = Date.now();
    try { hold = (await (await plainFetch(`${URL_}/api/brake`, { signal: AbortSignal.timeout(300) })).json()).holdMs ?? {}; } catch { hold = {}; askedAt += 5000; }
  }
  const ms = Math.min(5000, hold[block] ?? hold.all ?? 0);
  if (!(ms > 0)) return;
  const e = { trace: ctx.trace, step: id(8), parent: ctx.parent, block: ctx.block ?? service, name: "Held by the brake", detail: `before ${block}`, kind: "hold" };
  report({ ...e, event: "start" });
  await new Promise((r) => setTimeout(r, ms));
  report({ ...e, event: "end", status: "held" });
}

export const parseParent = (header) => { const m = /^00-([0-9a-f]{32})-([0-9a-f]{16})-/.exec(header ?? ""); return m && { trace: m[1], step: m[2] }; };
/** Headers that let the next service continue this request. */
export const headers = (ctx = here.getStore()) => (ctx ? { traceparent: `00-${ctx.trace}-${ctx.step}-01` } : {});

export function begin(block, name, { kind = "default", detail, parent = here.getStore(), by } = {}) {
  const ctx = { trace: parent?.trace ?? id(16), step: id(8), block };
  report({ trace: ctx.trace, step: ctx.step, parent: parent?.step, block, name, kind, detail, by, event: "start" });
  let over = false;
  const end = (more = {}) => { if (!over) { over = true; report({ trace: ctx.trace, step: ctx.step, event: "end", ...more }); } };
  return { ctx, end };
}

/** Run `work` as one step of the current request: step("database", "Save order", () => db.save(o)) */
export async function step(block, name, work, options) {
  if (!enabled) return work();
  const parent = here.getStore();
  if (parent) await brake({ trace: parent.trace, parent: parent.step, block: parent.block }, block);
  const { ctx, end } = begin(block, name, options);
  try {
    const result = await here.run(ctx, work);
    end();
    return result;
  } catch (err) { end({ error: String(err?.message ?? err).slice(0, 160) }); throw err; }
}

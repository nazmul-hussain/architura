// Numbers per block and suggestions for production. Rules only: each suggestion carries the
// evidence it was drawn from, and one that the data does not support is not made.

import { DEFAULT_TARGETS, quantile, sec } from "./targets.mjs";

const sum = (l) => l.reduce((a, b) => a + b, 0);

export function stats(traces) {
  const blocks = {};
  for (const t of traces) {
    for (const h of t.hops) {
      if (h.t1 == null || h.stage === "hold" || h.status === "held" || (h.t1 === h.t0 && h.status !== "error")) continue;
      const b = (blocks[h.block] ??= { ms: [], scores: [], errors: 0 });
      b.ms.push(h.selfMs ?? h.t1 - h.t0);
      const passed = h.status === "error" && t.hops.some((c) => c.parent === h.id && c.status === "error"); // it failed further on
      if (h.score != null && !passed) b.scores.push(h.score);
      if (h.status === "error" && !passed) b.errors++;
    }
  }
  return Object.fromEntries(Object.entries(blocks).map(([k, b]) => [k, {
    count: b.ms.length, p50: quantile(b.ms, 0.5), p95: quantile(b.ms, 0.95), errors: b.errors,
    score: b.scores.length ? Math.round(sum(b.scores) / b.scores.length) : null,
  }]));
}

const FASTER = {
  db: "Look at the query plan, add the missing index, and read only the columns you need.",
  cache: "Keep connections open, and check the size of the values.",
  ai: "Stream the answer, shorten the prompt and turn on prompt caching. Set a deadline with a fallback model.",
  http: "Set a timeout, keep connections open, and cache answers that rarely change.",
  queue: "Add workers, and alert on the age of the oldest message.",
  default: "Profile this step. Move work that the caller does not need to a background job.",
};

export function advice(store) {
  const out = [];
  const add = (block, level, title, why, fix) => out.push({ block, level, title, why, fix });
  const traces = store.traces.filter((t) => t.t1 != null);
  const target = (h) => store.custom.targets?.[h.block] ?? store.targets[h.stage] ?? store.targets[h.block] ?? store.targets.default ?? DEFAULT_TARGETS.default;
  const groups = {}, passed = new Set();
  for (const t of traces) for (const h of t.hops) if (h.status === "error" && h.parent) passed.add(h.parent); // blame the step where it stopped
  for (const t of traces) for (const h of t.hops) if (h.t1 != null && h.status !== "held") (groups[`${h.block}\n${h.label}`] ??= []).push(h);
  for (const [key, list] of Object.entries(groups)) {
    const [block, label] = key.split("\n"), goal = target(list[0]);
    const bad = list.filter((h) => h.status === "error" && !passed.has(h.id));
    const refused = bad.filter((h) => /\bHTTP 4(?!08|29)\d\d/.test(h.detail)), broken = bad.filter((h) => !refused.includes(h));
    const own = list.filter((h) => h.status === "ok").map((h) => h.selfMs), p95 = quantile(own, 0.95);
    if (broken.length) add(block, broken.length / list.length > 0.1 ? "high" : "medium", `${label} fails`, `${broken.length} of ${list.length} calls failed${broken.at(-1).detail ? ` (${broken.at(-1).detail})` : ""}.`,
      "Alert on this failure rate. Retry only what is safe to repeat, and give the user a clear next step.");
    if (refused.length) add(block, "low", `${label} refuses requests`, `${refused.length} of ${list.length} calls (${[...new Set(refused.map((h) => h.detail))].slice(0, 3).join(", ")}).`,
      "Normal when a person causes it, such as a declined card or a wrong password. If your own pages send these requests, check them before sending.");
    if (own.length >= 3 && p95 > goal.good * 1.5) add(block, p95 > goal.bad ? "high" : "medium", `${label} is slow`, `95th percentile ${sec(p95)} over ${own.length} calls; the target is ${sec(goal.good)}.`, FASTER[list[0].stage] ?? FASTER.default);
  }
  const repeats = {}, chains = {};
  for (const t of traces) {
    if (t.shared) continue; // some of its steps may belong to another request
    const seen = {};
    for (const h of t.hops) if (h.from !== h.block) (seen[`${h.block}\n${h.label}`] ??= []).push(h);
    for (const [key, l] of Object.entries(seen)) if (l.length >= 5) (repeats[key] ??= []).push(l.length);
    for (const p of t.hops) {
      const kids = t.hops.filter((h) => h.parent === p.id && h.block !== p.block && h.status === "ok" && h.stage !== "default" && h.t1 - h.t0 >= 50).sort((a, b) => a.t0 - b.t0);
      if (kids.length < 2 || !kids.every((h, i) => !i || h.t0 >= kids[i - 1].t1)) continue;
      const total = sum(kids.map((h) => h.t1 - h.t0)), saved = total - Math.max(...kids.map((h) => h.t1 - h.t0));
      if (saved > 0.3 * (p.t1 - p.t0)) (chains[`${p.block}\n${p.label}`] ??= []).push({ saved, names: kids.map((h) => h.label) });
    }
  }
  for (const [key, l] of Object.entries(repeats)) {
    const [block, label] = key.split("\n");
    add(block, "high", `${label} runs many times per request`, `Up to ${Math.max(...l)} times in one request, in ${l.length} request${l.length > 1 ? "s" : ""}.`, "Fetch everything in one call, or cache the result for the length of the request.");
  }
  for (const [key, l] of Object.entries(chains)) {
    const [block, label] = key.split("\n");
    if (l.length >= 3) add(block, "medium", `${label} waits for one call after another`, `${l.at(-1).names.slice(0, 4).join(", ")} ran one by one in ${l.length} requests. Side by side could save about ${sec(quantile(l.map((x) => x.saved), 0.5))}.`, "If they do not need each other's results, run them at the same time.");
  }
  return out;
}

const RANK = { high: 0, medium: 1, low: 2 };
export const ranked = (list) => list.sort((a, b) => RANK[a.level] - RANK[b.level]);

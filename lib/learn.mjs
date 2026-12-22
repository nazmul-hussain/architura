// Lines nobody can read yet -> rules for the config. Lines of one kind differ only in their values,
// so they are grouped by what stays the same. A rule is only sure of itself when the lines it reads
// were written at the moments another service called this one; a time alone ("cleanup took 3ms") may
// be anything, and a request that never happened does not belong on the map.

import { shape } from "./understand.mjs";
import { groupBy, quantile } from "./targets.mjs";

const NEAR_MS = 1500;
const UNIT = "ns|us|µs|ms|s";
const TIME = /^(ms|took|after|elapsed|duration|latency|dur|(took|elapsed|duration|latency|response|time)_?(ms|time|s|sec|seconds))$/i;
const SECONDS = /_?(s|sec|seconds)$/i;
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** One word of a line: what is fixed in it, a pattern for it, and the number it carries. */
function piece(word, before, after) {
  let m = /^([A-Za-z][\w.-]*[=:])(.+)$/.exec(word);
  const key = m?.[1] ?? "", value = m?.[2] ?? word;
  m = new RegExp(`^([("\\[]?)(\\d+(?:\\.\\d+)?)(${UNIT})?([,;:.)"\\]]*)$`).exec(value);
  if (m) {
    const named = key ? key.slice(0, -1) : before.replace(/[=:]$/, "");
    const apart = /^(ms|msec|millis|milliseconds|s|sec|seconds)[,;.)]*$/i.exec(after)?.[1];
    const unit = m[3] ?? (apart ? (/^m/i.test(apart) ? "ms" : "s") : null), hint = TIME.test(named);
    const seconds = unit === "s" || (!unit && hint && SECONDS.test(named) && !/ms$/i.test(named));
    const group = seconds ? "(?<seconds>[\\d.]+)" : m[3] && m[3] !== "ms" ? `(?<ms>[\\d.]+${m[3]})` : "(?<ms>[\\d.]+)";
    return { text: `${key}#${m[3] ?? ""}`, any: `${esc(key)}\\S+`, time: unit || hint ? { hint, unit, as: esc(key + m[1]) + group + (group.includes(m[3] ?? "\0") && !seconds && m[3] !== "ms" ? "" : m[3] ?? "") + esc(m[4]) } : null };
  }
  if (/\d/.test(value) || /^[0-9a-f-]{8,}$/i.test(value)) return { text: `${key}#`, any: `${esc(key)}\\S+` };
  return { text: word, any: esc(word), word: true };
}

/** Lines -> kinds of lines, most frequent first: { pattern, lines, pieces }. */
export function kinds(records) {
  const all = new Map();
  for (const rec of records) {
    const words = rec.text.trim().split(/\s+/).slice(0, 60);
    const pieces = words.map((w, i) => piece(w, words[i - 1] ?? "", words[i + 1] ?? ""));
    const pattern = pieces.map((p) => p.text).join(" ");
    (all.get(pattern) ?? all.set(pattern, { pattern, pieces, lines: [] }).get(pattern)).lines.push(rec);
  }
  return [...all.values()].sort((a, b) => b.lines.length - a.lines.length);
}

/** "PAY captured ... after #" and "PAY declined ... after #" are one kind: they differ in one word. */
function merge(list) {
  const joined = new Map();
  for (const k of list) k.pieces.forEach((p, i) => {
    if (!p.word || !k.pieces.some((q, j) => j !== i && q.word && /[a-z]{2}/i.test(q.text))) return;
    const pattern = k.pieces.map((q, j) => (j === i ? "*" : q.text)).join(" ");
    (joined.get(pattern) ?? joined.set(pattern, { pattern, i, from: [] }).get(pattern)).from.push(k);
  });
  const out = [], used = new Set();
  for (const { pattern, i, from } of [...joined.values()].sort((a, b) => b.from.length - a.from.length)) {
    const free = from.filter((k) => !used.has(k));
    if (free.length < 2) continue;
    for (const k of free) used.add(k);
    out.push({ pattern, pieces: free[0].pieces.map((p, j) => (j === i ? { text: "*", any: "\\S+" } : p)), lines: free.flatMap((k) => k.lines) });
  }
  return [...out, ...list.filter((k) => !used.has(k))];
}

/** The call another service made whenever such a line was written, or null. */
function cause(hits, calls) {
  const groups = groupBy(calls.filter((c) => c.path), (c) => `${c.method} ${shape(c.path)}`);
  let best = null;
  for (const list of groups.values()) {
    const from = Math.min(...list.map((c) => c.t1)) - NEAR_MS, to = Math.max(...list.map((c) => c.t1)) + NEAR_MS;
    const inside = hits.filter((h) => h.ts >= from && h.ts <= to), free = new Set(list), gaps = [];
    for (const h of inside) {
      let near = null;
      for (const c of free) if (!near || Math.abs(c.t1 - h.ts) < Math.abs(near.t1 - h.ts)) near = c;
      if (!near || Math.abs(near.t1 - h.ts) > NEAR_MS || (near.ms != null && h.ms > near.ms + 50)) continue; // no part takes longer than the whole
      free.delete(near);
      gaps.push(Math.abs(near.t1 - h.ts));
    }
    if (gaps.length < 3 || gaps.length < inside.length * 0.8 || gaps.length < list.length * 0.5 || quantile(gaps, 0.5) > 150) continue;
    if (!best || gaps.length > best.matched) best = { method: list[0].method, path: shape(list[0].path), matched: gaps.length, seen: inside.length };
  }
  return best;
}

/**
 * Rules for the lines of `service` that could not be read. `calls`: what others logged about calling
 * it. `known`: lines that are read already, which no new rule may touch.
 */
export function learn(service, unread, { calls = [], known = [] } = {}) {
  const timed = kinds(unread.filter((r) => !r.json)).filter((k) => k.pieces.some((p) => p.time));
  const rules = [];
  for (const k of merge(timed)) {
    const times = k.pieces.filter((p) => p.time);
    const time = times.length === 1 ? times[0] : times.filter((p) => p.time.hint).length === 1 ? times.find((p) => p.time.hint) : null;
    if (!time || k.lines.length < 3 || !k.pieces.some((p) => p.word && /[a-z]{2}/i.test(p.text))) continue;
    const match = new RegExp(`^\\s*${k.pieces.map((p) => (p === time ? p.time.as : p.any)).join("\\s+")}\\s*$`);
    const hits = k.lines.map((r) => { const g = match.exec(r.text)?.groups; return g && { ts: r.ts, ms: g.seconds != null ? g.seconds * 1000 : parseFloat(g.ms) }; });
    if (hits.some((h) => !h || !Number.isFinite(h.ms) || h.ms > 600_000) || known.some((r) => match.test(r.text))) continue; // it must hold for every line, and only for these
    const c = cause(hits, calls);
    rules.push({ from: service, match, ...(c && { method: c.method, path: c.path }), sure: !!c, lines: hits.length, pattern: k.pattern, matched: c?.matched ?? 0, seen: c?.seen ?? 0, assumedMs: !time.time.unit && !match.source.includes("<seconds>") });
  }
  return rules;
}

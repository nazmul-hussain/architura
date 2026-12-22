// The standard format: one JSON object per step, under the key "architura" of a log line, or sent to
// /steps. schema/step.v1.schema.json is the definition; this file only reads it. See FORMAT.md.

import { readFileSync } from "node:fs";

export const SCHEMA = JSON.parse(readFileSync(new URL("../schema/step.v1.schema.json", import.meta.url), "utf8"));
const MARK = "architura=";

const typeOf = (v) => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v);
const when = (v) => (typeof v === "number" ? v : /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d/.test(v) ? Date.parse(v) : NaN);

/** The few words of JSON Schema that the definition uses. */
function check(value, schema, path = "") {
  const out = [], say = (text) => out.push(`${path || "step"} ${text}`);
  if ("const" in schema && value !== schema.const) say(`must be ${JSON.stringify(schema.const)}`);
  if (schema.enum && !schema.enum.includes(value)) say(`must be one of ${schema.enum.join(", ")}`);
  if (schema.type && ![schema.type].flat().includes(typeOf(value))) { say(`must be a ${[schema.type].flat().join(" or a ")}, not ${typeOf(value)}`); return out; }
  if (typeof value === "number" && (!Number.isFinite(value) || value < (schema.minimum ?? -Infinity))) say(`must be ${schema.minimum ?? "a finite number"} or more`);
  if (typeof value === "string") {
    if (value.length < (schema.minLength ?? 0)) say("must not be empty");
    if (value.length > (schema.maxLength ?? Infinity)) say(`must not be longer than ${schema.maxLength} characters`);
  }
  if (schema.format === "date-time" && !Number.isFinite(when(value))) say("must be ISO 8601 or milliseconds since 1970");
  if (typeOf(value) === "object") {
    for (const k of schema.required ?? []) if (!(k in value)) out.push(`"${k}" is missing`);
    for (const [k, s] of Object.entries(schema.properties ?? {})) if (k in value) out.push(...check(value[k], s, `"${k}"`));
  }
  if (schema.if) out.push(...check(value, (check(value, schema.if).length ? schema.else : schema.then) ?? {}, path));
  return out;
}

/** What is wrong with a step, in words; empty when it is right. */
export const validate = (step) => check(step, SCHEMA);

/**
 * The step in a log line, or null when the line carries none. Two ways to write it:
 *   {"level":"info","msg":"paid","architura":{"trace":"r1","name":"Charge card","ms":120}}
 *   2026-12-22 10:00:00 INFO paid architura={"trace":"r1","name":"Charge card","ms":120}
 */
export function stepOf(rec) {
  if (rec.json) return rec.json.architura ?? null;
  const i = rec.text.indexOf(MARK + "{");
  if (i < 0) return null;
  try { return JSON.parse(rec.text.slice(i + MARK.length)); } catch { return "not JSON up to the end of the line"; }
}

let seq = 0;
/** A valid step -> what the store takes. `rec`: the line it came in, if any. */
export function toStep(s, rec) {
  const at = s.at != null ? when(s.at) : rec ? rec.ts - (s.event ? 0 : s.ms) : undefined;
  return {
    ...Object.fromEntries(Object.keys(SCHEMA.properties).filter((k) => s[k] != null && k !== "v").map((k) => [k, s[k]])),
    ...(at != null && { at }),
    block: s.block ?? (s.event === "end" ? undefined : rec?.src),
    step: s.step ?? `line-${++seq}`,
    loose: s.step == null && s.parent == null, // no ids: the times say which step lies in which
  };
}

/** Checks a whole log: { lines, steps, errors: [{ line, errors }], warnings }. */
export function inspect(records) {
  const out = { lines: records.length, steps: 0, traces: 0, blocks: [], errors: [], warnings: [] };
  const traces = new Map(), blocks = new Set(), names = new Map();
  records.forEach((rec, i) => {
    const s = stepOf(rec);
    if (s == null) return;
    const errors = typeof s === "string" ? [s] : validate(s);
    if (errors.length) { out.errors.push({ line: i + 1, errors }); return; }
    out.steps++;
    const t = traces.get(s.trace) ?? traces.set(s.trace, { ids: new Set(), parents: new Set(), open: new Set() }).get(s.trace);
    if (s.step) t.ids.add(s.step);
    if (s.parent) t.parents.add(s.parent);
    if (s.event === "start") t.open.add(s.step);
    if (s.event === "end") t.open.delete(s.step);
    if (s.event !== "end") { const b = s.block ?? rec.src; blocks.add(b); (names.get(b) ?? names.set(b, new Set()).get(b)).add(s.name); }
  });
  out.traces = traces.size;
  out.blocks = [...blocks];
  const all = [...traces.values()], some = (f) => all.filter(f).length;
  const lost = some((t) => [...t.parents].some((p) => !t.ids.has(p))), open = some((t) => t.open.size);
  if (lost) out.warnings.push(`${lost} of ${all.length} traces name a parent that is not in this log. Fine if another service logs it.`);
  if (open) out.warnings.push(`${open} of ${all.length} traces have a step that started and never ended.`);
  if (out.steps >= 5 && traces.size === out.steps) out.warnings.push("Every step has a trace of its own. Pass the trace on, so that the steps of one request are joined.");
  for (const [b, n] of names) if (n.size > 50) out.warnings.push(`"${b}" uses ${n.size} different names. Leave ids out of names: "GET /orders/:id".`);
  return out;
}

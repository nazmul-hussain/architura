// Steps sent by any system -> traces. One step is one piece of work in one block:
//   { trace, step, parent?, block, name, event: "start" | "end", at?, ms?, status?, error?, detail?, kind? }
// `event` may be left out when the step is sent once, finished, with `ms`.

import { mask } from "./parse.mjs";
import { Traces } from "./traces.mjs";

const text = (v, max = 160) => (v == null ? "" : mask(String(v)).slice(0, max));
const GRACE_MS = 1500; // a remote step can arrive after the first one ended

export class Steps extends Traces {
  constructor(options) {
    super(options);
    this.byKey = new Map();
    this.kinds = {}; // block -> kind of work, for its look and its targets
  }

  forget(trace) { this.byKey.delete(trace.key); }

  add(e, now = Date.now()) {
    if (!e || typeof e !== "object" || !e.trace || !e.step || !(e.block || e.event === "end")) return false;
    const at = Number.isFinite(e.at) ? e.at : now;
    const ended = e.event !== "start";
    const t0 = e.event === "end" ? at : e.ms != null && ended && e.at == null ? at - e.ms : at;
    const key = String(e.trace), step = String(e.step);
    let trace = this.byKey.get(key);
    let hop = trace?.steps[step];
    if (!hop) {
      if (e.event === "end" && !e.block) return false; // the start was never seen
      if (!trace) {
        trace = this.open("request", text(e.name, 90) || text(e.block, 60), t0, { exact: !e.inferred, steps: {}, key });
        this.byKey.set(key, trace);
      }
      const block = text(e.block, 60), kind = text(e.kind, 20) || "default";
      if (!this.kinds[block] || (this.kinds[block] === "http" && kind === "server")) this.kinds[block] = kind;
      hop = this.hop(trace, { block, stage: kind, label: text(e.name, 120) || block, detail: text(e.detail), t0, t1: null, up: e.parent ? String(e.parent) : null, by: e.by ? text(e.by, 60) : null, origin: e.origin ? text(e.origin, 60) : null, loose: !!e.loose, estimated: !!e.estimated, scored: !e.unscored });
      trace.steps[step] = hop;
      Object.defineProperty(trace, "steps", { enumerable: false });
      trace.t0 = Math.min(trace.t0, t0);
    }
    if (ended && hop.t1 == null) {
      const end = e.event === "end" ? at : t0 + Math.max(0, Number(e.ms) || 0);
      hop.t1 = Math.max(end, hop.t0);
      hop.status = e.status === "error" || e.error ? "error" : e.status === "cancelled" ? "cancelled" : e.status === "held" ? "held" : "ok";
      if (hop.status === "held") { hop.scored = false; trace.heldMs += hop.t1 - hop.t0; }
      if (e.detail) hop.detail = text(e.detail);
      if (e.error) hop.detail = text(e.error);
    }
    trace.touched = Math.max(trace.touched, now);
    if (trace.logs.length < 160) trace.logs.push({ ts: e.event === "end" ? hop.t1 : hop.t0, src: hop.block, text: e.line ? text(e.line, 420) : `${e.event ?? "step"} ${hop.label}${e.error ? `: ${text(e.error)}` : ""}` });
    this.link(trace);
    if (trace.t1 != null) this.wrap(trace); // a late step of a finished request
    else {
      const root = this.root(trace);
      if (!root.up && root.t1 != null && trace.hops.every((h) => h.t1 != null)) this.wrap(trace);
    }
    this.onChange(trace);
    return true;
  }

  /** The request's first step: nothing above it, and the earliest of those. */
  root(trace) {
    const top = trace.hops.filter((h) => !h.up);
    return (top.length ? top : trace.hops).reduce((a, b) => (b.t0 < a.t0 || (b.t0 === a.t0 && (b.t1 ?? Infinity) > (a.t1 ?? Infinity)) ? b : a));
  }

  link(trace) {
    for (const h of trace.hops) {
      // lines that only share a request id: the shortest step around this one is its caller
      if (h.loose && h.t1 != null) {
        const around = trace.hops.filter((o) => o !== h && o.t1 != null && o.t0 <= h.t0 + 5 && o.t1 >= h.t1 - 5 && (o.t1 - o.t0 > h.t1 - h.t0 || (o.t1 - o.t0 === h.t1 - h.t0 && o.id < h.id)));
        const near = around.sort((a, b) => a.t1 - a.t0 - (b.t1 - b.t0))[0];
        h.up = near ? Object.keys(trace.steps).find((k) => trace.steps[k] === near) : null;
      }
      // a call to a service that reports itself is that service's step, not one of an unknown host
      const up = h.up ? trace.steps[h.up] : null;
      if (h.stage === "server" && up?.stage === "http") {
        up.block = up.by ?? (up.up ? trace.steps[up.up]?.block : null) ?? up.block;
        up.stage = "default";
      }
    }
    for (const h of trace.hops) {
      const up = h.up ? trace.steps[h.up] : null;
      h.parent = up?.id ?? null;
      h.from = up?.block ?? h.origin ?? (h.up ? h.block : h.stage !== "server" && h.by ? h.by : "user");
    }
    trace.title = this.root(trace).label;
    for (const h of trace.hops) if (h.t1 != null) this.settle(trace, h);
  }

  drop(key) {
    const trace = this.byKey.get(key);
    if (!trace) return;
    this.byKey.delete(key);
    this.byId.delete(trace.id);
    this.traces.splice(this.traces.indexOf(trace), 1);
  }

  /** Put a step that was reported on its own under another one. */
  adopt(key, step, parent) {
    const trace = this.byKey.get(key);
    if (!trace?.steps[step]) return;
    trace.steps[step].up = parent;
    this.link(trace);
    if (trace.t1 != null) this.wrap(trace);
    this.onChange(trace);
  }

  wrap(trace) {
    const first = this.root(trace);
    const bad = trace.hops.filter((h) => h.status === "error" && !trace.hops.some((c) => c.parent === h.id && c.status === "error"));
    const failed = first.status === "error", cause = bad.at(-1) ?? first;
    trace.t1 = null;
    trace.stoppedAt = failed ? cause.block : null;
    this.finish(trace, Math.max(...trace.hops.map((h) => h.t1 ?? h.t0)), failed ? "failed" : first.status === "cancelled" ? "cancelled" : "ok",
      failed ? `${cause.label}${cause.detail ? `: ${cause.detail}` : ""}` : null);
  }

  grade(trace) {
    super.grade(trace);
    if (trace.status !== "failed") trace.score = Math.min(trace.score ?? 100, this.score(trace.t1 - trace.t0 - trace.heldMs, "request" in this.targets ? "request" : "server"));
    if (!this.root(trace).scored) trace.score = Math.min(100, ...trace.hops.map((h) => h.score).filter((x) => x != null)); // a group of work has no target of its own
  }

  sweep(now) {
    for (const t of this.traces) {
      // part of a request whose first step is reported elsewhere, or not at all
      if (t.t1 == null && !t.hops.some((h) => h.t1 == null) && now - t.touched > GRACE_MS) { this.wrap(t); }
    }
    super.sweep(now);
  }
}

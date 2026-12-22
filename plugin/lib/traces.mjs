// The store of traces. A trace is one request; its hops say which block worked, from when to when,
// and how it ended. Nothing here knows about a particular system.

import { covered, DEFAULT_TARGETS, score } from "./targets.mjs";

export class Traces {
  constructor({ onChange = () => {}, targets = DEFAULT_TARGETS, custom = {}, center = null, keep = 400 } = {}) {
    Object.assign(this, { onChange, targets, custom, center, keep, traces: [], byId: new Map(), noise: 0, lastTs: 0, seq: 0 });
  }

  // a system's own reader can replace these
  forget() {}
  reconcile() {}
  staleAfter() { return 60_000; }
  staleStatus() { return "cancelled"; }

  score(ms, key) { return score(ms, this.targets[key] ?? this.targets.default ?? DEFAULT_TARGETS.default); }

  open(kind, title, ts, extra = {}) {
    const trace = {
      id: `${kind}-${Math.round(ts)}-${++this.seq}`, kind, title, t0: ts, t1: null, touched: ts,
      status: "running", exact: false, shared: false, hops: [], logs: [], notes: [], cursor: ts,
      stoppedAt: null, reason: null, score: null, responseMs: null, timings: null, heldMs: 0, ...extra,
    };
    this.traces.push(trace);
    this.byId.set(trace.id, trace);
    while (this.traces.length > this.keep) {
      // single calls such as polling must not push out the requests worth looking at
      const small = this.traces.filter((t) => t.t1 != null && t.status === "ok" && t.hops.length < 2);
      const old = small.length > this.keep / 4 ? small[0] : this.traces[0];
      this.traces.splice(this.traces.indexOf(old), 1);
      this.byId.delete(old.id);
      this.forget(old);
    }
    return trace;
  }

  hop(trace, h) {
    const hop = {
      id: `${trace.id}.${trace.hops.length}.${++this.seq}`, from: this.center, detail: "", status: "ok",
      estimated: false, scored: true, parent: null, score: null, ...h,
    };
    trace.hops.push(hop);
    if (hop.t1 != null) this.settle(trace, hop);
    return hop;
  }

  close(trace, hop, ts, status = "ok", detail) {
    if (hop.t1 != null) return;
    hop.t1 = Math.max(ts, hop.t0);
    hop.status = status;
    if (detail) hop.detail = detail;
    trace.cursor = Math.max(trace.cursor, hop.t1);
    this.settle(trace, hop);
  }

  /** Score a finished hop on its own time: what a block spent waiting for others is not its fault. */
  settle(trace, hop) {
    const inner = trace.hops.filter((h) => h.parent === hop.id && h.t1 != null);
    hop.selfMs = Math.max(0, hop.t1 - hop.t0 - covered(hop.t0, hop.t1, inner.map((h) => [h.t0, h.t1])));
    if (hop.status === "error") hop.score = 0;
    else if (!hop.scored || hop.status === "cancelled") hop.score = null;
    else {
      const t = this.targets;
      hop.score = score(hop.selfMs, this.custom.targets?.[hop.block] ?? (inner.length ? t.overhead : null)
        ?? t[hop.stage] ?? t[hop.block] ?? t.default ?? DEFAULT_TARGETS.default);
    }
  }

  touch(trace, rec) {
    trace.touched = Math.max(trace.touched, rec.ts);
    if (trace.logs.length < 160) trace.logs.push({ ts: rec.ts, src: rec.src, text: rec.text.slice(0, 420) });
    this.onChange(trace);
  }

  finish(trace, ts, status, reason = null) {
    if (trace.t1 != null) return;
    for (const hop of [...trace.hops]) {
      if (hop.t1 != null) continue;
      if (hop.tentative && status !== "failed") trace.hops.splice(trace.hops.indexOf(hop), 1);
      else this.close(trace, hop, ts, status === "failed" ? "error" : status === "cancelled" ? "cancelled" : "ok");
    }
    if (trace.timings) this.reconcile(trace);
    trace.t1 = Math.max(ts, ...trace.hops.map((h) => h.t1 ?? 0));
    trace.status = status;
    trace.reason = reason ?? trace.reason;
    if (status === "failed") {
      const bad = trace.hops.filter((h) => h.status === "error").at(-1);
      trace.stoppedAt = trace.stoppedAt ?? bad?.block ?? trace.hops.at(-1)?.block ?? this.center;
    }
    this.grade(trace);
    this.onChange(trace);
  }

  grade(trace) {
    if (trace.status === "failed") { trace.score = 0; return; }
    const scores = trace.hops.map((h) => h.score).filter((s) => s != null);
    trace.score = scores.length ? Math.min(...scores) : null;
  }

  /** After a target changed. */
  rescore() {
    for (const t of this.traces) {
      for (const h of t.hops) if (h.t1 != null) this.settle(t, h);
      if (t.t1 != null) this.grade(t);
    }
  }

  sweep(now) {
    for (const t of this.traces) {
      if (t.t1 != null || now - t.touched <= this.staleAfter(t)) continue;
      t.notes.push("It never reported its end.");
      this.finish(t, t.touched, this.staleStatus(t));
    }
  }
}

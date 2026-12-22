// What single lines say -> requests that move through blocks, without anybody describing the
// system. Most logs name a call only after it ended and carry no request id, so this waits a
// moment and then puts together what belongs together:
//   - a call from A to B and the line B wrote about it are one step;
//   - the calls A made while it was answering a request belong to that request;
//   - lines with the same request id are one request;
//   - calls of a service that never logs a request (sockets, workers) are grouped by pauses.
// Everything concluded this way is marked as an estimate on the page.

import { mask } from "./parse.mjs";
import { shape, understand } from "./understand.mjs";

const WAIT_MS = 1500; // the two ends of one call are logged within this time
const PAUSE_MS = 4000;

const template = (path, block) => ({ path, block, match: new RegExp(`^([A-Z]+ )${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/:\w+/g, "[^/]+")}(/.*)?$`) });

export class Infer {
  constructor(steps, { rules = [], alias = {}, routes = [] } = {}) {
    Object.assign(this, { steps, rules, alias, routes: routes.map(template), queue: [], calls: new Map(), bursts: new Map(), links: new Map(), sockets: new Set(), words: new Map(), windows: new Map(), beats: new Map(), heartbeats: 0, seq: 0, read: 0, used: 0 });
  }

  handle(rec) {
    this.read++;
    const f = understand(rec, this.rules);
    if (!f) return;
    this.used++;
    f.service = this.alias[f.service] ?? f.service;
    if (f.to) f.to = this.alias[f.to] ?? f.to;
    if (f.type === "link") return this.link(f.service, f.to, f.kind, rec.text);
    if (f.type === "socket") this.sockets.add(f.service);
    const error = f.error ?? (f.status >= 400 ? `HTTP ${f.status}` : undefined);
    const e = { ...f, error, t1: rec.ts, t0: f.ms != null ? rec.ts - f.ms : null, id: `log-${++this.seq}`, line: rec.text };
    if (f.type === "called") (this.calls.get(f.service) ?? this.calls.set(f.service, []).get(f.service)).push(e);
    else {
      // a web server and the application behind it often both log one request
      const twice = e.path && this.queue.findLast((s) => s.service === e.service && s.method === e.method && s.path && shape(s.path) === shape(e.path) && !s.lines && Math.abs(s.t1 - e.t1) < 60 && (s.ms == null) !== (e.ms == null));
      if (!twice) this.queue.push(e);
      else Object.assign(twice, { lines: 2, ms: twice.ms ?? e.ms, t0: twice.t0 ?? e.t0, trace: twice.trace ?? e.trace, status: twice.status ?? e.status });
    }
  }

  /** A connection of the map, with how often it was seen and one line that shows it. */
  link(from, to, kind, line) {
    if (from === to) return;
    const l = this.links.get(`${from}\n${to}`) ?? this.links.set(`${from}\n${to}`, { from, to, kind, count: 0, line: "" }).get(`${from}\n${to}`);
    l.count++;
    l.line = mask(line ?? "").slice(0, 200);
  }

  /** Something that asks the same thing at a steady pace is a monitor, not a user. */
  heartbeat(s) {
    if (s.method !== "GET" && s.method !== "HEAD") return false;
    const key = `${s.service} ${s.method} ${s.path}`;
    const b = this.beats.get(key) ?? this.beats.set(key, { last: null, gaps: [], shown: [] }).get(key);
    if (b.last != null) b.gaps = [...b.gaps.slice(-11), s.t1 - b.last];
    b.last = s.t1;
    const mid = [...b.gaps].sort((x, y) => x - y)[b.gaps.length >> 1];
    const steady = b.gaps.length >= 5 && mid <= 120_000 && b.gaps.filter((g) => Math.abs(g - mid) <= Math.max(300, mid * 0.05)).length >= b.gaps.length * 0.75;
    if (!steady) { b.shown = [...b.shown.slice(-11), s.trace ?? s.id]; return false; }
    for (const k of b.shown) this.steps.drop(k);
    b.shown = [];
    this.heartbeats++;
    return true;
  }

  /** `now` is the time of the newest line while old logs are read. */
  sweep(now) {
    // B's own line about a call that A logged: the call takes B's time, B's line needs no request of its own
    for (const [, list] of this.calls) {
      for (const c of list) {
        if (c.twin || !c.path) continue;
        const far = (s) => Math.abs(s.t1 - c.t1) + (s.path === c.path ? 0 : WAIT_MS) + (s.trace && s.trace === c.trace ? 0 : 2 * WAIT_MS);
        const twin = this.queue.filter((s) => !s.taken && s.service === c.to && s.method === c.method && shape(s.path) === shape(c.path) && Math.abs(s.t1 - c.t1) < WAIT_MS).sort((a, b) => far(a) - far(b))[0];
        if (!twin) continue;
        twin.taken = c.twin = true;
        c.own = twin.trace;
        c.trace ??= twin.trace;
        if (c.ms == null && twin.ms != null) { c.ms = twin.ms; c.t0 = c.t1 - twin.ms; }
      }
    }
    // a proxy or a web front end answered the same request around it: it passed the request on
    for (const s of this.queue) {
      if (s.taken || !s.path || now - s.t1 < WAIT_MS / 2) continue;
      const p = this.queue.find((q) => q !== s && !q.taken && q.service !== s.service && q.method === s.method && q.ms != null && (s.ms == null || q.ms >= s.ms)
        && q.path.replace(/\?.*/, "").endsWith(s.path.replace(/\?.*/, "")) && s.path.length > 1 && q.t1 >= s.t1 - 5 && q.t0 <= (s.t0 ?? s.t1) + 5);
      if (!p) continue;
      s.taken = true;
      (this.calls.get(p.service) ?? this.calls.set(p.service, []).get(p.service)).push({ ...s, type: "called", to: s.service, twin: true, own: s.trace, owner: p.id });
    }
    const later = [];
    for (const s of this.queue) {
      if (s.taken) continue;
      if (now - s.t1 < WAIT_MS) { later.push(s); continue; }
      if (!this.heartbeat(s)) this.request(s);
    }
    this.queue = later;
    for (const [service, list] of this.calls) {
      if (!list.length || now - list.at(-1).t1 < PAUSE_MS) continue;
      this.calls.set(service, []);
      let group = [];
      for (const c of list) {
        if (group.length && c.t1 - (c.ms ?? 0) - group.at(-1).t1 > PAUSE_MS) { this.burst(service, group); group = []; }
        group.push(c);
      }
      this.burst(service, group);
    }
  }

  /** Calls that `service` made between two moments, taken out of the waiting list. `own`: its request id. */
  take(key, service, t0, t1, owner, own) {
    const list = this.calls.get(service) ?? [];
    const mine = list.filter((c) => (c.owner ? c.owner === owner : !(own && c.trace && own !== c.trace)) && c.t1 >= t0 - 5 && c.t1 <= t1 + 5);
    // it answered two requests at once and nothing in the lines says which call was for which
    const open = (this.windows.get(service) ?? []).filter((w) => w.t1 > t0 - 60_000);
    for (const w of open) if (w.key !== key && w.t0 < t1 && w.t1 > t0) for (const [k, n] of [[w.key, w.loose], [key, mine.some((c) => !c.owner && !c.trace)]]) if (w.loose || n) { const t = this.steps.byKey.get(k); if (t) t.shared = true; }
    this.windows.set(service, [...open, { key, t0, t1, loose: mine.some((c) => !c.owner && !c.trace) }]);
    this.calls.set(service, list.filter((c) => !mine.includes(c)));
    return mine;
  }

  request(s) {
    const t0 = s.t0 ?? s.t1, old = this.bursts.get(s.service);
    // a long request: its calls were already shown while it was still running
    const grown = !s.trace && old && old.t0 >= t0 - 5 && old.t1 <= s.t1 + 5 ? old : null;
    const key = s.trace ?? grown?.key ?? s.id;
    this.emit(key, { step: s.id, block: s.service, name: s.name, kind: s.type === "job" ? "job" : "server", at: t0, ms: s.t1 - t0, error: s.error, detail: s.status ? `HTTP ${s.status}` : "", estimated: s.ms == null, loose: !!s.trace, origin: s.type === "job" ? s.service : undefined, line: s.line });
    if (grown) { this.steps.adopt(key, grown.root, s.id); this.bursts.delete(s.service); }
    this.children(key, s.id, s.service, this.take(key, s.service, t0, s.t1, s.id, s.trace), t0);
  }

  children(key, parent, from, list, start, depth = 0) {
    let last = start;
    for (const c of list) {
      const guess = c.ms == null, t0 = guess ? Math.min(last, c.t1) : c.t0;
      this.emit(key, { step: c.id, parent, block: c.to, name: c.name, kind: c.twin ? "server" : c.kind ?? "http", at: t0, ms: c.t1 - t0, error: c.error, detail: c.status ? `HTTP ${c.status}` : "", estimated: guess, line: c.line });
      if (depth < 6 && c.to !== from) this.children(key, c.id, c.to, this.take(key, c.to, t0, c.t1, c.id, c.own), t0, depth + 1);
      last = c.t1;
    }
  }

  burst(service, list) {
    const t0 = Math.min(...list.map((c) => c.t0 ?? c.t1)), t1 = list.at(-1).t1;
    const key = list.find((c) => c.trace)?.trace ?? `${list[0].id}-burst`, root = `${key}-root`;
    this.emit(key, { step: root, block: service, name: list.length === 1 ? list[0].name : `Work in ${service}`, kind: "work", at: t0, ms: t1 - t0, estimated: true, origin: this.sockets.has(service) ? undefined : service, unscored: true });
    this.children(key, root, service, list, t0);
    this.bursts.set(service, { key, root, t0, t1 });
  }

  /**
   * /products/low-tide and /products/metronome are one kind of request. A word in a path is a name
   * when many differ in that place and /products is a page itself, or the same page lies below them.
   */
  route(block, name) {
    const m = /^([A-Z]+) (\/\S*)$/.exec(name);
    if (!m) return name;
    const parts = m[2].split("/");
    parts.forEach((word, i) => {
      if (!i || !word || word.startsWith(":")) return;
      const prefix = parts.slice(0, i).join("/"), key = `${block} ${prefix}`;
      const seen = this.words.get(key) ?? this.words.set(key, { words: new Set(), below: new Map(), list: false }).get(key);
      if (!seen.done) {
        if (seen.words.size < 40) seen.words.add(word);
        const under = parts[i + 1];
        if (under && !under.startsWith(":")) (seen.below.get(under) ?? seen.below.set(under, new Set()).get(under)).add(word);
        if (i > 1) { const up = this.words.get(`${block} ${parts.slice(0, i - 1).join("/")}`); if (up?.pages?.has(parts[i - 1])) seen.list = true; }
        if (i === parts.length - 1) (seen.pages ??= new Set()).add(word);
        if (seen.words.size >= 40 || (seen.list && /s$/.test(prefix) && seen.words.size >= 5) || [...seen.below.values()].some((w) => w.size >= 3)) {
          seen.done = true;
          this.routes.push(template(`${prefix}/:name`, block));
          for (const t of this.steps.traces) { for (const h of t.hops) h.label = this.fit(h.block, h.label); if (t.t1 != null) this.steps.link(t); }
        }
      }
    });
    return this.fit(block, name);
  }

  fit(block, name) {
    for (const r of this.routes) if (!r.block || r.block === block) name = name.replace(r.match, (_, verb, rest = "") => verb + r.path + rest);
    return name;
  }

  emit(key, e) {
    e.name = this.route(e.block, e.name);
    const from = e.parent ? this.steps.byKey.get(key)?.steps[e.parent]?.block : e.origin ?? "user";
    if (from) this.link(from, e.block, e.kind, e.line);
    this.steps.add({ trace: key, inferred: true, ...e });
  }
}

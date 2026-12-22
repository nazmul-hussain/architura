// The local server: takes steps in, keeps the last requests in memory, streams them to the page.
// It listens on this machine only and never writes to the system it watches.

import { createServer } from "node:http";
import { readFile, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { advice, ranked, stats } from "./advice.mjs";
import { otlpLogs, otlpSteps, zipkinSteps } from "./otlp.mjs";
import { stepOf, toStep, validate } from "./format.mjs";
import { Infer } from "./infer.mjs";
import { parseHost, shipped, stepIn } from "./parse.mjs";
import { openProxy } from "./proxy.mjs";
import { find, follow, history } from "./sources.mjs";
import { Steps } from "./steps.mjs";
import { DEFAULT_TARGETS, quantile, sec, targetOf } from "./targets.mjs";
import { Traces } from "./traces.mjs";

const PUBLIC = fileURLToPath(new URL("../public", import.meta.url));
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };
const REORDER_MS = 150; // lines of different sources arrive slightly out of order
const MAX_BODY = 8 << 20;
/** Only this machine and its containers: a web page elsewhere cannot reach it by a DNS trick. */
const trusted = (host = "") => /^(localhost|127\.0\.0\.1|\[::1\]|host\.docker\.internal)(:\d+)?$/.test(host);

export async function start({ config = {}, port = config.port ?? 4780, dir = process.cwd(), quiet = false } = {}) {
  const targets = { ...DEFAULT_TARGETS, ...config.targets };
  const lookFile = resolve(dir, "architura.look.json"); // what was changed on the page
  const custom = existsSync(lookFile) ? JSON.parse(readFileSync(lookFile, "utf8")) : {};
  const clients = new Set(), dirty = new Set(), sources = new Map();
  const say = (...a) => { if (!quiet) console.log(...a); };
  let hold = {}, ready = false, brakes = false, insightDue = false, buffer = [], timer;

  const options = { onChange: (t) => dirty.add(t), targets, custom };
  const steps = new Steps(options);
  const reader = config.engine ? new (config.engine(Traces))(options) : null;
  const infer = reader ? null : new Infer(steps, { rules: config.rules, alias: config.alias, routes: config.routes }); // no reader of its own: work it out
  const stores = [steps, reader].filter(Boolean);
  const traces = () => stores.flatMap((s) => s.traces);

  const send = (res, event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  const broadcast = (event, data) => { for (const c of clients) send(c, event, data); };
  const held = () => config.brake ?? [...new Set(steps.traces.flatMap((t) => t.hops.map((h) => h.block)))].map((b) => [b, config.map?.nodes?.[b]?.name ?? b]);
  const summary = () => ({
    ready, system: config.name ?? null, brakes, hold, stages: [["all", "Every step"], ...held()], kinds: steps.kinds, custom,
    limits: Object.fromEntries(Object.entries(steps.kinds).map(([block, stage]) => [block, targetOf(steps, { block, stage })])),
    links: infer ? [...infer.links.values()] : [], lines: infer ? { read: infer.read, used: infer.used } : null,
    sources: [...[...sources.values()].map(({ src, name }) => ({ src, name })), ...[...pushed].map((src) => ({ src, name: "sent by a log tool" }))], exact: brakes || steps.traces.some((t) => t.exact),
  });
  const insight = () => ({ stats: stats(traces()), advice: ranked([...advice(steps), ...(reader && config.advice ? config.advice(reader.traces, { targets, quantile, sec }) : [])]) });

  let blocks = 0;
  const complained = new Set();
  const pushed = new Set(); // names of what log tools sent
  const add = (e) => {
    const ok = steps.add(e);
    if (ok && e.brake && !brakes) { brakes = true; broadcast("summary", summary()); }
    const n = Object.keys(steps.kinds).length;
    if (n !== blocks) { blocks = n; broadcast("summary", summary()); }
    return ok;
  };
  const push = (rec) => { pushed.add(rec.src); buffer.push(rec); };
  const line = (rec) => {
    try {
      const standard = stepOf(rec);
      if (standard != null) {
        const wrong = typeof standard === "string" ? [standard] : validate(standard);
        if (!wrong.length) return void add(toStep(standard, rec));
        const key = `${rec.src}: ${wrong[0]}`; // said once, not for every line
        if (complained.size < 100 && !complained.has(key)) { complained.add(key); console.error(`Step left out, ${key}. Check the log with: architura check`); }
        return;
      }
      const own = stepIn(rec.text) ?? config.read?.(rec);
      if (own) for (const e of [own].flat()) add({ at: rec.ts, ...e });
      else {
        reader?.handle(rec);
        infer?.handle(rec);
        if (reader?.exact && !brakes) { brakes = true; broadcast("summary", summary()); }
      }
    } catch (err) { console.error("line skipped:", err.message, "|", rec.text.slice(0, 160)); }
  };

  const ticks = [
    setInterval(() => {
      buffer.sort((a, b) => a.ts - b.ts);
      while (buffer.length && buffer[0].ts <= Date.now() - REORDER_MS) line(buffer.shift());
      if (ready) { infer?.sweep(Date.now()); for (const s of stores) s.sweep(Date.now()); }
      if (dirty.size) { broadcast("traces", [...dirty]); dirty.clear(); insightDue = true; }
    }, 50),
    setInterval(() => { if (insightDue) { insightDue = false; broadcast("insight", insight()); } }, 2000),
    setInterval(() => broadcast("ping", Date.now()), 15000),
  ];

  async function discover(first) {
    const list = await find(config.logs), now = Date.now();
    let since = now;
    if (first) {
      const records = await history(list, now - (config.hours ?? 24) * 3600_000);
      let swept = 0;
      for (const r of records) {
        line(r);
        if (r.ts - swept > 1000) { swept = r.ts; infer?.sweep(r.ts); for (const s of stores) s.sweep(r.ts); }
      }
      infer?.sweep(now);
      since = records.at(-1)?.ts ?? now; // a line logged meanwhile is followed from here, not lost
      for (const s of stores) s.sweep(now);
      dirty.clear();
    }
    let changed = false;
    for (const s of list) {
      if (sources.has(s.key)) continue;
      const entry = { src: s.src, name: s.name };
      sources.set(s.key, entry);
      entry.stop = follow(s, since, (rec) => buffer.push(rec), () => {
        if (sources.get(s.key) === entry) { sources.delete(s.key); broadcast("summary", summary()); }
      });
      changed = true;
    }
    if (changed) broadcast("summary", summary());
  }

  async function body(req) {
    const parts = []; let size = 0;
    for await (const c of req) { if ((size += c.length) > MAX_BODY) throw Object.assign(new Error("too large"), { code: 413 }); parts.push(c); }
    const raw = Buffer.concat(parts);
    return req.headers["content-encoding"] === "gzip" ? gunzipSync(raw, { maxOutputLength: 4 * MAX_BODY }) : raw;
  }

  const POST = {
    /** One step or a list of steps. */
    "/steps": async (raw) => {
      let accepted = 0;
      const rejected = [];
      [JSON.parse(raw)].flat().forEach((e, index) => {
        const s = e?.architura ?? (e?.v != null ? e : null); // the standard format is checked; the clients send more than it has
        const errors = s ? [...validate(s), ...(s.block || s.event === "end" ? [] : ['"block" is missing'])] : [];
        if (!errors.length && add(s ? toStep(s) : e)) accepted++;
        else rejected.push({ index, errors: errors.length ? errors : ["trace, step and block are needed"] });
      });
      return { accepted, ...(rejected.length && { rejected: rejected.slice(0, 20) }) };
    },
    /** Every OpenTelemetry SDK and collector can send here. */
    "/v1/traces": async (raw, type) => {
      for (const s of otlpSteps(raw, type).sort((a, b) => a.at - b.at)) add(s);
      return {};
    },
    "/v1/logs": async (raw, type) => { for (const l of otlpLogs(raw, type)) push(shipped(l)); return {}; },
    "/api/v2/spans": async (raw) => { for (const s of zipkinSteps(raw)) add(s); return {}; },
    /** Lines from any log shipper: one JSON object, a list, one object per line, or plain text. */
    "/logs": async (raw) => {
      const body = raw.toString("utf8").trim();
      let list;
      try { list = [JSON.parse(body)].flat(); } catch { list = body.split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return l; } }); }
      for (const l of list) push(shipped(typeof l === "string" ? { line: l } : { fields: l }));
      return { accepted: list.length };
    },
    /** What Promtail, Alloy and other Loki clients send, as JSON. */
    "/loki/api/v1/push": async (raw) => {
      for (const { stream: l = {}, values = [] } of JSON.parse(raw).streams ?? []) for (const [ns, text] of values) push(shipped({ ts: Number(BigInt(ns) / 1000n) / 1000, line: text, src: l.service_name ?? l.app ?? l.container ?? l.job }));
      return {};
    },
    "/api/brake": async (raw) => {
      const known = new Set(summary().stages.map(([k]) => k));
      const wanted = Object.entries(JSON.parse(raw).holdMs ?? {});
      if (wanted.some(([k, v]) => !known.has(k) || !Number.isInteger(v) || v < 0 || v > 5000)) throw new Error("holdMs: { step: 0..5000 }");
      hold = Object.fromEntries(wanted.filter(([, v]) => v > 0));
      broadcast("summary", summary());
      return { holdMs: hold };
    },
    /** What the page changed: names, places and targets of blocks. */
    "/api/look": async (raw) => {
      const { nodes = {}, targets: t = {} } = JSON.parse(raw), clean = { nodes: {}, targets: {} };
      const word = (v) => (typeof v === "string" ? v.slice(0, 60) : undefined);
      for (const [id, n] of Object.entries(nodes).slice(0, 300)) clean.nodes[id] = { name: word(n.name), role: word(n.role), at: Array.isArray(n.at) && n.at.length === 2 && n.at.every(Number.isFinite) ? n.at : undefined, hidden: n.hidden === true || undefined };
      for (const [id, g] of Object.entries(t)) if (g?.good > 0 && g?.bad > g.good) clean.targets[id] = { good: g.good, bad: g.bad };
      Object.assign(custom, clean);
      await writeFile(lookFile, JSON.stringify(clean, null, 2) + "\n");
      for (const s of stores) s.rescore();
      broadcast("reload", true);
      return { saved: lookFile };
    },
  };

  const server = createServer(async (req, res) => {
    const json = (data, code = 200) => { res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify(data)); };
    if (!trusted(req.headers.host)) return res.writeHead(403).end();
    const path = new URL(req.url, "http://localhost").pathname, type = req.headers["content-type"] ?? "";
    if (req.method === "POST" && Object.hasOwn(POST, path)) {
      // these types make a browser ask first, so no web page can post here
      if (!/^application\/(json|x-protobuf|x-ndjson|x-json-stream)/.test(type)) return json({ error: "send application/json" }, 415);
      try { return json(await POST[path](await body(req), type)); } catch (err) { return json({ error: err.message }, err.code === 413 ? 413 : 400); }
    }
    if (path === "/api/state") return json({ ...summary(), ...insight(), map: config.map ?? {}, groups: config.groups ?? [], labels: config.labels ?? {}, targets, traces: traces() });
    if (path === "/api/brake") return json({ holdMs: clients.size ? hold : {} }); // nobody watching: no hold
    if (path === "/api/events") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
      clients.add(res);
      send(res, "summary", summary());
      req.on("close", () => clients.delete(res));
      return;
    }
    const file = normalize(join(PUBLIC, path === "/" ? "index.html" : path));
    if (req.method !== "GET" || !file.startsWith(PUBLIC)) return res.writeHead(404).end();
    try {
      const data = await readFile(file);
      res.writeHead(200, { "content-type": `${TYPES[extname(file)] ?? "application/octet-stream"}; charset=utf-8`, "cache-control": "no-store" });
      res.end(data);
    } catch { res.writeHead(404).end("not found"); }
  });
  await new Promise((ok, no) => server.once("error", no).listen(port, "127.0.0.1", ok));
  const proxies = await Promise.all((config.proxies ?? []).map((p) => openProxy(p, add)));
  const url = `http://localhost:${server.address().port}`;
  say(`Architura: ${url}`);
  for (const p of proxies) say(`${p.as}: http://localhost:${p.port} -> ${p.to}`);

  const look = async (first) => {
    try { await discover(first); } catch (err) { if (first) console.error("Could not read the logs:", err.message.split("\n")[0]); }
    if (first) { ready = true; say(`${sources.size} log sources, ${traces().length} requests so far`); broadcast("reload", true); }
    timer = setTimeout(look, 4000, false);
  };
  await look(true);
  const stop = () => { for (const p of proxies) p.close(); clearTimeout(timer); ticks.forEach(clearInterval); for (const s of sources.values()) s.stop?.(); for (const c of clients) c.end(); server.closeAllConnections(); return new Promise((r) => server.close(r)); };
  return { url, stop, steps, traces, proxies, line: (text, src) => { const rec = parseHost(text, src); if (rec) push(rec); } };
}

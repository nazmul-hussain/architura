// `architura connect`: looks at a system it knows nothing about, tries what can be read, learns the
// formats that cannot, and writes the config. It only reads. Of a container's environment it asks
// for the names, never the values.

import { execFile } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, join, relative, sep } from "node:path";
import { homedir } from "node:os";
import { promisify } from "node:util";
import { stepOf, toStep, validate } from "./format.mjs";
import { Infer } from "./infer.mjs";
import { kinds, learn } from "./learn.mjs";
import { find, sample } from "./sources.mjs";
import { Steps } from "./steps.mjs";
import { groupBy } from "./targets.mjs";
import { monitored, understand } from "./understand.mjs";

const run = async (cmd, args) => { try { return (await promisify(execFile)(cmd, args, { maxBuffer: 32 << 20, timeout: 15_000 })).stdout; } catch (err) { return err.stdout ?? ""; } };
const STORE = /(^|\/)(postgres|postgis|mysql|mariadb|mongo|redis|valkey|memcached|rabbitmq|kafka|cp-kafka|zookeeper|nats|clickhouse|elasticsearch|opensearch|minio|seaweedfs|pgbouncer|vault|mailpit|mailhog)[\w-]*(:|@|$)/i;
const inside = (dir, base) => dir === base || dir.startsWith(base.endsWith(sep) ? base : base + sep);

// ── what is there ────────────────────────────────────────────────────────────────────────────────

async function boxes() {
  const out = await run("docker", ["ps", "--format", '{{.ID}}\t{{.Names}}\t{{.Image}}\t{{.Label "com.docker.compose.project"}}\t{{.Label "com.docker.compose.service"}}\t{{.Label "com.docker.compose.project.working_dir"}}\t{{.Ports}}']);
  return out.trim().split("\n").filter(Boolean).map((l) => {
    const [id, name, image, project, service, dir, ports] = l.split("\t");
    return { id, name, image, project, service, dir, port: Number(/:(\d+)->/.exec(ports ?? "")?.[1]) || null };
  });
}

/** Programs that listen on a port and were started somewhere in `dir`. */
async function programs(dir) {
  if (dir === homedir() || dir === "/") return []; // everything would be "in" it
  const list = [];
  for (const l of (await run("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-Fpcn"])).split("\n")) {
    if (l[0] === "p") list.push({ pid: l.slice(1), ports: [] });
    else if (l[0] === "c") list.at(-1).command = l.slice(1);
    else if (l[0] === "n") list.at(-1).ports.push(Number(l.split(":").at(-1)));
  }
  if (!list.length) return [];
  let at, kind;
  for (const l of (await run("lsof", ["-a", "-p", list.map((p) => p.pid).join(","), "-d", "cwd,1", "-Ffpn"])).split("\n")) {
    if (l[0] === "p") at = list.find((p) => p.pid === l.slice(1));
    else if (l[0] === "f") kind = l.slice(1);
    else if (l[0] === "n" && at) { if (kind === "cwd") at.dir = l.slice(1); else at.out = l.slice(1); }
  }
  const mine = list.filter((p) => p.dir && inside(p.dir, dir) && p.pid !== String(process.pid));
  const args = mine.length ? await run("ps", ["-o", "pid=,command=", "-p", mine.map((p) => p.pid).join(",")]) : "";
  // not itself, nor an editor or another desktop app that was opened in this folder
  return mine.filter((p) => !new RegExp(`^\\s*${p.pid}\\s.*(architura\\.mjs|\\.app/Contents/)`, "m").test(args))
    .map((p) => ({ name: basename(p.dir), command: p.command, port: Math.min(...p.ports), log: p.out && existsSync(p.out) && statSync(p.out).isFile() ? p.out : null }));
}

function logFiles(dir, depth = 3, out = []) {
  if (dir === homedir() || dir === "/") return out;
  let list; try { list = readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of list) {
    if (e.name.startsWith(".") || e.name === "node_modules" || e.isSymbolicLink()) continue;
    const path = join(dir, e.name);
    if (e.isDirectory()) { if (depth > 1) logFiles(path, depth - 1, out); } else if (e.name.endsWith(".log")) {
      const s = statSync(path);
      if (s.size && Date.now() - s.mtimeMs < 7 * 864e5) out.push({ path, at: s.mtimeMs });
    }
  }
  return out;
}

/** The compose project of this folder: by where it was started, or by the name in its file. */
function here(dir, projects) {
  const byDir = projects.filter((p) => p.dir && (inside(p.dir, dir) || inside(dir, p.dir)) && dir !== homedir());
  if (byDir.length) return byDir;
  for (const f of ["compose.yaml", "compose.yml", "docker-compose.yaml", "docker-compose.yml"]) {
    const file = join(dir, f);
    if (!existsSync(file)) continue;
    const name = /^name:\s*["']?([\w-]+)/m.exec(readFileSync(file, "utf8"))?.[1] ?? basename(dir).toLowerCase().replace(/[^\w-]/g, "");
    return projects.filter((p) => p.name === name);
  }
  return [];
}

/** What to read. `logs` are sources the person named; without them, look around. */
export async function detect({ dir = process.cwd(), logs = [] } = {}) {
  const all = await boxes();
  const projects = [...groupBy(all.filter((b) => b.project), (b) => b.project)].map(([name, l]) => ({ name, dir: l[0].dir, services: l.length }));
  if (logs.length) return { logs, boxes: all, programs: [], projects };
  const found = here(dir, projects);
  if (found.length > 1) return { logs: [], boxes: all, programs: [], projects: found, choose: true };
  const local = await programs(dir), taken = new Set(local.map((p) => p.log));
  const files = logFiles(dir).filter((f) => !taken.has(f.path)).sort((a, b) => b.at - a.at).slice(0, 10);
  return {
    logs: [
      ...found.map((p) => ({ project: p.name })),
      ...local.filter((p) => p.log).map((p) => ({ port: p.port, as: p.name })),
      ...files.map((f) => ({ file: f.path, as: basename(f.path, ".log") })),
    ],
    boxes: all, programs: local, projects, choose: !found.length && !local.length && !files.length,
  };
}

// ── what can be read of it ───────────────────────────────────────────────────────────────────────

const ways = ({ command = "", env = "", port }) => [
  ...(/\bOTEL_/.test(env) ? ["it is set up for OpenTelemetry: point OTEL_EXPORTER_OTLP_ENDPOINT at port 4780, protocol http/protobuf"] : []),
  ...(/\bnode\b/.test(command) ? ["start it with: node --import architura/auto ..."] : []),
  ...(/uvicorn|hypercorn|daphne|fastapi/.test(command) ? ["add one line: app.add_middleware(Architura, name=...)"] : []),
  ...(port ? [`architura --proxy ${port < 55_000 ? port + 10_000 : port - 10_000}=http://localhost:${port}, then use that port`] : []),
  "or log its requests in the standard format, in any language: FORMAT.md",
];

const standard = (r) => { const s = stepOf(r); return s && typeof s === "object" && !validate(s).length ? s : null; };

function connections(records, rules) {
  const steps = new Steps(), infer = new Infer(steps, { rules });
  let swept = 0;
  for (const r of records) { const s = standard(r); if (s) steps.add(toStep(s, r)); else infer.handle(r); if (r.ts - swept > 1000) { swept = r.ts; infer.sweep(r.ts); } }
  infer.sweep((records.at(-1)?.ts ?? 0) + 60_000);
  // times are rounded in logs, so now and then a call looks as if it went the other way
  const back = (l) => infer.links.get(`${l.to}\n${l.from}`)?.count ?? 0;
  for (const t of steps.traces) for (const h of t.hops) if (!t.inferred && h.from !== h.block) infer.link(h.from, h.block, h.stage, "");
  return [...infer.links.values()].filter((l) => l.from !== "user" && back(l) < 20 * l.count).map(({ from, to }) => ({ from, to }));
}

/** Reads a sample of every source and says, service by service, how well that went. */
export async function study(found, { lines = 2000 } = {}) {
  const list = await find(found.logs), services = new Map(), records = [];
  await Promise.all(list.map(async (s) => {
    const box = found.boxes.find((b) => b.id === s.id);
    const read = await sample(s, lines).catch(() => []);
    if (!services.has(s.src)) services.set(s.src, { name: s.src, box, lines: 0, requests: 0, timed: 0, ids: 0, unread: [], known: [] });
    for (const r of read) records.push(r);
  }));
  records.sort((a, b) => a.ts - b.ts);
  const calls = [];
  for (const r of records) {
    if (!services.has(r.src)) services.set(r.src, { name: r.src, lines: 0, requests: 0, timed: 0, ids: 0, unread: [], known: [] }); // a log store names its own
    const s = services.get(r.src), own = standard(r), f = own ? { type: "served", ms: own.ms ?? 0, trace: own.trace } : understand(r);
    s.lines++;
    if (own) s.standard = (s.standard ?? 0) + 1;
    if (!f) { if (!monitored(r.text)) s.unread.push(r); continue; }
    s.known.push(r);
    if (f.type === "called") calls.push({ ...f, t1: r.ts });
    if (f.type === "served" || f.type === "job") { s.requests++; if (f.ms != null) s.timed++; if (f.trace) s.ids++; }
    else if (f.type === "called") s.requests++, s.timed += f.ms != null, s.ids += !!f.trace;
  }
  // a busy service fills its sample sooner: only the time that all samples cover shows who calls whom
  const start = Math.max(0, ...[...services.values()].filter((s) => s.lines >= lines).map((s) => Math.min(...s.known.concat(s.unread).map((r) => r.ts))));
  const rules = [];
  for (const s of services.values()) {
    if (s.box && STORE.test(s.box.image)) { s.store = true; continue; }
    rules.push(...learn(s.name, s.unread, { calls: calls.filter((c) => c.to === s.name), known: s.known }));
  }
  const sure = rules.filter((r) => r.sure), called = new Set(calls.map((c) => c.to)), gaps = [];
  for (const s of services.values()) {
    s.learned = sure.filter((r) => r.from === s.name).reduce((n, r) => n + r.lines, 0);
    s.state = s.store ? "store" : s.requests || s.learned ? "read" : s.lines ? "unreadable" : "silent";
    if (s.state === "read" || s.state === "store") continue;
    const about = s.box ? (await run("docker", ["inspect", s.box.id, "--format", '{{json .Config.Entrypoint}} {{json .Config.Cmd}}\t{{range .Config.Env}}{{index (split . "=") 0}} {{end}}'])).split("\t") : [];
    const wanted = called.has(s.name) || !!s.box?.port;
    gaps.push({ service: s.name, why: s.lines ? "its lines name no request" : "it logs nothing", wanted, seen: called.has(s.name), ways: ways({ command: about[0], env: about[1], port: s.box?.port }) });
  }
  for (const p of found.programs.filter((p) => !p.log)) gaps.push({ service: p.name, why: `it listens on port ${p.port} and logs to a terminal`, wanted: true, seen: called.has(p.name), ways: ways(p) });
  return {
    services: [...services.values()].map((s) => ({ name: s.name, state: s.state, lines: s.lines, requests: s.requests, timed: s.timed, ids: s.ids, standard: s.standard ?? 0, learned: s.learned, unread: s.store ? 0 : s.unread.length - s.learned, patterns: s.store ? [] : kinds(s.unread.filter((r) => !r.json && !sure.some((q) => q.from === s.name && q.match.test(r.text)))).slice(0, 5).map((k) => ({ lines: k.lines.length, pattern: k.pattern.slice(0, 200) })) })).sort((a, b) => a.name.localeCompare(b.name)),
    rules, gaps, connections: connections(records.filter((r) => r.ts >= start || understand(r)?.type === "link"), sure),
  };
}

// ── what to tell and what to write ───────────────────────────────────────────────────────────────

const rule = (r) => `{ from: ${JSON.stringify(r.from)}, match: ${r.match}${r.path ? `, method: ${JSON.stringify(r.method)}, path: ${JSON.stringify(r.path)}` : ""} }`;

export function configText(found, { rules }, dir = process.cwd()) {
  const name = found.logs.find((l) => l.project)?.project ?? basename(dir);
  const plain = (l) => ({ ...l, ...(l.file && inside(l.file, dir) ? { file: `./${relative(dir, l.file).split(sep).join("/")}` } : {}) });
  const sure = rules.filter((r) => r.sure), maybe = rules.filter((r) => !r.sure);
  return [
    "// Written by `architura connect`. Everything here can be changed; the README says what else fits in.",
    "export default {",
    `  name: ${JSON.stringify(name)},`,
    "  logs: [", ...found.logs.map((l) => `    ${JSON.stringify(plain(l))},`), "  ],",
    ...(rules.length ? ["  rules: ["] : []),
    ...sure.flatMap((r) => [`    // learned: ${r.matched} of ${r.seen} such lines were written while ${r.method} ${r.path} was called${r.assumedMs ? "; the number is taken as milliseconds" : ""}`, `    ${rule(r)},`]),
    ...(maybe.length ? ["    // these lines carry a time, but may not be requests: take the slashes away if they are"] : []),
    ...maybe.map((r) => `    // ${rule(r)},`),
    ...(rules.length ? ["  ],"] : []),
    "};", "",
  ].join("\n");
}

const pct = (n, of) => (of ? Math.round((100 * n) / of) : 0);
export function report({ services, rules, gaps, connections: links }) {
  const wide = Math.max(8, ...services.map((s) => s.name.length)) + 2, out = [];
  for (const s of services) {
    const n = s.requests + s.learned;
    const text = { store: "a store, shown through the services that use it", silent: "logs nothing", unreadable: `${s.lines} lines, none about a request` }[s.state]
      ?? `${n} requests and calls, ${pct(s.timed + s.learned, n)}% with a time${s.ids ? `, ${pct(s.ids, n)}% with a request id` : ""}${s.standard ? `; ${s.standard} in the standard format` : ""}${s.learned ? `; ${s.learned} by a learned format` : ""}`;
    out.push(`  ${s.state === "read" || s.state === "store" ? "ok" : "--"}  ${s.name.padEnd(wide)}${text}`);
  }
  if (links.length) out.push("", `Connections: ${links.slice(0, 20).map((l) => `${l.from} > ${l.to}`).join(", ")}${links.length > 20 ? `, and ${links.length - 20} more` : ""}`);
  const sure = rules.filter((r) => r.sure), maybe = rules.length - sure.length;
  if (sure.length) out.push("", "Learned:", ...sure.map((r) => `  ${r.from}: "${r.pattern.slice(0, 100)}" is ${r.method} ${r.path} (${r.matched} of ${r.seen} lines fit a call)`));
  if (maybe) out.push("", `${maybe} more kind${maybe > 1 ? "s" : ""} of line carr${maybe > 1 ? "y" : "ies"} a time but may not be requests. They are in the config, switched off.`);
  const wanted = gaps.filter((g) => g.wanted), rest = gaps.filter((g) => !g.wanted);
  if (wanted.length) out.push("", "Not seen from the inside:", ...wanted.flatMap((g) => [`  ${g.service}: ${g.why}${g.seen ? "; it is shown through its callers" : ""}`, ...g.ways.map((w) => `      ${w}`)]));
  if (rest.length) out.push("", `Nothing calls ${rest.map((g) => g.service).join(", ")} and no request is logged there; fine for a tool or a one-off job.`);
  return out.join("\n");
}

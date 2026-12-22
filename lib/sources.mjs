// Log lines of the system, read-only. A source is one of
//   { container: "my-api" }         a container by name
//   { compose: "project/service" }  a container of a compose project
//   { project: "my-stack" }         every container of a compose project
//   { file: "/var/log/app.log" }    a file
//   { port: 8010 }                  the log file of the program that listens on a port
//   { command: "journalctl -f -u my-app" }   any program that prints lines: kubectl, stern, ...
//   { loki: "http://loki:3100", query: '{app="shop"}' }          Grafana Loki
//   { elastic: "http://es:9200", index: "logs-*", apiKey? } Elasticsearch, OpenSearch
// with `as`, the name the lines carry. A container with the label `architura.as=<name>` is read
// without any configuration.

import { execFile, spawn } from "node:child_process";
import { createReadStream, existsSync, statSync } from "node:fs";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { parseDocker, parseHost, shipped } from "./parse.mjs";

const run = promisify(execFile);

async function containers(wanted) {
  let stdout;
  try {
    ({ stdout } = await run("docker", ["ps", "--format", '{{.ID}}\t{{.Names}}\t{{.Label "com.docker.compose.project"}}/{{.Label "com.docker.compose.service"}}\t{{.Label "architura.as"}}']));
  } catch (err) {
    if (wanted.length) throw err;
    return [];
  }
  return stdout.trim().split("\n").filter(Boolean).map((l) => l.split("\t")).map(([id, name, compose, label]) => {
    const hit = wanted.find((w) => w.container === name || w.compose === compose || (w.project && compose.startsWith(`${w.project}/`)));
    return { key: id, id, name, src: label || (hit && (hit.as ?? (compose.split("/")[1] || name))) };
  }).filter((c) => c.src);
}

async function logOfPort(port) {
  try {
    const pid = (await run("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"])).stdout.trim().split("\n")[0];
    if (!pid) return null;
    const { stdout } = await run("lsof", ["-p", pid, "-a", "-d", "1", "-Fn"]);
    const path = /^n(\/.*)$/m.exec(stdout)?.[1];
    return path && existsSync(path) && statSync(path).isFile() ? path : null;
  } catch { return null; }
}

export async function find(logs = []) {
  const files = logs.filter((l) => l.file || l.port).map(async (l) => {
    const path = l.file ?? await logOfPort(l.port);
    return path && existsSync(path) ? { key: path, path, src: l.as ?? path.split("/").at(-1), name: l.port ? `port ${l.port}` : path } : null;
  });
  for (const l of logs) {
    const at = l.command ?? l.loki ?? l.elastic;
    if (at) files.push({ ...l, key: `${at} ${l.query ?? l.index ?? ""}`, src: l.as ?? (l.command ? at.split(/\s+/)[0] : "logs"), name: at.replace(/\/\/[^@/]*@/, "//") });
  }
  const [boxes, ...rest] = await Promise.all([containers(logs.filter((l) => l.container || l.compose || l.project)), ...files]);
  return [...boxes, ...rest.filter(Boolean)];
}

const reader = (s) => (s.id ? (l) => parseDocker(l, s.src) : (l) => parseHost(l, s.src));

export async function history(list, sinceMs) {
  const out = [];
  const collect = async (stream, parse) => {
    for await (const line of createInterface({ input: stream })) {
      const rec = parse(line);
      if (rec && rec.ts >= sinceMs) out.push(rec);
    }
  };
  await Promise.all(list.flatMap((s) => {
    if (s.command) return []; // starts now
    if (s.loki || s.elastic) return [ask(s, sinceMs).then((l) => out.push(...l)).catch((err) => console.error(`${s.name}: ${err.message}`))];
    if (!s.id) return [collect(createReadStream(s.path), reader(s))];
    const p = spawn("docker", ["logs", "-t", "--since", new Date(sinceMs).toISOString(), s.id]);
    return [collect(p.stdout, reader(s)), collect(p.stderr, reader(s))];
  }));
  return out.sort((a, b) => a.ts - b.ts);
}

/** The last lines of a source, to see what they look like. A command is followed for a few seconds. */
export async function sample(s, max = 2000, waitMs = 5000) {
  if (s.loki || s.elastic) return (await ask(s, Date.now() - 3600_000)).slice(-max);
  const parse = reader(s), out = [];
  const child = s.command ? spawn("sh", ["-c", s.command], { stdio: ["ignore", "pipe", "pipe"], detached: true })
    : s.id ? spawn("docker", ["logs", "-t", "--tail", String(max), s.id]) : spawn("tail", ["-n", String(max), s.path]);
  for (const stream of [child.stdout, child.stderr]) createInterface({ input: stream }).on("line", (l) => { const rec = parse(l); if (rec) out.push(rec); });
  const timer = setTimeout(() => { try { if (s.command) process.kill(-child.pid); else child.kill(); } catch { /* it ended by itself */ } }, s.command ? waitMs : 20_000);
  await new Promise((ok, no) => { child.on("error", no); child.on("close", ok); }).finally(() => clearTimeout(timer));
  return out.sort((a, b) => a.ts - b.ts).slice(-max);
}

/** Lines newer than `sinceMs` from a log store. */
async function ask(s, sinceMs) {
  const headers = { ...s.headers };
  if (s.elastic && s.apiKey) headers.authorization = `ApiKey ${s.apiKey}`;
  const get = async (url, body) => {
    const res = await fetch(url, { headers: body ? { ...headers, "content-type": "application/json" } : headers, method: body ? "POST" : "GET", body: body && JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  };
  if (s.loki) {
    const q = new URLSearchParams({ query: s.query ?? '{job=~".+"}', start: String(Math.floor(sinceMs * 1000 + 1)) + "000", limit: "5000", direction: "forward" });
    const { data } = await get(`${s.loki.replace(/\/$/, "")}/loki/api/v1/query_range?${q}`);
    return data.result.flatMap(({ stream: l, values }) => values.map(([ns, line]) => shipped({ ts: Number(BigInt(ns) / 1000n) / 1000, line, src: l.service_name ?? l.app ?? l.container ?? l.job ?? s.src }))).sort((a, b) => a.ts - b.ts);
  }
  const { hits } = await get(`${s.elastic.replace(/\/$/, "")}/${encodeURIComponent(s.index ?? "logs-*")}/_search`, {
    size: 5000, sort: [{ "@timestamp": "asc" }], query: { range: { "@timestamp": { gt: new Date(sinceMs).toISOString() } } },
  });
  return hits.hits.map((h) => shipped({ fields: h._source, src: s.src }));
}

/** Follow one source; `onEnd` fires when it stops (container replaced, program gone). */
export function follow(s, sinceMs, onRecord, onEnd) {
  if (s.loki || s.elastic) {
    let last = sinceMs, stopped = false, failed = false;
    const poll = async () => {
      try {
        for (const rec of await ask(s, last)) { last = Math.max(last, rec.ts); onRecord(rec); }
        failed = false;
      } catch (err) { if (!failed) console.error(`${s.name}: ${err.message}`); failed = true; }
      if (!stopped) setTimeout(poll, s.everyMs ?? 1000);
    };
    poll();
    return () => { stopped = true; };
  }
  const child = s.command ? spawn("sh", ["-c", s.command], { stdio: ["ignore", "pipe", "pipe"] }) : s.id ? spawn("docker", ["logs", "-f", "-t", "--since", new Date(sinceMs).toISOString(), s.id]) : spawn("tail", ["-n", "0", "-F", s.path]);
  const parse = reader(s);
  for (const stream of [child.stdout, child.stderr]) {
    createInterface({ input: stream }).on("line", (line) => {
      const rec = parse(line);
      if (rec && rec.ts > sinceMs) onRecord(rec);
    });
  }
  child.on("error", onEnd);
  child.on("close", onEnd);
  return () => child.kill();
}

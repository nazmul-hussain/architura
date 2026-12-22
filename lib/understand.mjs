// One log line -> what it says happened, for the formats most systems write: JSON (any field
// names in common use), key=value, web server access lines, HTTP client lines, SQL with a time.
//   served: this service answered a request      called: this service called another block
//   link:   this service is set up to use a block

const NAMES = {
  trace: ["trace_id", "traceid", "trace.id", "request_id", "requestid", "req_id", "reqid", "correlation_id", "correlationid", "x_request_id", "x-request-id", "req.id"],
  service: ["service.name", "service", "service_name", "app", "application"],
  method: ["method", "http.method", "http.request.method", "request_method", "req.method", "request.method", "verb"],
  path: ["path", "url.path", "uri", "request_uri", "http.target", "http.route", "route", "url", "http.url", "req.url", "request.url", "request.path", "request.uri"],
  status: ["status", "status_code", "statuscode", "http.status_code", "http.response.status_code", "res.statuscode", "response.status", "response.status_code", "response_code", "code"],
  to: ["upstream", "peer", "peer.service", "target", "upstream_addr", "destination", "server.address", "remote_service"],
  sql: ["sql", "query", "statement", "db.statement", "db.query.text"],
  error: ["error.code", "err.code", "error", "err", "error.message", "err.message", "exception", "reason"],
  level: ["level", "severity", "lvl", "log.level"],
  message: ["message", "msg", "event", "log"],
};
const MS = ["duration_ms", "durationms", "elapsed_ms", "elapsedms", "latency_ms", "latencyms", "response_time_ms", "responsetime", "took_ms", "ms", "duration", "elapsed", "latency", "took", "response_time", "time_taken"];
const SECONDS = ["request_time", "upstream_response_time", "duration_s", "duration_seconds", "elapsed_seconds", "latency_seconds"];
const VERB = "GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS";
const QUIET = /\/(health|healthz|livez|readyz|ready|live|ping|metrics|favicon\.ico)\/?$|\/_next\/|\.(js|css|png|svg|ico|woff2?|map)$/i;
const DEPENDENCY = /\b(postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|kafka|nats|memcached|clickhouse)(?:\+\w+)?:\/\/(?:[^@\s/]*@)?([\w.-]+)?/i;

/** A line about a health check or a file of the page: understood, and left out on purpose. */
export const monitored = (text) => new RegExp(`\\b(${VERB})\\b`).test(text) && text.split(/[\s"']+/).some((w) => w.includes("/") && QUIET.test(w.replace(/[?#].*/, "")));

function flatten(o, prefix = "", out = {}, depth = 0) {
  for (const [k, v] of Object.entries(o)) {
    const key = (prefix + k).toLowerCase();
    if (v && typeof v === "object" && !Array.isArray(v)) { if (depth < 2) flatten(v, `${key}.`, out, depth + 1); } else if (v != null) out[key] ??= v;
  }
  return out;
}
function keyValues(text) {
  const out = {};
  for (const m of text.matchAll(/(?:^|\s)([\w.-]+)=("(?:[^"\\]|\\.)*"|\S+)/g)) out[m[1].toLowerCase()] ??= m[2].replace(/^"|"$/g, "");
  return out;
}
const FAILED = /\b(fail(?:ed|ure)?|refused|unreachable|timed? ?out|reset|ECONN\w+|ENOTFOUND|ETIMEDOUT|\w*(?:Error|Timeout|Exception))\b/i;
const get = (f, names) => { for (const n of names) if (f[n] != null && f[n] !== "") return f[n]; };

export function millis(v, seconds = false) {
  if (typeof v === "number") return seconds ? v * 1000 : v;
  const m = /^\s*([\d.]+)\s*(ns|us|µs|ms|s|sec|seconds|m)?\s*$/.exec(String(v ?? ""));
  if (!m) return null;
  const unit = m[2] ?? (seconds ? "s" : "ms");
  return Number(m[1]) * ({ ns: 1e-6, us: 1e-3, "µs": 1e-3, ms: 1, s: 1000, sec: 1000, seconds: 1000, m: 60000 }[unit]);
}

/** Ids out of a path, so that the same call has the same name every time. */
export const shape = (path) => String(path).replace(/[?#].*$/, "").split("/").map((p) => (/^\d+$|^[0-9a-f-]{16,}$|^(?=.*\d)[\w-]{16,}$|^[a-z]{1,4}_(?=\w*\d)\w{8,}$|…|\.\.\./i.test(p) ? ":id" : p)).join("/").slice(0, 100) || "/";

/** Host of a URL -> block name. Containers call each other by name; the port only matters on one machine. */
function host(url) {
  try {
    const u = new URL(url);
    return /^(localhost|127\.0\.0\.1|host\.docker\.internal|\[::1\])$/.test(u.hostname) ? `localhost:${u.port || 80}` : u.hostname;
  } catch { return null; }
}

const verdict = (status) => (Number(status) >= 100 && Number(status) < 600 ? Number(status) : null);

function fromRule(rec, rules) {
  for (const r of rules) {
    if (r.from && r.from !== rec.src) continue;
    const m = r.match.exec(rec.text);
    if (!m) continue;
    if (r.skip) return { type: "skip" };
    const g = { ...m.groups }, { match, skip, ...fixed } = r;
    const f = { ...g, ...fixed };
    const status = verdict(f.status), ms = millis(f.ms) ?? (f.seconds != null ? millis(f.seconds, true) : null);
    return { type: f.to || f.type === "called" ? "called" : f.type ?? "served", service: f.block ?? rec.src, to: f.to, name: f.name ?? (f.method ? `${f.method} ${shape(f.path ?? "/")}` : rec.text.slice(0, 60)), kind: f.kind, ms, status, error: f.error, trace: f.trace, ...(f.path ? { method: f.method ?? "GET", path: f.path } : {}) };
  }
  return null;
}

export function understand(rec, rules = []) {
  const ruled = rules.length ? fromRule(rec, rules) : null;
  if (ruled) return ruled.type === "skip" ? null : ruled;
  const f = rec.json ? flatten(rec.json) : keyValues(rec.text);
  const text = rec.json ? String(get(f, NAMES.message) ?? "") : rec.text;
  const service = String(rec.json ? get(f, NAMES.service) ?? rec.src : rec.src);
  const trace = get(f, NAMES.trace), base = { service, trace: trace != null ? String(trace) : undefined };
  let ms = null;
  for (const n of SECONDS) if (ms == null && f[n] != null) ms = millis(f[n], true);
  for (const n of MS) if (ms == null && f[n] != null) ms = millis(f[n]);
  ms ??= millis(/(?:\bin|took|duration[:=]?|elapsed[:=]?|\()\s*([\d.]+\s?(?:ms|µs|us|s))\b/i.exec(text)?.[1]);

  // a call to another address: "HTTP Request: POST http://search:8000/find "HTTP/1.1 200 OK""
  let m = new RegExp(`\\b(${VERB})\\b[\\s:]+"?(https?://[^\\s"']+)"?(.*)$`).exec(text);
  if (m) {
    const to = host(m[2]), path = m[2].replace(/^https?:\/\/[^/]+/, "") || "/";
    if (!to || QUIET.test(path.replace(/\?.*/, ""))) return null;
    const code = verdict(/(?:HTTP\/[\d.]+["\s]+|\b(?:status|returned|->|=>)\D{0,4}|\s)(\d{3})\b/.exec(m[3])?.[1] ?? get(f, NAMES.status));
    // it never got an answer: the other side is down, or too slow
    const error = code == null && FAILED.test(m[3]) ? m[3].replace(/^[\s:,-]+(?:failed: )?/, "").slice(0, 80) : undefined;
    return { ...base, type: "called", to, kind: "http", method: m[1], path, name: `${m[1]} ${shape(path)}`, ms, status: code, error };
  }
  // SQL written by the application, with or without a time
  const sql = get(f, NAMES.sql) ?? /\b((?:SELECT\s.+?\sFROM|INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+["`\w.]+)/is.exec(text)?.[1];
  const s = sql && /\b(SELECT|INSERT|UPDATE|DELETE)\b/i.exec(sql) && /\b(?:FROM|INTO|UPDATE)\s+["`]?([\w.]+)/i.exec(sql);
  if (s && ms != null) return { ...base, type: "called", to: String(f["db.system"] ?? "database"), kind: "db", name: `${/\b(SELECT|INSERT|UPDATE|DELETE)\b/i.exec(sql)[1].toUpperCase()} ${s[1]}`, ms, status: null };

  // a request this service answered
  const method = get(f, NAMES.method), rawPath = get(f, NAMES.path), status = verdict(get(f, NAMES.status));
  if (rec.json || (method && rawPath)) {
    if (method && rawPath && new RegExp(`^(${VERB})$`, "i").test(method)) {
      const path = String(rawPath).replace(/^https?:\/\/[^/]+/, "") || "/", verb = String(method).toUpperCase();
      if (QUIET.test(path.replace(/\?.*/, ""))) return null;
      const broken = status == null && /^https?:/.test(rawPath) && (get(f, NAMES.error) != null || /^(error|fatal|critical|[5-6]0)$/i.test(get(f, NAMES.level) ?? "") || FAILED.test(text));
      if (broken) return { ...base, type: "called", to: host(rawPath) ?? "unknown", kind: "http", method: verb, path, name: `${verb} ${shape(path)}`, ms, status, error: String(get(f, NAMES.error) ?? text).slice(0, 80) };
      const outside = /^https?:/.test(rawPath) && /client|outgoing|upstream|request to|call/i.test(`${text} ${f.kind ?? ""} ${f.direction ?? ""}`) ? host(rawPath) : null;
      const to = outside ?? get(f, NAMES.to);
      if (to) return { ...base, type: "called", to: host(`http://${to}`) ?? String(to), kind: "http", method: verb, path, name: `${verb} ${shape(path)}`, ms, status };
      if (status != null || ms != null) return { ...base, type: "served", method: verb, path, name: `${verb} ${shape(path)}`, ms, status };
    }
  }
  m = new RegExp(`"?\\b(${VERB}) (/[^\\s"]*)(?: HTTP/[\\d.]+)?"?(.*)$`).exec(text);
  if (m) {
    const code = verdict(/^\D{0,12}(\d{3})\b/.exec(m[3])?.[1] ?? get(f, NAMES.status));
    if (code != null && !QUIET.test(m[2].replace(/\?.*/, ""))) {
      // nginx "$request_time" and similar: a bare number of seconds or milliseconds at the end
      const tail = ms ?? millis(/\s([\d.]+ ?(?:ms|µs))\b/.exec(m[3])?.[1]) ?? (/HTTP\/[\d.]+"/.test(text) && /\s(\d+\.\d{3})$/.test(text) ? Number(/(\d+\.\d{3})$/.exec(text)[1]) * 1000 : null);
      return { ...base, type: "served", method: m[1], path: m[2], name: `${m[1]} ${shape(m[2])}`, ms: tail, status: code };
    }
    return null;
  }
  m = /"WebSocket (\/[^\s"]*)"? \[accepted\]|"GET (\/\S*) HTTP\/[\d.]+" 101\b/.exec(text);
  if (m) return { ...base, type: "socket", name: `WebSocket ${shape(m[1] ?? m[2])}`, ms: null, status: null };
  // background jobs: "Task app.send[id] succeeded in 0.12s"
  m = /\b(?:Task|Job)\s+([\w.:-]+)(?:\[[^\]]*\])?\s+(succeeded|completed|finished|done|failed|raised)\b/i.exec(text);
  if (m) return { ...base, type: "job", name: m[1].split(".").at(-1).replaceAll("_", " "), ms: ms ?? 0, status: null, error: /failed|raised/i.test(m[2]) ? "failed" : undefined };
  // "redis HGETALL" with a time
  m = ms != null && /^(redis|memcached|postgres(?:ql)?|mysql|mongo(?:db)?|kafka|rabbitmq|elasticsearch|opensearch|s3)\b[\s:.]+([a-z]\w*)/i.exec(String(get(f, NAMES.message) ?? text));
  if (m) return { ...base, type: "called", to: m[1].toLowerCase(), kind: /redis|memcached/i.test(m[1]) ? "cache" : /kafka|rabbit/i.test(m[1]) ? "queue" : "db", name: `${m[1]} ${m[2]}`, ms, status: null };
  m = DEPENDENCY.exec(text);
  if (m) return { ...base, type: "link", to: m[2] && !/^(localhost|127|host\.docker)/.test(m[2]) ? m[2] : m[1].toLowerCase().replace(/\+.*/, ""), kind: /redis|memcached/i.test(m[1]) ? "cache" : /amqp|kafka|nats/i.test(m[1]) ? "queue" : "db" };
  // any other line that names a request and a time is a step of that request
  if (trace != null && ms != null && text) return { ...base, type: "served", name: text.replace(/\d+/g, "#").slice(0, 60), ms, status: null };
  return null;
}

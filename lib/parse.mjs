// One raw log line -> { ts, src, text, json }. Nothing here knows about turns.

const DOCKER_TS = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d+)Z (.*)$/s;
const HOST_TS = /^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d),(\d+)\s*-?\s*(.*)$/s;
const PY_PREFIX = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d,\d+ /;

/** Docker nanosecond UTC stamp -> epoch milliseconds with a fraction. */
export function dockerTime(stamp) {
  const [head, frac] = stamp.split(".");
  return Date.parse(head + "Z") + Number("0." + frac) * 1000;
}

/** Keys, tokens and e-mail addresses never reach the browser. */
export function mask(text) {
  return text
    .replace(/\b([a-z]{2,6}_(?:live|test|sites|prod))_[A-Za-z0-9_-]+/g, "$1_…")
    .replace(/\b(sk|pk|ghp|xox[a-z])[-_][A-Za-z0-9_-]{12,}/g, "$1-…")
    .replace(/eyJ[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*/g, "<token>")
    .replace(/([?&](?:token|key|signature|X-Amz-[A-Za-z]+)=)[^&\s"]+/gi, "$1…")
    .replace(/(Bearer|Credential=)\s*\S+/gi, "$1 …")
    .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, "<email>");
}

export function parseDocker(line, src) {
  const m = DOCKER_TS.exec(line);
  if (!m) return null;
  const text = m[2].replace(PY_PREFIX, "");
  let json = null;
  if (text.startsWith("{")) {
    try { json = JSON.parse(text); } catch { /* a cut-off line stays text */ }
  }
  return { ts: dockerTime(m[1]), src, text: mask(text), json };
}

const MONTHS = "JanFebMarAprMayJunJulAugSepOctNovDec";
/** The time written in a line: ISO, "2026-12-22 10:00:00,123" (this machine's zone) or a web server's. */
function timeIn(line) {
  let m = /(\d{4}-\d\d-\d\d)[T ](\d\d:\d\d:\d\d)(?:[.,](\d{1,9}))?\s?(Z|[+-]\d\d:?\d\d)?/.exec(line.slice(0, 80));
  if (m) return Date.parse(`${m[1]}T${m[2]}${(m[4] ?? "").replace(/^([+-]\d\d)(\d\d)$/, "$1:$2")}`) + Number(`0.${m[3] ?? 0}`) * 1000;
  m = /\[(\d\d)\/(\w{3})\/(\d{4}):(\d\d:\d\d:\d\d) ([+-]\d\d)(\d\d)\]/.exec(line);
  return m ? Date.parse(`${m[3]}-${String(MONTHS.indexOf(m[2]) / 3 + 1).padStart(2, "0")}-${m[1]}T${m[4]}${m[5]}:${m[6]}`) : NaN;
}

/** A line of a plain log file or of a program. Without a time of its own it happened now. */
export function parseHost(line, src) {
  if (!line.trim()) return null;
  let json = null;
  if (line.startsWith("{")) try { json = JSON.parse(line); } catch { /* not JSON */ }
  const field = json?.ts ?? json?.time ?? json?.timestamp ?? json?.["@timestamp"];
  const own = typeof field === "number" ? (field > 1e11 ? field : field * 1000) : field ? Date.parse(field) : json ? NaN : timeIn(line);
  const m = HOST_TS.exec(line);
  return { ts: own > 1e12 ? own : Date.now(), src, text: mask(m ? m[4] : line), json };
}

/** A record sent by a log tool: the line and its labels, in whatever fields the tool uses. */
export function shipped({ ts, line, fields, src }) {
  const f = fields ?? {};
  let text = line ?? f.message ?? f.log ?? f.msg ?? f.line ?? f.body ?? f.MESSAGE;
  if (typeof text !== "string") text = JSON.stringify(text ?? f);
  text = text.trimEnd();
  let json = null;
  if (text.startsWith("{")) try { json = JSON.parse(text); } catch { /* not JSON */ }
  const { message, log, msg, line: _, body, ...rest } = f;
  if (!json && ["architura", "method", "status", "path", "url", "duration", "duration_ms", "trace_id", "request_id", "http"].some((k) => k in rest)) json = f;
  const time = ts ?? f["@timestamp"] ?? f.timestamp ?? f.time ?? f.ts ?? f.date;
  const at = typeof time === "number" ? (time > 1e14 ? time / (time > 1e17 ? 1e6 : 1e3) : time > 1e11 ? time : time * 1000) : Date.parse(time ?? "");
  const k = f.kubernetes ?? {}, name = (v) => (typeof v === "object" && v ? v.name : v);
  const from = f["service.name"] ?? name(f.service) ?? f.container_name ?? k.labels?.app ?? k.container_name ?? name(k.container) ?? name(f.container) ?? f.app ?? f._SYSTEMD_UNIT ?? src ?? "app";
  return { ts: Number.isFinite(at) ? at : Date.now(), src: String(from).replace(/^\//, ""), text: mask(text.replace(PY_PREFIX, "")), json };
}

/** A step written into a log line: anything, then `@aura {...}`. */
export function stepIn(text) {
  const i = text.indexOf("@aura {");
  if (i < 0) return null;
  try { return JSON.parse(text.slice(i + 6)); } catch { return null; }
}

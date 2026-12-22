// OpenTelemetry traces (OTLP over HTTP, protobuf or JSON) -> steps. A small reader of the few
// protobuf messages that a trace export uses, so nothing has to be installed.

function* fields(buf) {
  let i = 0;
  const varint = () => {
    let v = 0n, s = 0n;
    for (;;) { if (i >= buf.length || s > 63n) throw new Error("bad protobuf"); const b = buf[i++]; v |= BigInt(b & 127) << s; if (b < 128) return v; s += 7n; }
  };
  while (i < buf.length) {
    const tag = Number(varint()), type = tag & 7;
    if (type === 0) yield [tag >> 3, varint()];
    else if (type === 1) { if (i + 8 > buf.length) throw new Error("bad protobuf"); yield [tag >> 3, buf.subarray(i, i += 8)]; }
    else if (type === 2) { const n = Number(varint()); if (i + n > buf.length) throw new Error("bad protobuf"); yield [tag >> 3, buf.subarray(i, i += n)]; }
    else if (type === 5) { i += 4; } else throw new Error("bad protobuf");
  }
}
const str = (b) => b.toString("utf8");
function keyValue(buf) {
  let key = "", value;
  for (const [n, v] of fields(buf)) {
    if (n === 1) key = str(v);
    else if (n === 2) for (const [m, x] of fields(v)) value = m === 1 ? str(x) : m === 2 ? x !== 0n : m === 3 ? Number(BigInt.asIntN(64, x)) : m === 4 ? x.readDoubleLE() : value;
  }
  return [key, value];
}
const nanos = (v) => Number(BigInt(v) / 1000n) / 1000;

function readProto(body) {
  const spans = [];
  for (const [n, group] of fields(body)) {
    if (n !== 1) continue;
    const resource = {}, own = [];
    for (const [m, v] of fields(group)) {
      if (m === 1) { for (const [k, a] of fields(v)) if (k === 1) { const [key, value] = keyValue(a); resource[key] = value; } }
      else if (m === 2) for (const [k, raw] of fields(v)) if (k === 2) {
        const s = { attributes: {}, kind: 0, code: 0, message: "" };
        for (const [f, x] of fields(raw)) {
          if (f === 1) s.trace = x.toString("hex"); else if (f === 2) s.id = x.toString("hex"); else if (f === 4) s.parent = x.toString("hex");
          else if (f === 5) s.name = str(x); else if (f === 6) s.kind = Number(x); else if (f === 7) s.t0 = nanos(x.readBigUInt64LE()); else if (f === 8) s.t1 = nanos(x.readBigUInt64LE());
          else if (f === 9) { const [key, value] = keyValue(x); s.attributes[key] = value; }
          else if (f === 15) for (const [g, y] of fields(x)) { if (g === 2) s.message = str(y); else if (g === 3) s.code = Number(y); }
        }
        own.push(s);
      }
    }
    for (const s of own) spans.push({ ...s, resource });
  }
  return spans;
}

/** OTLP log records -> { ts, line, fields, src }. */
export function otlpLogs(body, contentType = "") {
  const out = [];
  if (contentType.includes("json")) {
    for (const r of JSON.parse(body).resourceLogs ?? []) {
      const resource = plain(r.resource?.attributes);
      for (const l of (r.scopeLogs ?? []).flatMap((s) => s.logRecords ?? [])) out.push({ ts: nanos(l.timeUnixNano || l.observedTimeUnixNano), line: l.body?.stringValue ?? "", fields: { ...plain(l.attributes), ...(l.traceId ? { trace_id: l.traceId } : {}) }, src: resource["service.name"] });
    }
    return out;
  }
  for (const [n, group] of fields(body)) {
    if (n !== 1) continue;
    let src; const own = [];
    for (const [m, v] of fields(group)) {
      if (m === 1) { for (const [k, a] of fields(v)) if (k === 1) { const [key, value] = keyValue(a); if (key === "service.name") src = value; } }
      else if (m === 2) for (const [k, raw] of fields(v)) if (k === 2) {
        const l = { fields: {}, line: "" };
        for (const [f, x] of fields(raw)) {
          if (f === 1 || (f === 11 && !l.ts)) l.ts = nanos(x.readBigUInt64LE());
          else if (f === 5) { for (const [g, y] of fields(x)) if (g === 1) l.line = str(y); }
          else if (f === 6) { const [key, value] = keyValue(x); l.fields[key] = value; }
          else if (f === 9 && x.length) l.fields.trace_id = x.toString("hex");
        }
        own.push(l);
      }
    }
    for (const l of own) out.push({ ...l, src });
  }
  return out;
}

/** Zipkin v2 JSON spans, which Jaeger and many libraries can also send. */
export function zipkinSteps(body) {
  const list = JSON.parse(body), split = new Map();
  // both sides of one call may share an id: the server side then gets its own, under the client's
  for (const s of list) if (s.shared) split.set(s, `${s.id}-server`);
  return list.filter((s) => s.traceId && s.id).map((s) => {
    const own = s.localEndpoint?.serviceName ?? "app", far = s.kind === "CLIENT" || s.kind === "PRODUCER" ? s.remoteEndpoint?.serviceName : null, tags = s.tags ?? {};
    const db = tags["db.system"] ?? (tags["sql.query"] ? "database" : null);
    return { trace: s.traceId, step: split.get(s) ?? s.id, parent: split.has(s) ? s.id : s.parentId, block: db ?? far ?? own, by: own, kind: db ? "db" : s.kind === "SERVER" || s.kind === "CONSUMER" ? "server" : far ? "http" : "default",
      name: s.name || own, at: (s.timestamp ?? 0) / 1000, ms: (s.duration ?? 0) / 1000, error: tags.error, detail: tags["http.status_code"] ? `HTTP ${tags["http.status_code"]}` : "" };
  }).filter((s) => s.at > 0).sort((a, b) => a.at - b.at);
}

const plain = (list = []) => Object.fromEntries(list.map(({ key, value = {} }) => [key, value.stringValue ?? value.boolValue ?? (value.intValue != null ? Number(value.intValue) : value.doubleValue)]));
const KINDS = { SPAN_KIND_SERVER: 2, SPAN_KIND_CLIENT: 3, SPAN_KIND_PRODUCER: 4, SPAN_KIND_CONSUMER: 5 };
function readJson(body) {
  return (JSON.parse(body).resourceSpans ?? []).flatMap((r) => {
    const resource = plain(r.resource?.attributes);
    return (r.scopeSpans ?? []).flatMap((g) => (g.spans ?? []).map((s) => ({
      trace: s.traceId, id: s.spanId, parent: s.parentSpanId, name: s.name, kind: KINDS[s.kind] ?? s.kind ?? 0,
      t0: nanos(s.startTimeUnixNano), t1: nanos(s.endTimeUnixNano), attributes: plain(s.attributes),
      code: s.status?.code === "STATUS_CODE_ERROR" ? 2 : s.status?.code ?? 0, message: s.status?.message ?? "", resource,
    })));
  });
}

/** Which block did the work: a database, an AI model or another host is a block of its own. */
function place(s) {
  const a = s.attributes, own = String(s.resource["service.name"] ?? "service").replace(/^unknown_service.*/, "app");
  const db = a["db.system.name"] ?? a["db.system"], ai = a["gen_ai.provider.name"] ?? a["gen_ai.system"], mq = a["messaging.system"];
  if (ai) return [String(ai), "ai"];
  if (db) return [String(db), /redis|memcached|valkey/.test(db) ? "cache" : "db"];
  if (mq && s.kind === 4) return [String(mq), "queue"];
  if (s.kind === 3) {
    const host = a["server.address"] ?? a["peer.service"] ?? a["net.peer.name"];
    return host ? [String(host), "http"] : [own, "default"];
  }
  return [own, s.kind === 2 || s.kind === 5 ? "server" : "default"];
}

export function otlpSteps(body, contentType = "") {
  const spans = contentType.includes("json") ? readJson(body) : readProto(body);
  return spans.filter((s) => s.trace && s.id && s.t0).map((s) => {
    const a = s.attributes, http = a["http.response.status_code"] ?? a["http.status_code"];
    const [block, kind] = place(s);
    const bad = s.code === 2 || http >= 400;
    return {
      trace: s.trace, step: s.id, parent: /^0*$/.test(s.parent ?? "") ? null : s.parent, block, kind, name: s.name || block, at: s.t0, ms: Math.max(0, (s.t1 || s.t0) - s.t0),
      by: String(s.resource["service.name"] ?? "app").replace(/^unknown_service.*/, "app"), status: bad ? "error" : "ok",
      error: bad ? (http ? `HTTP ${http}` : s.message || a["error.type"] || "error") : undefined,
      detail: http ? `HTTP ${http}` : a["gen_ai.request.model"] ?? "",
    };
  });
}

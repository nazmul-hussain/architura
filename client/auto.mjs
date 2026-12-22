// node --import architura/auto app.js : every request in and every call out, without code changes.

import http from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { begin, enabled, headers, here, parseParent, plainFetch, service } from "./index.mjs";

const own = new URL(process.env.ARCHITURA_URL ?? "http://localhost:4780").host;
const QUIET = /\/(health|healthz|livez|readyz|metrics|favicon\.ico)\/?(\?|$)/;
const AI = /(^|\.)(api\.anthropic\.com|api\.openai\.com|generativelanguage\.googleapis\.com|api\.mistral\.ai|openrouter\.ai)$/;
const label = (method, path) => `${method} ${path.replace(/\?.*$/, "").split("/").map((p) => (/^\d+$|^[0-9a-f-]{16,}$/i.test(p) ? ":id" : p)).join("/") || "/"}`;
const verdict = (code) => (code >= 400 ? { error: `HTTP ${code}` } : { detail: `HTTP ${code}` });

if (enabled) {
  const emit = http.Server.prototype.emit;
  http.Server.prototype.emit = https.Server.prototype.emit = function (event, req, res) {
    if (event !== "request" || QUIET.test(req.url)) return emit.apply(this, arguments);
    const { ctx, end } = begin(service, label(req.method, req.url), { kind: "server", parent: parseParent(req.headers.traceparent) ?? null });
    res.once("finish", () => end(verdict(res.statusCode)));
    res.once("close", () => end({ status: "cancelled" }));
    return here.run(ctx, () => emit.apply(this, arguments));
  };

  globalThis.fetch = async function (input, init) {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    if (url.host === own) return plainFetch(input, init);
    const method = (init?.method ?? input?.method ?? "GET").toUpperCase();
    const { ctx, end } = begin(url.host, label(method, url.pathname), { kind: AI.test(url.hostname) ? "ai" : "http", by: service });
    const all = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    if (!all.has("traceparent")) all.set("traceparent", headers(ctx).traceparent);
    try {
      const res = await plainFetch(input, { ...init, headers: all });
      end(verdict(res.status));
      return res;
    } catch (err) { end({ error: String(err?.cause?.code ?? err?.message ?? err) }); throw err; }
  };

  for (const mod of [http, https]) {
    const request = mod.request;
    mod.request = function (...args) {
      const req = request.apply(this, args);
      const host = String(req.getHeader("host") ?? req.host);
      if (host === own) return req;
      const { ctx, end } = begin(host, label(req.method, req.path), { kind: AI.test(host) ? "ai" : "http", by: service });
      if (!req.headersSent && !req.hasHeader("traceparent")) req.setHeader("traceparent", headers(ctx).traceparent);
      req.once("response", (res) => { end(verdict(res.statusCode)); });
      req.once("error", (err) => end({ error: err.code ?? err.message }));
      return req;
    };
    mod.get = function (...args) { const req = mod.request(...args); req.end(); return req; };
  }
  syncBuiltinESMExports();
}

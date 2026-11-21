// The one door of the backend: /api/* of the website, passed on to the services.
import { createServer } from "node:http";
import { randomBytes, randomUUID } from "node:crypto";

const CATALOG = "http://catalog:8000", CART = "http://cart:8080", ORDERS = "http://orders:8000";
const log = (o) => console.log(JSON.stringify({ level: "info", time: new Date().toISOString(), service: "gateway", ...o }));

async function call(rid, method, url, body) {
  const start = performance.now();
  let res;
  try {
    res = await fetch(url, { method, headers: { "content-type": "application/json", "x-request-id": rid }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(8000) });
  } catch (err) {
    log({ level: "error", request_id: rid, msg: "upstream failed", method, url, error: err.cause?.code ?? err.name });
    throw Object.assign(new Error("A part of the shop does not answer"), { code: 503 });
  }
  const data = await res.json();
  log({ request_id: rid, msg: "upstream response", upstream: new URL(url).hostname, method, url, status: res.status, duration_ms: Math.round((performance.now() - start) * 10) / 10 });
  if (!res.ok) throw Object.assign(new Error(typeof data.detail === "string" ? data.detail : "Please check what you entered"), { code: res.status === 422 ? 400 : res.status });
  return data;
}

async function fullCart(rid, id) {
  const { items } = await call(rid, "GET", `${CART}/carts/${id}`), ids = Object.keys(items);
  if (!ids.length) return { items: [], total: 0 };
  const products = await call(rid, "GET", `${CATALOG}/products?ids=${ids.join(",")}`);
  const lines = products.map((p) => ({ ...p, quantity: items[p.id] }));
  return { items: lines, total: lines.reduce((n, l) => n + l.price * l.quantity, 0) };
}

const seg = encodeURIComponent;
const ROUTES = [
  ["GET", /^\/api\/products$/, (r) => call(r.rid, "GET", `${CATALOG}/products?${new URLSearchParams({ series: r.query.get("series") ?? "", q: r.query.get("q") ?? "" })}`)],
  ["GET", /^\/api\/products\/([\w-]+)$/, async (r, slug) => {
    const product = await call(r.rid, "GET", `${CATALOG}/products/${seg(slug)}`);
    return { ...product, related: await call(r.rid, "GET", `${CATALOG}/products/${seg(slug)}/related`) };
  }],
  ["GET", /^\/api\/cart$/, (r) => fullCart(r.rid, r.cart)],
  ["PUT", /^\/api\/cart\/items\/(\d+)$/, async (r, id) => { await call(r.rid, "PUT", `${CART}/carts/${r.cart}/items/${id}`, { quantity: r.body.quantity }); return fullCart(r.rid, r.cart); }],
  ["POST", /^\/api\/orders$/, (r) => call(r.rid, "POST", `${ORDERS}/orders`, { ...r.body, cart: r.cart }), 201],
  ["GET", /^\/api\/orders\/(\w+)$/, (r, id) => call(r.rid, "GET", `${ORDERS}/orders/${seg(id)}`)],
  ["GET", /^\/api\/admin\/orders$/, (r) => call(r.rid, "GET", `${ORDERS}/orders`)],
  ["PATCH", /^\/api\/admin\/orders\/(\w+)$/, (r, id) => call(r.rid, "PATCH", `${ORDERS}/orders/${seg(id)}`, r.body)],
  ["PATCH", /^\/api\/admin\/products\/(\d+)$/, (r, id) => call(r.rid, "PATCH", `${CATALOG}/products/${id}`, r.body)],
];

createServer(async (req, res) => {
  const url = new URL(req.url, "http://x"), start = performance.now(), rid = randomUUID();
  const send = (code, data, headers = {}) => res.writeHead(code, { "content-type": "application/json", ...headers }).end(JSON.stringify(data));
  if (url.pathname === "/health") return send(200, { ok: true });
  res.on("finish", () => log({ request_id: rid, msg: "request completed", req: { method: req.method, url: req.url }, res: { statusCode: res.statusCode }, responseTime: Math.round(performance.now() - start) }));
  const known = /(?:^|;\s*)cart=([0-9a-f]{32})(?:;|$)/.exec(req.headers.cookie ?? "")?.[1], cart = known ?? randomBytes(16).toString("hex");
  const cookie = known ? {} : { "set-cookie": `cart=${cart}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000` };
  try {
    const route = ROUTES.find(([method, path]) => method === req.method && path.test(url.pathname));
    if (!route) return send(404, { error: "Not found" });
    let raw = "";
    for await (const c of req) if ((raw += c).length > 20_000) return send(413, { error: "Too large" });
    let body = {};
    try { if (raw) body = JSON.parse(raw); } catch { return send(400, { error: "Not JSON" }); }
    send(route[3] ?? 200, await route[2]({ rid, cart, body, query: url.searchParams }, ...route[1].exec(url.pathname).slice(1)), cookie);
  } catch (err) {
    if (!err.code) console.error(err);
    send(Number.isInteger(err.code) ? err.code : 500, { error: Number.isInteger(err.code) ? err.message : "Something went wrong" });
  }
}).listen(8080, () => log({ msg: "listening on 8080" }));

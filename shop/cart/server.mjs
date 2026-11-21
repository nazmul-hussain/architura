// Carts, kept in Redis for 30 days.
import { createServer } from "node:http";
import { connect } from "node:net";

const redis = new URL(process.env.REDIS_URL);
const log = (o) => console.log(Object.entries({ time: new Date().toISOString(), level: "info", service: "cart", ...o }).map(([k, v]) => `${k}=${/[\s="]/.test(v) ? JSON.stringify(v) : v}`).join(" "));

/** Enough of the Redis protocol for four commands; one short connection per call. */
const command = (...args) => new Promise((ok, no) => {
  const s = connect(Number(redis.port), redis.hostname), start = performance.now();
  let data = "";
  s.setTimeout(3000, () => s.destroy(new Error("redis timeout")));
  s.on("error", no);
  s.on("connect", () => s.write(`*${args.length}\r\n${args.map((a) => `$${Buffer.byteLength(String(a))}\r\n${a}\r\n`).join("")}`));
  s.on("data", (d) => {
    data += d;
    const lines = data.split("\r\n"), n = data[0] === "*" ? Number(lines[0].slice(1)) : 0;
    if (!data.endsWith("\r\n") || (n && lines.length < 2 + n * 2)) return;
    s.end();
    log({ msg: `redis ${args[0]}`, took: `${(performance.now() - start).toFixed(1)}ms` });
    if (data[0] === "-") no(new Error(lines[0])); else ok(data[0] === "*" ? lines.filter((_, i) => i && i % 2 === 0).slice(0, n) : lines[0].slice(1));
  });
});

createServer(async (req, res) => {
  const start = performance.now(), m = /^\/carts\/([0-9a-f]{32})(?:\/items\/(\d+))?$/.exec(req.url);
  const send = (code, data) => res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(data));
  res.on("finish", () => log({ msg: "handled", method: req.method, path: req.url, status: res.statusCode, duration: `${(performance.now() - start).toFixed(1)}ms`, ...(req.headers["x-request-id"] ? { request_id: req.headers["x-request-id"] } : {}) }));
  if (!m) return send(404, { detail: "Not found" });
  const key = `cart:${m[1]}`;
  try {
    if (req.method === "GET" && !m[2]) {
      const flat = await command("HGETALL", key);
      return send(200, { items: Object.fromEntries(flat.flatMap((v, i) => (i % 2 ? [] : [[v, Number(flat[i + 1])]]))) });
    }
    if (req.method === "DELETE" && !m[2]) { await command("DEL", key); return send(200, { items: {} }); }
    if (req.method === "PUT" && m[2]) {
      let raw = ""; for await (const c of req) raw += c;
      const { quantity } = JSON.parse(raw);
      if (!Number.isInteger(quantity) || quantity < 0 || quantity > 20) return send(400, { detail: "Between 0 and 20 of one print" });
      if (quantity) { await command("HSET", key, m[2], quantity); await command("EXPIRE", key, 2592000); } else await command("HDEL", key, m[2]);
      return send(200, { ok: true });
    }
    send(404, { detail: "Not found" });
  } catch (err) { log({ level: "error", msg: err.message }); send(500, { detail: "The cart is not available" }); }
}).listen(8080, () => log({ msg: "listening", store: redis.href }));

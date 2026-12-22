import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { advice } from "../lib/advice.mjs";
import { inspect, stepOf, toStep, validate } from "../lib/format.mjs";
import { Infer } from "../lib/infer.mjs";
import { learn } from "../lib/learn.mjs";
import { mask, parseHost, shipped } from "../lib/parse.mjs";
import { start } from "../lib/server.mjs";
import { Steps } from "../lib/steps.mjs";
import { covered, score } from "../lib/targets.mjs";
import { shape, understand } from "../lib/understand.mjs";
import { arrange, gather } from "../public/layout.js";
import { MIN_MS, toReal, toShown, warp } from "../public/player.js";

const rec = (text, src = "api", ts = 1e12) => ({ ts, src, text, json: text.startsWith("{") ? JSON.parse(text) : null });
const facts = (text, rules) => { const f = understand(rec(text), rules); return f && [f.type, f.service, f.to, f.name, f.ms, f.status]; };

test("common log formats are understood without rules", () => {
  assert.deepEqual(facts('1.2.3.4 - - [22/Dec/2026] "GET /shop/42 HTTP/1.1" 200 512 "-" "curl" 0.045'), ["served", "api", undefined, "GET /shop/:id", 45, 200]);
  assert.deepEqual(facts('INFO:  172.18.0.2:5000 - "POST /pay HTTP/1.1" 503 Service Unavailable'), ["served", "api", undefined, "POST /pay", null, 503]);
  assert.deepEqual(facts("GET /p 200 15ms"), ["served", "api", undefined, "GET /p", 15, 200]);
  assert.deepEqual(facts("level=info method=GET path=/cart status=200 duration=1.2s"), ["served", "api", undefined, "GET /cart", 1200, 200]);
  assert.deepEqual(facts('{"service":"web","req":{"method":"GET","url":"/v?x=1"},"res":{"statusCode":200},"responseTime":12}'), ["served", "web", undefined, "GET /v", 12, 200]);
  assert.deepEqual(facts('INFO httpx HTTP Request: POST http://search:8000/find "HTTP/1.1 200 OK"'), ["called", "api", "search", "POST /find", null, 200]);
  assert.deepEqual(facts("SELECT id FROM orders WHERE id = 1 (12.5ms)"), ["called", "api", "database", "SELECT orders", 12.5, null]);
  assert.deepEqual(facts("Connecting to redis://:secret@cache-1:6379/0")?.slice(0, 3), ["link", "api", "cache-1"]);
  for (const quiet of ["Server started", 'x "GET /healthz HTTP/1.1" 200 OK', ""]) assert.equal(facts(quiet), null);
});

test("one rule covers a format of your own", () => {
  const rules = [{ match: /^noise/, skip: true }, { match: /^PAY (?<name>\w+) took (?<ms>\d+) result=(?<status>\d+)/, block: "payments" }];
  assert.deepEqual(facts("PAY visa took 120 result=200", rules), ["served", "payments", undefined, "visa", 120, 200]);
  assert.equal(facts("noise GET /p 200 15ms", rules), null);
});

const infer = (lines) => {
  const steps = new Steps(), i = new Infer(steps), t = 1.7e12;
  for (const [at, src, text] of lines) { i.handle(rec(text, src, t + at)); i.sweep(t + at); }
  i.sweep(t + 1e6); steps.sweep(t + 1e6);
  return { steps, i, wires: [...i.links.values()].map((l) => `${l.from}>${l.to}`).sort() };
};

test("the architecture comes out of lines that share no id", () => {
  const { steps, wires } = infer([
    [100, "web", "level=info started"],
    [140, "stock", 'x "GET /stock/7 HTTP/1.1" 200 1 "-" "-" 0.030'],
    [142, "web", 'HTTP Request: GET http://stock:80/stock/7 "HTTP/1.1 200 OK"'],
    [200, "web", "method=POST path=/buy status=200 duration=100ms"],
  ]);
  assert.deepEqual(wires, ["user>web", "web>stock"]);
  assert.equal(steps.traces.length, 1);
  const [root, call] = steps.traces[0].hops;
  assert.equal(steps.traces[0].title, "POST /buy");
  assert.deepEqual([call.block, call.from, call.parent === root.id, Math.round(call.t1 - call.t0)], ["stock", "web", true, 30]);
});

test("a shared request id joins services; monitors and double lines disappear; a proxy passes on", () => {
  const joined = infer([
    [100, "b", '{"request_id":"r1","method":"GET","path":"/b","status":200,"duration_ms":20}'],
    [150, "a", '{"request_id":"r1","method":"GET","path":"/a","status":200,"duration_ms":100}'],
  ]);
  assert.deepEqual(joined.steps.traces.map((t) => [t.title, t.hops.length]), [["GET /a", 2]]);
  assert.equal(joined.steps.traces[0].hops[0].from, "a");
  const monitor = infer(Array.from({ length: 12 }, (_, n) => [n * 5000, "web", "GET /login 200 3ms"]));
  assert.equal(monitor.steps.traces.length, 0);
  const twice = infer([[100, "web", 'x "GET /p HTTP/1.1" 200 OK'], [101, "web", '{"method":"GET","path":"/p","status":200,"duration_ms":9}']]);
  assert.equal(twice.steps.traces.length, 1);
  assert.deepEqual(infer([[100, "app", "GET /x/list 200 20ms"], [103, "front", "GET /api/x/list 200 30ms"]]).wires, ["front>app", "user>front"]);
});

test("steps: a failure names the block it stopped at, waiting is not blamed, late steps join", () => {
  const s = new Steps();
  s.add({ trace: "t", step: "1", block: "web", name: "Buy", kind: "server", event: "start", at: 1000 });
  s.add({ trace: "t", step: "2", parent: "1", block: "bank", name: "Charge", event: "start", at: 1010 });
  s.add({ trace: "t", step: "2", event: "end", error: "declined", at: 1510 });
  s.add({ trace: "t", step: "1", event: "end", error: "HTTP 502", at: 1520 });
  const [t] = s.traces;
  assert.deepEqual([t.status, t.stoppedAt, t.reason, t.hops[0].selfMs], ["failed", "bank", "Charge: declined", 20]);
  s.add({ trace: "t", step: "3", parent: "1", block: "db", name: "Log", at: 1511, ms: 5 });
  assert.equal(t.hops[2].from, "web");
  assert.match(advice(s)[0].title, /fails/);
  assert.equal(s.add({ trace: "t" }), false);
});

test("scores, overlap, masking, names", () => {
  assert.equal(score(200, { good: 200, bad: 1000 }), 80);
  assert.equal(score(1000, { good: 200, bad: 1000 }), 30);
  assert.equal(covered(0, 10, [[1, 5], [3, 6], [9, 20]]), 6);
  const out = mask("wk_live_abcDEF123 sk-abcdefghijklmnop eyJhbGciOi.eyJzdWIi.sig a.person@example.com ?token=xyz");
  for (const secret of ["abcDEF123", "abcdefghijkl", "hbGciOi", "a.person", "xyz"]) assert.ok(!out.includes(secret), out);
  assert.equal(shape("/a/123/tools/get_order_status?x=1"), "/a/:id/tools/get_order_status");
  assert.equal(shipped({ fields: { log: "hi", container_name: "/api", date: 1.7e9 } }).src, "api");
  for (const line of ["  2026-12-22T10:00:00.500Z x", '1.1.1.1 - - [22/Dec/2026:12:00:00 +0200] "GET / HTTP/1.1" 200']) assert.equal(Math.floor(parseHost(line, "a").ts / 1000), Date.parse("2026-12-22T10:00:00Z") / 1000);
  assert.ok(Math.abs(parseHost("   indented, no time", "a").ts - Date.now()) < 1000);
  assert.equal(parseHost('{"time":"2026-12-22T00:00:00Z","msg":"x"}', "a").ts, Date.parse("2026-12-22T00:00:00Z"));
});

test("the map: columns by who calls whom, circles allowed, moved and hidden blocks respected", () => {
  const links = [["user", "web"], ["web", "api"], ["api", "db"], ["db", "api"], ["web", "db"]].map(([from, to]) => ({ from, to, count: 1 }));
  const { nodes, wires } = gather({ links, custom: { nodes: { db: { name: "Orders", at: [5, 6] }, api: {} } } }, []);
  const at = arrange(nodes, wires);
  assert.ok(at.user[0] < at.web[0] && at.web[0] < at.api[0]);
  assert.deepEqual(at.db.slice(0, 2), [5, 6]);
  assert.equal(nodes.find((n) => n.id === "db").name, "Orders");
  assert.ok(!gather({ links, custom: { nodes: { db: { hidden: true } } } }, []).wires.some((w) => w.to === "db"));
  const table = warp({ t0: 0, t1: 1003, hops: [{ t0: 0, t1: 3 }, { t0: 3, t1: 1003 }] }, 0);
  assert.equal(toShown(table, 3), MIN_MS);
  assert.ok(Math.abs(toReal(table, toShown(table, 500)) - 500) < 0.001);
});

test("the server: intake, proxy, saved look, and no entry for other web pages", async () => {
  const dir = mkdtempSync(join(tmpdir(), "architura-"));
  const app = createServer((q, r) => r.end(q.headers.traceparent ? "traced" : "")).listen(0, "127.0.0.1");
  await new Promise((r) => app.once("listening", r));
  const a = await start({ port: 0, dir, quiet: true, config: { proxies: [{ listen: 0, to: `http://127.0.0.1:${app.address().port}`, as: "silent" }] } });
  const post = (path, body, type = "application/json") => fetch(a.url + path, { method: "POST", headers: { "content-type": type }, body: JSON.stringify(body) });
  try {
    assert.equal(await (await fetch(`http://127.0.0.1:${a.proxies[0].port}/x`)).text(), "traced");
    const id = { traceId: "0af7651916cd43dd8448eb211c80319c", startTimeUnixNano: "1700000000000000000", endTimeUnixNano: "1700000000100000000" };
    await post("/v1/traces", { resourceSpans: [{ resource: { attributes: [{ key: "service.name", value: { stringValue: "web" } }] }, scopeSpans: [{ spans: [
      { ...id, spanId: "b7ad6b7169203331", name: "GET /", kind: 2 }, { ...id, spanId: "b7ad6b7169203332", parentSpanId: "b7ad6b7169203331", name: "q", kind: 3, attributes: [{ key: "db.system", value: { stringValue: "mysql" } }] }] }] }] });
    assert.equal((await post("/steps", {}, "text/plain")).status, 415);
    assert.equal((await post("/api/brake", { holdMs: { nothing: 5 } })).status, 400);
    assert.equal((await post("/api/look", { nodes: { web: { name: "Shop" } }, targets: { web: { good: 1, bad: 2 } } })).status, 200);
    const s = await (await fetch(`${a.url}/api/state`)).json();
    assert.deepEqual(s.traces.flatMap((t) => t.hops.map((h) => `${h.from}>${h.block}`)).sort(), ["user>silent", "user>web", "web>mysql"]);
    assert.equal(s.custom.nodes.web.name, "Shop");
    assert.equal(s.traces.find((t) => t.hops.length === 2).hops[0].selfMs, 0);
  } finally { await a.stop(); app.close(); rmSync(dir, { recursive: true }); }
});

test("a shop: refused requests, product names, two customers at once, a log format of its own", () => {
  const steps = new Steps(), i = new Infer(steps, { rules: [{ match: /PAY (\w+) after (?<ms>\d+)/, method: "POST", path: "/charges" }] }), t = 1.7e12;
  const log = (at, src, text) => i.handle({ ts: t + at, src, text, json: text.startsWith("{") ? JSON.parse(text) : null });
  const page = (at, slug, id) => {
    log(at + 12, "catalog", 'SELECT * FROM products (1.0 ms)');
    log(at + 14, "catalog", `"GET /products/${slug} HTTP/1.1" 200`);
    log(at + 15, "gateway", JSON.stringify({ request_id: id, method: "GET", url: `http://catalog:8000/products/${slug}`, upstream: "catalog", status: 200, duration_ms: 10 }));
    log(at + 16, "gateway", JSON.stringify({ request_id: id, method: "GET", path: `/products/${slug}`, status: 200, duration_ms: 14 }));
  };
  log(0, "gateway", '{"method":"GET","path":"/products","status":200,"duration_ms":3}');
  ["low-tide", "metronome", "noon", "frost", "fleet", "ridge"].forEach((s, n) => page(5000 * (n + 1), s, `a${n}`));
  log(50300, "payments", "PAY declined after 200");
  log(50301, "orders", 'HTTP Request: POST http://payments:8080/charges "HTTP/1.1 402 Payment Required"');
  log(50302, "orders", '"POST /orders HTTP/1.1" 402 210ms');
  page(60000, "low-tide", "b1"); page(60003, "noon", "b2");
  i.sweep(t + 1e5);
  const names = new Set(steps.traces.map((x) => x.title));
  assert.deepEqual([...names].sort(), ["GET /products", "GET /products/:name", "POST /orders"]);
  const order = steps.traces.find((x) => x.title === "POST /orders");
  assert.deepEqual([order.status, order.stoppedAt, Math.round(order.hops.find((h) => h.block === "payments").selfMs)], ["failed", "payments", 200]);
  for (const id of ["b1", "b2"]) {
    const both = steps.byKey.get(id);
    assert.equal(both.hops.filter((h) => h.block === "catalog").length, 1);
    assert.equal(both.shared, true);
  }
  assert.equal(steps.byKey.get("a0").shared, false);
  assert.deepEqual(advice(steps).map((a) => `${a.block} ${a.title}`), ["payments POST /charges refuses requests"]);
});

test("a service that is down is named by the one that called it", () => {
  const steps = new Steps(), i = new Infer(steps), t = 1.7e12;
  const log = (at, src, text) => i.handle({ ts: t + at, src, text, json: text.startsWith("{") ? JSON.parse(text) : null });
  log(20, "orders", "ERROR orders POST http://payments:8080/charges failed: ConnectError");
  log(25, "orders", '"POST /orders HTTP/1.1" 503 20ms');
  log(9000, "gateway", '{"level":"error","request_id":"r9","msg":"upstream failed","method":"GET","url":"http://catalog:8000/products","error":"ECONNREFUSED"}');
  log(9001, "gateway", '{"level":"info","request_id":"r9","method":"GET","path":"/api/products","status":503,"duration_ms":12}');
  i.sweep(t + 2e4);
  assert.deepEqual(steps.traces.map((x) => [x.stoppedAt, x.reason]), [["payments", "POST /charges: ConnectError"], ["catalog", "GET /products: ECONNREFUSED"]]);
});

const T = 1.7e12;
const calls = (n, gap = 5000, o = {}) => Array.from({ length: n }, (_, i) => ({ method: "POST", path: "/charges", t1: T + i * gap, ms: null, ...o }));
const pay = (i, word, ms, at = 0) => rec(`[2026-12-22T10:00:0${i % 10}Z] PAY ${word} order=A${i}F after ${ms}`, "payments", T + i * 5000 + at);

test("learning: an unknown format that fits the calls of others becomes a rule", () => {
  const lines = ["captured", "declined", "captured", "timeout", "captured", "declined"].map((w, i) => pay(i, w, 200 + i, -2));
  const [r, ...rest] = learn("payments", lines, { calls: calls(6) });
  assert.equal(rest.length, 0);
  assert.deepEqual([r.sure, r.method, r.path, r.lines, r.matched, r.assumedMs], [true, "POST", "/charges", 6, 6, true]);
  assert.deepEqual(facts(lines[1].text, [{ ...r, from: undefined }]).slice(3, 5), ["POST /charges", 201]);
  assert.equal(understand({ ...lines[1], src: "other" }, [r]), null); // only for the lines of that service
});

test("learning: what fits no call stays off, and units are read", () => {
  const lines = (text) => Array.from({ length: 6 }, (_, i) => rec(text(i), "payments", T + i * 7919));
  const [off] = learn("payments", lines((i) => `cleanup removed ${i} files took 1${i}ms`), { calls: calls(40, 700) });
  assert.equal(off.sure, false);
  assert.equal(off.path, undefined);
  for (const [text, ms] of [["done job x took 1.5s", 1500], ["done job x took 250us", 0.25], ["done job x took 12 ms", 12], ["done job x elapsed_seconds=2", 2000], ["done job x (12.5ms)", 12.5]]) {
    const [r] = learn("payments", lines(() => text));
    assert.equal(facts(text, [{ match: r.match }])[4], ms, text);
  }
  assert.deepEqual(learn("payments", lines((i) => `user ${i} signed in`)), []); // no time, no rule
  assert.deepEqual(learn("payments", lines((i) => `job x took ${i}ms`), { known: [rec("job x took 7ms")] }), []); // never over lines that are read already
  assert.equal(learn("payments", lines((i) => `job x took 90${i}ms`), { calls: calls(6, 7919, { ms: 20 }) })[0].sure, false); // longer than the call it would belong to
});

test("connect: finds log files, learns, and writes a config that works", async () => {
  const dir = mkdtempSync(join(tmpdir(), "architura-")), at = (i, ms) => new Date(Date.now() - 600_000 + i * 5000 + ms).toISOString();
  const file = join(dir, "architura.config.mjs");
  writeFileSync(join(dir, "payments.log"), Array.from({ length: 8 }, (_, i) => `${at(i, 0)} PAY captured order=A${i}F after 12${i}`).join("\n") + "\n");
  writeFileSync(join(dir, "orders.log"), Array.from({ length: 8 }, (_, i) => `${at(i, 3)} HTTP Request: POST http://payments:8080/charges "HTTP/1.1 201 Created"\n${at(i, 5)} "POST /orders HTTP/1.1" 201 150ms`).join("\n") + "\n");
  const cli = (...a) => spawnSync(process.execPath, [fileURLToPath(new URL("../bin/architura.mjs", import.meta.url)), "connect", ...a], { cwd: dir, encoding: "utf8" });
  let a;
  try {
    const seen = JSON.parse(cli("--json").stdout);
    assert.equal(existsSync(file), false); // looking changes nothing
    assert.deepEqual(seen.services.map((s) => [s.name, s.state, s.learned]), [["orders", "read", 0], ["payments", "read", 8]]);
    assert.deepEqual(seen.connections, [{ from: "orders", to: "payments" }]);
    assert.equal(cli("--yes").status, 0);
    const written = readFileSync(file, "utf8");
    assert.equal(cli("--yes").status, 1); // never over a config that is there
    assert.equal(readFileSync(file, "utf8"), written);
    const { default: config } = await import(pathToFileURL(file));
    a = await start({ port: 0, dir, quiet: true, config: { ...config, logs: config.logs.map((l) => ({ ...l, file: join(dir, l.file) })) } });
    const s = await (await fetch(`${a.url}/api/state`)).json();
    assert.equal(s.traces.length, 8);
    assert.ok(s.traces.every((t) => t.hops.some((h) => h.block === "payments" && Math.round(h.t1 - h.t0) >= 120 && !h.estimated)));
  } finally { await a?.stop(); rmSync(dir, { recursive: true }); }
});

const std = (o, src = "api", ts = T) => ({ ts, src, text: "", json: { level: "info", architura: o } });

test("the standard format: what is right, what is wrong, and where it may stand", () => {
  assert.deepEqual(validate({ trace: "r", name: "n", ms: 0 }), []);
  assert.deepEqual(validate({ trace: "r", event: "end", step: "1", anything: 1 }), []);
  for (const [bad, about] of [[{ name: "n", ms: 1 }, "trace"], [{ trace: "r", ms: 1 }, "name"], [{ trace: "r", name: "n" }, "ms"], [{ trace: "r", name: "n", ms: "12" }, "ms"], [{ trace: "r", name: "n", ms: -1 }, "ms"], [{ trace: 7, name: "n", ms: 1 }, "trace"],
    [{ trace: "r", name: "n", ms: 1, kind: "sql" }, "kind"], [{ trace: "r", name: "n", ms: 1, at: "yesterday" }, "at"], [{ trace: "r", name: "n", ms: 1, v: 2 }, "v"], [{ trace: "r", name: "n", event: "start" }, "step"], [[], "object"], ["x", "object"]]) {
    const errors = validate(bad);
    assert.equal(errors.length, 1, JSON.stringify([bad, errors]));
    assert.ok(errors[0].includes(about), errors[0]);
  }
  assert.deepEqual(stepOf(rec('10:00 INFO saved architura={"trace":"r","name":"n","ms":1}')), { trace: "r", name: "n", ms: 1 });
  assert.equal(typeof stepOf(rec('saved architura={"trace":"r"} and more')), "string");
  assert.equal(stepOf(rec("the architura=on flag")), null);
  assert.equal(toStep({ trace: "r", name: "n", ms: 30 }, { ts: T, src: "api" }).at, T - 30); // the line is written at the end
  const seen = inspect([std({ trace: "a", name: "n", ms: 1, parent: "9" }), std({ trace: "a" }), rec("hello")]);
  assert.deepEqual([seen.lines, seen.steps, seen.errors[0].line, seen.warnings.length], [3, 1, 2, 1]);
});

test("the standard format: every example in FORMAT.md is right", () => {
  const text = readFileSync(new URL("../FORMAT.md", import.meta.url), "utf8");
  const lines = text.split("\n").filter((l) => /architura(=|"\s*:)\s*\{"/.test(l) && !/^print|^console/.test(l)).map((l) => l.replace(/^echo '(.*)'$/, "$1"));
  assert.ok(lines.length >= 8);
  for (const l of lines) assert.deepEqual(validate(stepOf(parseHost(l, "x"))), [], l);
});

test("the standard format: read from a file and over HTTP, with and without ids", async () => {
  const dir = mkdtempSync(join(tmpdir(), "architura-")), now = Date.now() - 60_000;
  const line = (ms, o, more = {}) => JSON.stringify({ time: new Date(now + ms).toISOString(), ...more, architura: o });
  writeFileSync(join(dir, "orders.log"), [
    line(50, { trace: "r1", block: "database", kind: "db", name: "INSERT orders", ms: 10 }, { status: 200, name: "bunyan" }),
    line(100, { trace: "r1", name: "POST /orders", kind: "server", ms: 100 }),
    line(110, { trace: "r2", name: "broken", ms: "fast" }),
  ].join("\n") + "\n");
  writeFileSync(join(dir, "payments.log"), `${new Date(now + 90).toISOString()} INFO paid architura={"trace":"r1","name":"Charge card","kind":"server","ms":30,"error":"declined"}\n`);
  const a = await start({ port: 0, dir, quiet: true, config: { logs: ["orders", "payments"].map((n) => ({ file: join(dir, `${n}.log`), as: n })) } });
  const post = async (body) => (await fetch(`${a.url}/steps`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json();
  try {
    const answer = await post([{ architura: { trace: "r3", step: "2", parent: "1", block: "stock", name: "GET /stock", ms: 5 } }, { v: 1, trace: "r3", step: "1", block: "shop", name: "GET /", ms: 9 }, { architura: { trace: "r3", name: "x", ms: 1 } }]);
    assert.equal(answer.accepted, 2);
    assert.deepEqual(answer.rejected, [{ index: 2, errors: ['"block" is missing'] }]);
    const { traces } = await (await fetch(`${a.url}/api/state`)).json();
    const hops = (title) => traces.find((t) => t.title === title).hops.map((h) => `${h.from}>${h.block}`).sort();
    assert.deepEqual(hops("POST /orders"), ["orders>database", "orders>payments", "user>orders"]);
    assert.deepEqual(hops("GET /"), ["shop>stock", "user>shop"]);
    assert.equal(traces.length, 2);
  } finally { await a.stop(); rmSync(dir, { recursive: true }); }
});

test("work handed over after the answer is not added to the one who answered", () => {
  assert.equal(covered(0, 500, [[900, 20_000]]), 0);
  assert.equal(covered(0, 500, [[100, 300], [900, 20_000]]), 200);
});

test("the OpenStack adapter: a build is one request, a refused event says why, polling is left out", async () => {
  const { adapter } = await import("../examples/openstack/architura.config.mjs");
  const { parse, stamp } = await import("../examples/openstack/replay.mjs");
  const id = (n) => `${String(n).padStart(8, "0")}-bbbb-cccc-dddd-aaaaaaaaaaaa`, vm = `[instance: ${id(9)}]`;
  const line = (service, time, module, req, rest) => `nova-${service}.log.1.2017-05-16_13:53:08 2017-05-16 00:00:${time} 25 INFO ${module} [${req ? `req-${id(req)} u p - - -` : "-"}] ${rest}`;
  const http = (what, status, s) => `10.11.10.1 "${what} HTTP/1.1" status: ${status} len: 9 time: ${s}`;
  const sample = [
    line("api", "00.500", "nova.osapi_compute.wsgi.server", 1, http("POST /v2/abc/servers", 202, "0.5")),
    line("api", "00.600", "nova.osapi_compute.wsgi.server", 2, http("GET /v2/abc/servers/detail", 200, "0.2")),
    line("compute", "01.000", "nova.compute.claims", 1, `${vm} Attempting claim: memory 2048 MB, disk 20 GB, vcpus 1 CPU`),
    line("compute", "01.040", "nova.compute.claims", 1, `${vm} Claim successful`),
    line("compute", "01.500", "nova.virt.libvirt.driver", 1, `${vm} Creating image`),
    line("compute", "14.500", "nova.compute.manager", 3, `${vm} VM Started (Lifecycle Event)`),
    line("compute", "14.600", "nova.compute.manager", 3, `${vm} VM Paused (Lifecycle Event)`),
    line("api", "20.600", "nova.api.openstack.compute.server_external_events", 4, `Creating event network-vif-plugged:${id(8)} for instance ${id(9)}`),
    line("compute", "21.000", "nova.compute.manager", 1, `${vm} Took 20.10 seconds to build instance.`),
    line("api", "22.000", "nova.api.openstack.wsgi", 5, "HTTP exception thrown: No instances found for any event"),
    line("api", "22.001", "nova.osapi_compute.wsgi.server", 5, http("POST /v2/abc/os-server-external-events", 404, "0.09")),
  ].join("\r\n");
  const store = new Steps({}), read = adapter();
  for (const l of parse(sample)) for (const e of [read(parseHost(stamp(l, 1e12 + 1e11 + l.at, 1), `${l.service}`))].flat()) if (e) assert.ok(store.add(e), JSON.stringify(e));
  const [build, event] = store.traces;
  assert.equal(store.traces.length, 2);
  assert.deepEqual(build.hops.map((h) => [h.from, h.block, Math.round(h.t1 - h.t0)]).sort(), [["nova-api", "nova-compute", 20100], ["nova-compute", "libvirt", 13000], ["nova-compute", "neutron", 6000], ["nova-compute", "nova-compute", 40], ["user", "nova-api", 500]]);
  assert.deepEqual([event.status, event.stoppedAt, event.hops[0].from, event.hops[0].detail], ["failed", "nova-api", "neutron", "No instances found for any event"]);
});

test("limits: the page wins over the block, the block over its kind, in scores, advice and the form", async () => {
  const targets = { api: { good: 5000, bad: 9000 }, server: { good: 100, bad: 200 } };
  const app = await start({ config: { targets }, port: 0, dir: mkdtempSync(join(tmpdir(), "architura-")), quiet: true });
  try {
    const post = (path, body) => fetch(app.url + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const state = async () => (await fetch(`${app.url}/api/state`)).json();
    const block = (s, id) => s.traces.flatMap((t) => t.hops).find((h) => h.block === id).score;
    const steps = ["api", "web", "cache"].flatMap((b) => [1, 2, 3].map((n) => ({ trace: `${b}${n}`, step: "1", block: b, name: `${b} work`, kind: b === "cache" ? "db" : "server", ms: 1000 })));
    await post("/steps", steps);
    const before = await state();
    assert.ok(block(before, "api") >= 80); // its own limits
    assert.ok(block(before, "web") < 30); // those of its kind
    assert.deepEqual([before.limits.api, before.limits.web, before.limits.cache], [targets.api, targets.server, { good: 50, bad: 500 }]);
    assert.deepEqual(before.advice.filter((a) => / is slow$/.test(a.title)).map((a) => a.block).sort(), ["cache", "web"]);
    await post("/api/look", { targets: { api: { good: 10, bad: 20 } } });
    const after = await state();
    assert.ok(block(after, "api") < 30);
    assert.deepEqual(after.limits.api, { good: 10, bad: 20 });
  } finally { await app.stop(); }
});

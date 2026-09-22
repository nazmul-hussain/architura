#!/usr/bin/env node
import { existsSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const HELP = `Architura: a live view of any system's architecture, drawn from its logs.

  architura                               take steps, logs and OpenTelemetry on port 4780
  architura --project my-stack            read every container of a Docker Compose project
  architura --container api --file app.log
  architura --run "kubectl logs -f deploy/shop"      follow any command that prints logs
  some-program | architura -              read piped lines
  architura --proxy 8080=http://localhost:3000       for a system without logs
  architura init                          write a config file to customize
  architura demo                          a small shop to look at

  --port 4780   --hours 24 (history to read)   --config architura.config.mjs
  Options can be repeated and mixed.`;

const { values: v, positionals } = parseArgs({ allowPositionals: true, options: {
  project: { type: "string", multiple: true }, container: { type: "string", multiple: true }, file: { type: "string", multiple: true },
  run: { type: "string", multiple: true }, proxy: { type: "string", multiple: true }, port: { type: "string" }, hours: { type: "string" },
  config: { type: "string" }, help: { type: "boolean", short: "h" },
} });

const STARTER = `// Everything here is optional: Architura works out the map by itself. Restart after a change.
export default {
  name: "My system",

  // where the logs are; mix as many as you need
  logs: [
    // { project: "my-stack" },                    every container of a compose project
    // { container: "my-api", as: "api" },
    // { file: "/var/log/app.log", as: "app" },
    // { command: "journalctl -f -u my-app", as: "app" },
    // { loki: "http://localhost:3100", query: '{app="shop"}' },
    // { elastic: "http://localhost:9200", index: "logs-*" },
  ],

  // for services that log nothing
  proxies: [
    // { listen: 8080, to: "http://localhost:3000", as: "shop" },
  ],

  // for log lines in a format of your own: named groups say what is what
  // (block, to, name, method, path, status, ms, seconds, error, trace)
  rules: [
    // { match: /^PAY (?<name>\\w+) took (?<ms>\\d+) result=(?<status>\\d+)/, block: "payments" },
    // { match: /cache (?<name>hit|miss) (?<ms>[\\d.]+)ms/, to: "redis", kind: "cache" },
    // { match: /heartbeat/, skip: true },
  ],

  // the same block under two names
  alias: { /* "localhost:8010": "model-gateway" */ },

  // names and places, if you do not want to set them on the page
  map: { nodes: { /* api: { name: "Shop API", role: "takes orders" } */ } },

  // green up to \`good\`, red from \`bad\`, in milliseconds; by block or by kind of step
  targets: { /* api: { good: 100, bad: 800 }, db: { good: 30, bad: 300 } */ },
};
`;

if (v.help || positionals[0] === "help") { console.log(HELP); process.exit(0); }
if (positionals[0] === "init") {
  if (existsSync("architura.config.mjs")) { console.error("architura.config.mjs already exists"); process.exit(1); }
  writeFileSync("architura.config.mjs", STARTER);
  console.log("Wrote architura.config.mjs");
  process.exit(0);
}
const file = resolve(v.config ?? "architura.config.mjs");
if (v.config && !existsSync(file)) { console.error(`No such file: ${file}`); process.exit(1); }
const config = existsSync(file) ? { ...(await import(pathToFileURL(file))).default } : {};
config.logs = [...(config.logs ?? []), ...(v.project ?? []).map((project) => ({ project })), ...(v.container ?? []).map((container) => ({ container })),
  ...(v.file ?? []).map((f) => ({ file: resolve(f) })), ...(v.run ?? []).map((command) => ({ command }))];
config.proxies = [...(config.proxies ?? []), ...(v.proxy ?? []).map((p) => {
  const m = /^(\d+)=(https?:\/\/.+)$/.exec(p);
  if (!m) { console.error(`--proxy wants <port>=<address>, such as 8080=http://localhost:3000`); process.exit(1); }
  return { listen: Number(m[1]), to: m[2] };
})];
if (v.hours) config.hours = Number(v.hours);

const { start } = await import("../lib/server.mjs");
const dir = v.config ? resolve(file, "..") : process.cwd();
let app;
try { app = await start({ config, port: Number(v.port ?? process.env.ARCHITURA_PORT ?? config.port ?? 4780), dir }); } catch (err) {
  console.error(err.code === "EADDRINUSE" ? `Port ${err.port} is in use. Choose another one with --port.` : err.message);
  process.exit(1);
}
let demo;
if (positionals[0] === "demo") demo = (await import("../examples/shop.mjs")).open(app.url);
if (positionals[0] === "-") {
  const { createInterface } = await import("node:readline");
  createInterface({ input: process.stdin }).on("line", (l) => app.line(l, "app"));
}
for (const s of ["SIGINT", "SIGTERM"]) process.on(s, () => { demo?.close(); app.stop().then(() => process.exit(0)); });

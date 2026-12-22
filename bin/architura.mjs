#!/usr/bin/env node
import { existsSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const HELP = `Architura: a live view of any system's architecture, drawn from its logs.

  architura connect                       look at the system in this folder and write the config for it
  architura                               take steps, logs and OpenTelemetry on port 4780
  architura --project my-stack            read every container of a Docker Compose project
  architura --container api --file app.log
  architura --run "kubectl logs -f deploy/shop"      follow any command that prints logs
  some-program | architura -              read piped lines
  architura --proxy 8080=http://localhost:3000       for a system without logs
  architura init                          write a config file to customize
  architura check app.log                 is this log in the standard format? (- for piped lines)
  architura demo                          a small shop to look at
  architura demo openstack                real logs of an OpenStack cloud, replayed (downloads a 0.6 MB sample)

  --port 4780   --hours 24 (history to read)   --config architura.config.mjs
  Options can be repeated and mixed. With connect: --yes saves without asking, --json prints the findings.`;

const { values: v, positionals } = parseArgs({ allowPositionals: true, options: {
  project: { type: "string", multiple: true }, container: { type: "string", multiple: true }, file: { type: "string", multiple: true },
  run: { type: "string", multiple: true }, proxy: { type: "string", multiple: true }, port: { type: "string" }, hours: { type: "string" },
  config: { type: "string" }, yes: { type: "boolean", short: "y" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" },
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
if (positionals[0] === "check") {
  const { readFileSync } = await import("node:fs"), { basename } = await import("node:path");
  const { inspect } = await import("../lib/format.mjs"), { parseHost } = await import("../lib/parse.mjs");
  const from = positionals[1];
  if (!from) { console.error("Which log? architura check app.log, or: my-app | architura check -"); process.exit(2); }
  let text;
  try { text = readFileSync(from === "-" ? 0 : from, "utf8"); } catch (err) { console.error(err.message); process.exit(2); }
  const src = from === "-" ? "app" : basename(from, ".log"); // empty lines stay, so that the numbers are those of the file
  const r = inspect(text.replace(/\r?\n$/, "").split(/\r?\n/).map((l) => parseHost(l, src) ?? { ts: 0, src, text: "", json: null }));
  if (v.json) console.log(JSON.stringify(r, null, 2));
  else {
    console.log(`${r.lines} lines, ${r.steps} correct steps in ${r.traces} traces${r.blocks.length ? `, blocks: ${r.blocks.slice(0, 20).join(", ")}` : ""}`);
    for (const e of r.errors.slice(0, 20)) console.log(`  line ${e.line}: ${e.errors.join("; ")}`);
    if (r.errors.length > 20) console.log(`  and ${r.errors.length - 20} more lines with errors`);
    for (const w of r.warnings) console.log(`  note: ${w}`);
    console.log(r.errors.length ? `Not right yet: ${r.errors.length} lines with errors.` : r.steps ? "Follows the standard format." : "No line in the standard format was found. FORMAT.md shows how to write one.");
  }
  process.exit(r.errors.length || !r.steps ? 1 : 0);
}
const cloud = positionals[0] === "demo" && positionals[1] === "openstack";
if (positionals[0] === "demo" && positionals[1] && !cloud) { console.error(`No such demo: ${positionals[1]}. There is "demo" and "demo openstack".`); process.exit(1); }
const file = cloud ? fileURLToPath(new URL("../examples/openstack/architura.config.mjs", import.meta.url)) : resolve(v.config ?? "architura.config.mjs");
if (positionals[0] === "connect") {
  const { configText, detect, report, study } = await import("../lib/connect.mjs");
  const { createInterface } = await import("node:readline/promises");
  const tty = process.stdin.isTTY && process.stdout.isTTY && !v.json;
  const ask = async (q) => { const io = createInterface({ input: process.stdin, output: process.stdout }); try { return (await io.question(q)).trim(); } finally { io.close(); } };
  const fail = (text) => { console.error(text); process.exit(1); };
  const given = [...(v.project ?? []).map((project) => ({ project })), ...(v.container ?? []).map((container) => ({ container })), ...(v.file ?? []).map((f) => ({ file: resolve(f) })), ...(v.run ?? []).map((command) => ({ command }))];
  const dir = resolve(file, "..");
  let found = await detect({ dir, logs: given });
  if (found.choose) {
    const names = found.projects.map((p) => p.name);
    if (!names.length) fail(`Nothing to read was found from ${dir}.\nStart the system first, or say where its logs are:\n  architura connect --file app.log\n  architura connect --run "kubectl logs --tail=500 -f deploy/shop"\nFor a system without logs: architura --proxy 8080=http://localhost:3000`);
    if (!tty) fail(`Which system? Add one of these:\n${names.map((n) => `  --project ${n}`).join("\n")}`);
    console.log(`Running systems:\n${found.projects.map((p, i) => `  ${i + 1}  ${p.name} (${p.services} containers)`).join("\n")}`);
    const pick = found.projects[Number(await ask("Which one? ")) - 1];
    if (!pick) fail("No system chosen.");
    found = await detect({ dir, logs: [{ project: pick.name }] });
  }
  if (!v.json) console.log(`Reading a sample of ${found.logs.map((l) => l.project ?? l.container ?? l.as ?? l.file ?? l.command).join(", ") || "the programs in this folder"} ...\n`);
  const result = await study(found), text = configText(found, result, dir), taken = existsSync(file);
  if (!result.services.length && !result.gaps.length) fail("Those sources could not be found, or have no lines.");
  const save = () => writeFileSync(file, text, { flag: "wx" });
  if (v.json) {
    if (v.yes && !taken) save();
    console.log(JSON.stringify({ sources: found.logs, ...result, rules: result.rules.map((r) => ({ ...r, match: String(r.match) })), config: text, saved: v.yes && !taken ? file : null }, null, 2));
    process.exit(v.yes && taken ? 1 : 0);
  }
  console.log(report(result));
  if (taken) fail(`\n${file} exists and was left as it is. To save this one beside it: architura connect --config architura.new.mjs`);
  if (!found.logs.length) process.exit(0);
  if (!v.yes) {
    if (!tty) { console.log("\nNothing was saved. Add --yes to write the config."); process.exit(0); }
    if (/^n/i.test(await ask("\nSave this and open the map? [Y/n] "))) process.exit(0);
  }
  save();
  console.log(`\nWrote ${file}`);
  if (v.yes) { console.log(`Now run: architura${v.config ? ` --config ${v.config}` : ""}`); process.exit(0); }
  for (const k of ["project", "container", "file", "run"]) delete v[k]; // they are in the config now
}
if (v.config && !existsSync(file)) { console.error(`No such file: ${file}`); process.exit(1); }
const config = existsSync(file) ? { ...(await import(pathToFileURL(file))).default } : {};
let demo;
if (cloud) {
  try { demo = await (await import("../examples/openstack/replay.mjs")).open(v.file?.[0]); } catch (err) { console.error(`Could not get the sample logs: ${err.message}`); process.exit(1); }
  config.logs = demo.logs;
  delete v.file;
}
config.logs = [...(config.logs ?? []).map((l) => (l.file ? { ...l, file: resolve(file, "..", l.file) } : l)), ...(v.project ?? []).map((project) => ({ project })), ...(v.container ?? []).map((container) => ({ container })),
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
  demo?.close();
  console.error(err.code === "EADDRINUSE" ? `Port ${err.port} is in use. Choose another one with --port.` : err.message);
  process.exit(1);
}
if (!positionals.length && !config.logs.length && !config.proxies.length) console.log("Nothing is set up to be read yet. `architura connect` looks at your system and does that for you.");
if (positionals[0] === "demo" && !cloud) demo = (await import("../examples/shop.mjs")).open(app.url);
if (positionals[0] === "-") {
  const { createInterface } = await import("node:readline");
  createInterface({ input: process.stdin }).on("line", (l) => app.line(l, "app"));
}
for (const s of ["SIGINT", "SIGTERM"]) process.on(s, () => { demo?.close(); app.stop().then(() => process.exit(0)); });

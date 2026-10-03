// A small shop of two Node programs, to see Architura without a system of your own. The
// programs know nothing about it except for the two named steps in `shop`.

import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const me = fileURLToPath(import.meta.url), auto = new URL("../client/auto.mjs", import.meta.url).href;
const [SHOP, PAY] = [4791, 4792];

if (process.argv[2] === "shop" || process.argv[2] === "payments") {
  const { createServer } = await import("node:http");
  const { step } = await import("../client/index.mjs");
  const wait = (ms) => new Promise((r) => setTimeout(r, ms * (0.7 + Math.random() * 0.6)));
  let n = 0;
  const work = {
    shop: async (req) => {
      if (req.method === "GET") { await step("database", "Read products", () => wait(25), { kind: "db" }); return 200; }
      await step("stock", "Reserve items", () => wait(40), { kind: "cache" });
      const paid = await fetch(`http://localhost:${PAY}/charge`, { method: "POST" });
      if (!paid.ok) return 502;
      await step("database", "Save order", () => wait(n++ % 4 === 0 ? 700 : 60), { kind: "db" });
      return 201;
    },
    payments: async () => { await wait(220); return ++n % 5 === 0 ? 503 : 200; },
  }[process.argv[2]];
  createServer(async (req, res) => { const code = await work(req); res.writeHead(code).end("{}"); }).listen(process.argv[2] === "shop" ? SHOP : PAY, "127.0.0.1");
}

export function open(url) {
  const run = (name) => spawn(process.execPath, ["--import", auto, me, name], { stdio: "inherit", env: { ...process.env, ARCHITURA_URL: url, ARCHITURA_NAME: name } });
  const programs = [run("shop"), run("payments")];
  let i = 0;
  const visit = setInterval(() => fetch(`http://localhost:${SHOP}/${i++ % 3 ? "orders" : "products"}`, { method: i % 3 === 1 ? "GET" : "POST" }).catch(() => {}), 2500);
  return { close: () => { clearInterval(visit); for (const p of programs) p.kill(); } };
}

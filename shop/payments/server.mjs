// Stands in for a payment provider. Three test cards; no real card number is ever asked for.
import { createServer } from "node:http";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
createServer(async (req, res) => {
  const start = performance.now();
  const send = (code, data) => res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(data));
  if (req.method !== "POST" || req.url !== "/charges") return send(404, {});
  let raw = ""; for await (const c of req) raw += c;
  const { order, amount, card } = JSON.parse(raw);
  await wait(card === "test-down" ? 2500 : 180 + Math.random() * 350);
  const [code, result] = { "test-ok": [201, "captured"], "test-declined": [402, "declined"] }[card] ?? [503, "bank_timeout"];
  send(code, { result });
  // a format of its own
  console.log(`[${new Date().toISOString()}] PAY ${result} order=${order} amount=${amount} after ${Math.round(performance.now() - start)}`);
}).listen(8080, () => console.log("payments up"));

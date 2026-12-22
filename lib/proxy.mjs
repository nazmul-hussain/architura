// For a system that logs nothing: a small HTTP proxy in front of a service. It passes everything
// on unchanged and reports one step per request. Bodies are never looked at.

import { randomBytes } from "node:crypto";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { shape } from "./understand.mjs";

export function openProxy({ listen, to, as }, add) {
  const target = new URL(to), name = as ?? target.host, client = target.protocol === "https:" ? https : http;
  const server = http.createServer((req, res) => {
    const [, trace = randomBytes(16).toString("hex"), parent] = /^00-([0-9a-f]{32})-([0-9a-f]{16})-/.exec(req.headers.traceparent ?? "") ?? [];
    const step = randomBytes(8).toString("hex"), base = { trace, step, block: name };
    add({ ...base, parent, event: "start", kind: "server", name: `${req.method} ${shape(req.url)}` });
    let over = false;
    const end = (more) => { if (!over) { over = true; add({ ...base, event: "end", ...more }); } };
    const up = client.request(target, { method: req.method, path: req.url, headers: { ...req.headers, host: target.host, traceparent: `00-${trace}-${step}-01` } }, (answer) => {
      const code = answer.statusCode, detail = `HTTP ${code}`;
      res.writeHead(code, answer.rawHeaders);
      answer.pipe(res);
      answer.on("end", () => end(code >= 400 ? { error: detail } : { detail }));
      answer.on("error", () => { end({ error: "the answer broke off" }); res.destroy(); });
    });
    up.on("error", (err) => { end({ error: err.code ?? err.message }); if (!res.headersSent) res.writeHead(502); res.end(); });
    res.on("close", () => { if (!res.writableFinished) { up.destroy(); end({ status: "cancelled" }); } });
    req.pipe(up);
  });
  // WebSockets: opened as they are, shown as one step
  server.on("upgrade", (req, socket, head) => {
    if (client === https) return socket.destroy();
    const up = net.connect(Number(target.port || 80), target.hostname, () => {
      const lines = [`${req.method} ${req.url} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${/^host$/i.test(req.rawHeaders[i]) ? target.host : req.rawHeaders[i + 1]}`);
      up.write(`${lines.join("\r\n")}\r\n\r\n`);
      up.write(head);
      socket.pipe(up).pipe(socket);
      add({ trace: randomBytes(16).toString("hex"), step: "open", block: name, kind: "server", name: `WebSocket ${shape(req.url)}`, ms: 0 });
    });
    for (const s of [up, socket]) s.on("error", () => { up.destroy(); socket.destroy(); });
  });
  return new Promise((ok, no) => server.once("error", no).listen(listen, "127.0.0.1", () => ok({ as: name, to: target.origin, port: server.address().port, close: () => { server.closeAllConnections(); server.close(); } })));
}

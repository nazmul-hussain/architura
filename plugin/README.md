# Architura

A live, animated view of any system's architecture. Requests move from block to block; a block
glows green when it is within its limits, amber when it is slow, red when it is too slow or
failed. You need no architecture document: the map is drawn from what the system logs or sends.

It runs on your machine, keeps the last requests in memory and never writes to your system.
Node 20 or newer; nothing else to install.

    npx architura demo          # a small shop to look at, http://localhost:4780

## Connect your system

Pick the row that fits. They can be mixed.

| Your system | What to do | Code change |
|---|---|---|
| Runs in Docker Compose | `npx architura --project my-stack` | none |
| Runs elsewhere and prints logs | `npx architura --run "kubectl logs -f deploy/shop"` or `--file app.log`, or `my-app \| npx architura -` | none |
| Logs nothing | `npx architura --proxy 8080=http://localhost:3000`, then use port 8080 | none |
| Node | `ARCHITURA_NAME=shop node --import architura/auto app.js` | none |
| Uses OpenTelemetry | `OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4780` with the `http/protobuf` or `http/json` protocol | none |
| Python (FastAPI, any ASGI app) | `app.add_middleware(Architura, name="shop")` | 1 line |
| Uses Loki or Elasticsearch / OpenSearch | `logs: [{ loki: "http://localhost:3100", query: '{app="shop"}' }]` in the config | none |
| Has a log shipper (Fluent Bit, Vector, Logstash, ...) | add an HTTP output to `http://localhost:4780/logs`, as JSON | none |
| Anything else | `POST /steps` (below) | a few lines |

Also taken in: Loki push as JSON (`/loki/api/v1/push`), OpenTelemetry logs (`/v1/logs`) and Zipkin
v2 spans (`/api/v2/spans`). OpenTelemetry over gRPC is not; send it through a collector.

The server listens on this machine only. Programs in Docker reach it at
`http://host.docker.internal:4780`.

## How the map comes out of plain logs

Common formats are understood as they are: JSON with any usual field names, `key=value`, web server
access lines, HTTP client lines, SQL with a time, background jobs. From these:

- a line "I called http://stock/items" makes a connection, and the matching line of `stock` its time;
- calls made while a service answered a request belong to that request;
- lines with the same request or trace id are one request;
- health checks and other steady monitors are left out;
- an answer of 400 or above is a request that was not accepted, and the page names the block that
  refused it.

A service that is down logs nothing, so the one that called it names it: "GET http://catalog/... failed".

It can show only what is logged. Docker deletes the logs of a container that is
replaced, so older requests can miss steps after a new build. A call nobody logs is missing, "Outside" also stands for callers
that log nothing, and a step without a time in the logs is marked "about". Two requests at the same
moment can be mixed up when lines carry no id; the page says so. For exact timing use OpenTelemetry or a client.

## Logs in a format of your own

`npx architura init` writes `architura.config.mjs`. One rule per kind of line, with named groups:

    rules: [
      { match: /^PAY (?<name>\w+) took (?<ms>\d+) result=(?<status>\d+)/, block: "payments" },
      { match: /cache (?<name>hit|miss) (?<ms>[\d.]+)ms/, to: "redis", kind: "cache" },
      { match: /heartbeat/, skip: true },
    ]

A rule with `method` and `path` is this service's own line about a request, so it is matched to the
call another service made: `{ match: /PAY \w+ .* after (?<ms>\d+)/, method: "POST", path: "/charges" }`.

Names in paths are grouped by themselves once enough of them are seen (`/products/low-tide` becomes
`/products/:name`). To say it yourself: `routes: ["/print/:slug"]`.

For anything a pattern cannot say, `read(line)` in the config returns steps, and `engine` replaces the
whole reader.

## Name your own steps

    import { step } from "architura/client";
    await step("database", "Save order", () => db.save(order), { kind: "db" });

    from architura import step
    with step("database", "Save order", kind="db"): ...        # also async with, also @step(...)

Any other language: `POST /steps` with JSON, one step or a list.

    { "trace": "request-1", "step": "2", "parent": "1", "block": "database",
      "name": "Save order", "kind": "db", "ms": 12, "error": null }

`kind` is db, cache, queue, ai, http, server, job or default. Send `"event": "start"` and later
`"event": "end"` instead of `ms` to see a step while it runs.

The clients never break the program: if Architura is not running, nothing is sent. In production
they are off unless `ARCHITURA_URL` is set.

## Customize

In the Customize tab, drag blocks to place them, and select one to rename it, set its limits or hide
it. This is saved to `architura.look.json` beside your config; commit it to share it.
The config can do the same and more: `map`, `targets`, `alias`, `groups`, `advice`.

## Slow motion

Speed, pause and step replay a request and do not touch the system. The Brake holds the real program
before a step, up to 5 seconds, while the page is open. It needs the Node or Python client.

## Develop

    npm test

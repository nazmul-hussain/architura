# Writing an adapter

For whoever connects a system to Architura, person or AI tool. An adapter is one function, `read`, in
`architura.config.mjs`. It gets each log line and answers with steps. The system itself is not changed.

A complete one, for the logs of OpenStack: [examples/openstack/architura.config.mjs](../examples/openstack/architura.config.mjs).

## 1. See whether you need one

    node bin/architura.mjs connect --json --file /path/to/app.log
    node bin/architura.mjs connect --json --run "ssh app1 tail -n 500 -F /var/log/app.log"

This reads a sample and prints what Architura understands by itself, and a config. If every service
is understood, add `--yes` to save that config and stop here. If only a few kinds of line are missing, `rules` in
the config are enough (README, "Logs in a format of your own"). Write an adapter when durations have to be worked out from two
lines, when ids have to be joined, or when the format is far from the usual ones.

## 2. Choose where the lines come from

`logs` in the config; mix as many as needed. `as` is the name of the service.

| The logs are in | Source |
|---|---|
| a file on this machine | `{ file: "/var/log/app.log", as: "app" }` |
| a file on another machine | `{ command: "ssh app1 tail -n 0 -F /var/log/app.log", as: "app" }` |
| Kubernetes, journald, a cloud's own tool | `{ command: "kubectl logs --tail=0 -f deploy/shop", as: "shop" }` |
| Docker | `{ project: "my-stack" }` or `{ container: "my-api", as: "api" }` |
| Grafana Loki | `{ loki: "http://loki:3100", query: '{app="shop"}' }` |
| Elasticsearch, OpenSearch | `{ elastic: "http://es:9200", index: "logs-*", apiKey: process.env.ES_API_KEY }` |

Files, Docker, Loki and Elasticsearch also give the last 24 hours (`--hours` changes that). A command starts now. A command must
keep running and print whole lines; it can be a program of yours that polls any other log store.

## 3. Write `read`

    export default {
      name: "My system",
      logs: [{ file: "/var/log/shop.log", as: "shop" }],
      read({ ts, src, text, json }) {
        const m = /\[(?<req>\w+)\] charged card in (?<ms>\d+)ms/.exec(text)?.groups;
        if (!m) return null;
        const ms = Number(m.ms);
        return { trace: m.req, step: "charge", parent: "order", block: "payments", kind: "http", name: "Charge card", at: ts - ms, ms };
      },
    };

It gets `ts` (the time of the line, in milliseconds), `src` (the name of the source), `text` (the line, with
keys, tokens and e-mail addresses already masked) and `json` (the object, if the line is one).

It answers with

- a step, or a list of steps;
- `[]` for a line that is understood and says nothing worth showing, such as a health check;
- `null` for a line it does not know. Architura then tries by itself.

The fields of a step are those of the [standard format](../FORMAT.md). In an adapter three things differ:

- `trace`, `step`, `block` and `name` are always needed. `step` is an id you choose, unique in its trace.
- **`at` is when the step began, in milliseconds, and without it the time of the line is taken.** Most systems log when
  the work is over, so write `at: ts - ms`.
- `origin` names who asked, for a step without a parent: `origin: "cron"`. Without it that is "Outside".

What makes a good map:

- **One request, one trace.** Use the request, trace or correlation id. If services do not share one, join them by an order
  number, a job id or whatever both sides log.
- **`parent` is what draws the arrows.** An arrow goes from the block of the parent to the block of the step. A parent may arrive later than its children.
- **Durations from two lines:** keep the time of the first in a `Map`, send the step at the second. Delete what is
  done and limit the size of the map: it runs for weeks.
- **Send finished steps, with `ms`.** `event: "start"` is closed early when the first step of the request ends before the others.
- **Names without ids:** `GET /orders/:id`. Every different name is a step of its own in the statistics.
- **Failed means `error`,** with the reason in a few words. An answer of 404 that is normal in your system is not an error.
- **Do not guess.** Show what the lines say. If the logs do not say how long something took, leave the step out or
  send `ms: 0`, and tell the owner which line would help.

Optional, in the same config: `map: { nodes: { payments: { name: "Payments", role: "takes the money" } } }` for names, and
`targets: { job: { good: 10_000, bad: 60_000 } }` for the limits in milliseconds, by kind of step or by block. A block's own limits win, and `request` is the whole request.

## 4. Check it

Run it (`node bin/architura.mjs`; for an old sample add `--hours 100000`) and look at what came out:

    curl -s http://localhost:4780/api/state | node -e '
      const s = JSON.parse(require("fs").readFileSync(0)), n = {};
      for (const t of s.traces) for (const h of t.hops) { const k = `${h.from} -> ${h.block}: ${h.label}`; n[k] = (n[k] ?? 0) + 1; }
      console.log(s.traces.length, "requests,", s.traces.filter((t) => t.status === "failed").length, "failed"); console.table(n);'

Then take one request, find its lines in the log, and compare: the same steps, the same order, the same times. Do that for a slow one and a failed one too.
Lines that made `read` throw are printed as "line skipped".

## 5. Keep it safe

- Architura has no login and listens on its own machine only. Keep it so. To see it from elsewhere, use a tunnel:
  `ssh -L 4780:localhost:4780 my-server`, then open http://localhost:4780.
- Read the logs with an account that can only read. Keep keys in the environment, not in the config.
- What is in a log line can be seen on the page. Leave personal data out of `name`, `detail` and `error`.

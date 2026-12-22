// Replays a public sample of real OpenStack logs as if the system ran now: the lines, their order and
// the time between them stay as they were, only the clock is moved. They are written to three files
// in a temporary folder, as Nova would, and Architura reads those like any other logs.
//
// The sample is downloaded when the demo runs and is not part of Architura. It comes from Loghub,
// https://github.com/logpai/loghub, free for research and academic work: Zhu, He, He, Liu, Lyu,
// "Loghub: A Large Collection of System Log Datasets for AI-driven Log Analytics", ISSRE 2023.

import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const SAMPLE = "https://raw.githubusercontent.com/logpai/loghub/master/OpenStack/OpenStack_2k.log";
export const SERVICES = ["nova-api", "nova-compute", "nova-scheduler"];
const PAST_MS = 10 * 60_000; // this much of the sample is there when the page opens

/** The sample -> [{ at, service, rest }], `at` in milliseconds from its first line. */
export function parse(text) {
  const all = text.split(/\r?\n/).filter(Boolean), lines = all.map((l) => /^(nova-[a-z]+)\.log\S* (\S+) (\S+) (.*)$/.exec(l)).filter(Boolean)
    .map(([, service, day, time, rest]) => ({ at: Date.parse(`${day}T${time}Z`), service, rest }));
  if (lines.length < 0.9 * all.length || !lines.length) throw new Error("the sample is not a log of OpenStack Nova");
  const first = Math.min(...lines.map((l) => l.at));
  return lines.map((l) => ({ ...l, at: l.at - first })).sort((a, b) => a.at - b.at);
}

const two = (n, l = 2) => String(n).padStart(l, "0");
/** One line with a new time. Each round gets ids of its own, or its requests would join those of the last. */
export function stamp({ rest }, ts, round) {
  const d = new Date(ts), tag = two(round % 0xffff, 4);
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}.${two(d.getMilliseconds(), 3)} `
    + rest.replace(/\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{8})[0-9a-f]{4}\b/g, `$1${tag}`)
      .replace(/\b10\.11\.21\.(\d+)/g, (_, n) => `10.11.${21 + (round % 200)}.${n}`);
}

/** Writes the logs and keeps them going. `sample` is a file or an address. */
export async function open(sample = SAMPLE) {
  let text;
  if (/^https?:/.test(sample)) {
    const res = await fetch(sample, { signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`${sample}: HTTP ${res.status}`);
    text = await res.text();
  } else text = readFileSync(sample, "utf8");
  const lines = parse(text), dir = mkdtempSync(join(tmpdir(), "architura-openstack-"));
  const path = (service) => join(dir, `${service}.log`), length = lines.at(-1).at + 2000;
  let start = Date.now() - Math.min(PAST_MS, length / 2), i = 0, round = 0;

  const due = () => {
    const out = Object.fromEntries(SERVICES.map((s) => [s, ""])), now = Date.now();
    while (start + lines[i].at <= now) {
      out[lines[i].service] += stamp(lines[i], start + lines[i].at, round) + "\n";
      if (++i === lines.length) { i = 0; round++; start += length; }
    }
    return out;
  };
  for (const [s, t] of Object.entries(due())) writeFileSync(path(s), t);
  const timer = setInterval(() => { for (const [s, t] of Object.entries(due())) if (t) appendFileSync(path(s), t); }, 50);
  return { logs: SERVICES.map((as) => ({ file: path(as), as })), close: () => { clearInterval(timer); rmSync(dir, { recursive: true, force: true }); } };
}

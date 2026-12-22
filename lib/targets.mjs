// Scores. Every step has two times: up to `good` it is green, beyond `bad` it is red.

/** By kind of step, used until a system sets its own. */
export const DEFAULT_TARGETS = {
  default: { good: 200, bad: 1500 },
  server: { good: 300, bad: 2000 },
  http: { good: 300, bad: 2000 },
  db: { good: 50, bad: 500 },
  cache: { good: 10, bad: 100 },
  queue: { good: 100, bad: 1000 },
  job: { good: 1000, bad: 15000 },
  ai: { good: 1500, bad: 6000 },
};

/** The limits of a step: set on the page, then by block, then by kind. A block that is named like a kind goes by its kind. */
export const targetOf = ({ targets, custom }, { block, stage }) =>
  custom?.targets?.[block] ?? (Object.hasOwn(DEFAULT_TARGETS, block) ? null : targets[block]) ?? targets[stage] ?? targets[block] ?? targets.default ?? DEFAULT_TARGETS.default;

/** 0..100. Within `good`: 80..100; at `bad`: 30; three times `bad` and beyond: 0. */
export function score(ms, { good, bad }) {
  if (ms <= good) return Math.round(100 - 20 * (Math.max(0, ms) / good));
  if (ms <= bad) return Math.round(80 - 50 * (Math.log(ms / good) / Math.log(bad / good)));
  return Math.max(0, Math.round(30 - 30 * (Math.log(ms / bad) / Math.log(3))));
}

export const quantile = (list, q) => {
  if (!list.length) return null;
  const s = [...list].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))];
};
export function groupBy(list, key) {
  const out = new Map();
  for (const x of list) { const k = key(x); (out.get(k) ?? out.set(k, []).get(k)).push(x); }
  return out;
}
export const sec = (ms) => (ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`);

/** Time covered by the pieces inside [t0, t1]; pieces that overlap count once. */
export function covered(t0, t1, pieces) {
  let sum = 0, end = t0;
  for (const [a, b] of pieces.map(([a, b]) => [Math.max(a, t0), Math.min(b, t1)]).sort((x, y) => x[0] - y[0])) {
    if (b <= end || b <= a) continue; // also a piece that began after t1: work that was handed over
    sum += b - Math.max(a, end);
    end = b;
  }
  return sum;
}

// Every print is drawn from its number: the same seed always gives the same picture.
const INKS = {
  Arcs: [["#1f3fd6", "#f26b3a", "#f3e9d2", "#17181a"], ["#0f7b6c", "#f5c33b", "#f4f1ea", "#21306b"], ["#d9364f", "#f7b7a3", "#fbf4ee", "#1c2541"]],
  Blocks: [["#2f6b3c", "#f0c419", "#f5f2e8", "#1b2b20"], ["#141a3a", "#f6d04d", "#e9ecf5", "#2b3a7a"], ["#b5432a", "#e9835c", "#f6ece2", "#3a1a14"]],
  Discs: [["#f0532d", "#1b1c1e", "#f6f3ec", "#f2b134"], ["#3b57c4", "#f28ab2", "#f3f2f7", "#141736"], ["#f2a900", "#e2482d", "#fdf6e3", "#5b2333"]],
  Peaks: [["#2b4c7e", "#e07a5f", "#f2f1ec", "#14213d"], ["#ee6c4d", "#293241", "#e0f0f5", "#3d5a80"], ["#7aa5c9", "#d7e6ee", "#f8fafb", "#2d3f55"]],
};
export function art({ seed, series, name }, label = true) {
  let s = seed * 9301 + 49297;
  const r = () => (s = (s * 9301 + 49297) % 233280) / 233280, pick = (l) => l[Math.floor(r() * l.length)];
  const sets = INKS[series] ?? INKS.Arcs, ink = sets[seed % sets.length], ground = ink[2], colors = [ink[0], ink[1], ink[3]];
  const W = 400, H = 500, c = 100;
  let out = "";
  if (series === "Discs") {
    const n = 5 + Math.floor(r() * 5);
    for (let i = 0; i < n; i++) out += `<circle cx="${60 + r() * 280}" cy="${70 + r() * 360}" r="${35 + r() * 95}" fill="${colors[i % 3]}" style="mix-blend-mode:multiply"/>`;
  } else {
    for (let y = 0; y < H; y += c) for (let x = 0; x < W; x += c) {
      const f = pick(colors), turn = `transform="rotate(${Math.floor(r() * 4) * 90} ${x + 50} ${y + 50})"`;
      if (series === "Blocks") { if (r() > 0.18) out += `<rect x="${x}" y="${y}" width="${pick([40, 60, 80, 100])}" height="${pick([40, 80, 100])}" fill="${f}" ${turn}/>`; }
      else if (series === "Peaks") out += `<path d="M${x} ${y + 100}h100L${x + pick([0, 50, 100])} ${y}z" fill="${f}" ${r() > 0.7 ? turn : ""}/>`;
      else if (r() > 0.1) { out += `<path d="M${x} ${y}h100a100 100 0 0 1-100 100z" fill="${f}" ${turn}/>`; if (r() > 0.6) out += `<path d="M${x} ${y}h50a50 50 0 0 1-50 50z" fill="${ground}" ${turn}/>`; }
    }
  }
  return `<svg viewBox="0 0 ${W} ${H}" ${label ? `role="img" aria-label="${name}, a print in the ${series} series"` : 'aria-hidden="true"'}><rect width="${W}" height="${H}" fill="${ground}"/>${out}</svg>`;
}

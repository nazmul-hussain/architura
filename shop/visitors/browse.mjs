// Pretend customers: look around, fill a cart, sometimes buy. Now and then staff refill the shelves.
const SHOP = process.env.SHOP_URL ?? "http://web";
const wait = (a, b = a * 2) => new Promise((r) => setTimeout(r, a + Math.random() * (b - a)));
const any = (list) => list[Math.floor(Math.random() * list.length)];
let n = 0;

async function visit() {
  let cookie = "";
  const api = async (method, path, body) => {
    const res = await fetch(`${SHOP}/api${path}`, { method, headers: { "content-type": "application/json", cookie }, body: body && JSON.stringify(body) });
    cookie ||= res.headers.get("set-cookie")?.split(";")[0] ?? "";
    return res.json();
  };
  const prints = await api("GET", `/products?series=${any(["", "Arcs", "Blocks", "Discs", "Peaks"])}`);
  await wait(1500);
  const low = prints.find((p) => p.stock < 3);
  if (low) await api("PATCH", `/admin/products/${low.id}`, { stock: 20 });
  const one = await api("GET", `/products/${any(prints).slug}`);
  await wait(1500);
  if (Math.random() < 0.35) return;
  await api("PUT", `/cart/items/${one.id}`, { quantity: 1 });
  await wait(1500);
  if (Math.random() < 0.25) return;
  const card = ++n % 9 === 0 ? "test-down" : n % 5 === 0 ? "test-declined" : "test-ok";
  await api("POST", "/orders", { email: `visitor${n}@example.com`, name: "A visitor", address: "1 Example Street", card });
}
for (;;) { await visit().catch((err) => console.error("visit failed:", err.message)); await wait(1500, 4000); }

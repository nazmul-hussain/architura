import { art } from "/art.js";

const $ = (s) => document.querySelector(s), page = $("#page");
const SERIES = ["Arcs", "Blocks", "Discs", "Peaks"];
const money = (cents) => new Intl.NumberFormat("en-IE", { style: "currency", currency: "EUR" }).format(cents / 100);
const esc = (v) => String(v).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

async function api(method, path, body) {
  let res;
  try { res = await fetch(`/api${path}`, { method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body) }); } catch { throw new Error("The shop cannot be reached. Check your connection."); }
  const data = await res.json().catch(() => ({ error: "The shop does not answer right now. Try again in a moment." }));
  if (!res.ok) throw new Error(data.error);
  return data;
}
let toastTimer;
function toast(text) { $("#toast").textContent = text; $("#toast").classList.add("on"); clearTimeout(toastTimer); toastTimer = setTimeout(() => $("#toast").classList.remove("on"), 2500); }
const setCount = (cart) => { $("#count").textContent = cart.items.reduce((n, i) => n + i.quantity, 0); };

const card = (p) => `<li><a href="/print/${p.slug}"><span class="art">${art(p)}</span><h3>${esc(p.name)}</h3><p>${esc(p.artist)} <b>${p.stock ? money(p.price) : "Sold out"}</b></p></a></li>`;

const pages = {
  async wall(query) {
    const series = query.get("series") ?? "", q = query.get("q") ?? "";
    const prints = await api("GET", `/products?${new URLSearchParams({ series, q })}`);
    const title = q ? `“${esc(q)}”` : series ? esc(series) : "Prints cut from simple shapes";
    return [q || series || "Halden Prints", `<h1>${title}</h1>${prints.length ? `<ul class="wall ${q || series ? "" : "lead"}">${prints.map(card).join("")}</ul>` : '<p class="soft">No print or artist has that name. <a href="/">See all prints</a></p>'}`];
  },
  async print(slug) {
    const p = await api("GET", `/products/${encodeURIComponent(slug)}`);
    const left = p.stock === 0 ? '<p class="low">Sold out</p>' : p.stock < 6 ? `<p class="low">${p.stock} left</p>` : '<p class="soft">Ready to send, 40 × 50 cm</p>';
    return [p.name, `<article class="print"><div class="art">${art(p)}</div><div><h1>${esc(p.name)}</h1><p>${esc(p.artist)}, <a href="/?series=${p.series}">${p.series}</a></p><p class="about">${esc(p.about)}</p><p class="price">${money(p.price)}</p><button id="add" ${p.stock ? "" : "disabled"}>Add to cart</button>${left}</div></article><h2>Close in price</h2><ul class="wall">${p.related.slice(0, 5).map(card).join("")}</ul>`, () => {
      $("#add").onclick = async (e) => {
        const button = e.target;
        button.disabled = true;
        try {
          const now = (await api("GET", "/cart")).items.find((i) => i.id === p.id)?.quantity ?? 0;
          setCount(await api("PUT", `/cart/items/${p.id}`, { quantity: now + 1 }));
          toast(`${p.name} is in your cart`);
        } catch (err) { toast(err.message); }
        button.disabled = false;
      };
    }];
  },
  async cart() {
    const cart = await api("GET", "/cart");
    setCount(cart);
    if (!cart.items.length) return ["Cart", '<h1>Your cart is empty</h1><p style="margin-top:24px"><a class="button" href="/">See the prints</a></p>'];
    return ["Cart", `<h1>Your cart</h1><div class="checkout"><div><ul class="lines">${cart.items.map((i) => `<li><span class="art">${art(i, false)}</span><div><b>${esc(i.name)}</b><div class="qty"><button class="plain" data-id="${i.id}" data-to="${i.quantity - 1}" aria-label="One ${esc(i.name)} less">−</button>${i.quantity}<button class="plain" data-id="${i.id}" data-to="${i.quantity + 1}" aria-label="One ${esc(i.name)} more">+</button></div></div><b>${money(i.price * i.quantity)}</b></li>`).join("")}</ul><p class="total"><span>Total</span><span>${money(cart.total)}</span></p></div>
      <form class="pay"><h2>Delivery and payment</h2>
        <label>Name <input name="name" autocomplete="name" required maxlength="120"></label>
        <label>Email <input name="email" type="email" autocomplete="email" required></label>
        <label>Address <textarea name="address" rows="2" autocomplete="street-address" required minlength="5"></textarea></label>
        <fieldset><legend>Test card</legend>
          <label><input type="radio" name="card" value="test-ok" checked> Works</label>
          <label><input type="radio" name="card" value="test-declined"> Is declined</label>
          <label><input type="radio" name="card" value="test-down"> The bank does not answer</label></fieldset>
        <p class="error" role="alert"></p><button>Pay ${money(cart.total)}</button></form></div>`, () => {
      for (const b of document.querySelectorAll("[data-to]")) b.onclick = async () => { b.disabled = true; try { await api("PUT", `/cart/items/${b.dataset.id}`, { quantity: Number(b.dataset.to) }); } catch (err) { toast(err.message); } show(); };
      $("form.pay").onsubmit = async (e) => {
        e.preventDefault();
        const button = e.target.querySelector("button"), label = button.textContent, body = Object.fromEntries(new FormData(e.target));
        button.disabled = true; button.textContent = "Paying…"; $(".error").textContent = "";
        try { const { id } = await api("POST", "/orders", body); go(`/order/${id}`); } catch (err) { $(".error").textContent = err.message; button.disabled = false; button.textContent = label; }
      };
    }];
  },
  async order(id) {
    const o = await api("GET", `/orders/${encodeURIComponent(id)}`);
    return [`Order ${o.id}`, `<h1>${o.status === "shipped" ? "On its way" : "Thank you"}</h1><p class="soft" style="margin:14px 0 28px">Order ${esc(o.id)}, ${o.status}</p><div style="max-width:560px">${o.items.map((i) => `<p class="total" style="border-top-width:1px;font-size:17px"><span>${i.quantity} × ${esc(i.name)}</span><span>${money(i.price * i.quantity)}</span></p>`).join("")}<p class="total"><span>Total</span><span>${money(o.total)}</span></p><a class="button" href="/">Back to the prints</a></div>`, () => { api("GET", "/cart").then(setCount).catch(() => {}); }];
  },
  async staff() {
    const [orders, prints] = await Promise.all([api("GET", "/admin/orders"), api("GET", "/products")]);
    return ["Staff", `<h1>Staff</h1><h2 style="margin-top:32px">Orders</h2><div class="scroll"><table><tr><th>Order</th><th>Placed</th><th>Prints</th><th>Total</th><th>Status</th></tr>${orders.map((o) => `<tr><td><a href="/order/${o.id}">${o.id}</a></td><td>${new Date(o.created_at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}</td><td>${plural(o.items.reduce((n, i) => n + i.quantity, 0), "print")}</td><td>${money(o.total)}</td><td>${o.status === "paid" ? `<button class="plain" data-ship="${o.id}">Mark as shipped</button>` : "Shipped"}</td></tr>`).join("") || '<tr><td colspan="5">No orders yet.</td></tr>'}</table></div>
      <h2>Prints</h2><div class="scroll"><table><tr><th>Print</th><th>Price (€)</th><th>In stock</th><th></th></tr>${prints.map((p) => `<tr data-id="${p.id}"><td>${esc(p.name)}</td><td><input name="price" type="number" min="1" step="0.01" value="${p.price / 100}" aria-label="Price of ${esc(p.name)}"></td><td><input name="stock" type="number" min="0" value="${p.stock}" aria-label="Stock of ${esc(p.name)}"></td><td><button class="plain" data-save>Save</button></td></tr>`).join("")}</table></div>`, () => {
      for (const b of document.querySelectorAll("[data-ship]")) b.onclick = async () => { b.disabled = true; try { await api("PATCH", `/admin/orders/${b.dataset.ship}`, { status: "shipped" }); b.replaceWith("Shipped"); toast("Marked as shipped"); } catch (err) { toast(err.message); b.disabled = false; } };
      for (const b of document.querySelectorAll("[data-save]")) b.onclick = async () => {
        const row = b.closest("tr"), get = (n) => Number(row.querySelector(`[name=${n}]`).value);
        try { await api("PATCH", `/admin/products/${row.dataset.id}`, { price: Math.round(get("price") * 100), stock: get("stock") }); toast("Saved"); } catch (err) { toast(err.message); }
      };
    }];
  },
};

let turn = 0;
async function show() {
  const mine = ++turn, url = new URL(location.href), [, first, arg] = url.pathname.split("/"), series = url.searchParams.get("series");
  $("#series").innerHTML = SERIES.map((s) => `<a href="/?series=${s}" ${s === series ? 'aria-current="page"' : ""}>${s}</a>`).join("");
  $("#search input").value = url.searchParams.get("q") ?? "";
  let view;
  try {
    view = !first ? await pages.wall(url.searchParams)
      : Object.hasOwn(pages, first) && first !== "wall" ? await pages[first](decodeURIComponent(arg ?? ""))
      : ["Not found", '<h1>There is no such page</h1><p style="margin-top:16px"><a href="/">See the prints</a></p>'];
  } catch (err) { view = ["Problem", `<h1>That did not work</h1><p style="margin:16px 0">${esc(err.message)}</p><button id="again">Try again</button>`, () => { $("#again").onclick = show; }]; }
  if (mine !== turn) return;
  const [title, html, ready] = view;
  document.title = title === "Halden Prints" ? title : `${title}, Halden Prints`;
  page.innerHTML = html;
  ready?.();
}
function go(to) { history.pushState(null, "", to); scrollTo(0, 0); show().then(() => page.focus({ preventScroll: true })); }
document.addEventListener("click", (e) => {
  const a = e.target.closest("a");
  if (!a || a.origin !== location.origin || a.hash || e.metaKey || e.ctrlKey || e.shiftKey || e.button) return;
  e.preventDefault(); go(a.href);
});
$("#search").onsubmit = (e) => { e.preventDefault(); go(`/?${new URLSearchParams({ q: e.target.q.value.trim() })}`); };
addEventListener("popstate", show);
show();
if (!/^\/(cart|order)/.test(location.pathname)) api("GET", "/cart").then(setCount).catch(() => {});

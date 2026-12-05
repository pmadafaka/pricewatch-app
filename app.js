/* Árfigyelő – reads/writes config.json in the private repo through the GitHub API.
   Token and repo are kept only in this browser (localStorage). */
"use strict";

const DEFAULT_REPO = "pmadafaka/pricewatch";
const WORKFLOW = "watch.yml";
const STORE_NAMES = { bestbuy: "Best Buy", walmart: "Walmart", rfd: "RedFlagDeals", amazon: "Amazon.ca", google: "Google Shopping", reverb: "Reverb", web: "A link oldala", shopify: "A link boltja", link: "Link" };
const DEMO = new URLSearchParams(location.search).has("demo");

const $ = (s) => document.querySelector(s);
/* The token is kept in localStorage AND a long-lived cookie, and persistent storage is
   requested, so iOS does not drop it and the home-screen app keeps it between launches. */
const COOKIE_PATH = location.pathname.replace(/[^/]*$/, "");
function cookieGet(name) {
  const m = document.cookie.match(new RegExp("(?:^|; )" + name + "=([^;]*)"));
  return m ? decodeURIComponent(m[1]) : "";
}
function cookieSet(name, v) {
  const life = v ? "Max-Age=31536000" : "Max-Age=0";
  document.cookie = `${name}=${encodeURIComponent(v || "")}; ${life}; Path=${COOKIE_PATH}; SameSite=Strict${location.protocol === "https:" ? "; Secure" : ""}`;
}
const ls = {
  get token() {
    const t = localStorage.getItem("pw_token") || cookieGet("pw_token");
    if (t && !localStorage.getItem("pw_token")) localStorage.setItem("pw_token", t);
    return t || "";
  },
  set token(v) {
    v ? localStorage.setItem("pw_token", v) : localStorage.removeItem("pw_token");
    cookieSet("pw_token", v);
    if (v && navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  },
  get repo() { return localStorage.getItem("pw_repo") || (DEFAULT_REPO.startsWith("__") ? "" : DEFAULT_REPO); },
  set repo(v) { localStorage.setItem("pw_repo", v); },
};

let config = { watches: [] };
let state = {};
let editingId = null;
let mode = "spec";

/* ---------------- GitHub API ---------------- */

async function gh(path, opts = {}) {
  if (DEMO) return demoApi(path, opts);
  const res = await fetch(`https://api.github.com/repos/${ls.repo}${path}`, {
    cache: "no-store",
    ...opts,
    headers: {
      Authorization: `Bearer ${ls.token}`,
      Accept: opts.accept || "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(opts.body ? { "Content-Type": "application/json" } : {}),
    },
  });
  if (!res.ok) {
    const err = new Error(`GitHub ${res.status}`);
    err.status = res.status;
    throw err;
  }
  if (res.status === 204) return null;
  return opts.accept === "application/vnd.github.raw+json" ? res.text() : res.json();
}

const b64decode = (b64) => new TextDecoder().decode(Uint8Array.from(atob(b64.replace(/\s/g, "")), (c) => c.charCodeAt(0)));
const b64encode = (str) => {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  bytes.forEach((b) => (bin += String.fromCharCode(b)));
  return btoa(bin);
};

async function loadConfig() {
  try {
    const f = await gh("/contents/config.json");
    return { data: JSON.parse(b64decode(f.content)), sha: f.sha };
  } catch (e) {
    if (e.status === 404) return { data: { watches: [] }, sha: null };
    throw e;
  }
}

async function loadState() {
  try {
    return JSON.parse(await gh("/contents/state.json", { accept: "application/vnd.github.raw+json" }));
  } catch (e) {
    if (e.status === 404) return {};
    throw e;
  }
}

/* Re-reads config, applies fn, writes back. Retries once if the file changed meanwhile. */
async function mutate(fn, message) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const { data, sha } = await loadConfig();
    fn(data);
    try {
      await gh("/contents/config.json", {
        method: "PUT",
        body: JSON.stringify({ message, content: b64encode(JSON.stringify(data, null, 1) + "\n"), ...(sha ? { sha } : {}) }),
      });
      config = data;
      return;
    } catch (e) {
      if (e.status !== 409 && e.status !== 422) throw e;
    }
  }
  throw new Error("Nem sikerült menteni, próbáld újra.");
}

async function dispatch(test) {
  await gh(`/actions/workflows/${WORKFLOW}/dispatches`, {
    method: "POST",
    body: JSON.stringify({ ref: "main", inputs: { test: test ? "true" : "false" } }),
  });
}

async function latestRun() {
  const r = await gh(`/actions/runs?per_page=1&event=workflow_dispatch`);
  return r.workflow_runs && r.workflow_runs[0];
}

/* ---------------- helpers ---------------- */

const money = (x) => (x == null ? "–" : "$" + Number(x).toLocaleString("en-CA", { minimumFractionDigits: 2, maximumFractionDigits: 2 }));

function ago(isoStr) {
  if (!isoStr) return "még nem volt";
  const s = (Date.now() - Date.parse(isoStr)) / 1000;
  if (s < 90) return "most";
  if (s < 3600) return `${Math.round(s / 60)} perce`;
  if (s < 86400) return `${Math.round(s / 3600)} órája`;
  return `${Math.round(s / 86400)} napja`;
}

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function watchName(w) {
  if (w.name) return w.name;
  if (w.mode === "link") {
    const s = state.watches?.[w.id];
    const t = s?.identified || s?.best?.title;
    return t ? t.slice(0, 60) : "Termék linkről";
  }
  return [w.product, w.version, w.size].filter(Boolean).join(" ");
}

function toast(text, ms = 2600) {
  const t = $("#toast");
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.hidden = true), ms);
}

function show(id) {
  $("#setup").hidden = id !== "setup";
  $("#main").hidden = id !== "main";
  $("#addBtn").hidden = id !== "main";
}

/* ---------------- render ---------------- */

const CONN = { any: null, gps: "csak GPS", cellular: "GPS + Cellular" };
const MAT = { any: null, aluminum: "alumínium", titanium: "titán", "stainless steel": "acél" };
const COND_LABEL = { new: "Új", openbox: "Open Box", refurb: "Felújított/használt" };
const COND_ORDER = ["new", "openbox", "refurb"];
const LAYOUT_LABEL = { en: "Angol kiosztás", fr: "Francia kiosztás" };
const LAYOUT_ORDER = ["en", "fr"];
const KEYPAD_LABEL = { without: "Numerikus nélkül", with: "Numerikus" };
const KEYPAD_ORDER = ["without", "with"];
function keypadsOf(w) {
  const k = (w.keypads || []).filter((x) => KEYPAD_ORDER.includes(x));
  return k.length ? k : w.keypad === false ? ["without"] : KEYPAD_ORDER;
}
function layoutsOf(w) { return (w.layouts && w.layouts.length ? w.layouts : LAYOUT_ORDER).filter((x) => LAYOUT_ORDER.includes(x)); }
function condsOf(w) {
  if (w.conditions && w.conditions.length) return w.conditions;
  return { new: ["new"], openbox: ["new", "openbox"] }[w.condition || "new"] || COND_ORDER;
}

function render() {
  $("#lastRun").textContent = `Utolsó ellenőrzés: ${ago(state.last_run)}`;
  const list = $("#list");
  const ws = config.watches || [];
  if (!ws.length) {
    list.innerHTML = `<div class="empty">Még nincs figyelt termék.<br>Nyomd meg az <b>＋ Új figyelés</b> gombot.</div>`;
  } else {
    // "külön kártyán": one card per chosen condition (Új / Open Box / Felújított)
    list.innerHTML = ws.flatMap((w) => (w.splitConds && condsOf(w).length > 1
      ? condsOf(w).map((c) => cardHtml(w, c)) : [cardHtml(w)])).join("");
  }

  const stores = state.stores || {};
  $("#stores").innerHTML = Object.keys(stores).sort().map((k) => {
    const h = stores[k];
    const bad = !!h.failing_since;
    return `<span class="chip" title="${esc(h.last_error || "")}">${bad ? "⚠️" : "✅"} ${esc(STORE_NAMES[k] || k)}${bad ? " – " + esc(h.last_error || "hiba") : ""}</span>`;
  }).join("");
}

const varTag = (o) => (o && o.variant ? ` <span class="chip var">⌨︎ ${esc(o.variant)}</span>` : "");

const condText = (w, cond) => (cond ? COND_LABEL[cond] : condsOf(w).map((c) => COND_LABEL[c]).join(" + "));

function cardHtml(w, cond) {
  const s = (state.watches || {})[w.id];
  const linkStores = (w.stores || ["bestbuy", "amazon", "google", "reverb", "rfd"]).filter((x) => x !== "walmart").map((x) => STORE_NAMES[x]).join(", ");
  const chips = w.mode === "link"
    ? ["🔗 " + (STORE_NAMES[storeOf(w.url)] || hostOf(w.url)), linkStores || "csak ez a bolt", condText(w, cond),
       ...(layoutsOf(w).length === 1 ? ["⌨︎ csak " + LAYOUT_LABEL[layoutsOf(w)[0]].toLowerCase()] : []),
       ...(keypadsOf(w).length === 1 ? ["⌨︎ csak " + KEYPAD_LABEL[keypadsOf(w)[0]].toLowerCase()] : []), ...(w.shops || []).map((x) => "★ " + x)]
    : [w.size, CONN[w.connectivity], MAT[w.material], w.color,
       condText(w, cond),
       layoutsOf(w).length === 1 ? "⌨︎ csak " + LAYOUT_LABEL[layoutsOf(w)[0]].toLowerCase() : null,
       keypadsOf(w).length === 1 ? "⌨︎ csak " + KEYPAD_LABEL[keypadsOf(w)[0]].toLowerCase() : null,
       (w.stores || []).filter((x) => x !== "walmart").map((x) => STORE_NAMES[x]).join(", "),
       ...(w.shops || []).map((x) => "★ " + x)].filter(Boolean);

  const hasTarget = w.maxPrice !== null && w.maxPrice !== "" && w.maxPrice !== undefined;
  const target = hasTarget ? `Célár<br><b>${money(w.maxPrice)}</b>` : `Célár<br><b>bármilyen leárazás</b>`;

  let body;
  if (w.paused) {
    body = `<span class="badge wait">⏸ Kikapcsolva – most nem figyeli</span>`;
  } else if (!s) {
    body = `<span class="badge wait">⏳ A következő ellenőrzésnél nézi meg</span>`;
  } else {
    const bbc = s.best_by_cond || {};
    const best = cond ? bbc[cond] : s.best;
    const deals = (s.deals || []).filter((d) => !cond || (d.cond || "new") === cond);
    const matches = cond ? (s.offers || []).filter((o) => (o.cond || "new") === cond).length : s.matches;
    const priceHtml = best
      ? `<div class="price">${money(best.price)}${best.regular && best.regular > best.price + 0.01 ? `<small>${money(best.regular)}</small>` : ""}</div>
         <div class="best-from">legolcsóbb most: <a href="${esc(best.url)}" target="_blank" rel="noopener">${esc(best.seller || STORE_NAMES[best.store])} ↗</a>${varTag(best)}</div>`
      : `<div class="price">–</div><div class="best-from">${matches ? "csak akciós hirdetés, ár nélkül" : cond ? "most nincs " + COND_LABEL[cond].toLowerCase() + " ajánlat" : "nincs egyező termék"}</div>`;
    const badge = deals.length
      ? `<span class="badge good">🎉 ${deals.length} akció most${deals.length >= 30 ? "+" : ""}</span>`
      : `<span class="badge wait">Még nincs akció a feltételeid szerint</span>`;
    const catRows = cond ? "" : `<div class="cats">${condsOf(w).map((c) => {
      const o = bbc[c];
      return `<div class="cat"><span>${COND_LABEL[c]}</span>${o
        ? `<span class="cat-r"><a href="${esc(o.url)}" target="_blank" rel="noopener"><b>${money(o.price)}</b> · ${esc(o.seller || STORE_NAMES[o.store])} ↗</a>${varTag(o)}</span>`
        : `<em>nincs most</em>`}</div>`;
    }).join("")}</div>`;
    const kindRows = (by, keys, labels) => Object.keys(by || {}).length ? `<div class="cats layouts">${keys.map((x) => {
      const o = by[x];
      return `<div class="cat"><span>⌨︎ ${labels[x]}</span>${o
        ? `<span class="cat-r"><a href="${esc(o.url)}" target="_blank" rel="noopener"><b>${money(o.price)}</b> · ${esc(o.seller || STORE_NAMES[o.store])} ↗</a> <em>${COND_LABEL[o.cond || "new"]}</em></span>`
        : `<em>nincs most</em>`}</div>`;
    }).join("")}</div>` : "";
    const layoutRows = cond ? "" : kindRows(s.best_by_layout, layoutsOf(w), LAYOUT_LABEL) + kindRows(s.best_by_keypad, keypadsOf(w), KEYPAD_LABEL);
    const groups = COND_ORDER.map((c) => [c, deals.filter((d) => (d.cond || "new") === c)]).filter(([, l]) => l.length);
    const dealList = deals.length
      ? `<details class="deals"><summary>Akciók megnézése</summary>${groups.map(([c, l]) => `
          <h3>${COND_LABEL[c]} (${l.length})</h3><ul>${l.map((d) => `
          <li><b>${d.price == null ? "ár a linken" : money(d.price)}</b> · ${esc(d.seller || STORE_NAMES[d.store])}${d.match === "maybe" ? " · <em>lehetséges</em>" : ""}${varTag(d)}<br>
          <a href="${esc(d.url)}" target="_blank" rel="noopener">${esc(d.title)}</a></li>`).join("")}</ul>`).join("")}</details>`
      : "";
    const errs = Object.entries(s.errors || {}).map(([k, v]) => `⚠️ ${esc(STORE_NAMES[k] || k)}: ${esc(v)}`).join("<br>");
    body = `<div class="price-line"><div>${priceHtml}</div><div class="target">${target}</div></div>
      ${catRows}${layoutRows}${badge}${dealList}${errs ? `<div class="errs">${errs}</div>` : ""}
      <div class="checked">Ellenőrizve: ${ago(s.checked)} · ${matches} egyező ajánlat</div>`;
  }

  const cnt = s ? (cond ? (s.offers || []).filter((o) => (o.cond || "new") === cond).length : s.matches) : 0;
  return `<article class="card ${w.paused ? "paused" : ""}" data-id="${esc(w.id)}"${cond ? ` data-cond="${cond}"` : ""}>
    <h2>${esc(watchName(w))}${cond ? ` <span class="cond-tag">· ${COND_LABEL[cond]}</span>` : ""}</h2>
    <div class="chips">${chips.map((c) => `<span class="chip">${esc(c)}</span>`).join("")}</div>
    ${body}
    ${s && !w.paused ? `<button class="btn wide shops-btn" data-act="shops">🏷 Minden bolt és ár${cnt ? ` (${cnt})` : ""}</button>` : ""}
    <div class="card-actions">
      <button class="btn" data-act="edit">Szerkesztés</button>
      <button class="btn" data-act="pause">${w.paused ? "▶︎ Bekapcsolás" : "⏸ Kikapcsolás"}</button>
      <button class="btn danger" data-act="delete">${cond ? "Ezt elrejti" : "Törlés"}</button>
    </div>
  </article>`;
}

function storeOf(url) {
  const u = (url || "").toLowerCase();
  if (u.includes("bestbuy.ca")) return "bestbuy";
  if (u.includes("walmart.ca") || u.includes("walmart.com")) return "walmart";
  if (/(^|[\/.])amazon\.(ca|com)\b|(^|[\/.])a\.co\/|amzn\./.test(u)) return "amazon";
  return null;
}

function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return "link"; }
}

/* ---------------- load ---------------- */

async function refresh(quiet) {
  try {
    const [c, s] = await Promise.all([loadConfig(), loadState()]);
    config = c.data;
    state = s;
    render();
  } catch (e) {
    if (e.status === 401 || e.status === 403) {
      toast("A belépőkód nem érvényes vagy lejárt. Add meg újra.", 4000);
      show("setup");
      return;
    }
    if (!quiet) toast("Nem sikerült betölteni: " + e.message);
  }
}

/* ---------------- sheet (add / edit) ---------------- */

const F = (id) => $("#f_" + id);

function setMode(m) {
  mode = m;
  document.querySelectorAll(".seg button").forEach((b) => b.classList.toggle("on", b.dataset.mode === m));
  $("#specFields").hidden = m !== "spec";
  $("#linkFields").hidden = m !== "link";
}

function openSheet(w) {
  editingId = w ? w.id : null;
  $("#sheetTitle").textContent = w ? "Szerkesztés" : "Új figyelés";
  $("#sheetMsg").textContent = "";
  const v = w || { mode: "spec", product: "Apple Watch", version: "", size: "", connectivity: "any", material: "any", color: "", conditions: ["new", "openbox", "refurb"], stores: ["bestbuy", "amazon", "google", "rfd"] };
  setMode(v.mode || "spec");
  for (const k of ["product", "version", "size", "color", "url", "name"]) F(k).value = v[k] || "";
  F("connectivity").value = v.connectivity || "any";
  F("material").value = v.material || "any";
  F("maxPrice").value = v.maxPrice ?? "";
  F("shops").value = (v.shops || []).join(", ");
  document.querySelectorAll("#storeChecks input").forEach((c) => (c.checked = (v.stores || (v.mode === "link" ? ["bestbuy", "amazon", "google", "reverb", "rfd"] : [])).includes(c.value)));
  const lays = layoutsOf(v);
  document.querySelectorAll("#layoutChecks input").forEach((c) => (c.checked = lays.includes(c.value)));
  const kps = keypadsOf(v);
  document.querySelectorAll("#keypadChecks input").forEach((c) => (c.checked = kps.includes(c.value)));
  const conds = condsOf(v);
  document.querySelectorAll("#condChecks input").forEach((c) => (c.checked = conds.includes(c.value)));
  F("splitConds").checked = !!v.splitConds;
  $("#sheet").hidden = false;
}

function readSheet() {
  const maxRaw = F("maxPrice").value.trim().replace(",", ".");
  const base = {
    id: editingId || "w" + Date.now().toString(36),
    mode,
    name: F("name").value.trim(),
    maxPrice: maxRaw === "" ? null : Number(maxRaw),
    paused: false,
    shops: F("shops").value.split(",").map((x) => x.trim()).filter(Boolean).slice(0, 5),
    layouts: [...document.querySelectorAll("#layoutChecks input:checked")].map((c) => c.value),
    keypads: [...document.querySelectorAll("#keypadChecks input:checked")].map((c) => c.value),
    splitConds: F("splitConds").checked,
  };
  if (!base.keypads.length) throw new Error("Válassz legalább egyet: Numerikus nélkül vagy Numerikus.");
  if (!base.layouts.length) throw new Error("Válassz legalább egy billentyűzet-kiosztást (Angol vagy Francia).");
  if (base.maxPrice !== null && !(base.maxPrice > 0)) throw new Error("A célár legyen pozitív szám, vagy hagyd üresen.");
  if (mode === "link") {
    const url = F("url").value.trim();
    if (!/^https?:\/\//i.test(url)) throw new Error("Illessz be egy teljes linket (https://…).");
  }
  const stores = [...document.querySelectorAll("#storeChecks input:checked")].map((c) => c.value);
  const conditions = [...document.querySelectorAll("#condChecks input:checked")].map((c) => c.value);
  if (mode === "link") {
    if (!conditions.length) throw new Error("Válassz legalább egy állapotot (Új, Open Box, Felújított).");
    return { ...base, url: F("url").value.trim(), stores, conditions };
  }
  const product = F("product").value.trim();
  if (!product) throw new Error("Add meg a terméket (pl. Apple Watch).");
  if (!stores.length) throw new Error("Válassz legalább egy boltot.");
  if (!conditions.length) throw new Error("Válassz legalább egy állapotot (Új, Open Box, Felújított).");
  return {
    ...base, product,
    version: F("version").value.trim(),
    size: F("size").value.trim(),
    connectivity: F("connectivity").value,
    material: F("material").value,
    color: F("color").value.trim(),
    conditions,
    stores,
  };
}

async function saveSheet() {
  let w;
  try { w = readSheet(); } catch (e) { $("#sheetMsg").textContent = e.message; $("#sheetMsg").className = "msg err"; return; }
  $("#sheetSave").disabled = true;
  $("#sheetMsg").className = "msg";
  $("#sheetMsg").textContent = "Mentés…";
  try {
    const old = (config.watches || []).find((x) => x.id === w.id);
    if (old) w.paused = old.paused;
    await mutate((c) => {
      c.watches = c.watches || [];
      const i = c.watches.findIndex((x) => x.id === w.id);
      if (i >= 0) c.watches[i] = w; else c.watches.push(w);
    }, `${editingId ? "Módosítva" : "Új figyelés"}: ${watchName(w)}`);
    $("#sheet").hidden = true;
    render();
    toast("Mentve. Most lefut egy ellenőrzés…");
    runNow(true);
  } catch (e) {
    $("#sheetMsg").className = "msg err";
    $("#sheetMsg").textContent = "Nem sikerült menteni: " + e.message;
  } finally {
    $("#sheetSave").disabled = false;
  }
}

/* ---------------- all shops & prices ---------------- */

function offerKey(o) { return o.url || `${o.store}|${o.title}|${o.price}`; }

function openShops(w, cond) {
  const s = (state.watches || {})[w.id] || {};
  let offers = s.offers && s.offers.filter((o) => !cond || (o.cond || "new") === cond);
  const partial = !offers;
  if (partial) {
    // state written before the full list existed: show what we have
    const seen = new Set();
    offers = [...Object.values(s.best_by_cond || {}), s.best, ...(s.deals || [])].filter(Boolean)
      .filter((o) => !seen.has(offerKey(o)) && seen.add(offerKey(o)));
    offers.sort((a, b) => (a.price == null) - (b.price == null) || (a.price || 0) - (b.price || 0));
    if (cond) offers = offers.filter((o) => (o.cond || "new") === cond);
  }
  const dealKeys = new Set((s.deals || []).map(offerKey));
  const groups = new Map();
  for (const o of offers) {
    const name = o.seller || STORE_NAMES[o.store] || o.store;
    if (!groups.has(name)) groups.set(name, { via: o.seller && o.store !== "web" && o.store !== "shopify" ? STORE_NAMES[o.store] : "", list: [] });
    groups.get(name).list.push(o);
  }
  const shopHtml = [...groups].map(([name, g]) => `
    <section class="shop">
      <h3>${esc(name)}${g.via ? ` <em>· ${esc(g.via)}</em>` : ""}</h3>
      <ul>${g.list.map((o) => `
        <li>
          <div class="shop-price"><b>${o.price == null ? "ár a linken" : money(o.price)}</b>${o.regular && o.price != null && o.regular > o.price + 0.01 ? ` <small>${money(o.regular)}</small>` : ""}
            <span class="chip">${COND_LABEL[o.cond || "new"]}</span>${varTag(o)}${dealKeys.has(offerKey(o)) ? ` <span class="chip good">🎉 akció</span>` : ""}${o.match === "maybe" ? ` <span class="chip">lehetséges</span>` : ""}</div>
          <a href="${esc(o.url)}" target="_blank" rel="noopener">${esc(o.title || "Megnyitás")} ↗</a>
        </li>`).join("")}</ul>
    </section>`).join("");

  const found = new Set(offers.map((o) => o.store));
  const errors = s.errors || {};
  const checkedStores = (s.stores || []).filter((k) => k !== "walmart" && !found.has(k));
  const empty = checkedStores.map((k) => `<li>${esc(STORE_NAMES[k] || k)} – ${errors[k] ? "⚠️ " + esc(errors[k]) : "nincs egyező termék"}</li>`).join("");

  $("#shopsBody").innerHTML = `
    <h2 class="shops-title">${esc(watchName(w))}${cond ? ` · ${COND_LABEL[cond]}` : ""}</h2>
    <p class="sub">${offers.length} ajánlat ${groups.size} helyről · ellenőrizve: ${ago(s.checked)} · legolcsóbb elöl</p>
    ${partial ? `<p class="hint">A teljes lista a következő ellenőrzés után jelenik meg (↻ Ellenőrzés most). Addig csak a legjobb árak és akciók látszanak.</p>` : ""}
    ${shopHtml || `<div class="empty">Most egyik boltban sincs egyező termék.</div>`}
    ${empty ? `<div class="shop none"><h3>Ahol nem talált</h3><ul>${empty}</ul></div>` : ""}`;
  $("#shopsSheet").hidden = false;
  $("#shopsSheet .sheet-card").scrollTop = 0;
}

$("#shopsClose").onclick = () => ($("#shopsSheet").hidden = true);
$("#shopsSheet").onclick = (ev) => { if (ev.target.id === "shopsSheet") $("#shopsSheet").hidden = true; };

/* ---------------- run now / test ---------------- */

let polling = null;
async function runNow(silent) {
  const msg = $("#runMsg");
  $("#runNow").disabled = true;
  try {
    const before = await latestRun().catch(() => null);
    await dispatch(false);
    msg.className = "msg";
    msg.textContent = "Ellenőrzés elindítva… (kb. 1 perc)";
    const started = Date.now();
    clearInterval(polling);
    polling = setInterval(async () => {
      const r = await latestRun().catch(() => null);
      const isNew = r && (!before || r.id !== before.id);
      if (isNew && r.status === "completed") {
        clearInterval(polling);
        $("#runNow").disabled = false;
        msg.textContent = r.conclusion === "success" ? "Kész ✓" : "Az ellenőrzés hibával állt le – a GitHubon látszik a részlet.";
        msg.className = r.conclusion === "success" ? "msg" : "msg err";
        await refresh(true);
        setTimeout(() => (msg.textContent = ""), 5000);
      } else if (Date.now() - started > 4 * 60 * 1000) {
        clearInterval(polling);
        $("#runNow").disabled = false;
        msg.textContent = "Még fut – nézz vissza később.";
      }
    }, 8000);
  } catch (e) {
    $("#runNow").disabled = false;
    msg.className = "msg err";
    msg.textContent = "Nem sikerült elindítani: " + e.message;
    if (!silent) toast(msg.textContent);
  }
}

async function testPush() {
  try {
    await dispatch(true);
    toast("Próba értesítés úton… kb. 30–60 mp múlva jön.", 4000);
  } catch (e) {
    toast("Nem sikerült: " + e.message);
  }
}

/* ---------------- events ---------------- */

$("#setupSave").onclick = async () => {
  const token = $("#tokenInput").value.trim();
  const repo = $("#repoInput").value.trim().replace(/^https:\/\/github.com\//, "").replace(/\/$/, "");
  const m = $("#setupMsg");
  if (!token || !/^[\w.-]+\/[\w.-]+$/.test(repo)) { m.className = "msg err"; m.textContent = "Add meg a belépőkódot és a repót (felhasznalonev/pricewatch)."; return; }
  ls.token = token; ls.repo = repo;
  m.className = "msg"; m.textContent = "Ellenőrzöm…";
  try {
    await gh("");
    $("#tokenInput").value = "";
    m.textContent = "";
    show("main");
    refresh();
  } catch (e) {
    ls.token = "";
    m.className = "msg err";
    m.textContent = e.status === 404 || e.status === 401
      ? "Nem jó a belépőkód vagy a repó neve (vagy a kód nem ehhez a repóhoz készült)."
      : "Hiba: " + e.message;
  }
};

$("#addBtn").onclick = () => openSheet(null);
$("#sheetCancel").onclick = () => ($("#sheet").hidden = true);
$("#sheetSave").onclick = saveSheet;
document.querySelectorAll(".seg button").forEach((b) => (b.onclick = () => setMode(b.dataset.mode)));
$("#pasteBtn").onclick = async () => {
  try { F("url").value = (await navigator.clipboard.readText()).trim(); } catch { toast("Nyomj hosszan a mezőbe → Beillesztés"); }
};

$("#list").onclick = async (ev) => {
  const btn = ev.target.closest("button[data-act]");
  const card = ev.target.closest(".card");
  if (!btn) {
    // tapping the card itself (not a link / the deals list) opens the shop list
    if (card && !ev.target.closest("a, details")) {
      const cw = config.watches.find((x) => x.id === card.dataset.id);
      if (cw && !cw.paused && (state.watches || {})[cw.id]) openShops(cw, card.dataset.cond);
    }
    return;
  }
  const id = card.dataset.id;
  const w = config.watches.find((x) => x.id === id);
  if (!w) return;
  const act = btn.dataset.act;
  const cond = card.dataset.cond;
  if (act === "shops") return openShops(w, cond);
  if (act === "edit") return openSheet(w);
  if (act === "delete" && btn.dataset.sure !== "1") {
    btn.dataset.sure = "1";
    btn.textContent = "Biztos?";
    setTimeout(() => { btn.dataset.sure = ""; btn.textContent = cond ? "Ezt elrejti" : "Törlés"; }, 3000);
    return;
  }
  btn.disabled = true;
  try {
    await mutate((c) => {
      const i = c.watches.findIndex((x) => x.id === id);
      if (i < 0) return;
      if (act === "delete" && cond) {
        // a split card: only this condition goes, the other cards stay
        const left = condsOf(c.watches[i]).filter((x) => x !== cond);
        if (left.length) { c.watches[i].conditions = left; return; }
      }
      if (act === "delete") c.watches.splice(i, 1);
      if (act === "pause") c.watches[i].paused = !c.watches[i].paused;
    }, `${act === "delete" ? (cond ? `Elrejtve (${COND_LABEL[cond]})` : "Törölve") : w.paused ? "Bekapcsolva" : "Kikapcsolva"}: ${watchName(w)}`);
    render();
    toast(act === "delete" ? (cond ? `${COND_LABEL[cond]} elrejtve – a Szerkesztésben visszakapcsolhatod` : "Törölve") : w.paused ? "Bekapcsolva – újra figyeli" : "Kikapcsolva – nem figyeli, amíg vissza nem kapcsolod");
  } catch (e) {
    toast("Nem sikerült: " + e.message);
    btn.disabled = false;
  }
};

$("#runNow").onclick = () => runNow(false);
$("#testPush").onclick = testPush;
$("#settingsBtn").onclick = () => { $("#repoShow").textContent = ls.repo; $("#settings").hidden = false; };
$("#settingsClose").onclick = () => ($("#settings").hidden = true);
$("#logout").onclick = () => { ls.token = ""; $("#settings").hidden = true; show("setup"); };
document.addEventListener("visibilitychange", () => { if (!document.hidden && ls.token) refresh(true); });

/* ---------------- demo mode (local testing, ?demo) ---------------- */

let demoConfig = null;
async function demoApi(path, opts) {
  if (!demoConfig) {
    demoConfig = await (await fetch("demo/config.json")).json();
  }
  if (path === "") return {};
  if (path === "/contents/config.json") {
    if (opts.method === "PUT") { demoConfig = JSON.parse(b64decode(JSON.parse(opts.body).content)); return {}; }
    return { content: b64encode(JSON.stringify(demoConfig)), sha: "demo" };
  }
  if (path === "/contents/state.json") return (await fetch("demo/state.json")).text();
  if (path.includes("/dispatches")) return null;
  if (path.startsWith("/actions/runs")) return { workflow_runs: [{ id: Date.now(), status: "completed", conclusion: "success" }] };
  throw Object.assign(new Error("demo 404"), { status: 404 });
}

/* ---------------- start ---------------- */

if (DEMO) { ls.token = "demo"; ls.repo = "demo/demo"; }
if (!DEMO && localStorage.getItem("pw_repo") === "demo/demo") { ls.token = ""; localStorage.removeItem("pw_repo"); }
$("#repoInput").value = ls.repo;
if (ls.token && ls.repo) { show("main"); refresh(); } else { show("setup"); }
setInterval(() => { if (!document.hidden && ls.token && $("#sheet").hidden && $("#shopsSheet").hidden) refresh(true); }, 5 * 60 * 1000);

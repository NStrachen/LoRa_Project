/* Meshmap: wires the header, map and dashboard together. */
import { $, esc, ago, getJSON, qs, store, debounce } from "./util.js";
import { MODES, ACCENTS, applyAppearance, fromLegacy, seriesColors, accentPreview, onSystemChange } from "./themes.js";
import { createMap } from "./map.js";
import { createDashboard } from "./dash.js";
import { createSimPanel } from "./sim.js";

const RANGES = { "24h": 1, "3d": 3, "7d": 7, "30d": 30 };
const REFRESH_MS = 60_000, STATUS_MS = 8_000;

const S = {
  src: store.get("src", "real"),          // "real" = collector's database, "sim" = simulator's
  view: store.get("view", "hybrid"),
  look: store.get("appearance", null) || fromLegacy(store.get("theme", "")) || { mode: "auto", accent: "blue" },
  range: store.get("range", "7d"),
  node: null,
  mapParam: store.get("mapParam", null),
  mapDepth: null,
  mapMode: store.get("mapMode", "all"),
  mapScale: store.get("mapScale", "fixed"),
  layers: store.get("layers", { heat: true, points: true, tracks: true, names: true }),
  reach: store.get("reach", 1200),
};
let config = { title: "Buoy Network", interval_min: 30 };
let params = [], byKey = {}, nodes = [], dash = { series: {}, latest: {}, stats: {} }, theme = { dark: false };
let lastRx = null, lastStatus = null;
let settings = { lakes_enabled: false };
/* Buoy selection: we remember which buoys are switched OFF (per data source), so new buoys show up automatically. */
let hiddenNodes = new Set(store.get(`hiddenNodes.${S.src}`, []));
const isVisible = (nid) => !hiddenNodes.has(nid);
function saveHidden() { store.set(`hiddenNodes.${S.src}`, [...hiddenNodes]); }
function setVisible(nid, on) { on ? hiddenNodes.delete(nid) : hiddenNodes.add(nid); saveHidden(); renderAll(); buildBuoyPop(); }
function setMany(ids, on) { for (const id of ids) on ? hiddenNodes.delete(id) : hiddenNodes.add(id); saveHidden(); renderAll(); buildBuoyPop(); }
const lakeOf = (n) => (settings.lakes_enabled && n.lake) || "";
const lakesList = () => [...new Set(nodes.map((n) => n.lake).filter(Boolean))].sort();
const srcQ = () => (S.src === "sim" ? "sim" : undefined);
const q = (o = {}) => qs({ ...o, src: srcQ() });
const mq = window.matchMedia("(max-width: 760px)");
const isMobile = () => mq.matches;
const mapShown = () => isMobile() || S.view !== "dash";

/* ---------- shared lookups for map + dashboard ---------- */
const nodeIds = () => nodes.map((n) => n.node_id);
function nodeColor(nid) {
  const pal = seriesColors(theme), i = nodeIds().indexOf(nid);
  return pal[(i < 0 ? 0 : i) % pal.length];
}
function nodeName(nid) { const n = nodes.find((x) => x.node_id === nid); return (n && n.name) || nid; }
function timeWindow() {
  return S.range === "all" ? {} : { start: Math.floor(Date.now() / 1000) - RANGES[S.range] * 86400 };
}
const ctx = {
  S, byKey: () => byKey, nodes: () => nodes, nodeIds, nodeColor, nodeName, window: timeWindow,
  dash: () => dash, config: () => config, q,
  showOnMap, isVisible, setVisible, locate,
  lakesOn: () => settings.lakes_enabled, lakes: lakesList, setLake,
};

const mapApi = createMap($("map"), ctx);
const dashApi = createDashboard($("dash"), ctx);
const simPanel = createSimPanel({ refreshStatus: () => pollStatus(), reload: (refit) => loadAll(refit) });

/* ---------- settings panel: theme, lakes, simulator ---------- */
function openSettings(section) {
  document.body.classList.remove("menu-open");
  for (const p of ["buoyPop"]) $(p).hidden = true;
  $("settingsPanel").hidden = false; $("settingsBtn").setAttribute("aria-expanded", "true");
  if (S.src === "sim") simPanel.load();
  if (section) requestAnimationFrame(() => $(section).scrollIntoView({ block: "start", behavior: "smooth" }));
}
function closeSettings() { $("settingsPanel").hidden = true; $("settingsBtn").setAttribute("aria-expanded", "false"); }
$("settingsBtn").addEventListener("click", (e) => { e.stopPropagation(); $("settingsPanel").hidden ? openSettings() : closeSettings(); });
$("settingsClose").addEventListener("click", closeSettings);
$("goSim").addEventListener("click", () => { setSource("sim"); simPanel.load(); });
$("statusPill").addEventListener("click", (e) => { e.stopPropagation(); if (S.src === "sim") openSettings("simSection"); });

function setSource(src, initial) {
  S.src = src; store.set("src", src);
  document.body.classList.toggle("src-sim", src === "sim");
  $("srcSeg").querySelectorAll("button").forEach((b) => b.classList.toggle("on", b.dataset.s === src));
  if (initial) return;
  if (src === "sim" && !$("settingsPanel").hidden) simPanel.load();
  hiddenNodes = new Set(store.get(`hiddenNodes.${S.src}`, []));
  params = []; lastRx = null;
  loadAll(true); pollStatus();
}
$("srcSeg").addEventListener("click", (e) => { const b = e.target.closest("button"); if (b) setSource(b.dataset.s); });

/* ---------- appearance: mode + accent ---------- */
function setAppearance(patch) {
  S.look = { ...S.look, ...patch }; store.set("appearance", S.look);
  theme = applyAppearance(S.look);
  mapApi.setDark(theme.dark);
  buildThemePop();
  renderAll();
}
function buildThemePop() {
  const dark = theme.dark;
  $("themeGrid").innerHTML = `
    <div class="look-row"><span>Mode</span><div class="seg look-modes">${MODES.map((m) =>
      `<button data-mode="${m.id}" class="${S.look.mode === m.id ? "on" : ""}" title="${m.id === "auto" ? "Follow the device's light/dark setting" : m.id === "contrast" ? "High contrast" : ""}">${esc(m.name)}</button>`).join("")}</div></div>
    <div class="look-row"><span>Accent color</span><div class="swatches">${ACCENTS.map((x) =>
      `<button class="swatch-btn${S.look.accent === x.id ? " on" : ""}" data-accent="${x.id}" title="${esc(x.name)}" aria-label="${esc(x.name)}"
        style="--sw:${accentPreview(x.id, dark)}"></button>`).join("")}</div></div>`;
  $("themeGrid").querySelectorAll("[data-mode]").forEach((b) => b.addEventListener("click", () => setAppearance({ mode: b.dataset.mode })));
  $("themeGrid").querySelectorAll("[data-accent]").forEach((b) => b.addEventListener("click", () => setAppearance({ accent: b.dataset.accent })));
}

document.addEventListener("click", (e) => {
  for (const [p, b] of [["buoyPop", "buoyBtn"]]) {
    // composedPath() still holds the popover when the clicked element was just re-rendered away
    const inside = e.composedPath().includes($(p)) || e.composedPath().includes($(b));
    if (!$(p).hidden && !inside) { $(p).hidden = true; $(b).setAttribute("aria-expanded", "false"); }
  }
  const path = e.composedPath();
  if (!$("settingsPanel").hidden && !path.includes($("settingsPanel")) && !path.includes($("settingsBtn")) && !path.includes($("statusPill"))) closeSettings();
  if (document.body.classList.contains("menu-open") && !$("controls").contains(e.target) && !$("menuBtn").contains(e.target) && $("buoyPop").hidden && $("settingsPanel").hidden) {
    document.body.classList.remove("menu-open"); $("menuBtn").setAttribute("aria-expanded", "false");
  }
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") { $("buoyPop").hidden = true; closeSettings(); document.body.classList.remove("menu-open"); }
});
onSystemChange(() => { if (S.look.mode === "auto") setAppearance({}); });

/* ---------- header controls ---------- */
function segment(id, current, onPick) {
  const el = $(id);
  const mark = (v) => el.querySelectorAll("button").forEach((b) => b.classList.toggle("on", Object.values(b.dataset)[0] === v));
  mark(current);
  el.addEventListener("click", (e) => { const b = e.target.closest("button"); if (!b) return; const v = Object.values(b.dataset)[0]; mark(v); onPick(v); });
}
segment("viewSeg", S.view, setView);
segment("rangeSeg", S.range, (v) => { S.range = v; store.set("range", v); loadAll(true); });
segment("mMode", S.mapMode, (v) => { S.mapMode = v; store.set("mapMode", v); loadMap(); });
segment("mScale", S.mapScale, (v) => { S.mapScale = v; store.set("mapScale", v); mapApi.render(); });
$("menuBtn").addEventListener("click", (e) => {
  e.stopPropagation();
  const open = document.body.classList.toggle("menu-open");
  $("menuBtn").setAttribute("aria-expanded", String(open));
});


function setView(v) {
  S.view = v; store.set("view", v);
  document.body.dataset.view = v;
  requestAnimationFrame(() => {
    mapApi.invalidate(); dashApi.redrawCharts();
    if (mapShown()) loadMap().then(() => mapApi.fit());
  });
}

/* ---------- map controls ---------- */
const layerBoxes = { lyHeat: "heat", lyPoints: "points", lyTracks: "tracks", lyNames: "names" };
for (const [id, key] of Object.entries(layerBoxes)) {
  $(id).checked = !!S.layers[key];
  $(id).addEventListener("change", () => { S.layers[key] = $(id).checked; store.set("layers", S.layers); mapApi.render(); });
}
const reachLabel = () => { $("mReachVal").textContent = S.reach >= 1000 ? `${(S.reach / 1000).toFixed(1)} km` : `${S.reach} m`; };
$("mReach").value = S.reach; reachLabel();
$("mReach").addEventListener("input", debounce(() => { S.reach = +$("mReach").value; store.set("reach", S.reach); reachLabel(); mapApi.render(); }, 60));
$("mParam").addEventListener("change", (e) => { S.mapParam = e.target.value; S.mapDepth = null; store.set("mapParam", S.mapParam); buildDepthSelect(); loadMap(); });
$("mDepth").addEventListener("change", (e) => { S.mapDepth = e.target.value === "" ? null : +e.target.value; loadMap(); });
$("mCardToggle").addEventListener("click", () => {
  const c = $("mapCard").classList.toggle("collapsed");
  $("mCardToggle").setAttribute("aria-expanded", String(!c));
});
if (isMobile()) $("mapCard").classList.add("collapsed");

function buildParamSelect() {
  const sel = $("mParam"), groups = {};
  for (const p of params) if (p.has_data) (groups[p.group] ||= []).push(p);
  sel.innerHTML = "";
  for (const [g, list] of Object.entries(groups)) {
    const og = document.createElement("optgroup"); og.label = g;
    for (const p of list) og.append(new Option(p.label + (p.unit ? ` (${p.unit})` : ""), p.key));
    sel.append(og);
  }
  if (!S.mapParam || !byKey[S.mapParam] || !byKey[S.mapParam].has_data) {
    S.mapParam = byKey.ph && byKey.ph.has_data ? "ph" : (params.find((p) => p.has_data) || {}).key || null;
  }
  if (S.mapParam) sel.value = S.mapParam;
  buildDepthSelect();
}
function buildDepthSelect() {
  const p = byKey[S.mapParam], sel = $("mDepth"), depths = p ? p.depths : [];
  sel.hidden = !depths.length; sel.innerHTML = "";
  if (p && p.surface) sel.append(new Option("Surface", ""));
  for (const d of depths) sel.append(new Option(`${d} m`, d));
  if (depths.length && (S.mapDepth == null || !depths.includes(S.mapDepth))) S.mapDepth = p.surface ? null : depths[0];
  if (!depths.length) S.mapDepth = null;
  sel.value = S.mapDepth == null ? "" : S.mapDepth;
}

function showOnMap(param) {
  if (!byKey[param]) return;
  S.mapParam = param; S.mapDepth = null; store.set("mapParam", param);
  $("mParam").value = param; buildDepthSelect();
  if (isMobile()) window.scrollTo({ top: 0, behavior: "smooth" });
  else if (S.view === "dash") { $("viewSeg").querySelector('[data-v="hybrid"]').click(); return; }
  loadMap();
}
function locate(nid) {
  if (!isVisible(nid)) setVisible(nid, true);
  if (isMobile()) window.scrollTo({ top: 0, behavior: "smooth" });
  else if (S.view === "dash") { $("viewSeg").querySelector('[data-v="hybrid"]').click(); setTimeout(() => mapApi.focus(nid), 400); return; }
  mapApi.focus(nid);
}
async function setLake(nid, lake) {
  await fetch(`/api/lake?${q()}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ node_id: nid, lake }) });
  await loadAll();
}

/* ---------- data ---------- */
let loading = null;
async function loadAll(refit) {
  if (loading) return loading;
  loading = (async () => {
    try {
      const w = timeWindow();
      const [cfg, prm, nds, dsh] = await Promise.all([
        getJSON("/api/config"), getJSON(`/api/params?${q()}`), getJSON(`/api/nodes?${q()}`), getJSON(`/api/dashboard?${q(w)}`),
      ]);
      config = cfg;
      document.title = cfg.title; $("title").textContent = cfg.title;
      const had = params.filter((p) => p.has_data).map((p) => p.key).join();
      params = prm; byKey = Object.fromEntries(prm.map((p) => [p.key, p]));
      if (had !== params.filter((p) => p.has_data).map((p) => p.key).join()) buildParamSelect();
      nodes = nds; dash = dsh;
      buildBuoyPop();
      $("csvBtn").href = `/api/export.csv?${q(w)}`;
      dashApi.render();
      updateScope();
      if (mapShown()) await loadMap(refit);
    } catch (e) {
      console.error(e);
      setPill("bad", "Can't reach the Pi", "The webapp isn't answering. Is Meshmap running?");
    } finally { loading = null; }
  })();
  return loading;
}
async function loadMap(refit) {
  if (!S.mapParam) { mapApi.setData([], {}); return; }
  const w = timeWindow();
  const [pts, trk] = await Promise.all([
    getJSON(`/api/points?${q({ param: S.mapParam, depth: S.mapDepth, latest: S.mapMode === "latest", ...w })}`),
    getJSON(`/api/tracks?${q(w)}`),
  ]);
  mapApi.setData(pts, trk);
  if (refit) mapApi.fit(true);
}
/* ---------- buoy selection menu ---------- */
function buoyLabel() {
  const vis = nodes.filter((n) => isVisible(n.node_id));
  if (!nodes.length) return "Buoys";
  if (vis.length === nodes.length) return "All buoys";
  if (!vis.length) return "No buoys";
  if (settings.lakes_enabled) {
    const lk = [...new Set(vis.map(lakeOf))];
    if (lk.length === 1 && lk[0] && nodes.filter((n) => lakeOf(n) === lk[0]).every((n) => isVisible(n.node_id))) return lk[0];
  }
  return vis.length === 1 ? nodeName(vis[0].node_id) : `${vis.length} of ${nodes.length} buoys`;
}
function buildBuoyPop() {
  $("buoyBtnText").textContent = buoyLabel();
  $("buoyBtn").classList.toggle("filtered", nodes.some((n) => !isVisible(n.node_id)));
  const item = (n) => `<label class="bsel-item"><input type="checkbox" data-nid="${esc(n.node_id)}"${isVisible(n.node_id) ? " checked" : ""}>
    <span class="swatch" style="background:${nodeColor(n.node_id)}"></span>${esc(n.name || n.node_id)}</label>`;
  let body;
  if (settings.lakes_enabled) {
    const groups = {};
    for (const n of nodes) (groups[lakeOf(n) || ""] ||= []).push(n);
    const names = Object.keys(groups).sort((a, b) => (a === "") - (b === "") || a.localeCompare(b));
    body = `<div class="bsel-lakes">${names.map((lk) => {
      const ids = groups[lk].map((n) => n.node_id), on = ids.filter(isVisible).length;
      return `<div class="bsel-group"><div class="bsel-lake"><label><input type="checkbox" data-lake="${esc(lk)}"${on === ids.length ? " checked" : ""}${on && on < ids.length ? " data-mixed" : ""}>
        ${esc(lk || "Unassigned")} <span class="muted">(${ids.length})</span></label>
        <button class="bsel-only" data-only="${esc(lk)}">only this lake</button></div>${groups[lk].map(item).join("")}</div>`;
    }).join("")}</div>`;
  } else body = nodes.map(item).join("");
  $("buoyPop").innerHTML = `<h3>Buoys shown</h3><div class="bsel-actions"><button class="btn ghost" id="bselAll">Select all</button><button class="btn ghost" id="bselNone">Deselect all</button></div>
    ${nodes.length ? body : `<p class="muted">No buoys have reported yet.</p>`}
    ${settings.lakes_enabled ? `<p class="hint">Assign lakes in the <b>Buoys</b> card on the dashboard.</p>` : ""}`;
  $("buoyPop").querySelectorAll("[data-mixed]").forEach((cb) => { cb.indeterminate = true; });
  const all = nodes.map((n) => n.node_id);
  $("bselAll").onclick = () => setMany(all, true);
  $("bselNone").onclick = () => setMany(all, false);
  $("buoyPop").querySelectorAll("[data-nid]").forEach((cb) => cb.addEventListener("change", () => setVisible(cb.dataset.nid, cb.checked)));
  const inLake = (lk) => nodes.filter((n) => (lakeOf(n) || "") === lk).map((n) => n.node_id);
  $("buoyPop").querySelectorAll("[data-lake]").forEach((cb) => cb.addEventListener("change", () => setMany(inLake(cb.dataset.lake), cb.checked)));
  $("buoyPop").querySelectorAll("[data-only]").forEach((b) => b.addEventListener("click", () => {
    const keep = new Set(inLake(b.dataset.only));
    hiddenNodes = new Set(all.filter((id) => !keep.has(id))); saveHidden(); renderAll(); buildBuoyPop(); mapApi.fit(true);
  }));
}
function togglePop(pop, btn) {
  const open = $(pop).hidden;
  for (const [p, b] of [["buoyPop", "buoyBtn"]]) {
    $(p).hidden = true; $(b).setAttribute("aria-expanded", "false");
  }
  if (open) {
    const r = $(btn).getBoundingClientRect();
    if (!isMobile()) { $(pop).style.top = `${r.bottom + 8}px`; $(pop).style.left = `${Math.max(8, Math.min(r.left, innerWidth - $(pop).offsetWidth - 12))}px`; $(pop).style.right = "auto"; }
    $(pop).hidden = false; $(btn).setAttribute("aria-expanded", "true");
    if (!isMobile()) $(pop).style.left = `${Math.max(8, Math.min(r.left, innerWidth - $(pop).offsetWidth - 12))}px`;
  }
}
$("buoyBtn").addEventListener("click", (e) => { e.stopPropagation(); buildBuoyPop(); togglePop("buoyPop", "buoyBtn"); });

$("lakesToggle").addEventListener("change", async (e) => {
  settings = await (await fetch("/api/settings", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ lakes_enabled: e.target.checked }) })).json();
  renderAll(); buildBuoyPop();
});
async function loadSettings() {
  try { settings = await getJSON("/api/settings"); } catch (_) { /* keep defaults */ }
  $("lakesToggle").checked = !!settings.lakes_enabled;
}

function updateScope() {
  const r = { "24h": "last 24 hours", "3d": "last 3 days", "7d": "last 7 days", "30d": "last 30 days", all: "all time" }[S.range];
  const hid = nodes.filter((n) => !isVisible(n.node_id)).length;
  $("dashScope").textContent = `· ${r}${hid ? " · " + buoyLabel() : ""}${S.src === "sim" ? " · simulated" : ""}`;
}
function renderAll() { dashApi.render(); updateScope(); if (mapShown()) mapApi.render(); }

/* ---------- collector status ---------- */
function setPill(cls, text, title) {
  const p = $("statusPill");
  p.classList.remove("ok", "warn", "bad", "sim"); if (cls) p.classList.add(cls);
  $("statusText").textContent = text; p.title = title || text;
}
async function pollStatus() {
  try {
    const st = await getJSON("/api/status");
    lastStatus = st;
    simPanel.update(st);
    const c = st.collector, sim = st.sim, db = S.src === "sim" ? st.simdb : st.real;
    if (S.src === "sim") {
      if (sim.generating) setPill("sim", "Simulated · generating…", "Creating simulated history");
      else if (sim.running) setPill("sim", "Simulated data · running", `Simulator sending every ${sim.every || "?"} s (seed ${sim.seed}). Not real buoy data.`);
      else setPill("sim", "Simulated data · stopped", "Viewing the simulated database. Open the Simulator panel to start it.");
    } else {
      const last = c.last_packet ? ` · last packet ${ago(c.last_packet)}` : "";
      if (c.state === "connected") setPill("ok", `Radio connected${isMobile() ? "" : last}`, `Listening on ${c.port}${c.radio_name ? " (" + c.radio_name + ")" : ""}${last}`);
      else if (c.state === "searching" || c.state === "connecting") setPill("warn", "Looking for radio…", c.message || "Plug in the RAK board");
      else setPill("", "Collector off", "The collector isn't running, so real packets aren't being saved. Start Meshmap with the launcher.");
    }
    if (lastRx != null && (db.last_rx || 0) !== lastRx) {         // new data (or cleared): refresh now
      $("statusPill").classList.remove("flash"); void $("statusPill").offsetWidth; $("statusPill").classList.add("flash");
      loadAll();
    }
    lastRx = db.last_rx || 0;
  } catch (_) {
    setPill("bad", "Can't reach the Pi", "The webapp isn't answering.");
  }
}

/* ---------- layout changes ---------- */
const onResize = debounce(() => { mapApi.invalidate(); dashApi.redrawCharts(); }, 150);
window.addEventListener("resize", onResize);
mq.addEventListener("change", () => { document.body.classList.remove("menu-open"); onResize(); if (isMobile()) loadMap(); });

/* ---------- hybrid: drag the tab between map and dashboard ---------- */
const SPLIT_DEFAULT = 48;
let splitPct = store.get("split", SPLIT_DEFAULT);
function applySplit(p) {
  const w = $("main").clientWidth || innerWidth;
  const min = (320 / w) * 100, max = 100 - (360 / w) * 100;       // keep both sides usable
  splitPct = Math.max(min, Math.min(max, p));
  document.documentElement.style.setProperty("--split", `${splitPct.toFixed(2)}%`);
  $("splitter").setAttribute("aria-valuenow", String(Math.round(splitPct)));
}
function settleSplit() { store.set("split", splitPct); onResize(); }
(() => {
  const sp = $("splitter");
  let frame = 0;
  sp.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    sp.setPointerCapture(e.pointerId);
    document.body.classList.add("resizing");
    const r = $("main").getBoundingClientRect();
    const move = (ev) => {
      applySplit(((ev.clientX - r.left) / r.width) * 100);
      if (!frame) frame = requestAnimationFrame(() => { frame = 0; mapApi.map.invalidateSize({ pan: false }); });
    };
    const up = () => {
      sp.removeEventListener("pointermove", move);
      document.body.classList.remove("resizing");
      settleSplit();
    };
    sp.addEventListener("pointermove", move);
    sp.addEventListener("pointerup", up, { once: true });
    sp.addEventListener("pointercancel", up, { once: true });
  });
  sp.addEventListener("dblclick", () => { applySplit(SPLIT_DEFAULT); settleSplit(); });
  sp.addEventListener("keydown", (e) => {
    const step = e.shiftKey ? 10 : 2;
    if (e.key === "ArrowLeft") applySplit(splitPct - step);
    else if (e.key === "ArrowRight") applySplit(splitPct + step);
    else if (e.key === "Home" || e.key === "Enter") applySplit(SPLIT_DEFAULT);
    else return;
    e.preventDefault(); settleSplit();
  });
  window.addEventListener("resize", () => applySplit(splitPct));
})();
applySplit(splitPct);

/* ---------- start ---------- */
document.body.dataset.view = S.view;
setSource(S.src, true);
theme = applyAppearance(S.look);
mapApi.setDark(theme.dark);
buildThemePop();
(async () => {
  try {                                    // demo launch ("Start Demo") opens on the simulated data
    const cfg0 = await getJSON("/api/config");
    if (cfg0.default_source === "sim" && !sessionStorage.getItem("mm-demo-seen")) {
      sessionStorage.setItem("mm-demo-seen", "1"); setSource("sim", true);
    }
  } catch (_) { /* ignore */ }
  await loadSettings();
  await loadAll(true);
  pollStatus();
  setInterval(() => { const p = document.querySelector(".leaflet-popup"); if (!p) loadAll(); }, REFRESH_MS);
  setInterval(pollStatus, STATUS_MS);
})();

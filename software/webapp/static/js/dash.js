/* Widget dashboard: one card per data type. Customize mode: move (drag, arrows, to top/bottom),
   pin above the rest, width (normal/wide), height (normal/tall/extra tall), hide. */
import { $, esc, fmt, ago, store, splitKey } from "./util.js";
import { lineChart, profileChart, compass } from "./charts.js";

const LAYOUT_KEY = "layout.v2";
const COMPASS = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];
const ROW = 8, GAP = 14;           // masonry: grid rows are 8 px; cards span as many as they need
const svg = (d, extra = "") => `<svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true"${extra}>${d}</svg>`;
const st = 'fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"';
const ICON = {
  grip: svg(`<g fill="currentColor"><circle cx="5" cy="3" r="1.3"/><circle cx="11" cy="3" r="1.3"/><circle cx="5" cy="8" r="1.3"/><circle cx="11" cy="8" r="1.3"/><circle cx="5" cy="13" r="1.3"/><circle cx="11" cy="13" r="1.3"/></g>`),
  top: svg(`<path d="M3 2.5h10M8 13.5V6M4.5 9.5 8 6l3.5 3.5" ${st}/>`),
  up: svg(`<path d="M10 3 5 8l5 5" ${st}/>`),
  down: svg(`<path d="m6 3 5 5-5 5" ${st}/>`),
  bottom: svg(`<path d="M3 13.5h10M8 2.5V10M4.5 6.5 8 10l3.5-3.5" ${st}/>`),
  pin: svg(`<path d="M6 2h4l-.6 4 2.6 2.4H4L6.6 6zM8 8.4V14" ${st}/>`),
  wide: svg(`<path d="M2 8h12M2 8l3-3M2 8l3 3M14 8l-3-3M14 8l-3 3" ${st}/>`),
  tall: svg(`<path d="M8 2v12M8 2 5 5M8 2l3 3M8 14l-3-3M8 14l3-3" ${st}/>`),
  hide: svg(`<path d="M3 3l10 10M13 3 3 13" ${st}/>`),
  map: svg(`<path d="M1.5 3.5 5.5 2l5 1.5 4-1.5v10.5l-4 1.5-5-1.5-4 1.5z M5.5 2v10.5 M10.5 3.5V14" ${st}/>`),
};
const HEIGHTS = { metric: [130, 280, 440], profile: [190, 340, 500], wind: [200, 290, 380] };

export function createDashboard(root, ctx) {
  const S = ctx.S;
  const blank = () => ({ order: [], hidden: [], wide: [], narrow: [], tall: {}, pinned: [] });
  let layout = Object.assign(blank(), store.get(LAYOUT_KEY, {}));
  let defs = [], editing = false, dragId = null;
  const save = () => store.set(LAYOUT_KEY, layout);

  /* ---------- which widgets exist, given the data ---------- */
  function buildDefs() {
    const d = ctx.dash(), keys = new Set(Object.keys(d.series || {}).concat(Object.keys(d.latest || {})));
    const has = (k) => [...keys].some((x) => splitKey(x)[0] === k);
    const out = [{ id: "buoys", kind: "buoys", title: "Buoys" }];
    for (const p of Object.values(ctx.byKey()).sort((a, b) => a.id - b.id)) {
      if (!has(p.key)) continue;
      if (p.key === "string_temp") out.push({ id: "profile", kind: "profile", title: "Temperature profile", param: p.key });
      else if (p.key === "wind_dir") out.push({ id: "wind", kind: "wind", title: "Wind", param: p.key });
      else out.push({ id: p.key, kind: "metric", title: p.label, param: p.key });
    }
    defs = out;
  }

  /* order = pinned cards first (in their saved order), then the rest */
  function ordered() {
    const ids = defs.map((w) => w.id);
    const known = layout.order.filter((id) => ids.includes(id));
    for (const id of ids) if (!known.includes(id)) {
      const i = ids.indexOf(id), prev = ids.slice(0, i).reverse().find((x) => known.includes(x));
      known.splice(prev ? known.indexOf(prev) + 1 : known.length, 0, id);
    }
    layout.order = known;
    const pinned = known.filter((id) => layout.pinned.includes(id)), rest = known.filter((id) => !layout.pinned.includes(id));
    return [...pinned, ...rest].map((id) => defs.find((w) => w.id === id));
  }
  const visibleIds = () => ordered().filter((w) => !layout.hidden.includes(w.id)).map((w) => w.id);
  const isPinned = (id) => layout.pinned.includes(id);
  const isWide = (id) => (id === "buoys" ? !layout.narrow.includes(id) : layout.wide.includes(id));
  const heightOf = (id) => layout.tall[id] || 0;          // 0 normal, 1 tall, 2 extra tall

  /* moves stay inside the card's group (pinned or not) */
  function group(id) { return visibleIds().filter((x) => isPinned(x) === isPinned(id)); }
  function placeAt(id, index) {
    const g = group(id).filter((x) => x !== id);
    g.splice(Math.max(0, Math.min(g.length, index)), 0, id);
    const others = layout.order.filter((x) => !g.includes(x) && x !== id);
    layout.order = isPinned(id) ? [...g, ...others] : [...others, ...g];
    save(); render();
  }
  const act = {
    top: (id) => placeAt(id, 0),
    up: (id) => placeAt(id, group(id).indexOf(id) - 1),
    down: (id) => placeAt(id, group(id).indexOf(id) + 1),
    bottom: (id) => placeAt(id, 1e9),
    pin: (id) => {
      layout.pinned = isPinned(id) ? layout.pinned.filter((x) => x !== id) : [...layout.pinned, id];
      save(); render();
    },
    wide: (id) => {
      const key = id === "buoys" ? "narrow" : "wide";
      layout[key] = layout[key].includes(id) ? layout[key].filter((x) => x !== id) : [...layout[key], id];
      save(); render();
    },
    tall: (id) => { layout.tall[id] = (heightOf(id) + 1) % 3; save(); render(); },
    hide: (id) => { if (!layout.hidden.includes(id)) layout.hidden.push(id); save(); render(); },
  };
  function unhide(id) { layout.hidden = layout.hidden.filter((x) => x !== id); save(); render(); }
  function dropOn(id, target, after) {
    if (id === target) return;
    if (isPinned(id) !== isPinned(target)) {                 // dropping across the line pins/unpins it
      layout.pinned = isPinned(target) ? [...layout.pinned, id] : layout.pinned.filter((x) => x !== id);
    }
    layout.order = layout.order.filter((x) => x !== id);
    const k = layout.order.indexOf(target);
    layout.order.splice(after ? k + 1 : k, 0, id);
    save(); render();
  }

  /* ---------- data helpers (respect the buoy selection) ---------- */
  const nodesWith = (key) => {
    const d = ctx.dash();
    const ids = new Set([...Object.keys((d.latest || {})[key] || {}), ...Object.keys((d.series || {})[key] || {})]);
    return ctx.nodeIds().filter((n) => ids.has(n) && ctx.isVisible(n));
  };
  function statsFor(key, nids) {
    const s = (ctx.dash().stats || {})[key] || {};
    let lo = Infinity, hi = -Infinity, sum = 0, n = 0;
    for (const nid of nids) { const x = s[nid]; if (!x) continue; lo = Math.min(lo, x[0]); hi = Math.max(hi, x[1]); sum += x[2]; n += x[3]; }
    return n ? { lo, hi, avg: sum / n, n } : null;
  }
  const latestFor = (key, nids) => { const l = (ctx.dash().latest || {})[key] || {}; return nids.map((n) => [n, l[n]]).filter(([, x]) => x); };

  /* ---------- cards ---------- */
  function card(w) {
    const el = document.createElement("section");
    const h = heightOf(w.id);
    el.className = `w w-${w.kind}${isWide(w.id) ? " wide" : ""}${h ? ` h${h}` : ""}${isPinned(w.id) ? " pinned" : ""}${editing ? " editing" : ""}`;
    el.dataset.id = w.id;
    const p = w.param ? ctx.byKey()[w.param] : null;
    const unit = p && p.unit && w.kind === "metric" ? `<span class="w-unit">${esc(p.unit)}</span>` : "";
    const mapBtn = w.kind === "metric" || w.kind === "wind"
      ? `<button class="icon-btn w-map" title="Show on map" aria-label="Show ${esc(w.title)} on map">${ICON.map}</button>` : "";
    const pinMark = isPinned(w.id) ? `<span class="w-pinmark" title="Pinned">${ICON.pin}</span>` : "";
    const b = (a, title) => `<button class="icon-btn${a === "pin" && isPinned(w.id) ? " on" : ""}${a === "wide" && isWide(w.id) ? " on" : ""}${a === "tall" && h ? " on" : ""}" data-act="${a}" title="${title}" aria-label="${title}">${ICON[a]}</button>`;
    el.innerHTML = `<header class="w-head">
        <span class="w-grip" draggable="true" title="Drag to move">${ICON.grip}</span>
        <h2 class="w-title">${esc(w.title)}</h2>${unit}${pinMark}<span class="w-spacer"></span>${mapBtn}</header>
      <div class="w-tools" role="toolbar" aria-label="Arrange ${esc(w.title)}">
        ${b("top", "Move to top")}${b("up", "Move earlier")}${b("down", "Move later")}${b("bottom", "Move to bottom")}
        <span class="sep"></span>${b("pin", isPinned(w.id) ? "Unpin" : "Pin above the rest")}
        ${b("wide", "Wide / normal width")}${b("tall", ["Make taller", "Make extra tall", "Normal height"][h])}
        <span class="sep"></span>${b("hide", "Hide")}
      </div><div class="w-body"></div>`;
    const body = el.querySelector(".w-body");
    ({ metric: metricCard, buoys: buoysCard, wind: windCard, profile: profileCard })[w.kind](w, body, p, h);

    el.querySelector(".w-tools").addEventListener("click", (e) => {
      const btn = e.target.closest("button"); if (btn) act[btn.dataset.act](w.id);
    });
    const mb = el.querySelector(".w-map");
    if (mb) mb.addEventListener("click", () => ctx.showOnMap(w.param));

    const grip = el.querySelector(".w-grip");
    grip.addEventListener("dragstart", (e) => { dragId = w.id; el.classList.add("dragging"); e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", w.id); e.dataTransfer.setDragImage(el, 20, 20); });
    grip.addEventListener("dragend", () => { dragId = null; el.classList.remove("dragging"); root.querySelectorAll(".drop-before,.drop-after").forEach((x) => x.classList.remove("drop-before", "drop-after")); });
    el.addEventListener("dragover", (e) => {
      if (!dragId || dragId === w.id) return;
      e.preventDefault();
      const r = el.getBoundingClientRect(), after = (e.clientX - r.left) > r.width / 2;
      el.classList.toggle("drop-after", after); el.classList.toggle("drop-before", !after);
    });
    el.addEventListener("dragleave", () => el.classList.remove("drop-before", "drop-after"));
    el.addEventListener("drop", (e) => {
      e.preventDefault();
      const after = el.classList.contains("drop-after");
      el.classList.remove("drop-before", "drop-after");
      if (dragId) dropOn(dragId, w.id, after);
    });
    return el;
  }

  function metricCard(w, body, p, h) {
    const nids = nodesWith(w.param);
    const vals = latestFor(w.param, nids);
    const nums = vals.map(([, x]) => x[1]);
    const s = statsFor(w.param, nids);
    let big = "–", sub = nids.length ? "No readings in this period" : "No buoys selected";
    if (nums.length === 1) { big = fmt(nums[0], p); sub = `${esc(ctx.nodeName(vals[0][0]))} · ${esc(ago(vals[0][1][0]))}`; }
    else if (nums.length > 1) {
      big = fmt(nums.reduce((a, b) => a + b, 0) / nums.length, p);
      sub = `avg of ${nums.length} buoys · ${esc(fmt(Math.min(...nums), p))} – ${esc(fmt(Math.max(...nums), p))}`;
    }
    body.innerHTML = `<div class="w-value"><span class="big">${esc(big)}</span><span class="sub">${sub}</span></div>
      <div class="w-chart"></div>
      <div class="w-foot">${s ? `<span>min <b>${esc(fmt(s.lo, p))}</b></span><span>avg <b>${esc(fmt(s.avg, p))}</b></span><span>max <b>${esc(fmt(s.hi, p))}</b></span>` : ""}</div>`;
    const ser = (ctx.dash().series || {})[w.param] || {};
    const series = nids.map((nid) => ({ name: ctx.nodeName(nid), color: ctx.nodeColor(nid), pts: ser[nid] || [] }));
    body._draw = () => lineChart(body.querySelector(".w-chart"), {
      series, t0: ctx.dash().start, t1: Math.min(ctx.dash().end, Date.now() / 1000), p, unit: p && p.unit, height: HEIGHTS.metric[h] });
  }

  function profileCard(w, body, p, h) {
    const d = ctx.dash().latest || {};
    const depthKeys = Object.keys(d).filter((k) => splitKey(k)[0] === "string_temp");
    const nids = ctx.nodeIds().filter((n) => ctx.isVisible(n) && depthKeys.some((k) => d[k][n]));
    const lines = nids.map((nid) => ({
      name: ctx.nodeName(nid), color: ctx.nodeColor(nid),
      pts: depthKeys.filter((k) => d[k][nid]).map((k) => [splitKey(k)[1], d[k][nid][1]]).sort((a, b) => a[0] - b[0]),
    }));
    const tops = lines.map((l) => l.pts[0]).filter(Boolean), bottoms = lines.map((l) => l.pts[l.pts.length - 1]).filter(Boolean);
    const avg = (a) => a.reduce((s, x) => s + x[1], 0) / (a.length || 1);
    const deepest = bottoms.reduce((m, x) => (!m || x[0] > m[0] ? x : m), null);
    body.innerHTML = `<div class="w-value"><span class="big">${tops.length ? esc(fmt(avg(tops), p)) : "–"}<small>°C</small></span>
      <span class="sub">${tops.length ? `surface${deepest ? ` · ${esc(fmt(deepest[1], p))} °C at ${deepest[0]} m` : ""}${tops.length > 1 ? ` · ${tops.length} buoys` : ""}` : "No temperature-string data"}</span></div>
      <div class="w-chart"></div>`;
    body._draw = () => profileChart(body.querySelector(".w-chart"), { lines, p, height: HEIGHTS.profile[h] });
  }

  function windCard(w, body, p, h) {
    const dirs = latestFor("wind_dir", nodesWith("wind_dir"));
    const speeds = Object.fromEntries(latestFor("wind_speed", nodesWith("wind_speed")).map(([n, x]) => [n, x[1]]));
    const sp = Object.values(speeds), mean = sp.length ? sp.reduce((a, b) => a + b, 0) / sp.length : null;
    const items = dirs.map(([nid, x]) => ({ name: ctx.nodeName(nid), color: ctx.nodeColor(nid), deg: x[1] }));
    const list = dirs.map(([nid, x]) => `<li><i style="background:${ctx.nodeColor(nid)}"></i><span>${esc(ctx.nodeName(nid))}</span>
      <b>${COMPASS[Math.round(x[1] / 22.5) % 16]} ${Math.round(x[1])}°</b><em>${speeds[nid] != null ? esc(speeds[nid].toFixed(1)) + " m/s" : ""}</em></li>`).join("");
    body.innerHTML = `<div class="wind-wrap"><div class="w-compass" style="width:${HEIGHTS.wind[h]}px"></div><ul class="wind-list">${list || "<li>No wind direction yet</li>"}</ul></div>`;
    body._draw = () => compass(body.querySelector(".w-compass"), {
      items, size: HEIGHTS.wind[h], centerText: mean == null ? "–" : mean.toFixed(1), centerSub: mean == null ? "" : "m/s avg" });
  }

  function buoysCard(w, body) {
    const iv = (ctx.config().interval_min || 30) * 60, expected = Math.round(86400 / iv);
    const lakesOn = ctx.lakesOn(), lakes = ctx.lakes();
    const lakeOpts = (cur) => `<option value="">Unassigned</option>${lakes.map((l) => `<option${l === cur ? " selected" : ""}>${esc(l)}</option>`).join("")}<option value="__new">New lake…</option>`;
    const rows = ctx.nodes().map((n) => {
      const age = n.last_ts ? Date.now() / 1000 - n.last_ts : Infinity;
      const s = age < iv * 2.5 ? ["ok", "Reporting"] : age < 6 * 3600 ? ["warn", "Late"] : ["bad", "Not reporting"];
      const on = ctx.isVisible(n.node_id);
      const sig = n.snr != null ? `${Number(n.snr).toFixed(1)} dB${n.rssi != null ? ` · ${n.rssi} dBm` : ""}` : "–";
      return `<tr class="brow${on ? "" : " off"}" data-nid="${esc(n.node_id)}">
        <td><label class="bname"><input type="checkbox" data-vis="${esc(n.node_id)}"${on ? " checked" : ""} aria-label="Show ${esc(n.name || n.node_id)}">
          <span class="swatch" style="background:${ctx.nodeColor(n.node_id)}"></span><span>${esc(n.name || n.node_id)}</span></label></td>
        ${lakesOn ? `<td class="lakecell"><select data-lake="${esc(n.node_id)}" aria-label="Lake">${lakeOpts(n.lake || "")}</select></td>` : ""}
        <td><span class="dot ${s[0]}" title="${s[1]}"></span>${esc(ago(n.last_ts))}</td>
        <td class="num">${n.battery_v != null ? Number(n.battery_v).toFixed(2) + " V" : "–"}</td>
        <td class="num hide-sm">${esc(sig)}</td>
        <td class="num">${n.pkts_24h ?? 0}<span class="muted">/${expected}</span></td>
        <td class="num"><button class="icon-btn locate" data-loc="${esc(n.node_id)}" title="Show on map" aria-label="Show on map">${ICON.map}</button></td></tr>`;
    }).join("");
    body.innerHTML = rows
      ? `<div class="tbl-wrap"><table class="btable"><thead><tr><th>Buoy</th>${lakesOn ? "<th>Lake</th>" : ""}<th>Last report</th><th class="num">Battery</th><th class="num hide-sm">Signal</th><th class="num">Today</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>
         <p class="hint">Untick a buoy to hide its data on the map and dashboard. The <b>Buoys</b> menu at the top has select all / none${lakesOn ? " and lake filters" : ""}.</p>`
      : `<div class="nodata">No buoys have reported yet. Waiting for the first packet…</div>`;
    body.querySelectorAll("[data-vis]").forEach((cb) => cb.addEventListener("change", () => ctx.setVisible(cb.dataset.vis, cb.checked)));
    body.querySelectorAll("[data-loc]").forEach((b) => b.addEventListener("click", () => ctx.locate(b.dataset.loc)));
    body.querySelectorAll("[data-lake]").forEach((sel) => sel.addEventListener("change", async () => {
      let lake = sel.value;
      if (lake === "__new") {
        lake = (prompt("Name of the lake:") || "").trim();
        if (!lake) { sel.value = ""; return; }
      }
      await ctx.setLake(sel.dataset.lake, lake);
    }));
  }

  /* ---------- masonry: each card spans enough 8 px rows for its height ---------- */
  function pack() {
    const grid = $("dashGrid");
    if (getComputedStyle(grid).display !== "grid" || grid.dataset.masonry === "off") return;
    grid.querySelectorAll(".w").forEach((c) => {
      c.style.gridRowEnd = "auto";
      const h = c.getBoundingClientRect().height;
      c.style.gridRowEnd = `span ${Math.max(1, Math.ceil((h + GAP) / ROW))}`;
    });
  }

  /* ---------- whole dashboard ---------- */
  /* the element that scrolls the dashboard: #dash on wide screens, the page on phones */
  function scroller() {
    const ov = getComputedStyle(root).overflowY;
    return ov === "auto" || ov === "scroll" ? root : document.scrollingElement;
  }

  function render() {
    buildDefs();
    const grid = $("dashGrid");
    // rebuilding empties the grid for a moment; hold its height and the scroll position so nothing jumps
    const sc = scroller(), keepTop = sc.scrollTop;
    grid.style.minHeight = `${grid.offsetHeight}px`;
    const list = ordered().filter((w) => !layout.hidden.includes(w.id));
    grid.innerHTML = "";
    const cards = list.map(card);
    cards.forEach((c) => grid.appendChild(c));
    if (!list.length) grid.innerHTML = `<div class="empty">All widgets are hidden. Use <b>Customize</b> to add them back.</div>`;
    sc.scrollTop = keepTop;
    requestAnimationFrame(() => {
      cards.forEach((c) => { const b = c.querySelector(".w-body"); if (b._draw) b._draw(); });
      pack();
      grid.style.minHeight = "";
      sc.scrollTop = keepTop;
    });

    const hidden = defs.filter((w) => layout.hidden.includes(w.id));
    $("hiddenTray").innerHTML = hidden.length
      ? `<span class="muted">Hidden:</span>` + hidden.map((w) => `<button class="chip" data-id="${esc(w.id)}">+ ${esc(w.title)}</button>`).join("")
      : `<span class="muted">Drag cards by the dots or use the buttons on each card. Pinned cards stay above the rest.</span>`;
    $("hiddenTray").querySelectorAll(".chip").forEach((b) => b.addEventListener("click", () => unhide(b.dataset.id)));
    root.classList.toggle("editing", editing);
    $("customizeBtn").setAttribute("aria-pressed", editing ? "true" : "false");
    $("customizeBtn").textContent = editing ? "Done" : "Customize";
  }
  function redrawCharts() {
    $("dashGrid").querySelectorAll(".w-body").forEach((b) => { if (b._draw) b._draw(); });
    pack();
  }

  $("customizeBtn").addEventListener("click", () => { editing = !editing; render(); });
  $("resetLayoutBtn").addEventListener("click", () => { layout = blank(); save(); render(); });

  return { render, redrawCharts, setEditing(v) { editing = v; render(); } };
}

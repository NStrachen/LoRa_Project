/* The map: reading points, drift tracks, wind arrows and an interpolated (IDW) heat surface. */
import { $, esc, fmt, when, getJSON, qs, store, rampRgb, rampColor, RAMP_CSS } from "./util.js";
import { sparkline } from "./charts.js";

export function createMap(el, ctx) {
  const S = ctx.S;
  const map = L.map(el, { preferCanvas: true, zoomControl: false, attributionControl: true }).setView([43.10, -89.41], 12);
  L.control.zoom({ position: "bottomright" }).addTo(map);
  /* Base maps: all free and public, no account or key needed. */
  const osm = "© OpenStreetMap contributors";
  const esriImg = "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}";
  // "Simple" = the open OpenStreetMap tiles, drawn in muted gray (CSS) so the data stands out
  const simple = L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19, attribution: osm, className: "simple-tiles" });
  const bases = {
    "Simple": simple,
    "Street map": L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19, attribution: osm }),
    "Satellite": L.tileLayer(esriImg, { maxZoom: 19, attribution: "Imagery © Esri, Maxar, Earthstar Geographics" }),
    "Satellite + labels": L.layerGroup([
      L.tileLayer(esriImg, { maxZoom: 19, attribution: "Imagery © Esri, Maxar, Earthstar Geographics" }),
      L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}", { maxZoom: 19 }),
    ]),
    "Topographic": L.tileLayer("https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png", { maxZoom: 17, attribution: `${osm}, SRTM | © OpenTopoMap (CC-BY-SA)` }),
    "USGS topo": L.tileLayer("https://basemap.nationalmap.gov/arcgis/rest/services/USGSTopo/MapServer/tile/{z}/{y}/{x}", { maxZoom: 16, attribution: "USGS The National Map" }),
  };
  /* Overlays useful for lake work. GeoJSON files in webapp/static/overlays/ are added below. */
  const overlays = {
    "Rivers, streams & watersheds (USGS)": L.tileLayer("https://basemap.nationalmap.gov/arcgis/rest/services/USGSHydroCached/MapServer/tile/{z}/{y}/{x}",
      { maxZoom: 16, opacity: 0.85, attribution: "USGS National Hydrography" }),
  };
  let baseName = store.get("basemap", "Street map");
  if (!bases[baseName]) baseName = "Street map";
  bases[baseName].addTo(map);
  const layersCtl = L.control.layers(bases, overlays, { position: "topright" }).addTo(map);
  L.control.scale({ imperial: true, position: "bottomleft" }).addTo(map);
  map.on("baselayerchange", (e) => { baseName = e.name; store.set("basemap", baseName); tileTheme(); });
  const onOv = store.get("overlays", []);
  for (const [n, l] of Object.entries(overlays)) if (onOv.includes(n)) l.addTo(map);
  const saveOverlays = () => store.set("overlays", Object.entries(overlays).filter(([, l]) => map.hasLayer(l)).map(([n]) => n));
  map.on("overlayadd overlayremove", saveOverlays);

  // drop-in GeoJSON overlays (e.g. lake depth contours); lines are colored by any depth-like property
  getJSON("/api/overlays").then((list) => {
    for (const o of list) {
      const layer = L.geoJSON(null, {
        style: (f) => ({ color: depthColor(depthOf(f)), weight: 1.4, opacity: 0.9, fillOpacity: 0.08 }),
        pointToLayer: (f, ll) => L.circleMarker(ll, { radius: 4 }),
        onEachFeature: (f, l) => {
          const d = depthOf(f), nm = f.properties && (f.properties.name || f.properties.NAME || f.properties.LAKE_NAME);
          if (d != null || nm) l.bindTooltip(`${nm ? esc(nm) + " " : ""}${d != null ? esc(String(d)) + " (depth)" : ""}`, { sticky: true });
        },
      });
      fetch(o.file).then((r) => r.json()).then((g) => layer.addData(g)).catch((e) => console.warn("overlay", o.file, e));
      overlays[o.name] = layer;
      layersCtl.addOverlay(layer, o.name);
      if (onOv.includes(o.name)) layer.addTo(map);
    }
  }).catch(() => {});
  const trackLayer = L.layerGroup().addTo(map);
  const pointLayer = L.layerGroup().addTo(map);
  let surface = null, points = [], tracks = {}, fitted = false, dark = false, vmin = 0, vmax = 1;

  function tileTheme() {
    el.classList.toggle("dark-tiles", dark && (baseName === "Street map" || baseName === "Simple"));   // follows the theme
  }
  function depthOf(f) {
    const p = (f && f.properties) || {};
    for (const k of ["depth", "DEPTH", "Depth", "abs_depth", "DEPTH_FT", "depth_ft", "depth_m", "CONTOUR", "Contour", "ELEV", "elevation"]) {
      if (p[k] != null && !isNaN(+p[k])) return +p[k];
    }
    return null;
  }
  function depthColor(d) { return d == null ? "#1d6fb8" : rampColor(-Math.abs(d), -80, 0); }

  const p = () => ctx.byKey()[S.mapParam];
  const isDir = () => S.mapParam === "wind_dir";
  const title = () => { const q = p(); return q ? q.label + (S.mapDepth != null ? ` @ ${S.mapDepth} m` : "") : ""; };
  const visible = (nid) => ctx.isVisible(nid);

  function scale() {
    const q = p();
    if (S.mapScale === "fixed" && q) { vmin = q.vmin; vmax = q.vmax; return; }
    const v = points.filter((x) => visible(x[0])).map((x) => x[4]).sort((a, b) => a - b);
    if (!v.length) { vmin = q ? q.vmin : 0; vmax = q ? q.vmax : 1; return; }
    vmin = v[Math.floor(v.length * 0.02)]; vmax = v[Math.min(v.length - 1, Math.floor(v.length * 0.98))];
    if (vmax - vmin < 1e-6) { vmin -= 0.5; vmax += 0.5; }
  }

  function arrowIcon(deg, color) {
    return L.divIcon({ className: "wind-arrow", iconSize: [30, 30], iconAnchor: [15, 15],
      html: `<svg viewBox="0 0 30 30" width="30" height="30" style="transform:rotate(${(deg + 180) % 360}deg)">
        <circle cx="15" cy="15" r="13" fill="#fff" stroke="${color}" stroke-width="2.5"/>
        <path d="M15 4 L21 17 L15 14 L9 17 Z" fill="${color}"/><rect x="13.6" y="14" width="2.8" height="11" fill="${color}"/></svg>` });
  }

  function render() {
    scale();
    const q = p(), dir = isDir();
    // legend
    $("legendTitle").textContent = title() + (q && q.unit ? ` (${q.unit})` : "");
    $("ramp").style.background = RAMP_CSS;
    for (const id of ["ramp", "rampLabels", "mScale"]) $(id).hidden = dir;
    $("lmin").textContent = fmt(vmin, q); $("lmax").textContent = fmt(vmax, q); $("lmid").textContent = fmt((vmin + vmax) / 2, q);
    const shown = points.filter((x) => visible(x[0]));
    const nb = new Set(shown.map((x) => x[0])).size;
    $("mSummary").textContent = shown.length
      ? `${shown.length.toLocaleString()} reading${shown.length === 1 ? "" : "s"} · ${nb} buoy${nb === 1 ? "" : "s"}${dir ? " · arrows point downwind" : ""}`
      : "No readings in this period";

    trackLayer.clearLayers();
    if (S.layers.tracks) {
      for (const [nid, t] of Object.entries(tracks)) {
        if (!visible(nid) || t.length < 2) continue;
        L.polyline(t.map((x) => [x[1], x[2]]), { color: ctx.nodeColor(nid), weight: 2, opacity: 0.55, interactive: false }).addTo(trackLayer);
      }
    }
    pointLayer.clearLayers();
    const latest = {};
    for (const x of shown) if (!latest[x[0]] || x[1] > latest[x[0]][1]) latest[x[0]] = x;
    if (S.layers.points && S.mapMode === "all") {
      for (const x of shown) {
        if (latest[x[0]] === x) continue;
        L.circleMarker([x[2], x[3]], { radius: 4, weight: 0.6, color: "#fff", fillColor: dir ? "#8a96a3" : rampColor(x[4], vmin, vmax), fillOpacity: 0.9 })
          .on("click", () => popup(x)).addTo(pointLayer);
      }
    }
    for (const x of Object.values(latest)) {
      const col = ctx.nodeColor(x[0]);
      const m = (dir ? L.marker([x[2], x[3]], { icon: arrowIcon(x[4], col) })
        : L.circleMarker([x[2], x[3]], { radius: 9, weight: 3, color: col, fillColor: rampColor(x[4], vmin, vmax), fillOpacity: 1 }))
        .on("click", () => popup(x)).addTo(pointLayer);
      if (S.layers.names) m.bindTooltip(esc(ctx.nodeName(x[0])), { permanent: true, direction: "right", offset: [dir ? 16 : 11, 0], className: "buoy-label" });
    }
    drawSurface();
  }

  async function popup(x) {
    const [nid, ts, lat, lon, val] = x, q = p();
    const head = `<h3><i style="background:${ctx.nodeColor(nid)}"></i>${esc(ctx.nodeName(nid))}</h3><div class="when">${esc(when(ts))} · ${lat.toFixed(5)}, ${lon.toFixed(5)}</div>
      <div class="big">${esc(fmt(val, q))}<small>${q && q.unit ? " " + esc(q.unit) : ""} ${esc(title())}</small></div>`;
    const pop = L.popup({ maxWidth: 300, maxHeight: 360, autoPanPadding: [20, 20] }).setLatLng([lat, lon])
      .setContent(`<div class="pop">${head}<div class="muted">Loading…</div></div>`).openOn(map);
    try {
      const [pk, series] = await Promise.all([
        getJSON(`/api/packet?${ctx.q({ node_id: nid, ts })}`),
        getJSON(`/api/series?${ctx.q({ node_id: nid, param: S.mapParam, depth: S.mapDepth, ...ctx.window() })}`),
      ]);
      const by = ctx.byKey(), order = Object.fromEntries(Object.values(by).map((r) => [r.key, r.id]));
      pk.values.sort((a, b) => (order[a[0]] ?? 999) - (order[b[0]] ?? 999) || (a[1] ?? -1) - (b[1] ?? -1));
      let rows = "", grp = "";
      for (const [key, depth, v] of pk.values) {
        const r = by[key]; if (!r) continue;
        if (r.group !== grp) { rows += `<tr class="grp"><td colspan="2">${esc(r.group)}</td></tr>`; grp = r.group; }
        rows += `<tr><td>${esc(r.label)}${depth != null ? ` @ ${depth} m` : ""}</td><td>${esc(fmt(v, r))}${r.unit ? " " + esc(r.unit) : ""}</td></tr>`;
      }
      const accent = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() || "#0f6e8c";
      pop.setContent(`<div class="pop">${head}${sparkline(series, accent)}<table>${rows}</table></div>`);
    } catch (e) { console.error(e); }
  }

  /* Inverse-distance-weighted surface: each screen cell is a weighted average of the readings
     within "reach" (weight 1/distance²). Cells farther than reach stay blank, so the map never
     paints values far from a real measurement. */
  function drawSurface() {
    if (surface) { map.removeLayer(surface); surface = null; }
    const pts = points.filter((x) => visible(x[0]));
    if (!S.layers.heat || !pts.length || isDir() || !el.offsetWidth) return;
    const R = S.reach, lat0 = map.getCenter().lat;
    const KX = 111320 * Math.cos(lat0 * Math.PI / 180), KY = 110540;
    const binM = Math.max(25, R / 10), bins = new Map();
    for (const x of pts) {
      const bx = x[3] * KX, by = x[2] * KY, k = `${Math.round(bx / binM)},${Math.round(by / binM)}`;
      const b = bins.get(k) || bins.set(k, { x: 0, y: 0, v: 0, n: 0 }).get(k);
      b.x += bx; b.y += by; b.v += x[4]; b.n++;
    }
    const grid = new Map();
    for (const b of bins.values()) {
      b.x /= b.n; b.y /= b.n; b.v /= b.n;
      const k = `${Math.floor(b.x / R)},${Math.floor(b.y / R)}`;
      (grid.get(k) || grid.set(k, []).get(k)).push(b);
    }
    const size = map.getSize(), STEP = 4, W = Math.ceil(size.x / STEP), H = Math.ceil(size.y / STEP);
    const xs = new Float64Array(W), ys = new Float64Array(H);
    for (let i = 0; i < W; i++) xs[i] = map.containerPointToLatLng([i * STEP + STEP / 2, 0]).lng * KX;
    for (let j = 0; j < H; j++) ys[j] = map.containerPointToLatLng([0, j * STEP + STEP / 2]).lat * KY;
    const cv = document.createElement("canvas"); cv.width = W; cv.height = H;
    const c2 = cv.getContext("2d"), img = c2.createImageData(W, H), px = img.data;
    const R2 = R * R, EPS2 = 225, span = (vmax - vmin) || 1;
    let drew = false;
    for (let j = 0; j < H; j++) {
      const y = ys[j], gy = Math.floor(y / R);
      for (let i = 0; i < W; i++) {
        const x = xs[i], gx = Math.floor(x / R);
        let sw = 0, swv = 0, dmin = Infinity;
        for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) {
          const cell = grid.get(`${gx + a},${gy + b}`); if (!cell) continue;
          for (const q of cell) {
            const dx = q.x - x, dy = q.y - y, d2 = dx * dx + dy * dy;
            if (d2 > R2) continue;
            if (d2 < dmin) dmin = d2;
            const w = 1 / (d2 + EPS2); sw += w; swv += w * q.v;
          }
        }
        if (!sw) continue;
        const c = rampRgb((swv / sw - vmin) / span), o = (j * W + i) * 4;
        px[o] = c[0]; px[o + 1] = c[1]; px[o + 2] = c[2]; px[o + 3] = 255 * 0.6 * Math.min(1, (1 - Math.sqrt(dmin) / R) * 2.2);
        drew = true;
      }
    }
    if (!drew) return;
    c2.putImageData(img, 0, 0);
    surface = L.imageOverlay(cv.toDataURL(), map.getBounds(), { interactive: false }).addTo(map);
    surface.bringToBack();
  }
  map.on("moveend", () => { if (S.layers.heat) drawSurface(); });

  function fit(force) {
    if (!el.offsetWidth) { fitted = false; return; }       // map hidden: fit when it's shown again
    if (fitted && !force) return;
    const ll = points.filter((x) => visible(x[0])).map((x) => [x[2], x[3]]);
    for (const [nid, t] of Object.entries(tracks)) if (visible(nid)) for (const x of t) ll.push([x[1], x[2]]);
    if (ll.length) { map.fitBounds(L.latLngBounds(ll).pad(0.15), { maxZoom: 16 }); fitted = true; }
  }

  return {
    map,
    setData(pts, trk) { points = pts; tracks = trk; render(); fit(); },
    render,
    fit,
    invalidate() { map.invalidateSize(); drawSurface(); },
    setDark(d) { dark = d; tileTheme(); },
    focus(nid) {
      const mine = points.filter((x) => x[0] === nid);
      const last = mine.reduce((a, b) => (!a || b[1] > a[1] ? b : a), null);
      if (last) map.flyTo([last[2], last[3]], Math.max(map.getZoom(), 14), { duration: 0.6 });
    },
  };
}

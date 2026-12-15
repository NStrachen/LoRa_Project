/* Lightweight SVG charts (no libraries, so the Pi works offline). */
import { esc, fmt, when } from "./util.js";

const NS = "http://www.w3.org/2000/svg";

function niceTicks(lo, hi, n = 4) {
  const span = hi - lo || 1;
  const raw = span / n, mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) || raw;
  const out = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-6; v += step) out.push(+v.toFixed(10));
  return out;
}

function timeLabel(ts, span) {
  const d = new Date(ts * 1000);
  return span <= 1.6 * 86400
    ? d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
    : d.toLocaleDateString([], { month: "short", day: "numeric" });
}

function nearest(pts, t) {
  let lo = 0, hi = pts.length - 1;
  if (hi < 0) return null;
  while (lo < hi) { const m = (lo + hi) >> 1; if (pts[m][0] < t) lo = m + 1; else hi = m; }
  const a = pts[Math.max(0, lo - 1)], b = pts[lo];
  return Math.abs(a[0] - t) < Math.abs(b[0] - t) ? a : b;
}

/* Time-series lines, one per buoy, with a hover/touch read-out. */
export function lineChart(el, { series, t0, t1, p, height = 140, unit = "" }) {
  const all = series.flatMap((s) => s.pts.map((q) => q[1]));
  if (!all.length) { el.innerHTML = `<div class="nodata">No readings in this period</div>`; return; }
  const W = Math.max(220, el.clientWidth || 300), H = height;
  const L = 40, R = 10, T = 8, B = 20;
  let lo = Math.min(...all), hi = Math.max(...all);
  if (hi - lo < 1e-9) { lo -= 1; hi += 1; }
  const pad = (hi - lo) * 0.08; lo -= pad; hi += pad;
  const tFirst = Math.min(...series.filter((s) => s.pts.length).map((s) => s.pts[0][0]));
  t0 = Math.max(t0 || tFirst, tFirst);
  const tLast = Math.max(...series.filter((s) => s.pts.length).map((s) => s.pts[s.pts.length - 1][0]));
  t1 = Math.max(t0 + 60, Math.min(t1 || tLast, tLast));
  const X = (t) => L + ((t - t0) / (t1 - t0)) * (W - L - R);
  const Y = (v) => T + (1 - (v - lo) / (hi - lo)) * (H - T - B);

  const ticks = niceTicks(lo, hi, 3);
  let g = "";
  for (const v of ticks) {
    const y = Y(v).toFixed(1);
    g += `<line x1="${L}" x2="${W - R}" y1="${y}" y2="${y}" class="grid"/>`;
    g += `<text x="${L - 6}" y="${y}" class="ylab" dy="3.5">${esc(fmt(v, p))}</text>`;
  }
  const span = t1 - t0;
  for (const [i, t] of [[0, t0], [1, t0 + span / 2], [2, t1]]) {
    const anchor = i === 0 ? "start" : i === 2 ? "end" : "middle";
    g += `<text x="${X(t).toFixed(1)}" y="${H - 5}" class="xlab" text-anchor="${anchor}">${esc(timeLabel(t, span))}</text>`;
  }
  let lines = "";
  for (const s of series) {
    if (!s.pts.length) continue;
    const steps = s.pts.slice(1).map((q, i) => q[0] - s.pts[i][0]).sort((a, b) => a - b);
    const gap = (steps[steps.length >> 1] || 1800) * 4;      // break the line over long outages
    let d = "", prev = null;
    for (const [t, v] of s.pts) {
      d += `${prev == null || t - prev > gap ? "M" : "L"}${X(t).toFixed(1)},${Y(v).toFixed(1)}`;
      prev = t;
    }
    lines += `<path d="${d}" stroke="${s.color}" class="ln${s.dim ? " dim" : ""}"/>`;
    if (s.pts.length === 1) lines += `<circle cx="${X(s.pts[0][0])}" cy="${Y(s.pts[0][1])}" r="3" fill="${s.color}"/>`;
  }
  el.innerHTML = `<svg class="chart" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">${g}${lines}
    <line class="xhair" y1="${T}" y2="${H - B}" visibility="hidden"/><g class="dots"></g>
    <rect x="${L}" y="${T}" width="${W - L - R}" height="${H - T - B}" fill="transparent" class="hit"/></svg>
    <div class="tip" hidden></div>`;

  const svg = el.querySelector("svg"), hair = svg.querySelector(".xhair"), dots = svg.querySelector(".dots");
  const tip = el.querySelector(".tip"), hit = svg.querySelector(".hit");
  const move = (e) => {
    const box = svg.getBoundingClientRect();
    const x = Math.max(L, Math.min(W - R, e.clientX - box.left));
    const t = t0 + ((x - L) / (W - L - R)) * (t1 - t0);
    const rows = [];
    let dotsHtml = "";
    for (const s of series) {
      const q = nearest(s.pts, t);
      if (!q || Math.abs(q[0] - t) > span / 40 + 3600) continue;
      rows.push([s, q]);
      dotsHtml += `<circle cx="${X(q[0]).toFixed(1)}" cy="${Y(q[1]).toFixed(1)}" r="3.5" fill="${s.color}" class="dot"/>`;
    }
    hair.setAttribute("x1", x); hair.setAttribute("x2", x); hair.setAttribute("visibility", "visible");
    dots.innerHTML = dotsHtml;
    if (!rows.length) { tip.hidden = true; return; }
    rows.sort((a, b) => b[1][1] - a[1][1]);
    tip.innerHTML = `<div class="tt">${esc(when(rows[0][1][0]))}</div>` + rows.map(([s, q]) =>
      `<div class="tr"><i style="background:${s.color}"></i><span>${esc(s.name)}</span><b>${esc(fmt(q[1], p))}${unit ? " " + esc(unit) : ""}</b></div>`).join("");
    tip.hidden = false;
    const tw = tip.offsetWidth;
    tip.style.left = `${x + 12 + tw > W ? x - tw - 12 : x + 12}px`;
    tip.style.top = `4px`;
  };
  const leave = () => { hair.setAttribute("visibility", "hidden"); dots.innerHTML = ""; tip.hidden = true; };
  hit.addEventListener("pointermove", move);
  hit.addEventListener("pointerdown", move);
  hit.addEventListener("pointerleave", leave);
}

/* Temperature vs depth, one line per buoy (latest profile). */
export function profileChart(el, { lines, p, height = 200 }) {
  const all = lines.flatMap((l) => l.pts);
  if (!all.length) { el.innerHTML = `<div class="nodata">No temperature-string data</div>`; return; }
  const W = Math.max(220, el.clientWidth || 300), H = height;
  const L = 34, R = 12, T = 10, B = 22;
  let lo = Math.min(...all.map((q) => q[1])), hi = Math.max(...all.map((q) => q[1]));
  if (hi - lo < 0.5) { lo -= 0.5; hi += 0.5; }
  const dMax = Math.max(...all.map((q) => q[0]));
  const X = (v) => L + ((v - lo) / (hi - lo)) * (W - L - R);
  const Y = (d) => T + (d / (dMax || 1)) * (H - T - B);
  let g = "";
  for (const d of niceTicks(0, dMax, 4)) {
    g += `<line x1="${L}" x2="${W - R}" y1="${Y(d)}" y2="${Y(d)}" class="grid"/><text x="${L - 6}" y="${Y(d)}" dy="3.5" class="ylab">${d} m</text>`;
  }
  for (const v of niceTicks(lo, hi, 4)) {
    g += `<text x="${X(v)}" y="${H - 6}" class="xlab" text-anchor="middle">${esc(fmt(v, p))}°</text>`;
  }
  let body = "";
  for (const l of lines) {
    const pts = [...l.pts].sort((a, b) => a[0] - b[0]);
    if (!pts.length) continue;
    body += `<path class="ln${l.dim ? " dim" : ""}" stroke="${l.color}" d="${pts.map((q, i) => `${i ? "L" : "M"}${X(q[1]).toFixed(1)},${Y(q[0]).toFixed(1)}`).join("")}"/>`;
    body += pts.map((q) => `<circle cx="${X(q[1]).toFixed(1)}" cy="${Y(q[0]).toFixed(1)}" r="2.6" fill="${l.color}"><title>${esc(l.name)}: ${esc(fmt(q[1], p))} °C at ${q[0]} m</title></circle>`).join("");
  }
  el.innerHTML = `<svg class="chart" width="${W}" height="${H}">${g}${body}</svg>`;
}

/* Wind compass: one arrow per buoy pointing the way the wind blows. */
export function compass(el, { items, centerText, centerSub, size }) {
  const S = size || Math.min(220, Math.max(160, el.clientWidth || 200)), c = S / 2, r = c - 18;
  let g = `<circle cx="${c}" cy="${c}" r="${r}" class="ring"/><circle cx="${c}" cy="${c}" r="${r * 0.62}" class="ring faint"/>`;
  for (let a = 0; a < 360; a += 30) {
    const rad = (a - 90) * Math.PI / 180, r1 = a % 90 ? r - 4 : r - 8;
    g += `<line x1="${c + r1 * Math.cos(rad)}" y1="${c + r1 * Math.sin(rad)}" x2="${c + r * Math.cos(rad)}" y2="${c + r * Math.sin(rad)}" class="tick"/>`;
  }
  for (const [lab, a] of [["N", 0], ["E", 90], ["S", 180], ["W", 270]]) {
    const rad = (a - 90) * Math.PI / 180;
    g += `<text x="${c + (r + 10) * Math.cos(rad)}" y="${c + (r + 10) * Math.sin(rad)}" dy="4" text-anchor="middle" class="card">${lab}</text>`;
  }
  for (const it of items) {
    const to = ((it.deg + 180) % 360 - 90) * Math.PI / 180;
    const x2 = c + (r - 10) * Math.cos(to), y2 = c + (r - 10) * Math.sin(to);
    const x1 = c + r * 0.3 * Math.cos(to), y1 = c + r * 0.3 * Math.sin(to);
    const hx = x2 - 9 * Math.cos(to), hy = y2 - 9 * Math.sin(to), px = -Math.sin(to) * 5, py = Math.cos(to) * 5;
    g += `<g class="arrow${it.dim ? " dim" : ""}"><title>${esc(it.name)}: from ${Math.round(it.deg)}°</title>
      <line x1="${x1}" y1="${y1}" x2="${hx}" y2="${hy}" stroke="${it.color}"/>
      <path d="M${x2},${y2} L${hx + px},${hy + py} L${hx - px},${hy - py} Z" fill="${it.color}"/></g>`;
  }
  g += `<text x="${c}" y="${c - 2}" text-anchor="middle" class="cv">${esc(centerText)}</text>
        <text x="${c}" y="${c + 14}" text-anchor="middle" class="cs">${esc(centerSub)}</text>`;
  el.innerHTML = `<svg class="chart compass" width="${S}" height="${S}">${g}</svg>`;
}

/* Tiny trend line for map popups. */
export function sparkline(series, color) {
  if (series.length < 2) return "";
  const W = 240, H = 46, xs = series.map((d) => d[0]), ys = series.map((d) => d[1]);
  const x0 = xs[0], x1 = xs[xs.length - 1];
  let y0 = Math.min(...ys), y1 = Math.max(...ys); if (y1 - y0 < 1e-9) { y0 -= 1; y1 += 1; }
  const X = (x) => ((x - x0) / (x1 - x0 || 1)) * (W - 4) + 2, Y = (y) => H - 3 - ((y - y0) / (y1 - y0)) * (H - 6);
  return `<svg width="${W}" height="${H}" class="spark"><path d="${series.map((s, i) => `${i ? "L" : "M"}${X(s[0]).toFixed(1)},${Y(s[1]).toFixed(1)}`).join("")}" fill="none" stroke="${color}" stroke-width="1.6"/></svg>`;
}

export { NS };

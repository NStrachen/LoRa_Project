/* Small shared helpers. */

export const $ = (id) => document.getElementById(id);

export function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

/* Decimal places from the parameter's natural range, so pH shows 2 and conductivity 0. */
export function decimals(p, v) {
  const span = Math.abs((p && (p.vmax - p.vmin)) || Math.abs(v) || 1);
  return span >= 200 ? 0 : span >= 20 ? 1 : 2;
}
export function fmt(v, p) {
  if (v == null || isNaN(v)) return "–";
  const d = decimals(p, v);
  return d === 0 && Math.abs(v) >= 10000 ? Math.round(v).toLocaleString() : Number(v).toFixed(d);
}

export function when(ts) {
  return new Date(ts * 1000).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}
export function ago(ts) {
  if (!ts) return "never";
  const s = Date.now() / 1000 - ts;
  if (s < 90) return "just now";
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 172800) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
}

export async function getJSON(url) {
  const r = await fetch(url, { cache: "no-store" });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return r.json();
}

export function qs(o) {
  return new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== "")).toString();
}

/* Per-browser settings. Storage can be blocked (private mode), so every access is guarded. */
export const store = {
  get(key, fallback) {
    try { const v = localStorage.getItem("meshmap." + key); return v == null ? fallback : JSON.parse(v); }
    catch (_) { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem("meshmap." + key, JSON.stringify(value)); } catch (_) { /* ignore */ }
  },
  del(key) { try { localStorage.removeItem("meshmap." + key); } catch (_) { /* ignore */ } },
};

/* Value color ramp (viridis): readable on light and dark maps and for color-blind viewers. */
const VIRIDIS = ["#440154", "#472d7b", "#3b528b", "#2c728e", "#21918c", "#28ae80", "#5ec962", "#addc30", "#fde725"];
const RAMP = VIRIDIS.map((h) => { const n = parseInt(h.slice(1), 16); return [n >> 16, (n >> 8) & 255, n & 255]; });
export const RAMP_CSS = `linear-gradient(90deg, ${VIRIDIS.join(",")})`;
export function rampRgb(t) {
  t = Math.max(0, Math.min(1, isNaN(t) ? 0 : t)) * (RAMP.length - 1);
  const i = Math.min(RAMP.length - 2, Math.floor(t)), f = t - i, a = RAMP[i], b = RAMP[i + 1];
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
}
export function rampColor(v, lo, hi) {
  const c = rampRgb((v - lo) / (hi - lo || 1));
  return `rgb(${c[0] | 0},${c[1] | 0},${c[2] | 0})`;
}

export function debounce(fn, ms) {
  let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

/* "string_temp@2" -> ["string_temp", 2] */
export function splitKey(k) {
  const i = k.indexOf("@");
  return i < 0 ? [k, null] : [k.slice(0, i), parseFloat(k.slice(i + 1))];
}

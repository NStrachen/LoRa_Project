/* Appearance = a mode (light / dark / high contrast / match device) + an accent color.
   Surfaces stay neutral; the accent only marks small things: primary buttons, links,
   checkboxes, focus rings, pinned cards, the logo. */

const SERIES_LIGHT = ["#2563c9", "#d9480f", "#2b8a3e", "#c2255c", "#6741d9", "#0b7285", "#b08800", "#495057"];
const SERIES_DARK = ["#5b9bff", "#ff8a4c", "#51cf66", "#f06595", "#9775fa", "#3bc9db", "#fcc419", "#adb5bd"];

export const MODES = [
  { id: "auto", name: "Auto" },
  { id: "light", name: "Light" },
  { id: "dark", name: "Dark" },
  { id: "contrast", name: "Contrast" },
];

/* Apple system colors: [light appearance, dark appearance], and the text color that sits on them */
export const ACCENTS = [
  { id: "blue", name: "Blue", c: ["#007aff", "#0a84ff"] },
  { id: "indigo", name: "Indigo", c: ["#5856d6", "#5e5ce6"] },
  { id: "purple", name: "Purple", c: ["#af52de", "#bf5af2"] },
  { id: "pink", name: "Pink", c: ["#ff2d55", "#ff375f"] },
  { id: "red", name: "Red", c: ["#ff3b30", "#ff453a"] },
  { id: "orange", name: "Orange", c: ["#ff9500", "#ff9f0a"] },
  { id: "yellow", name: "Yellow", c: ["#ffcc00", "#ffd60a"], ink: "#1d1d1f" },
  { id: "green", name: "Green", c: ["#34c759", "#30d158"] },
  { id: "teal", name: "Teal", c: ["#30b0c7", "#40c8e0"] },
  { id: "graphite", name: "Graphite", c: ["#8e8e93", "#98989d"] },
];

const NEUTRAL = {
  light: { bg: "#f5f5f7", grouped: "#f2f2f7", panel: "#ffffff", panel2: "#eeeef0", segOn: "#ffffff", ink: "#1d1d1f", muted: "#6e6e73", line: "#e5e5ea" },
  dark: { bg: "#000000", grouped: "#000000", panel: "#1c1c1e", panel2: "#2c2c2e", segOn: "#636366", ink: "#f5f5f7", muted: "#98989d", line: "#38383a" },
  contrast: { bg: "#000000", grouped: "#000000", panel: "#000000", panel2: "#1a1a1a", segOn: "#3a3a3a", ink: "#ffffff", muted: "#d6d6d6", line: "#8a8a8a" },
};

/* older saved themes -> mode + accent */
const LEGACY = {
  daylight: ["light", "teal"], night: ["dark", "teal"], lake: ["light", "blue"], deepsea: ["dark", "blue"],
  moss: ["light", "green"], forest: ["dark", "green"], sand: ["light", "orange"], ember: ["dark", "orange"],
  violet: ["dark", "purple"], contrast: ["contrast", "yellow"], auto: ["auto", "blue"],
};
export function fromLegacy(old) {
  const m = LEGACY[old];
  return m ? { mode: m[0], accent: m[1] } : null;
}

const media = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;

export function resolveMode(mode) {
  if (mode === "auto") return media && media.matches ? "dark" : "light";
  return NEUTRAL[mode] ? mode : "light";
}

export function applyAppearance({ mode = "auto", accent = "blue" } = {}) {
  const m = resolveMode(mode), n = NEUTRAL[m], dark = m !== "light";
  const acc = ACCENTS.find((x) => x.id === accent) || ACCENTS[0], a = acc.c[dark ? 1 : 0];
  const r = document.documentElement.style;
  const set = (k, v) => r.setProperty(k, v);
  set("--bg", n.bg); set("--grouped", n.grouped); set("--panel", n.panel); set("--panel-2", n.panel2); set("--seg-on", n.segOn);
  set("--ink", n.ink); set("--muted", n.muted); set("--line", n.line);
  set("--accent", a); set("--accent-ink", acc.ink || "#ffffff");
  set("--accent-soft", `color-mix(in srgb, ${a} ${dark ? 20 : 12}%, transparent)`);
  set("--ok", dark ? "#30d158" : "#34c759"); set("--warn", dark ? "#ff9f0a" : "#ff9500"); set("--bad", dark ? "#ff453a" : "#ff3b30");
  set("--shadow", dark ? "none" : "0 1px 2px rgba(0,0,0,.04), 0 6px 18px rgba(0,0,0,.06)");
  set("--glass", dark ? "rgba(28,28,30,.72)" : "rgba(255,255,255,.72)");
  set("--fill", dark ? "rgba(118,118,128,.24)" : "rgba(118,118,128,.12)");
  document.documentElement.dataset.dark = dark ? "1" : "0";
  document.documentElement.style.colorScheme = dark ? "dark" : "light";
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = n.panel;
  return { dark, mode: m, accent: a };
}

export function seriesColors(t) { return t.dark ? SERIES_DARK : SERIES_LIGHT; }
export function accentPreview(id, dark) { return (ACCENTS.find((x) => x.id === id) || ACCENTS[0]).c[dark ? 1 : 0]; }
export function onSystemChange(fn) { if (media && media.addEventListener) media.addEventListener("change", fn); }

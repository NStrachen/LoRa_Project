/* Simulator section of the Settings panel: run/stop, clear, generate history, and how the data is simulated. */
import { $, esc, debounce } from "./util.js";

async function post(path, body = {}) {
  const r = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`${r.status} ${path}`);
  return r.json();
}

export function createSimPanel(ctx) {
  const panel = $("simSection");
  let cfg = null, status = null;

  // changes are batched and saved after a short pause; the running simulator picks them up next cycle
  let pending = {};
  const flush = debounce(async () => {
    const p = pending; pending = {};
    try { cfg = await post("/api/sim/config", p); paintStatus(); } catch (e) { console.error(e); }
  }, 350);
  function change(patch) { Object.assign(cfg, patch); Object.assign(pending, patch); flush(); }

  function seg(name, options, value) {
    return `<div class="seg sim-seg" data-name="${name}">${options.map(([v, l]) =>
      `<button data-v="${v}" class="${String(v) === String(value) ? "on" : ""}">${esc(l)}</button>`).join("")}</div>`;
  }
  function slider(name, label, min, max, step, value, unit = "×") {
    return `<label class="sim-row"><span>${esc(label)}</span><input type="range" data-name="${name}" min="${min}" max="${max}" step="${step}" value="${value}">
      <output>${unit === "%" ? value + "%" : (+value).toFixed(1) + unit}</output></label>`;
  }

  function render() {
    panel.querySelector(".sim-body").innerHTML = `
      <section class="sim-sec">
        <div class="sim-state"><span class="dot"></span><span id="simState">…</span></div>
        <div class="sim-actions">
          <button class="btn" id="simRun">Start</button>
          <label class="sim-inline">every <input type="number" id="simEvery" min="2" max="3600" value="${cfg.every}"> s</label>
        </div>
        <div class="sim-msg muted" id="simMsg"></div>
      </section>

      <section class="sim-sec">
        <h4>Randomness</h4>
        ${seg("random", [[true, "Pseudo-random"], [false, "Repeatable"]], cfg.random)}
        <p class="sim-help" id="simRandHelp"></p>
        <label class="sim-row" id="simSeedRow"><span>Seed</span><input type="number" id="simSeed" min="0" value="${cfg.seed}"></label>
      </section>

      <section class="sim-sec">
        <h4>Conditions</h4>
        <label class="sim-row"><span>Season</span><select id="simSeason">${cfg.seasons.map((s) =>
          `<option value="${s.id}"${s.id === cfg.season ? " selected" : ""}>${esc(s.label)}</option>`).join("")}</select></label>
        <div class="sim-row"><span>Weather</span>${seg("weather", [["calm", "Calm"], ["normal", "Normal"], ["stormy", "Stormy"]], cfg.weather)}</div>
        ${slider("bloom", "Algae bloom strength", 0, 4, 0.1, cfg.bloom)}
        ${slider("noise", "Sensor noise", 0, 4, 0.1, cfg.noise)}
        ${slider("loss", "Packets lost on mesh", 0, 60, 1, cfg.loss, "%")}
      </section>

      <section class="sim-sec">
        <h4>Buoys</h4>
        <div class="sim-buoys">${cfg.all_buoys.map((b) =>
          `<label class="chk"><input type="checkbox" data-buoy="${esc(b.id)}"${cfg.buoys.includes(b.id) ? " checked" : ""}> ${esc(b.name)}</label>`).join("")}</div>
        <p class="sim-help">Turn one off to see how the page handles a buoy that goes silent.</p>
      </section>

      <section class="sim-sec">
        <h4>History</h4>
        <div class="sim-hist">
          <label class="sim-inline"><input type="number" id="simDays" min="0.1" max="120" step="0.5" value="${cfg.days}"> days,</label>
          <label class="sim-inline">a packet every <input type="number" id="simInterval" min="1" max="240" value="${cfg.interval}"> min</label>
        </div>
        <div class="sim-actions">
          <button class="btn ghost" id="simGen">Add history</button>
          <button class="btn ghost" id="simRegen">Clear &amp; regenerate</button>
        </div>
        <p class="sim-help">Uses the settings above. Existing readings at the same times are kept, so use
          <b>Clear &amp; regenerate</b> to compare a repeatable run.</p>
      </section>

      <section class="sim-sec">
        <button class="btn danger" id="simClear">Clear simulated data</button>
        <p class="sim-help">Only the simulated database. Real buoy data is never touched from here.</p>
      </section>`;
    wire();
    paintStatus();
  }

  function wire() {
    const b = panel.querySelector(".sim-body");
    b.querySelectorAll(".sim-seg").forEach((el) => el.addEventListener("click", (e) => {
      const btn = e.target.closest("button"); if (!btn) return;
      el.querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === btn));
      let v = btn.dataset.v; if (v === "true" || v === "false") v = v === "true";
      change({ [el.dataset.name]: v }); paintStatus();
    }));
    b.querySelectorAll('input[type="range"]').forEach((el) => el.addEventListener("input", () => {
      const v = +el.value, unit = el.dataset.name === "loss" ? "%" : "×";
      el.nextElementSibling.textContent = unit === "%" ? `${v}%` : `${v.toFixed(1)}×`;
      change({ [el.dataset.name]: v });
    }));
    $("simSeason").addEventListener("change", (e) => change({ season: e.target.value }));
    $("simSeed").addEventListener("change", (e) => change({ seed: +e.target.value || 0 }));
    $("simEvery").addEventListener("change", (e) => change({ every: +e.target.value || 30 }));
    $("simDays").addEventListener("change", (e) => change({ days: +e.target.value || 14 }));
    $("simInterval").addEventListener("change", (e) => change({ interval: +e.target.value || 30 }));
    b.querySelectorAll("[data-buoy]").forEach((el) => el.addEventListener("change", () => {
      change({ buoys: [...b.querySelectorAll("[data-buoy]:checked")].map((x) => x.dataset.buoy) });
    }));
    $("simRun").addEventListener("click", async () => {
      $("simRun").disabled = true;
      try { await post(status && status.sim.running ? "/api/sim/stop" : "/api/sim/start"); } finally { $("simRun").disabled = false; }
      ctx.refreshStatus(); setTimeout(ctx.refreshStatus, 2500);
    });
    $("simGen").addEventListener("click", async () => {
      await post("/api/sim/generate", {}); ctx.refreshStatus(); setTimeout(() => ctx.reload(true), 3000);
    });
    $("simRegen").addEventListener("click", async () => {
      if (!confirm("Delete all simulated data and generate new history with the current settings?")) return;
      await post("/api/sim/generate", { clear: true }); ctx.refreshStatus(); setTimeout(() => ctx.reload(true), 2500);
    });
    $("simClear").addEventListener("click", async () => {
      if (!confirm("Delete all simulated data? (Real buoy data is not affected.)")) return;
      await post("/api/sim/clear"); ctx.refreshStatus(); ctx.reload(true);
    });
  }

  function paintStatus() {
    if (!cfg || !$("simState")) return;
    const s = status && status.sim;
    const running = s && s.running, gen = s && s.generating;
    panel.classList.toggle("running", !!running);
    $("simState").textContent = gen ? "Generating history…" : running
      ? `Running · ${s.packets} packets sent` : "Stopped";
    panel.querySelector(".sim-state").className = `sim-state ${gen ? "warn" : running ? "ok" : ""}`;
    $("simRun").textContent = running ? "Stop" : "Start";
    $("simRun").classList.toggle("ghost", !!running);
    $("simMsg").textContent = status ? `${(status.simdb.readings || 0).toLocaleString()} simulated readings stored` : "";
    $("simSeedRow").hidden = cfg.random;
    const seed = s && s.seed != null ? s.seed : null;
    $("simRandHelp").innerHTML = cfg.random
      ? `Seeded from the clock each time the simulator starts, so every run looks different.${seed != null && s.random ? ` This run's seed is <b>${seed}</b>. Enter it in Repeatable mode to reproduce this data.` : ""}`
      : "Uses the fixed seed below: the same time always gives exactly the same reading, so you can check results.";
  }

  /* (re)load the settings and draw the controls; called when Settings opens */
  async function load() {
    try { cfg = await (await fetch("/api/sim/config")).json(); render(); } catch (e) { console.error(e); }
    ctx.refreshStatus();
  }

  return { load, update(st) { status = st; paintStatus(); } };
}

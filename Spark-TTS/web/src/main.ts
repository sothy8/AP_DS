import "./style.css";
import { api, type Generation } from "./api";

const $ = <T extends HTMLElement>(sel: string) => document.querySelector(sel) as T;

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!,
  );
}

function timeAgo(iso: string): string {
  const secs = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (secs < 60) return "just now";
  if (secs < 3600) return `${Math.floor(secs / 60)}m ago`;
  if (secs < 86400) return `${Math.floor(secs / 3600)}h ago`;
  return new Date(iso).toLocaleDateString();
}

function clock(iso: string): string {
  return new Date(iso).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

let toastTimer = 0;
function toast(text: string, kind: "error" | "ok" = "error") {
  const el = $("#toast");
  el.textContent = text;
  el.className = `toast show ${kind}`;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (el.className = "toast"), 4000);
}

// ---------- state ----------
let activeId: number | null = null;
let busy = false;

// ---------- output rendering ----------
function showLoadingOutput() {
  const card = $("#output-card");
  card.classList.remove("hidden");
  $("#output-meta").innerHTML = `<span class="badge">Synthesizing…</span>`;
  $("#output-body").innerHTML = `
    <div class="synth-loading">
      <div class="spinner"></div>
      <span>Generating speech waveform…</span>
    </div>`;
}

function showAudioOutput(gen: Generation) {
  const card = $("#output-card");
  card.classList.remove("hidden");

  $("#output-meta").innerHTML = [
    `<span class="badge">${gen.duration_s}s</span>`,
    `<span class="badge">${gen.sample_rate} Hz</span>`,
    `<span class="badge">${gen.latency_ms} ms</span>`,
  ].join("");

  const audioSrc = gen.audio_b64
    ? `data:audio/wav;base64,${gen.audio_b64}`
    : `/api/generations/${gen.id}/audio`;

  $("#output-body").innerHTML = `
    <div class="output-text">${escapeHtml(gen.text)}</div>
    <div class="audio-row">
      <audio class="audio-player" controls autoplay src="${audioSrc}"></audio>
      <a class="btn btn-ghost audio-dl" href="${audioSrc}" download="spark_tts_${gen.id}.wav">
        Download WAV
      </a>
    </div>`;
}

function hideOutput() {
  $("#output-card").classList.add("hidden");
  $("#output-meta").innerHTML = "";
  $("#output-body").innerHTML = "";
}

// ---------- sidebar history ----------
function renderHistory(list: Generation[]) {
  const nav = $("#history-list");
  if (!list.length) {
    nav.innerHTML = `<div class="history-empty">No audio generated yet</div>`;
    return;
  }
  nav.innerHTML = list
    .map(
      (g) => `
      <div class="history-item ${g.id === activeId ? "active" : ""}" data-id="${g.id}">
        <div class="history-title">${escapeHtml(g.text)}</div>
        <div class="history-meta">${g.duration_s}s · ${timeAgo(g.created_at)}</div>
        <button class="history-del" data-del="${g.id}" title="Delete">×</button>
      </div>`,
    )
    .join("");
}

async function refreshHistory() {
  try {
    renderHistory(await api.generations());
  } catch {
    $("#history-list").innerHTML = `<div class="history-empty">API unreachable</div>`;
  }
}

async function openHistoryItem(id: number) {
  activeId = id;
  showView("tts");
  try {
    const gen = await api.generation(id);
    const textarea = $<HTMLTextAreaElement>("#prompt");
    textarea.value = gen.text;
    updateCharCount();
    showAudioOutput(gen);
  } catch (e) {
    toast((e as Error).message);
  }
  refreshHistory();
}

// ---------- synthesis ----------
function updateCharCount() {
  const len = $<HTMLTextAreaElement>("#prompt").value.length;
  $("#char-count").textContent = `${len} / 2000`;
}

async function synthesize(text: string) {
  const trimmed = text.trim();
  if (!trimmed || busy) return;

  busy = true;
  const btn = $<HTMLButtonElement>("#generate-btn");
  btn.disabled = true;
  btn.textContent = "Generating…";
  showLoadingOutput();

  try {
    const gen = await api.synthesize({
      text: trimmed,
      temperature: Number($<HTMLInputElement>("#temperature").value),
      max_new_tokens: Number($<HTMLSelectElement>("#length").value),
    });
    activeId = gen.id;
    showAudioOutput(gen);
    refreshHistory();
  } catch (e) {
    hideOutput();
    toast(`Synthesis failed: ${(e as Error).message}`);
  } finally {
    busy = false;
    btn.disabled = false;
    btn.textContent = "Generate Speech";
    checkHealth();
  }
}

// ---------- logs ----------
async function loadLogs() {
  try {
    const [stats, logs] = await Promise.all([api.stats(), api.logs()]);
    $("#stats").innerHTML = [
      ["Generations", stats.generations],
      ["API Requests", stats.requests],
      ["Avg Synthesis", `${stats.avg_model_ms} ms`],
    ]
      .map(
        ([k, v]) =>
          `<div class="stat"><div class="stat-k">${k}</div><div class="stat-v">${v}</div></div>`,
      )
      .join("");
    $("#logs-table tbody").innerHTML =
      logs
        .map(
          (l) => `<tr>
          <td class="mono">${clock(l.created_at)}</td>
          <td><span class="method m-${l.method.toLowerCase()}">${l.method}</span></td>
          <td class="mono">${escapeHtml(l.path)}</td>
          <td><span class="code ${l.status_code < 400 ? "ok" : "bad"}">${l.status_code}</span></td>
          <td class="mono">${l.latency_ms} ms</td>
          <td class="muted">${escapeHtml(l.detail ?? "")}</td>
        </tr>`,
        )
        .join("") ||
      `<tr><td colspan="6" class="muted center">No requests logged yet</td></tr>`;
  } catch (e) {
    toast(`Could not load logs: ${(e as Error).message}`);
  }
}

// ---------- views & health ----------
function showView(name: string) {
  history.replaceState(null, "", name === "logs" ? "#logs" : "#");
  document.querySelectorAll<HTMLElement>(".tab").forEach((t) =>
    t.classList.toggle("active", t.dataset.view === name),
  );
  document.querySelectorAll<HTMLElement>(".view").forEach((v) =>
    v.classList.toggle("active", v.id === `view-${name}`),
  );
  if (name === "logs") loadLogs();
}

async function checkHealth() {
  let health = { api: "down", database: "down", model: "down" };
  try {
    health = await api.health();
  } catch {
    /* API down */
  }
  document.querySelectorAll<HTMLElement>(".pill").forEach((p) => {
    const state = health[p.dataset.service as keyof typeof health];
    p.classList.toggle("ok", state === "ok");
    p.classList.toggle("warn", state === "loading");
    p.classList.toggle("down", state !== "ok" && state !== "loading");
  });
}

async function loadModelInfo() {
  try {
    const m = await api.model();
    $("#model-card").innerHTML = `
      <div class="side-label">Model</div>
      <div class="model-name">${escapeHtml(m.model)}</div>
      <dl class="model-specs">
        <dt>Parameters</dt><dd>${(m.parameters / 1e6).toFixed(1)} M</dd>
        <dt>Sample rate</dt><dd>${m.sample_rate ?? 16000} Hz</dd>
        <dt>Device</dt><dd>${escapeHtml(m.device ?? "cpu")}</dd>
      </dl>`;
  } catch {
    $("#model-card").innerHTML = `
      <div class="side-label">Model</div>
      <div class="model-name muted">Model loading / offline</div>`;
  }
}

// ---------- wiring ----------
$("#tts-form").addEventListener("submit", (e) => {
  e.preventDefault();
  synthesize($<HTMLTextAreaElement>("#prompt").value);
});

$("#prompt").addEventListener("input", updateCharCount);
$("#prompt").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
    synthesize($<HTMLTextAreaElement>("#prompt").value);
  }
});

$("#clear-btn").addEventListener("click", () => {
  $<HTMLTextAreaElement>("#prompt").value = "";
  updateCharCount();
  activeId = null;
  hideOutput();
  refreshHistory();
  $<HTMLTextAreaElement>("#prompt").focus();
});

$("#samples").addEventListener("click", (e) => {
  const chip = (e.target as HTMLElement).closest<HTMLElement>(".chip");
  if (!chip) return;
  const textarea = $<HTMLTextAreaElement>("#prompt");
  textarea.value = chip.dataset.prompt ?? "";
  updateCharCount();
  textarea.focus();
});

$("#temperature").addEventListener("input", (e) => {
  $("#temp-value").textContent = (e.target as HTMLInputElement).value;
});

$("#history-list").addEventListener("click", async (e) => {
  const target = e.target as HTMLElement;
  const del = target.closest<HTMLElement>("[data-del]");
  if (del) {
    e.stopPropagation();
    const id = Number(del.dataset.del);
    await api.deleteGeneration(id);
    if (id === activeId) {
      activeId = null;
      hideOutput();
    }
    toast("Deleted", "ok");
    return refreshHistory();
  }
  const item = target.closest<HTMLElement>(".history-item");
  if (item) openHistoryItem(Number(item.dataset.id));
});

document.querySelectorAll<HTMLElement>(".tab").forEach((t) =>
  t.addEventListener("click", () => showView(t.dataset.view!)),
);
$("#refresh-logs").addEventListener("click", loadLogs);

showView(location.hash === "#logs" ? "logs" : "tts");
refreshHistory();
checkHealth();
loadModelInfo();
setInterval(checkHealth, 10000);

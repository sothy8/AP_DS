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

let toastTimer = 0;
function toast(text: string, kind: "error" | "ok" = "error") {
  const el = $("#toast");
  el.textContent = text;
  el.className = `toast show ${kind}`;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (el.className = "toast"), 4000);
}

let activeId: number | null = null;
let busy = false;

function showLoadingOutput() {
  $("#output-card").classList.remove("hidden");
  $("#output-duration").textContent = "Synthesizing…";
  $("#output-body").innerHTML = `
    <div class="loading-row">
      <div class="spinner"></div>
      <span>Generating speech…</span>
    </div>`;
}

function showAudioOutput(gen: Generation) {
  $("#output-card").classList.remove("hidden");
  $("#output-duration").textContent = `${gen.duration_s}s`;

  const audioSrc = gen.audio_b64
    ? `data:audio/wav;base64,${gen.audio_b64}`
    : `/api/generations/${gen.id}/audio`;

  $("#output-body").innerHTML = `
    <div class="audio-row">
      <audio class="audio-player" controls autoplay src="${audioSrc}"></audio>
      <a class="btn-download" href="${audioSrc}" download="spark_tts_${gen.id}.wav">
        Download WAV
      </a>
    </div>`;
}

function hideOutput() {
  $("#output-card").classList.add("hidden");
  $("#output-duration").textContent = "";
  $("#output-body").innerHTML = "";
}

function renderHistory(list: Generation[]) {
  const section = $("#history-section");
  const container = $("#history-list");
  if (!list.length) {
    section.classList.add("hidden");
    container.innerHTML = "";
    return;
  }
  section.classList.remove("hidden");
  container.innerHTML = list
    .map(
      (g) => `
      <div class="history-item ${g.id === activeId ? "active" : ""}" data-id="${g.id}">
        <div class="history-main">
          <div class="history-text">${escapeHtml(g.text)}</div>
          <div class="history-meta">${g.duration_s}s · ${timeAgo(g.created_at)}</div>
        </div>
        <button class="history-del" data-del="${g.id}" title="Delete" aria-label="Delete">×</button>
      </div>`,
    )
    .join("");
}

async function refreshHistory() {
  try {
    renderHistory(await api.generations(10));
  } catch {
    $("#history-section").classList.add("hidden");
  }
}

async function openHistoryItem(id: number) {
  activeId = id;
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
  btn.querySelector("span")!.textContent = "Generating…";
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
    toast(`Could not generate speech: ${(e as Error).message}`);
  } finally {
    busy = false;
    btn.disabled = false;
    btn.querySelector("span")!.textContent = "Generate Speech";
  }
}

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
    return refreshHistory();
  }
  const item = target.closest<HTMLElement>(".history-item");
  if (item) openHistoryItem(Number(item.dataset.id));
});

refreshHistory();

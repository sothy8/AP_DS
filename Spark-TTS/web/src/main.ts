import "./style.css";
import { api, type ConversationSummary, type Message } from "./api";

// ---------- small helpers ----------
const $ = <T extends HTMLElement>(sel: string) => document.querySelector(sel) as T;

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!,
  );
}

function timeAgo(iso: string): string {
  const secs = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (secs < 60) return "just now";
  if (secs < 3600) return `${Math.floor(secs / 60)} min ago`;
  if (secs < 86400) return `${Math.floor(secs / 3600)} h ago`;
  return new Date(iso).toLocaleDateString();
}

function clock(iso: string): string {
  return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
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
let currentId: number | null = null;
let busy = false;

const SUGGESTIONS = [
  "សួស្តី! ថ្ងៃនេះអាកាសធាតុល្អណាស់។",
  "ខ្ញុំស្រឡាញ់ភាសាខ្មែរ។",
  "Hello, welcome to Khmer Spark-TTS.",
];

// ---------- chat rendering ----------
function renderEmpty() {
  $("#messages").innerHTML = `
    <div class="empty">
      <div class="empty-mark">S</div>
      <h2>Khmer Spark-TTS (0.5B)</h2>
      <p>Enter Khmer or English text below to synthesize speech with Spark-TTS and BiCodec.</p>
      <div class="chips">
        ${SUGGESTIONS.map((s) => `<button class="chip" data-prompt="${escapeHtml(s)}">${escapeHtml(s)}</button>`).join("")}
      </div>
    </div>`;
}

function messageHtml(m: Message): string {
  const isUser = m.role === "user";
  const meta = isUser
    ? clock(m.created_at)
    : `${clock(m.created_at)} · ${m.duration_s ?? "?"} s · ${m.latency_ms ?? "?"} ms · temp ${m.temperature ?? "?"}`;
  const audioSrc = m.audio_b64
    ? `data:audio/wav;base64,${m.audio_b64}`
    : !isUser && m.id
      ? `/api/messages/${m.id}/audio`
      : null;
  const audioBlock = audioSrc
    ? `<div class="audio-wrap">
         <audio class="audio-player" controls src="${audioSrc}"></audio>
         <a class="audio-dl" href="${audioSrc}" download="tts_${m.id || "output"}.wav">Download WAV</a>
       </div>`
    : "";
  return `
    <div class="msg ${isUser ? "msg-user" : "msg-bot"}">
      <div class="avatar">${isUser ? "You" : "TTS"}</div>
      <div class="bubble">
        <pre>${escapeHtml(m.content)}</pre>
        ${audioBlock}
        <div class="meta">${meta}</div>
      </div>
    </div>`;
}

function renderMessages(messages: Message[]) {
  if (!messages.length) return renderEmpty();
  const box = $("#messages");
  box.innerHTML = messages.map(messageHtml).join("");
  box.scrollTop = box.scrollHeight;
}

function appendTyping() {
  const box = $("#messages");
  box.querySelector(".empty")?.remove();
  box.insertAdjacentHTML(
    "beforeend",
    `<div class="msg msg-bot" id="typing"><div class="avatar">AI</div>
     <div class="bubble"><div class="dots"><span></span><span></span><span></span></div></div></div>`,
  );
  box.scrollTop = box.scrollHeight;
}

// ---------- sidebar ----------
function renderConversations(list: ConversationSummary[]) {
  const nav = $("#conv-list");
  if (!list.length) {
    nav.innerHTML = `<div class="conv-empty">No conversations yet</div>`;
    return;
  }
  nav.innerHTML = list
    .map(
      (c) => `
      <div class="conv ${c.id === currentId ? "active" : ""}" data-id="${c.id}">
        <div class="conv-title">${escapeHtml(c.title)}</div>
        <div class="conv-meta">${c.messages} messages · ${timeAgo(c.updated_at)}</div>
        <button class="conv-del" data-del="${c.id}" title="Delete">×</button>
      </div>`,
    )
    .join("");
}

async function refreshConversations() {
  try {
    renderConversations(await api.conversations());
  } catch {
    $("#conv-list").innerHTML = `<div class="conv-empty">API not reachable</div>`;
  }
}

async function openConversation(id: number) {
  currentId = id;
  showView("chat");
  try {
    const conv = await api.conversation(id);
    renderMessages(conv.messages);
  } catch (e) {
    toast(String((e as Error).message));
  }
  refreshConversations();
}

// ---------- sending ----------
async function send(prompt: string) {
  if (!prompt.trim() || busy) return;
  busy = true;
  $<HTMLButtonElement>("#send").disabled = true;
  const box = $("#messages");
  box.querySelector(".empty")?.remove();
  box.insertAdjacentHTML(
    "beforeend",
    messageHtml({ id: 0, role: "user", content: prompt, temperature: null, max_new_tokens: null,
      latency_ms: null, created_at: new Date().toISOString() }),
  );
  appendTyping();
  $<HTMLTextAreaElement>("#prompt").value = "";
  try {
    const res = await api.chat({
      prompt,
      conversation_id: currentId,
      temperature: Number($<HTMLInputElement>("#temperature").value),
      max_new_tokens: Number($<HTMLSelectElement>("#length").value),
    });
    currentId = res.conversation_id;
    history.replaceState(null, "", `#c/${currentId}`);
    $("#typing")?.remove();
    box.insertAdjacentHTML("beforeend", messageHtml(res.assistant));
    box.scrollTop = box.scrollHeight;
    refreshConversations();
  } catch (e) {
    $("#typing")?.remove();
    toast(`Generation failed: ${(e as Error).message}`);
  } finally {
    busy = false;
    $<HTMLButtonElement>("#send").disabled = false;
    checkHealth();
  }
}

// ---------- logs & dataset ----------
async function loadLogs() {
  try {
    const [stats, logs] = await Promise.all([api.stats(), api.logs()]);
    $("#stats").innerHTML = [
      ["Conversations", stats.conversations],
      ["Messages", stats.messages],
      ["API requests", stats.requests],
      ["Avg model time", `${stats.avg_model_ms} ms`],
    ]
      .map(([k, v]) => `<div class="stat"><div class="stat-k">${k}</div><div class="stat-v">${v}</div></div>`)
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
        .join("") || `<tr><td colspan="6" class="muted center">No requests logged yet</td></tr>`;
  } catch (e) {
    toast(`Could not load logs: ${(e as Error).message}`);
  }
}

async function loadDataset() {
  try {
    const rows = await api.dataset();
    $("#dataset-table tbody").innerHTML =
      rows
        .map(
          (r, i) => `<tr>
          <td class="mono">${i + 1}</td>
          <td class="mono">#${r.conversation_id}</td>
          <td><pre class="cell">${escapeHtml(r.prompt)}</pre></td>
          <td><pre class="cell">${escapeHtml(r.response)}</pre></td>
          <td class="mono">${r.temperature ?? ""}</td>
          <td class="mono">${r.latency_ms ?? ""} ms</td>
        </tr>`,
        )
        .join("") || `<tr><td colspan="6" class="muted center">No conversations yet. Generate some text first.</td></tr>`;
  } catch (e) {
    toast(`Could not load dataset: ${(e as Error).message}`);
  }
}

// ---------- views & health ----------
function showView(name: string) {
  if (name !== "chat") history.replaceState(null, "", `#${name}`);
  else history.replaceState(null, "", currentId ? `#c/${currentId}` : "#");
  document.querySelectorAll<HTMLElement>(".tab").forEach((t) =>
    t.classList.toggle("active", t.dataset.view === name),
  );
  document.querySelectorAll<HTMLElement>(".view").forEach((v) =>
    v.classList.toggle("active", v.id === `view-${name}`),
  );
  if (name === "logs") loadLogs();
  if (name === "dataset") loadDataset();
}

async function checkHealth() {
  let health = { api: "down", database: "down", model: "down" };
  try {
    health = await api.health();
  } catch {
    /* API itself is down */
  }
  document.querySelectorAll<HTMLElement>(".pill").forEach((p) => {
    const ok = health[p.dataset.service as keyof typeof health] === "ok";
    p.classList.toggle("ok", ok);
    p.classList.toggle("down", !ok);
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
        <dt>Layers · heads</dt><dd>${m.n_layer} · ${m.n_head}</dd>
        <dt>Sample rate</dt><dd>${m.sample_rate ?? 16000} Hz</dd>
        <dt>Device</dt><dd>${escapeHtml(m.device ?? "cpu")}</dd>
      </dl>`;
  } catch {
    $("#model-card").innerHTML = `<div class="side-label">Model</div><div class="model-name muted">Model service offline</div>`;
  }
}

// ---------- wiring ----------
$("#composer").addEventListener("submit", (e) => {
  e.preventDefault();
  send($<HTMLTextAreaElement>("#prompt").value);
});
$("#prompt").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) send($<HTMLTextAreaElement>("#prompt").value);
});
$("#temperature").addEventListener("input", (e) => {
  $("#temp-value").textContent = (e.target as HTMLInputElement).value;
});
$("#new-chat").addEventListener("click", () => {
  currentId = null;
  showView("chat");
  renderEmpty();
  refreshConversations();
  $<HTMLTextAreaElement>("#prompt").focus();
});
$("#messages").addEventListener("click", (e) => {
  const chip = (e.target as HTMLElement).closest<HTMLElement>(".chip");
  if (chip) send(chip.dataset.prompt!);
});
$("#conv-list").addEventListener("click", async (e) => {
  const target = e.target as HTMLElement;
  const del = target.closest<HTMLElement>("[data-del]");
  if (del) {
    const id = Number(del.dataset.del);
    await api.deleteConversation(id);
    if (id === currentId) {
      currentId = null;
      renderEmpty();
    }
    toast("Conversation deleted", "ok");
    return refreshConversations();
  }
  const conv = target.closest<HTMLElement>(".conv");
  if (conv) openConversation(Number(conv.dataset.id));
});
document.querySelectorAll<HTMLElement>(".tab").forEach((t) =>
  t.addEventListener("click", () => showView(t.dataset.view!)),
);
$("#refresh-logs").addEventListener("click", loadLogs);

// Open the view named in the URL: #logs, #dataset or #c/<conversation id>
function routeFromHash() {
  const hash = location.hash.slice(1);
  const convMatch = hash.match(/^c\/(\d+)$/);
  if (convMatch) return openConversation(Number(convMatch[1]));
  currentId = null;
  renderEmpty();
  refreshConversations();
  showView(hash === "logs" || hash === "dataset" ? hash : "chat");
}
window.addEventListener("hashchange", routeFromHash);
routeFromHash();
checkHealth();
loadModelInfo();
setInterval(checkHealth, 10000);

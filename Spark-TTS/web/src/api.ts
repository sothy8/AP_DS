// Typed client for the API service. Every call goes to /api/...
// In development Vite forwards it, in Docker nginx forwards it.

export interface Message {
  id: number;
  role: "user" | "assistant";
  content: string;
  audio_b64?: string | null;
  sample_rate?: number | null;
  duration_s?: number | null;
  temperature: number | null;
  max_new_tokens: number | null;
  latency_ms: number | null;
  created_at: string;
}

export interface ConversationSummary {
  id: number;
  title: string;
  messages: number;
  updated_at: string;
}

export interface Conversation {
  id: number;
  title: string;
  messages: Message[];
}

export interface ChatResponse {
  conversation_id: number;
  title: string;
  user: Message;
  assistant: Message;
}

export interface RequestLog {
  id: number;
  method: string;
  path: string;
  status_code: number;
  latency_ms: number;
  client_ip: string | null;
  detail: string | null;
  created_at: string;
}

export interface Stats {
  conversations: number;
  messages: number;
  requests: number;
  avg_model_ms: number;
}

export interface Health {
  api: string;
  database: string;
  model: string;
}

export interface ModelInfo {
  model: string;
  parameters: number;
  vocab_size: number;
  n_layer: number;
  n_head: number;
  n_embd: number;
  block_size: number;
  sample_rate?: number;
  device?: string;
}

export interface DatasetRow {
  conversation_id: number;
  prompt: string;
  response: string;
  duration_s?: number | null;
  sample_rate?: number | null;
  temperature: number | null;
  latency_ms: number | null;
  created_at: string;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    ...init,
  });
  if (!res.ok) {
    let detail = `${res.status} ${res.statusText}`;
    try {
      const body = await res.json();
      if (body.detail) detail = String(body.detail);
    } catch {
      /* not JSON */
    }
    throw new Error(detail);
  }
  return res.json() as Promise<T>;
}

export const api = {
  health: () => request<Health>("/api/health"),
  model: () => request<ModelInfo>("/api/model"),
  stats: () => request<Stats>("/api/stats"),
  logs: (limit = 100) => request<RequestLog[]>(`/api/logs?limit=${limit}`),
  conversations: () => request<ConversationSummary[]>("/api/conversations"),
  conversation: (id: number) => request<Conversation>(`/api/conversations/${id}`),
  deleteConversation: (id: number) =>
    request<{ deleted: number }>(`/api/conversations/${id}`, { method: "DELETE" }),
  chat: (body: {
    prompt: string;
    conversation_id: number | null;
    temperature: number;
    max_new_tokens: number;
  }) => request<ChatResponse>("/api/chat", { method: "POST", body: JSON.stringify(body) }),
  dataset: async (): Promise<DatasetRow[]> => {
    const res = await fetch("/api/dataset/export?format=jsonl");
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
    const text = await res.text();
    return text
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as DatasetRow);
  },
};

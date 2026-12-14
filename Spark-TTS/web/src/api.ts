// Typed client for the Spark-TTS API service. Every call goes to /api/...

export interface Generation {
  id: number;
  text: string;
  audio_b64?: string;
  sample_rate: number;
  duration_s: number;
  temperature: number;
  max_new_tokens: number;
  latency_ms: number;
  created_at: string;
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
  generations: number;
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
  generations: (limit = 50) => request<Generation[]>(`/api/generations?limit=${limit}`),
  generation: (id: number) => request<Generation>(`/api/generations/${id}`),
  deleteGeneration: (id: number) =>
    request<{ deleted: number }>(`/api/generations/${id}`, { method: "DELETE" }),
  synthesize: (body: {
    text: string;
    temperature: number;
    max_new_tokens: number;
  }) => request<Generation>("/api/synthesize", { method: "POST", body: JSON.stringify(body) }),
};

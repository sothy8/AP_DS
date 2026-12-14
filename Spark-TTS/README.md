# Khmer Spark-TTS (0.5B) · MLOps Architecture

A complete Text-to-Speech (TTS) system built on the 4-service architecture:

```
Browser ──> web (TypeScript, nginx :8080) ──/api/*──> api (FastAPI :8000) ──/generate──> model (Spark-TTS PyTorch :8001)
                                                            │
                                                            └──> db (PostgreSQL 16 :5432): conversations, messages (with WAV audio), request_logs
```

- **model/**: Spark-TTS 0.5B (`inference.py`, `server.py`, `Dockerfile`). Loads fine-tuned weights from `MODEL_CHECKPOINT` if present, or falls back to `unsloth/Spark-TTS-0.5B` (`LLM` + `BiCodec`). Served over HTTP on port `8001`.
- **api/**: FastAPI (`app/main.py`, `app/db.py`, `Dockerfile`). Calls `model/generate`, stores prompts, generated WAV audio, metadata, and request logs in PostgreSQL, and serves `/api/messages/{id}/audio` and `/api/dataset/export`. Port `8000`.
- **web/**: TypeScript + Vite + nginx (`index.html`, `src/main.ts`, `src/api.ts`). Synthesis UI with inline WAV playback/download, session history, request logs, and dataset export. Port `8080`.
- **db**: PostgreSQL 16 (`tts` database).

## Quick start with Docker

```bash
cp .env.example .env              # already created; edit POSTGRES_PASSWORD if needed
docker compose up -d --build
docker compose ps                 # wait until db, model, api, web are healthy
```

Open http://localhost:8080

> **Note:** On first startup, the `model` service downloads `unsloth/Spark-TTS-0.5B` into the `spark_weights` volume if `outputs/khmer_sparktts/checkpoint-600` does not contain `model.safetensors` / `pytorch_model.bin`.

## API endpoints

| Method | Path | What it does |
|---|---|---|
| GET | `/api/health` | Status of `api`, `database`, and `model` |
| GET | `/api/model` | Model parameters, sample rate, device, and source |
| POST | `/api/chat` | `{"prompt": "...", "conversation_id": null, "max_new_tokens": 1024, "temperature": 0.8}` |
| GET | `/api/messages/{id}/audio` | Stream/download generated WAV audio for a message |
| GET | `/api/conversations` | List synthesis sessions |
| GET | `/api/conversations/{id}` | One session with its prompts and audio |
| DELETE | `/api/conversations/{id}` | Delete a session |
| GET | `/api/logs?limit=50` | Latest request logs |
| GET | `/api/stats` | Counts and average synthesis time |
| GET | `/api/dataset/export?format=jsonl` | Export prompt/synthesis dataset (`jsonl` or `csv`) |

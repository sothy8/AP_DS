"""API service: the middle layer between the web page, the TTS model, and the database.

Run:  uvicorn app.main:app --host 0.0.0.0 --port 8000
Docs: http://localhost:8000/docs
"""

import base64
import csv
import io
import json
import logging
import os
import time
from contextlib import asynccontextmanager

import httpx
from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response
from pydantic import BaseModel, Field
from sqlalchemy import func, select, text

from .db import Base, Conversation, Message, RequestLog, SessionLocal, engine, now

MODEL_URL = os.environ.get("MODEL_URL", "http://localhost:8001")
CORS_ORIGINS = os.environ.get("CORS_ORIGINS", "http://localhost:5173").split(",")

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("api")


@asynccontextmanager
async def lifespan(app: FastAPI):
    # The database may still be starting: try for up to 30 seconds.
    for attempt in range(1, 31):
        try:
            with engine.connect() as conn:
                conn.execute(text("SELECT 1"))
            break
        except Exception as exc:  # noqa: BLE001
            log.warning("Database not ready (attempt %s/30): %s", attempt, exc.__class__.__name__)
            time.sleep(1)
    Base.metadata.create_all(engine)  # create tables if they do not exist yet
    log.info("Connected to database, tables ready. Model service: %s", MODEL_URL)
    yield


app = FastAPI(title="Khmer Spark-TTS API", lifespan=lifespan)
app.add_middleware(
    CORSMiddleware, allow_origins=CORS_ORIGINS, allow_methods=["*"], allow_headers=["*"]
)


# ---------- Request log: save every API call to the database ----------
@app.middleware("http")
async def save_request_log(request: Request, call_next):
    start = time.perf_counter()
    response = await call_next(request)
    latency = (time.perf_counter() - start) * 1000
    path = request.url.path
    if path.startswith("/api/") and path != "/api/health":  # skip healthcheck noise
        try:
            with SessionLocal() as db:
                db.add(
                    RequestLog(
                        method=request.method,
                        path=path,
                        status_code=response.status_code,
                        latency_ms=round(latency, 1),
                        client_ip=request.client.host if request.client else None,
                        detail=getattr(request.state, "log_detail", None),
                    )
                )
                db.commit()
        except Exception as exc:  # noqa: BLE001
            log.error("Could not save request log: %s", exc)
    return response


# ---------- Schemas ----------
class ChatRequest(BaseModel):
    prompt: str = Field(..., min_length=1, max_length=2000)
    conversation_id: int | None = None
    max_new_tokens: int = Field(1024, ge=64, le=4096)
    temperature: float = Field(0.8, gt=0, le=2.0)


def message_dict(m: Message):
    return {
        "id": m.id,
        "role": m.role,
        "content": m.content,
        "audio_b64": m.audio_b64,
        "sample_rate": m.sample_rate,
        "duration_s": m.duration_s,
        "temperature": m.temperature,
        "max_new_tokens": m.max_new_tokens,
        "latency_ms": m.latency_ms,
        "created_at": m.created_at.isoformat(),
    }


# ---------- Endpoints ----------
@app.get("/api/health")
def health():
    status = {"api": "ok", "database": "down", "model": "down"}
    try:
        with engine.connect() as conn:
            conn.execute(text("SELECT 1"))
        status["database"] = "ok"
    except Exception:  # noqa: BLE001
        pass
    try:
        resp = httpx.get(f"{MODEL_URL}/health", timeout=2)
        if resp.status_code == 200:
            data = resp.json()
            status["model"] = "ok" if data.get("model_loaded", True) else "loading"
    except httpx.HTTPError:
        pass
    return status


@app.get("/api/model")
def model_info():
    try:
        r = httpx.get(f"{MODEL_URL}/info", timeout=5)
        r.raise_for_status()
        return r.json()
    except httpx.HTTPError as exc:
        raise HTTPException(502, f"Model service unreachable at {MODEL_URL}") from exc


@app.post("/api/chat")
def chat(req: ChatRequest, request: Request):
    with SessionLocal() as db:
        if req.conversation_id:
            conv = db.get(Conversation, req.conversation_id)
            if conv is None:
                raise HTTPException(404, "Conversation not found")
        else:
            conv = Conversation(title=req.prompt.strip().splitlines()[0][:60])
            db.add(conv)
            db.flush()

        user_msg = Message(conversation_id=conv.id, role="user", content=req.prompt)
        db.add(user_msg)

        try:
            r = httpx.post(
                f"{MODEL_URL}/generate",
                timeout=180,
                json={
                    "prompt": req.prompt,
                    "max_new_tokens": req.max_new_tokens,
                    "temperature": req.temperature,
                },
            )
            r.raise_for_status()
            result = r.json()
        except httpx.HTTPError as exc:
            request.state.log_detail = f"model error: {exc.__class__.__name__}"
            db.rollback()
            raise HTTPException(502, f"Model service error at {MODEL_URL}: {exc}") from exc

        bot_msg = Message(
            conversation_id=conv.id,
            role="assistant",
            content=result.get("completion", "Generated speech"),
            audio_b64=result.get("audio_b64"),
            sample_rate=result.get("sample_rate"),
            duration_s=result.get("duration_s"),
            temperature=req.temperature,
            max_new_tokens=req.max_new_tokens,
            latency_ms=result.get("latency_ms"),
        )
        db.add(bot_msg)
        conv.updated_at = now()
        db.commit()
        request.state.log_detail = (
            f"conversation={conv.id} duration={result.get('duration_s')}s "
            f"model_ms={result.get('latency_ms')}"
        )
        return {
            "conversation_id": conv.id,
            "title": conv.title,
            "user": message_dict(user_msg),
            "assistant": message_dict(bot_msg),
        }


@app.get("/api/messages/{msg_id}/audio")
def get_message_audio(msg_id: int):
    """Download or stream the WAV audio for a generated message."""
    with SessionLocal() as db:
        msg = db.get(Message, msg_id)
        if msg is None or not msg.audio_b64:
            raise HTTPException(404, "Audio not found")
        wav_bytes = base64.b64decode(msg.audio_b64)
        return Response(
            content=wav_bytes,
            media_type="audio/wav",
            headers={"Content-Disposition": f'inline; filename="tts_{msg_id}.wav"'},
        )


@app.get("/api/conversations")
def list_conversations():
    with SessionLocal() as db:
        rows = db.execute(
            select(Conversation, func.count(Message.id))
            .outerjoin(Message)
            .group_by(Conversation.id)
            .order_by(Conversation.updated_at.desc())
        ).all()
        return [
            {
                "id": c.id,
                "title": c.title,
                "messages": n,
                "updated_at": c.updated_at.isoformat(),
            }
            for c, n in rows
        ]


@app.get("/api/conversations/{conv_id}")
def get_conversation(conv_id: int):
    with SessionLocal() as db:
        conv = db.get(Conversation, conv_id)
        if conv is None:
            raise HTTPException(404, "Conversation not found")
        return {
            "id": conv.id,
            "title": conv.title,
            "messages": [message_dict(m) for m in conv.messages],
        }


@app.delete("/api/conversations/{conv_id}")
def delete_conversation(conv_id: int):
    with SessionLocal() as db:
        conv = db.get(Conversation, conv_id)
        if conv is None:
            raise HTTPException(404, "Conversation not found")
        db.delete(conv)
        db.commit()
        return {"deleted": conv_id}


@app.get("/api/logs")
def list_logs(limit: int = 50):
    with SessionLocal() as db:
        logs = db.scalars(
            select(RequestLog).order_by(RequestLog.id.desc()).limit(min(limit, 500))
        )
        return [
            {
                "id": l.id,
                "method": l.method,
                "path": l.path,
                "status_code": l.status_code,
                "latency_ms": l.latency_ms,
                "client_ip": l.client_ip,
                "detail": l.detail,
                "created_at": l.created_at.isoformat(),
            }
            for l in logs
        ]


@app.get("/api/stats")
def stats():
    with SessionLocal() as db:
        avg = db.scalar(
            select(func.avg(Message.latency_ms)).where(Message.role == "assistant")
        )
        return {
            "conversations": db.scalar(select(func.count(Conversation.id))),
            "messages": db.scalar(select(func.count(Message.id))),
            "requests": db.scalar(select(func.count(RequestLog.id))),
            "avg_model_ms": round(avg or 0, 1),
        }


@app.get("/api/dataset/export")
def export_dataset(format: str = "jsonl"):
    """Export every TTS prompt/synthesis pair as a dataset file."""
    with SessionLocal() as db:
        rows = []
        for conv in db.scalars(select(Conversation).order_by(Conversation.id)):
            msgs = conv.messages
            for prev, cur in zip(msgs, msgs[1:]):
                if prev.role == "user" and cur.role == "assistant":
                    rows.append(
                        {
                            "conversation_id": conv.id,
                            "prompt": prev.content,
                            "response": cur.content,
                            "duration_s": cur.duration_s,
                            "sample_rate": cur.sample_rate,
                            "temperature": cur.temperature,
                            "latency_ms": cur.latency_ms,
                            "created_at": cur.created_at.isoformat(),
                        }
                    )
    if format == "csv":
        buf = io.StringIO()
        writer = csv.DictWriter(
            buf, fieldnames=list(rows[0].keys()) if rows else ["prompt"]
        )
        writer.writeheader()
        writer.writerows(rows)
        body, media, ext = buf.getvalue(), "text/csv", "csv"
    else:
        body = "\n".join(json.dumps(r, ensure_ascii=False) for r in rows)
        media, ext = "application/x-ndjson", "jsonl"
    return Response(
        body,
        media_type=media,
        headers={"Content-Disposition": f'attachment; filename="tts_dataset.{ext}"'},
    )

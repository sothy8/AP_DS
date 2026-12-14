"""API service: the middle layer between the web page, the TTS model, and PostgreSQL.

Run:  uvicorn app.main:app --host 0.0.0.0 --port 8000
Docs: http://localhost:8000/docs
"""

import base64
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

from .db import Base, Generation, RequestLog, SessionLocal, engine

MODEL_URL = os.environ.get("MODEL_URL", "http://localhost:8001")
MODEL_TIMEOUT = float(os.environ.get("MODEL_TIMEOUT", "300"))
CORS_ORIGINS = os.environ.get("CORS_ORIGINS", "http://localhost:5173").split(",")

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("api")


@asynccontextmanager
async def lifespan(app: FastAPI):
    for attempt in range(1, 31):
        try:
            with engine.connect() as conn:
                conn.execute(text("SELECT 1"))
            break
        except Exception as exc:  # noqa: BLE001
            log.warning("Database not ready (attempt %s/30): %s", attempt, exc.__class__.__name__)
            time.sleep(1)
    Base.metadata.create_all(engine)
    log.info("Connected to database, tables ready. Model service: %s", MODEL_URL)
    yield


app = FastAPI(title="Khmer Spark-TTS API", lifespan=lifespan)
app.add_middleware(
    CORSMiddleware, allow_origins=CORS_ORIGINS, allow_methods=["*"], allow_headers=["*"]
)


@app.middleware("http")
async def save_request_log(request: Request, call_next):
    start = time.perf_counter()
    response = await call_next(request)
    latency = (time.perf_counter() - start) * 1000
    path = request.url.path
    if path.startswith("/api/") and path != "/api/health":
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


class SynthesizeRequest(BaseModel):
    text: str = Field(..., min_length=1, max_length=2000)
    max_new_tokens: int = Field(1024, ge=64, le=4096)
    temperature: float = Field(0.8, gt=0, le=2.0)


def generation_dict(g: Generation, include_audio: bool = True) -> dict:
    data = {
        "id": g.id,
        "text": g.text,
        "sample_rate": g.sample_rate,
        "duration_s": g.duration_s,
        "temperature": g.temperature,
        "max_new_tokens": g.max_new_tokens,
        "latency_ms": g.latency_ms,
        "created_at": g.created_at.isoformat(),
    }
    if include_audio:
        data["audio_b64"] = g.audio_b64
    return data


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
        resp = httpx.get(f"{MODEL_URL}/health", timeout=5)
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


@app.post("/api/synthesize")
def synthesize(req: SynthesizeRequest, request: Request):
    try:
        r = httpx.post(
            f"{MODEL_URL}/generate",
            timeout=MODEL_TIMEOUT,
            json={
                "prompt": req.text,
                "max_new_tokens": req.max_new_tokens,
                "temperature": req.temperature,
            },
        )
        r.raise_for_status()
        result = r.json()
    except httpx.HTTPError as exc:
        request.state.log_detail = f"model error: {exc.__class__.__name__}"
        raise HTTPException(502, f"Model service error at {MODEL_URL}: {exc}") from exc

    with SessionLocal() as db:
        gen = Generation(
            text=req.text,
            audio_b64=result["audio_b64"],
            sample_rate=result["sample_rate"],
            duration_s=result["duration_s"],
            temperature=req.temperature,
            max_new_tokens=req.max_new_tokens,
            latency_ms=result["latency_ms"],
        )
        db.add(gen)
        db.commit()
        db.refresh(gen)
        request.state.log_detail = (
            f"generation={gen.id} duration={gen.duration_s}s model_ms={gen.latency_ms}"
        )
        return generation_dict(gen, include_audio=True)


@app.get("/api/generations")
def list_generations(limit: int = 50):
    with SessionLocal() as db:
        rows = db.scalars(
            select(Generation).order_by(Generation.id.desc()).limit(min(limit, 200))
        )
        return [generation_dict(g, include_audio=False) for g in rows]


@app.get("/api/generations/{gen_id}")
def get_generation(gen_id: int):
    with SessionLocal() as db:
        gen = db.get(Generation, gen_id)
        if gen is None:
            raise HTTPException(404, "Generation not found")
        return generation_dict(gen, include_audio=True)


@app.get("/api/generations/{gen_id}/audio")
def get_generation_audio(gen_id: int):
    with SessionLocal() as db:
        gen = db.get(Generation, gen_id)
        if gen is None:
            raise HTTPException(404, "Audio not found")
        wav_bytes = base64.b64decode(gen.audio_b64)
        return Response(
            content=wav_bytes,
            media_type="audio/wav",
            headers={"Content-Disposition": f'inline; filename="spark_tts_{gen_id}.wav"'},
        )


@app.delete("/api/generations/{gen_id}")
def delete_generation(gen_id: int):
    with SessionLocal() as db:
        gen = db.get(Generation, gen_id)
        if gen is None:
            raise HTTPException(404, "Generation not found")
        db.delete(gen)
        db.commit()
        return {"deleted": gen_id}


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
        avg = db.scalar(select(func.avg(Generation.latency_ms)))
        return {
            "generations": db.scalar(select(func.count(Generation.id))),
            "requests": db.scalar(select(func.count(RequestLog.id))),
            "avg_model_ms": round(avg or 0, 1),
        }

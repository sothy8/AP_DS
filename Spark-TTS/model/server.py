"""Model service: exposes Spark-TTS (0.5B) over HTTP on port 8001."""

import base64
import logging
import threading
from contextlib import asynccontextmanager

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field

from inference import generate_speech, get_load_error, get_model_info, is_loaded, load_model

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("model.server")


def _background_load():
    try:
        load_model()
    except Exception as exc:  # noqa: BLE001
        log.error("Background model load failed (will retry on request): %s", exc)


@asynccontextmanager
async def lifespan(app: FastAPI):
    threading.Thread(target=_background_load, daemon=True).start()
    yield


app = FastAPI(title="Spark-TTS Model Service", lifespan=lifespan)


class GenerateRequest(BaseModel):
    prompt: str = Field(..., min_length=1, max_length=2000)
    max_new_tokens: int = Field(1024, ge=64, le=4096)
    temperature: float = Field(0.8, gt=0, le=2.0)
    top_k: int = Field(50, ge=1, le=200)
    top_p: float = Field(1.0, gt=0, le=1.0)


@app.get("/health")
def health():
    if is_loaded():
        return {"status": "ok", "model_loaded": True}
    return {"status": "loading", "model_loaded": False, "error": get_load_error()}


@app.get("/info")
def info():
    try:
        return get_model_info()
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(503, f"Model not ready: {exc}") from exc


@app.post("/generate")
def generate(req: GenerateRequest):
    try:
        wav_bytes, sample_rate, duration_s, latency_ms = generate_speech(
            text=req.prompt,
            temperature=req.temperature,
            top_k=req.top_k,
            top_p=req.top_p,
            max_new_audio_tokens=req.max_new_tokens,
        )
    except Exception as exc:  # noqa: BLE001
        log.exception("Generation failed")
        raise HTTPException(500, f"TTS generation failed: {exc}") from exc

    return {
        "audio_b64": base64.b64encode(wav_bytes).decode("ascii"),
        "sample_rate": sample_rate,
        "duration_s": duration_s,
        "latency_ms": latency_ms,
        "completion": f"Generated {duration_s:.2f}s audio ({sample_rate} Hz)",
    }

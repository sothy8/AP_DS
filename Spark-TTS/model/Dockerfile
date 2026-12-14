# Spark-TTS (0.5B) model service, CPU only.
# The fine-tuned checkpoint is NOT baked in: docker-compose mounts ./model/outputs read-only.

# ---- Stage 1: fetch the Spark-TTS code and the BiCodec audio decoder ----
FROM python:3.12-slim AS assets
RUN apt-get update && apt-get install -y --no-install-recommends git \
    && rm -rf /var/lib/apt/lists/*
RUN pip install --no-cache-dir huggingface_hub
RUN git clone https://github.com/SparkAudio/Spark-TTS /assets/Spark-TTS \
    && git -C /assets/Spark-TTS checkout --quiet 2f1ea9082400547242641f5271b6f941c9f439d1 \
    && rm -rf /assets/Spark-TTS/.git
# Only BiCodec is needed to turn tokens into audio (~600 MB). wav2vec2 and the base LLM are skipped.
RUN python -c "from huggingface_hub import snapshot_download; \
snapshot_download('unsloth/Spark-TTS-0.5B', local_dir='/assets/Spark-TTS-0.5B', \
allow_patterns=['BiCodec/*', 'config.yaml'])" \
    && rm -rf /assets/Spark-TTS-0.5B/.cache

# ---- Stage 2: runtime ----
FROM python:3.12-slim
WORKDIR /app
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 \
    SPARK_TTS_REPO=/app/Spark-TTS \
    SPARK_BASE_DIR=/app/Spark-TTS-0.5B

# CPU-only PyTorch wheels: much smaller than the default CUDA build.
RUN pip install --no-cache-dir --index-url https://download.pytorch.org/whl/cpu torch torchaudio
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY --from=assets /assets /app
COPY inference.py server.py ./

EXPOSE 8001
# Healthy only once the model is loaded, so the api waits for a usable model.
HEALTHCHECK --interval=10s --timeout=5s --start-period=180s --retries=6 \
  CMD python -c "import json, sys, urllib.request; \
sys.exit(0 if json.load(urllib.request.urlopen('http://localhost:8001/health')).get('model_loaded') else 1)"
CMD ["uvicorn", "server:app", "--host", "0.0.0.0", "--port", "8001"]

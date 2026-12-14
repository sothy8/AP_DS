"""Spark-TTS (0.5B) inference module for CPU, MPS, or CUDA."""

import io
import logging
import os
import re
import sys
import threading
import time
from pathlib import Path

import numpy as np
import soundfile as sf
import torch
from huggingface_hub import snapshot_download
from transformers import AutoModelForCausalLM, AutoTokenizer

log = logging.getLogger("model.inference")

BASE_DIR = Path(__file__).resolve().parent
SPARK_BASE_DIR = Path(os.environ.get("SPARK_BASE_DIR", str(BASE_DIR / "Spark-TTS-0.5B")))
SPARK_TTS_REPO = Path(os.environ.get("SPARK_TTS_REPO", str(BASE_DIR / "Spark-TTS")))
MODEL_CHECKPOINT = os.environ.get(
    "MODEL_CHECKPOINT", str(BASE_DIR / "outputs" / "khmer_sparktts" / "checkpoint-600")
)
# 0 (default) = one thread per available CPU
TORCH_THREADS = int(os.environ.get("TORCH_THREADS", "0")) or (os.cpu_count() or 4)

_model = None
_tokenizer = None
_audio_tokenizer = None
_device: torch.device | None = None
_loaded_source: str = "uninitialized"
_load_error: str | None = None
_load_lock = threading.Lock()
# One generation at a time: parallel requests on CPU only slow each other down.
_generate_lock = threading.Lock()


class _BiCodecDecoder:
    """Decode-only replacement for sparktts BiCodecTokenizer (skips loading wav2vec2)."""

    def __init__(self, model, config):
        self.model = model
        self.config = config

    def detokenize(self, global_tokens: torch.Tensor, semantic_tokens: torch.Tensor) -> np.ndarray:
        wav = self.model.detokenize(semantic_tokens, global_tokens.unsqueeze(1))
        return wav.detach().squeeze().cpu().numpy()


def _pick_device() -> torch.device:
    if torch.cuda.is_available():
        return torch.device("cuda")
    if getattr(torch.backends, "mps", None) and torch.backends.mps.is_available():
        return torch.device("mps")
    return torch.device("cpu")


def _has_model_weights(path: Path) -> bool:
    if not path.is_dir():
        return False
    weight_files = (
        "model.safetensors",
        "pytorch_model.bin",
        "model.safetensors.index.json",
        "pytorch_model.bin.index.json",
    )
    return any((path / name).exists() for name in weight_files)


def _ensure_spark_repo():
    if str(SPARK_TTS_REPO) not in sys.path:
        sys.path.insert(0, str(SPARK_TTS_REPO))


def _ensure_base_weights():
    bicodec_weights = SPARK_BASE_DIR / "BiCodec" / "model.safetensors"
    bicodec_config = SPARK_BASE_DIR / "BiCodec" / "config.yaml"
    llm_weights = SPARK_BASE_DIR / "LLM" / "model.safetensors"
    ckpt_path = Path(MODEL_CHECKPOINT) if MODEL_CHECKPOINT else None
    has_ckpt = bool(ckpt_path and _has_model_weights(ckpt_path))

    if not bicodec_weights.is_file() or not bicodec_config.is_file() or (not has_ckpt and not llm_weights.is_file()):
        log.info("Downloading unsloth/Spark-TTS-0.5B to %s ...", SPARK_BASE_DIR)
        # Only the BiCodec decoder is needed to turn tokens into audio. wav2vec2 (1.2 GB)
        # is only used to encode reference audio, which this service never does.
        allow = ["BiCodec/*", "config.yaml"]
        if not has_ckpt:
            allow.append("LLM/*")
        snapshot_download(
            "unsloth/Spark-TTS-0.5B",
            local_dir=str(SPARK_BASE_DIR),
            allow_patterns=allow,
        )


def load_model():
    """Load the Spark-TTS LLM and BiCodecTokenizer once (thread-safe)."""
    global _model, _tokenizer, _audio_tokenizer, _device, _loaded_source, _load_error

    if _model is not None and _tokenizer is not None and _audio_tokenizer is not None:
        return

    with _load_lock:
        if _model is not None and _tokenizer is not None and _audio_tokenizer is not None:
            return

        try:
            torch.set_num_threads(TORCH_THREADS)
            _device = _pick_device()
            _ensure_spark_repo()
            _ensure_base_weights()

            from sparktts.models.bicodec import BiCodec
            from sparktts.utils.file import load_config

            ckpt_path = Path(MODEL_CHECKPOINT) if MODEL_CHECKPOINT else None
            if ckpt_path and _has_model_weights(ckpt_path):
                llm_path = ckpt_path
                _loaded_source = str(ckpt_path)
            else:
                if ckpt_path and ckpt_path.exists():
                    log.warning(
                        "Checkpoint %s has no model weights (only optimizer/tokenizer); "
                        "falling back to base %s",
                        ckpt_path,
                        SPARK_BASE_DIR / "LLM",
                    )
                llm_path = SPARK_BASE_DIR / "LLM"
                _loaded_source = str(llm_path)

            log.info("Loading tokenizer and LLM from %s on %s ...", llm_path, _device)
            _tokenizer = AutoTokenizer.from_pretrained(str(llm_path))
            _model = AutoModelForCausalLM.from_pretrained(
                str(llm_path),
                torch_dtype=torch.float32,
            ).to(_device)
            _model.eval()

            log.info("Loading BiCodec decoder from %s ...", SPARK_BASE_DIR / "BiCodec")
            _audio_tokenizer = _BiCodecDecoder(
                BiCodec.load_from_checkpoint(str(SPARK_BASE_DIR / "BiCodec")).to(_device).eval(),
                load_config(str(SPARK_BASE_DIR / "config.yaml")),
            )
            _load_error = None
            log.info("Spark-TTS model ready (%s)", _loaded_source)
        except Exception as exc:
            _load_error = f"{exc.__class__.__name__}: {exc}"
            log.exception("Failed to load Spark-TTS model")
            raise


def is_loaded() -> bool:
    return _model is not None and _tokenizer is not None and _audio_tokenizer is not None


def get_load_error() -> str | None:
    return _load_error


def get_model_info() -> dict:
    load_model()
    assert _model is not None and _tokenizer is not None and _audio_tokenizer is not None
    cfg = _model.config
    params = sum(p.numel() for p in _model.parameters())
    sample_rate = int(_audio_tokenizer.config.get("sample_rate", 16000))
    return {
        "model": "Spark-TTS-0.5B",
        "parameters": params,
        "vocab_size": int(getattr(cfg, "vocab_size", len(_tokenizer))),
        "n_layer": int(getattr(cfg, "num_hidden_layers", 24)),
        "n_head": int(getattr(cfg, "num_attention_heads", 14)),
        "n_embd": int(getattr(cfg, "hidden_size", 896)),
        "block_size": int(getattr(cfg, "max_position_embeddings", 32768)),
        "sample_rate": sample_rate,
        "device": str(_device),
        "source": _loaded_source,
    }


def generate_speech(
    text: str,
    temperature: float = 0.8,
    top_k: int = 50,
    top_p: float = 1.0,
    max_new_audio_tokens: int = 2048,
) -> tuple[bytes, int, float, float]:
    """Generate WAV audio bytes from text.

    Returns (wav_bytes, sample_rate, duration_s, latency_ms).
    """
    load_model()
    with _generate_lock:
        return _generate_speech(text, temperature, top_k, top_p, max_new_audio_tokens)


@torch.inference_mode()
def _generate_speech(
    text: str,
    temperature: float,
    top_k: int,
    top_p: float,
    max_new_audio_tokens: int,
) -> tuple[bytes, int, float, float]:
    assert _model is not None and _tokenizer is not None and _audio_tokenizer is not None
    assert _device is not None

    start = time.perf_counter()
    prompt = "".join([
        "<|task_tts|>",
        "<|start_content|>",
        text,
        "<|end_content|>",
        "<|start_global_token|>",
    ])

    model_inputs = _tokenizer([prompt], return_tensors="pt").to(_device)
    # Training samples end with "<|end_semantic_token|><|im_end|>". Stopping at the first of
    # the two avoids running all the way to max_new_tokens when <|im_end|> is not produced.
    stop_ids = [
        _tokenizer.eos_token_id,
        _tokenizer.convert_tokens_to_ids("<|end_semantic_token|>"),
    ]
    max_attempts = 5
    last_global_count = None
    wav_np: np.ndarray | None = None

    for attempt in range(1, max_attempts + 1):
        generated_ids = _model.generate(
            **model_inputs,
            max_new_tokens=max_new_audio_tokens,
            do_sample=True,
            temperature=temperature,
            top_k=top_k,
            top_p=top_p,
            eos_token_id=stop_ids,
            pad_token_id=_tokenizer.pad_token_id,
        )
        trimmed = generated_ids[:, model_inputs.input_ids.shape[1] :]
        elapsed = time.perf_counter() - start
        log.info(
            "Attempt %d: generated %d tokens in %.1fs (%.1f tokens/s)",
            attempt, trimmed.shape[1], elapsed, trimmed.shape[1] / max(elapsed, 1e-6),
        )
        predicts_text = _tokenizer.batch_decode(trimmed, skip_special_tokens=False)[0]

        semantic_matches = re.findall(r"<\|bicodec_semantic_(\d+)\|>", predicts_text)
        if not semantic_matches:
            log.warning("Attempt %d/%d produced no semantic tokens", attempt, max_attempts)
            continue

        pred_semantic_ids = (
            torch.tensor([int(t) for t in semantic_matches], dtype=torch.long).unsqueeze(0)
        )
        global_matches = re.findall(r"<\|bicodec_global_(\d+)\|>", predicts_text)
        if global_matches:
            pred_global_ids = (
                torch.tensor([int(t) for t in global_matches], dtype=torch.long)
                .unsqueeze(0)
                .unsqueeze(0)
            )
        else:
            pred_global_ids = torch.zeros((1, 1, 1), dtype=torch.long)

        try:
            wav_np = _audio_tokenizer.detokenize(
                pred_global_ids.to(_device).squeeze(0),
                pred_semantic_ids.to(_device),
            )
            break
        except RuntimeError as exc:
            if "mat1 and mat2 shapes cannot be multiplied" not in str(exc):
                raise
            last_global_count = pred_global_ids.shape[2]
            log.warning(
                "Attempt %d/%d: %d global tokens did not match speaker projection; retrying",
                attempt,
                max_attempts,
                last_global_count,
            )

    if wav_np is None or wav_np.size == 0:
        raise RuntimeError(
            f"Model failed to produce valid audio tokens in {max_attempts} attempts "
            f"(last global count: {last_global_count})"
        )

    sample_rate = int(_audio_tokenizer.config.get("sample_rate", 16000))
    duration_s = round(float(len(wav_np)) / sample_rate, 2)
    buf = io.BytesIO()
    sf.write(buf, wav_np, sample_rate, format="WAV")
    latency_ms = round((time.perf_counter() - start) * 1000, 1)
    return buf.getvalue(), sample_rate, duration_s, latency_ms

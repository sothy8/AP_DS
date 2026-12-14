"""Small Gradio app for testing the Khmer ASR LoRA adapter.

Run:
    python app.py
Then open http://127.0.0.1:7860 in your browser.
"""

import os

import gradio as gr
import librosa
from peft import PeftModel
from qwen_asr import Qwen3ASRModel

BASE_MODEL = os.environ.get("BASE_MODEL", "seanghay/Qwen3-ASR-0.6B-Khmer")
# Hub repo ID or a local adapter folder path
ADAPTER = os.environ.get("ADAPTER", "vst884/qwen-lora-asr-kh")
SAMPLE_RATE = 16000

print(f"Loading base model: {BASE_MODEL}")
wrapper = Qwen3ASRModel.from_pretrained(BASE_MODEL)
print(f"Loading adapter: {ADAPTER}")
wrapper.model = PeftModel.from_pretrained(wrapper.model, ADAPTER)
wrapper.model.eval()
print("Model ready.")


def transcribe(audio_path):
    if not audio_path:
        return "Please record or upload an audio file."
    samples, sr = librosa.load(audio_path, sr=SAMPLE_RATE, mono=True)
    if samples.size == 0:
        return "The audio file is empty."
    return wrapper.transcribe(audio=(samples, sr))[0].text


with gr.Blocks(title="Khmer ASR") as demo:
    gr.Markdown(
        "# Khmer ASR — Qwen3-ASR-0.6B LoRA\n"
        f"Base model: `{BASE_MODEL}` · Adapter: `{ADAPTER}`"
    )

    with gr.Tab("🎙 Record voice"):
        mic_audio = gr.Audio(
            sources=["microphone"], type="filepath", label="Click to record, click again to stop"
        )
        mic_button = gr.Button("Transcribe recording", variant="primary")
        mic_text = gr.Textbox(label="Transcript", lines=6)
        mic_button.click(transcribe, inputs=mic_audio, outputs=mic_text)

    with gr.Tab("📁 Upload audio file"):
        file_audio = gr.Audio(
            sources=["upload"], type="filepath", label="Upload a file (wav, mp3, flac, ogg, m4a)"
        )
        file_button = gr.Button("Transcribe file", variant="primary")
        file_text = gr.Textbox(label="Transcript", lines=6)
        file_button.click(transcribe, inputs=file_audio, outputs=file_text)

if __name__ == "__main__":
    demo.launch()

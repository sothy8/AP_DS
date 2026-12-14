# Khmer ASR Test App

A small Gradio web app for testing the `vst884/qwen-lora-asr-kh` adapter. It has two tabs:

- **Record voice**: record from your microphone in the browser. The browser asks for microphone permission the first time; click **Allow**.
- **Upload audio file**: upload a wav, mp3, flac, ogg or m4a file. Reading m4a files needs ffmpeg (`brew install ffmpeg` on macOS).

## Setup

```bash
cd test_app
pip install -r requirements.txt
```

The Hub repo is private, so log in first:

```bash
hf auth login
```

## Run

```bash
python app.py
```

Open http://127.0.0.1:7860 in your browser. The first start downloads the base model (over 1 GB).

## Use the local adapter instead of the Hub

This skips the login and the adapter download:

```bash
ADAPTER=../models/qwen-asr-lora-kh/adapter python app.py
```

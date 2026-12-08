# Third-party models and programs

Cadence is MIT-licensed. The models and programs below are not part of the app: each is downloaded
on first use, from its own source, and keeps its own license. Experimental ones are used only when
chosen in Settings, Experimental engines.

## Speech recognition

- **Parakeet TDT 0.6B v3** (default), NVIDIA, [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
  ONNX export by Ilya Stupakov (`istupakov/parakeet-tdt-0.6b-v3-onnx`), run with onnx-asr.
- **Parakeet Ultra** (experimental), by Moondream (`moondream/parakeet-ultra`), a fine-tuned NVIDIA
  Parakeet TDT 0.6B v3, licensed [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
  Attribution: "Parakeet Ultra" by Moondream, https://huggingface.co/moondream/parakeet-ultra,
  CC BY 4.0. Cadence uses the unofficial ONNX conversion `Masterx/parakeet-tdt-0.6b-ultra-onnx`
  (CC BY 4.0) at revision `99b09f030a5a6efeaa13cf2cf54592100ce2c3f1`, unmodified.
- **GigaAM-v3 e2e and GigaAM-v4 e2e** (experimental), Sber (salute-developers/GigaAM), MIT. ONNX
  exports `istupakov/gigaam-v3-onnx` and `istupakov/gigaam-v4-onnx`.
- **Silero VAD** (silence detection), Silero Team, MIT.
- **onnx-asr**, Ilya Stupakov, MIT; **ONNX Runtime**, Microsoft, MIT.

## Speaker detection

- **pyannote speaker-diarization-3.1** (default), pyannote.audio, MIT; gated on Hugging Face (accept
  its conditions and those of `pyannote/segmentation-3.0`).
- **pyannote speaker-diarization-community-1** (experimental), pyannote, CC BY 4.0; gated on Hugging
  Face.
- **Nemotron 3 Diarization** (experimental), NVIDIA, [OpenMDW-1.1](https://openmdw.ai/license/1-1/).
  Run with **NeMo-Speech.cpp** (`nemo-speech`, NVIDIA), release v0.3.1, downloaded from its GitHub
  releases and checked against the published SHA-256; its license is in the release archive.


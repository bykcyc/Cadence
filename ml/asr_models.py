"""Speech models the worker can load (keep in step with src/shared/asr-models.ts). Parakeet v3 is the
default; the others are opt-in candidates for Russian until the evaluation (ml/eval, scripts/eval)
picks a winner. Only end-to-end ("e2e") GigaAM variants: the others write lower case and numbers as
words. Standard library only.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Optional


@dataclass(frozen=True)
class AsrModel:
    id: str
    # Name for onnx_asr.load_model (for a repo snapshot: the model type of its files).
    onnx_name: str
    # Seconds of audio one recognize() call takes well. Longer audio is cut: blindly every
    # `max_single_sec` ("fixed"), or in pauses ("vad", see asr_chunking.py).
    max_single_sec: float
    # Timestamp grid of the model's tokens, seconds (10 ms x subsampling).
    grid: float
    # True when the model cannot take 120 s blind chunks at all: always cut in pauses.
    needs_vad: bool
    # A Hugging Face repo with ONNX files at a pinned revision, downloaded and loaded from a local
    # folder (for models onnx-asr does not know by name).
    repo: Optional[str] = None
    revision: Optional[str] = None
    # Needs the newer onnx-asr from git (the "next" environment).
    next_env: bool = False


MODELS = {
    m.id: m
    for m in [
        AsrModel("parakeet-v3", "nemo-parakeet-tdt-0.6b-v3", 120.0, 0.08, False),
        # GigaAM takes at most about 30 s per call.
        AsrModel("gigaam-v3-e2e", "gigaam-v3-e2e-rnnt", 25.0, 0.04, True),
        # In onnx-asr only after 0.12.0 (PR #158, merged as 685bfb2 on 2026-11-30): testing only.
        AsrModel("gigaam-v4-e2e", "gigaam-v4-e2e-rnnt", 25.0, 0.04, True, next_env=True),
        # Parakeet Ultra (moondream, CC-BY-4.0), unofficial ONNX export with the layout of the v3 one.
        AsrModel(
            "parakeet-ultra",
            "nemo-parakeet-tdt-0.6b-v3",
            120.0,
            0.08,
            False,
            repo="Masterx/parakeet-tdt-0.6b-ultra-onnx",
            revision="99b09f030a5a6efeaa13cf2cf54592100ce2c3f1",
        ),
    ]
}

DEFAULT_MODEL = "parakeet-v3"
QUANTIZATIONS = ("fp32", "int8")


def resolve_model(model_id: Optional[str]) -> AsrModel:
    """The model for an id; the default for an unknown or empty one."""
    return MODELS.get((model_id or "").strip(), MODELS[DEFAULT_MODEL])


def resolve_quantization(quant: Optional[str], gpu: bool) -> Optional[str]:
    """onnx-asr's `quantization` argument: "int8" only on the CPU (on the GPU int8 lost 10-21% of the
    words in a test, see the plan), None (fp32) otherwise."""
    q = (quant or "").strip().lower()
    return "int8" if q == "int8" and not gpu else None


def resolve_chunking(chunking: Optional[str], model: AsrModel) -> str:
    """"vad" or "fixed". A model that cannot take long chunks always uses "vad"."""
    if model.needs_vad:
        return "vad"
    return "vad" if (chunking or "").strip().lower() == "vad" else "fixed"


def snapshot_patterns(quantization: Optional[str]) -> list:
    """Files of a v3-layout ONNX repo needed for one quantization (fp32 weights sit in .onnx.data)."""
    if quantization == "int8":
        return ["encoder-model.int8.onnx", "decoder_joint-model.int8.onnx", "vocab.txt", "config.json"]
    return [
        "encoder-model.onnx",
        "encoder-model.onnx.data",
        "decoder_joint-model.onnx",
        "vocab.txt",
        "config.json",
    ]

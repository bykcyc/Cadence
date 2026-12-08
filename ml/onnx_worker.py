"""Lightweight ONNX ASR worker for Cadence — Parakeet TDT v3 via onnx-asr (no PyTorch/NeMo).

A drop-in alternative to worker.py's /transcribe: same response contract
({text, words:[{start,end,word}], segments:[{start,end,text}]}), but streamed as NDJSON
({"type":"progress","value":0..1} ... {"type":"result","data":{...}}) so Electron can show a real
progress bar. Runs on onnxruntime: CPU by default (installs tiny, no torch), or CUDA when launched
with `--device gpu` — then it wires the nvidia-*-cu12 CUDA/cuDNN wheels for ~7x faster transcription.
Diarization stays in worker.py (pyannote needs torch).

Input audio must be 16 kHz mono WAV (Electron resamples with ffmpeg before calling).
"""
import os
import sys

os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")
os.environ.setdefault("PYTHONIOENCODING", "utf-8")

# Electron picks the device with `--device cpu|gpu`. We detect it here (before importing
# onnxruntime) because the GPU path must put the CUDA/cuDNN DLLs on the search path FIRST.
WANT_GPU = "gpu" in sys.argv


def _wire_cuda_dlls():
    """Make onnxruntime-gpu's CUDA + cuDNN DLLs (shipped by the nvidia-*-cu12 wheels installed in
    this venv) loadable. MUST run before `import onnxruntime`. Explicit add_dll_directory is
    required — onnxruntime.preload_dlls() binds CUDA but leaves the cuDNN convolutions on a slow
    CPU fallback (measured ~11 s vs ~1.5 s per 120 s chunk)."""
    import glob
    import site

    roots = list(site.getsitepackages())
    if getattr(sys, "prefix", None):
        roots.append(os.path.join(sys.prefix, "Lib", "site-packages"))
    added = []
    for root in roots:
        for d in glob.glob(os.path.join(root, "nvidia", "*", "bin")):
            if os.path.isdir(d) and d not in added:
                try:
                    os.add_dll_directory(d)
                    os.environ["PATH"] = d + os.pathsep + os.environ.get("PATH", "")
                    added.append(d)
                except OSError:
                    pass
    return added


_CUDA_DIRS = []
if WANT_GPU:
    _CUDA_DIRS = _wire_cuda_dlls()
    print(f"[onnx-worker] wired {len(_CUDA_DIRS)} CUDA dll dir(s)", flush=True)

import argparse
import gc
import json
import logging
import math
import re
import tempfile
import threading
import wave
from typing import Optional

import onnx_asr
import onnxruntime as ort  # noqa: F401  (kept for parity / provider introspection)
import uvicorn
from fastapi import FastAPI, HTTPException
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

from asr_chunking import (
    WINDOW_SEC,
    WordSink,
    join_texts,
    segment_from_result,
    split_window,
    vad_params_from_env,
    valid_segments,
    words_from_tokens,
)
from asr_models import resolve_chunking, resolve_model, resolve_quantization, snapshot_patterns

logging.basicConfig(level=logging.WARNING)

# The speech model, its quantization and how long audio is cut are chosen by the app at spawn
# (src/main/ml-manager.ts); a change restarts the worker. See asr_models.py.
MODEL = resolve_model(os.environ.get("CADENCE_ASR_MODEL"))
QUANTIZATION = resolve_quantization(os.environ.get("CADENCE_ASR_QUANT"), WANT_GPU)
CHUNKING = resolve_chunking(os.environ.get("CADENCE_ASR_CHUNKING"), MODEL)
VAD_PARAMS = vad_params_from_env()
# PARAKEET_ONNX_MODEL is the older override of the default model's onnx-asr name (development).
ASR_MODEL = (
    os.environ.get("PARAKEET_ONNX_MODEL", MODEL.onnx_name) if MODEL.id == "parakeet-v3" else MODEL.onnx_name
)
# Blind chunks of the "fixed" path (and the longest audio recognized in one call).
ASR_CHUNK_SECONDS = min(float(os.environ.get("ASR_CHUNK_SECONDS", "120")), MODEL.max_single_sec)
PROVIDERS = ["CUDAExecutionProvider", "CPUExecutionProvider"] if WANT_GPU else ["CPUExecutionProvider"]
DEVICE_REQUESTED = "cuda" if WANT_GPU else "cpu"
# The device the model really runs on. With a GPU request it is unknown (None) until the model has
# loaded, because CUDA can be requested and still fall back to the CPU (no driver, missing DLLs).
# Without one it is "cpu" from the start.
_device: Optional[str] = None if WANT_GPU else "cpu"

_asr = None
_raw = None  # the model without adapters (with_vad must come before with_timestamps)
_asr_vad = None  # the model behind Silero VAD, with timestamps, built on the first "vad" request
_asr_lock = threading.Lock()
# One inference at a time. Concurrent requests (a long meeting + a dictation, or several meetings)
# otherwise run model.recognize in parallel threads and fight for GPU memory -> OOM / worker crash.
# Held per CHUNK, not per file, so a short dictation only waits for the current chunk to finish.
_infer_lock = threading.Lock()
_asr_error: Optional[str] = None


def _find_sessions(obj, seen=None, depth=0):
    """Collect the onnxruntime InferenceSession objects nested inside an onnx-asr model so we can
    read which providers actually bound (CUDA vs a CPU fall-back)."""
    out = []
    if seen is None:
        seen = set()
    if depth > 4 or id(obj) in seen:
        return out
    seen.add(id(obj))
    if hasattr(obj, "get_providers"):
        out.append(obj)
    for v in (getattr(obj, "__dict__", {}) or {}).values():
        out += _find_sessions(v, seen, depth + 1)
    return out


def _cuda_fallback_reason(available) -> str:
    """Best guess why a GPU request ended up on the CPU (onnxruntime's own error, if any, is on
    stderr just before this)."""
    if "CUDAExecutionProvider" not in available:
        return (
            "this onnxruntime has no CUDA provider (is the CPU-only onnxruntime package installed "
            "next to onnxruntime-gpu?)"
        )
    if not _CUDA_DIRS:
        return "no nvidia CUDA/cuDNN DLL folders were found in this venv"
    return (
        "the CUDA provider failed to initialize (NVIDIA driver, CUDA 12 or cuDNN 9 libraries); "
        "see the onnxruntime messages above"
    )


def _resolve_device(model) -> str:
    """Which device the loaded model's sessions really use: "cuda", "cpu", or "unknown" when no
    onnxruntime session could be found to inspect. Prints one clear line when a GPU request fell
    back to the CPU."""
    if not WANT_GPU:
        return "cpu"
    sessions = _find_sessions(model)
    if not sessions:
        print("[onnx-worker] could not inspect the model's onnxruntime sessions; device unknown", flush=True)
        return "unknown"
    if any("CUDAExecutionProvider" in s.get_providers() for s in sessions):
        return "cuda"
    try:
        available = ort.get_available_providers()
    except Exception as e:  # noqa: BLE001
        available = [f"<error: {e}>"]
    print(
        f"[onnx-worker] CUDA unavailable, running on CPU; providers={available}; "
        f"reason: {_cuda_fallback_reason(available)}",
        flush=True,
    )
    return "cpu"


def _model_path() -> Optional[str]:
    """A local folder with the model's files, for a model onnx-asr does not know by name: the pinned
    revision of its Hugging Face repo, downloaded once into the Hugging Face cache."""
    if not MODEL.repo:
        return None
    from huggingface_hub import snapshot_download

    return snapshot_download(MODEL.repo, revision=MODEL.revision, allow_patterns=snapshot_patterns(QUANTIZATION))


def _load_raw():
    kwargs = {}
    if QUANTIZATION:
        kwargs["quantization"] = QUANTIZATION
    path = _model_path()
    try:
        return onnx_asr.load_model(ASR_MODEL, path, providers=PROVIDERS, **kwargs)
    except TypeError:  # older onnx-asr without a providers kwarg
        return onnx_asr.load_model(ASR_MODEL, path, **kwargs)


def get_asr():
    """Load the speech model (with token-level timestamps), once, thread-safe. On the GPU path,
    resolves the actual device from the sessions (CUDA may fall back to CPU silently)."""
    global _asr, _raw, _asr_error, _device
    if _asr is not None:
        return _asr
    with _asr_lock:
        if _asr is None:
            try:
                raw = _load_raw()
                m = raw.with_timestamps()
                # Device first, then the model: /health must never say "loaded" with no device.
                _device = _resolve_device(m)
                _raw = raw
                _asr = m
                _asr_error = None
                print(
                    f"[onnx-worker] speech model {MODEL.id} ({QUANTIZATION or 'fp32'}), chunking {CHUNKING}",
                    flush=True,
                )
                # Electron reads this line (and /health) to learn the device; keep the format.
                print(f"[onnx-worker] model loaded, device={_device}", flush=True)
            except Exception as e:  # noqa: BLE001
                _asr_error = str(e)
                print(f"[onnx-worker] model load failed: {type(e).__name__}: {e}", flush=True)
                raise
    return _asr


def get_vad_asr():
    """The model behind Silero VAD (through onnx-asr), with timestamps: with_vad first, then
    with_timestamps (the other order returns segments without token timestamps). The VAD runs on the
    CPU: it is tiny, and keeps the GPU for the speech model."""
    global _asr_vad
    if _asr_vad is not None:
        return _asr_vad
    get_asr()
    with _asr_lock:
        if _asr_vad is None:
            try:
                vad = onnx_asr.load_vad("silero", providers=["CPUExecutionProvider"])
            except TypeError:
                vad = onnx_asr.load_vad("silero")
            _asr_vad = _raw.with_vad(vad, **VAD_PARAMS.kwargs()).with_timestamps()
            print(f"[onnx-worker] silence detection ready ({VAD_PARAMS})", flush=True)
    return _asr_vad


app = FastAPI(title="Cadence ONNX ASR worker")


class TranscribeReq(BaseModel):
    audio_path: str
    # "dictation": audio that fits one call is recognized whole, without silence detection (nothing
    # quiet is dropped from a dictation); anything else follows the worker's chunking.
    purpose: Optional[str] = None


@app.get("/health")
def health():
    return {
        "status": "ok",
        # What --device asked for: "cuda" or "cpu".
        "device_requested": DEVICE_REQUESTED,
        # What the model really runs on. null while a GPU start is still loading the model: only
        # then is it known whether CUDA bound or fell back to the CPU.
        "device": _device,
        "asr_model": ASR_MODEL,
        "asr_model_id": MODEL.id,
        "asr_quantization": QUANTIZATION or "fp32",
        "chunking": CHUNKING,
        "asr_loaded": _asr is not None,
        "asr_error": _asr_error,
        "diar_loaded": False,  # diarization is not supported here (use the NeMo worker)
    }


@app.post("/warmup")
def warmup():
    get_asr()
    return {"ok": True, "device": _device}


def _reconstruct_words(result, offset: float, end_hint: Optional[float] = None):
    """onnx-asr returns token-level (subword) timestamps; rebuild word-level {start,end,word} on the
    model's timestamp grid (asr_chunking.words_from_tokens)."""
    return words_from_tokens(
        list(getattr(result, "tokens", []) or []),
        list(getattr(result, "timestamps", []) or []),
        offset,
        grid=MODEL.grid,
        end_hint=end_hint,
    )


def _to_segments(words):
    """Group words into segments at sentence-ending punctuation or a >1.5 s pause."""
    segments, buf = [], []

    def flush():
        if buf:
            segments.append(
                {
                    "start": buf[0]["start"],
                    "end": buf[-1]["end"],
                    "text": " ".join(w["word"] for w in buf),
                }
            )

    for w in words:
        if buf and w["start"] - buf[-1]["end"] > 1.5:
            flush()
            buf = []
        buf.append(w)
        if re.search(r"[.!?…]$", w["word"]):
            flush()
            buf = []
    flush()
    return segments


def _read_window(audio_path: str, a: int, b: int, nchan: int, sampwidth: int):
    """Frames [a, b) of a PCM WAV as mono float32 samples in -1..1."""
    import numpy as np

    with wave.open(audio_path, "rb") as src:
        src.setpos(a)
        frames = src.readframes(b - a)
    if sampwidth == 2:
        arr = np.frombuffer(frames, dtype="<i2").astype(np.float32) / 32768.0
    elif sampwidth == 4:
        arr = np.frombuffer(frames, dtype="<i4").astype(np.float32) / 2147483648.0
    elif sampwidth == 1:
        arr = (np.frombuffer(frames, dtype=np.uint8).astype(np.float32) - 128.0) / 128.0
    else:
        raise ValueError(f"unsupported WAV sample width {sampwidth}")
    if nchan > 1:
        arr = arr.reshape(-1, nchan).mean(axis=1)
    return np.ascontiguousarray(arr, dtype=np.float32)


def _result_line(texts, words, failed, n_chunks, failed_ranges):
    data = {"text": join_texts(texts), "words": words, "segments": _to_segments(words)}
    if failed:
        logging.warning("transcribe: %d of %d chunks failed (partial transcript)", failed, n_chunks)
        # Electron marks the transcript as partial and shows where the gaps are.
        data["failed_chunks"] = failed
        data["total_chunks"] = n_chunks
        data["failed_ranges"] = failed_ranges
    return json.dumps({"type": "result", "data": data}) + "\n"


def _fixed_chunks(model, audio_path: str, sr: int, nframes: int, nchan: int, sampwidth: int, chunk_sec: float):
    """The old path: blind cuts every `chunk_sec`. Yields progress lines, then the result line."""
    frames_per_chunk = int(chunk_sec * sr)
    n_chunks = max(1, math.ceil(nframes / float(frames_per_chunk)))
    all_text, all_words = [], []
    failed, last_err = 0, ""
    failed_ranges = []  # [startSec, endSec] of each chunk that failed
    for i in range(n_chunks):
        a = i * frames_per_chunk
        b = min((i + 1) * frames_per_chunk, nframes)
        if b <= a:
            continue
        tmp = tempfile.NamedTemporaryFile(suffix=".wav", delete=False)
        tmp.close()
        try:
            with wave.open(audio_path, "rb") as src:
                src.setpos(a)
                frames = src.readframes(b - a)
            with wave.open(tmp.name, "wb") as out:
                out.setnchannels(nchan)
                out.setsampwidth(sampwidth)
                out.setframerate(sr)
                out.writeframes(frames)
            del frames
            print(f"[transcribe] chunk {i + 1}/{n_chunks}", flush=True)
            # The model is locked per chunk, not per file: a dictation waits for one chunk at most.
            with _infer_lock:
                r = model.recognize(tmp.name)
            text = getattr(r, "text", "") or ""
            if text:
                all_text.append(text)
            all_words.extend(_reconstruct_words(r, a / float(sr)))
            # Reclaim onnxruntime's per-call buffers each chunk — without this the worker grows
            # and dies partway through a long (e.g. 84-min / 42-chunk) file.
            del r
            gc.collect()
        except Exception as e:  # noqa: BLE001
            failed += 1
            last_err = str(e)
            failed_ranges.append([round(a / sr, 1), round(b / sr, 1)])
            logging.warning("transcribe chunk %d/%d failed: %s", i + 1, n_chunks, e)
        finally:
            try:
                os.remove(tmp.name)
            except OSError:
                pass
        yield json.dumps({"type": "progress", "value": round((i + 1) / n_chunks, 4)}) + "\n"
    if failed and failed >= n_chunks:
        # Nothing was recognized at all — report it instead of a silently empty transcript.
        yield json.dumps({"type": "error", "message": f"recognition failed for all {n_chunks} chunks: {last_err}"}) + "\n"
        return
    yield _result_line(all_text, all_words, failed, n_chunks, failed_ranges)


def _vad_windows(audio_path: str, sr: int, nframes: int, nchan: int, sampwidth: int):
    """Silence-based chunking (asr_chunking.py): windows of WINDOW_SEC, cut by Silero VAD into
    segments in pauses; a segment unfinished at a window's end is recognized with the next window.
    Word times are the segment's start plus the window's offset. The model is locked per batch of
    segments (each step of onnx-asr's iterator), so a dictation never waits for a whole window."""
    vad_model = get_vad_asr()
    total = nframes / float(sr)
    sink = WordSink()
    texts = []
    failed, last_err, windows = 0, "", 0
    failed_ranges = []
    pos = 0.0
    while pos < total - 1e-3:
        end = min(total, pos + WINDOW_SEC)
        is_last = end >= total - 1e-3
        window_len = end - pos
        windows += 1
        nxt = window_len
        print(f"[transcribe] window {windows} at {int(pos)} s", flush=True)
        try:
            arr = _read_window(audio_path, int(round(pos * sr)), int(round(end * sr)), nchan, sampwidth)
            it = iter(vad_model.recognize(arr, sample_rate=sr))
            segs = []
            while True:
                with _infer_lock:
                    r = next(it, None)
                if r is None:
                    break
                segs.append(segment_from_result(r))
            del arr, it
            used, nxt = split_window(valid_segments(segs, window_len), window_len, is_last)
            for s in used:
                sink.add(words_from_tokens(s.tokens, s.timestamps, pos + s.start, MODEL.grid, end_hint=s.end - s.start))
                texts.append(s.text)
            gc.collect()
        except Exception as e:  # noqa: BLE001
            failed += 1
            last_err = str(e)
            failed_ranges.append([round(pos, 1), round(end, 1)])
            logging.warning("transcribe window %d failed: %s", windows, e)
            nxt = window_len
        pos += nxt
        yield json.dumps({"type": "progress", "value": round(min(1.0, pos / total), 4)}) + "\n"
    if failed and failed >= windows:
        yield json.dumps({"type": "error", "message": f"recognition failed for all {windows} windows: {last_err}"}) + "\n"
        return
    yield _result_line(texts, sink.words, failed, windows, failed_ranges)


def _transcribe_stream(model, audio_path: str, purpose: Optional[str] = None):
    """Yield NDJSON lines: {"type":"progress","value":0..1} per chunk, then a final
    {"type":"result","data":{text,words,segments}}. The Electron side reads this stream
    to drive a real percentage bar (CPU transcription is slow enough to warrant one)."""
    try:
        try:
            # Only read the header here; each chunk is read on demand below. Reading the whole file
            # up front held e.g. 880 MB in memory for a 7-hour recording (per concurrent request).
            with wave.open(audio_path, "rb") as w:
                sr = w.getframerate()
                nframes = w.getnframes()
                nchan = w.getnchannels()
                sampwidth = w.getsampwidth()
        except Exception as e:  # noqa: BLE001 — not a readable PCM WAV; let the model try the path
            logging.warning("wav read failed (%s); single-pass", e)
            try:
                with _infer_lock:
                    r = model.recognize(audio_path)
                words = _reconstruct_words(r, 0.0)
                yield json.dumps({"type": "progress", "value": 1.0}) + "\n"
                yield _result_line([getattr(r, "text", "") or ""], words, 0, 1, [])
            except Exception as e2:  # noqa: BLE001
                logging.warning("transcribe failed: %s", e2)
                # An error, not an empty "successful" transcript: nothing was recognized.
                yield json.dumps(
                    {"type": "error", "message": f"recognition failed: {e2} (the audio could not be read as WAV: {e})"}
                ) + "\n"
            return

        duration = nframes / float(sr) if sr else 0.0
        if purpose == "dictation" and duration <= MODEL.max_single_sec:
            # A dictation that fits one call: whole, without silence detection.
            yield from _fixed_chunks(model, audio_path, sr, nframes, nchan, sampwidth, MODEL.max_single_sec)
        elif CHUNKING == "vad":
            yield from _vad_windows(audio_path, sr, nframes, nchan, sampwidth)
        else:
            # Chunk long audio so the O(n^2) Conformer encoder fits in memory. onnx-asr has no
            # back-to-back-call crash (unlike NeMo), so a simple per-chunk recognize loop is safe.
            yield from _fixed_chunks(model, audio_path, sr, nframes, nchan, sampwidth, ASR_CHUNK_SECONDS)
    except Exception as e:  # noqa: BLE001 — surface as a stream error line so the client can react
        logging.warning("transcribe stream failed: %s", e)
        yield json.dumps({"type": "error", "message": str(e)}) + "\n"


HEARTBEAT_SECONDS = 15


def _transcribe_when_loaded(audio_path: str, purpose: Optional[str] = None):
    """Start the response immediately and send {"type":"ping"} heartbeats while the model is still
    loading (the first run downloads ~2.5 GB). Before, get_asr() ran before any response byte, so a
    slow download looked exactly like a hung worker to the client and got it killed."""
    model = _asr
    if model is None:
        box: dict = {}

        def load():
            try:
                box["m"] = get_asr()
            except Exception as e:  # noqa: BLE001
                box["e"] = e

        t = threading.Thread(target=load, daemon=True)
        t.start()
        while True:
            t.join(HEARTBEAT_SECONDS)
            if not t.is_alive():
                break
            yield json.dumps({"type": "ping"}) + "\n"
        if "e" in box:
            yield json.dumps({"type": "error", "message": f"ASR model failed to load: {box['e']}"}) + "\n"
            return
        model = box["m"]
    yield from _transcribe_stream(model, audio_path, purpose)


@app.post("/transcribe")
def transcribe(req: TranscribeReq):
    if not os.path.exists(req.audio_path):
        raise HTTPException(status_code=400, detail=f"audio not found: {req.audio_path}")
    return StreamingResponse(
        _transcribe_when_loaded(req.audio_path, req.purpose), media_type="application/x-ndjson"
    )


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8766)
    parser.add_argument("--device", default="cpu", choices=["cpu", "gpu"], help="cpu or gpu (CUDA)")
    parser.add_argument("--warmup", action="store_true", help="load ASR model at startup")
    args = parser.parse_args()

    if args.warmup:
        threading.Thread(target=lambda: get_asr(), daemon=True).start()

    # The device in use is printed later, in the "model loaded, device=" line.
    print(f"[onnx-worker] starting on {args.host}:{args.port}, requested device {args.device}", flush=True)
    uvicorn.run(app, host=args.host, port=args.port, log_level="warning")


if __name__ == "__main__":
    main()

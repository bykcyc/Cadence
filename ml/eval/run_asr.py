"""Speech recognition of every excerpt of the evaluation set with one configuration, through the
app's own worker code (onnx_worker.py: model loading, chunking, word timestamps).

Run it with the Python of a speech environment the app built, Cadence closed (one GPU model at a
time), for example:

  %APPDATA%\\transcriber\\onnx-gpu-venv\\Scripts\\python.exe ml\\eval\\run_asr.py ^
      --set D:\\cadence-eval --out D:\\cadence-eval\\results --model gigaam-v3-e2e --device gpu --chunking vad

GigaAM-v4 needs the "next" environment (onnx-next-gpu-venv), which the app builds when that model
is chosen in Settings. Writes <out>/asr/<model>-<quant>-<chunking>-<device>/<excerpt>.json with the
words, the text, the time and the peak memory; scripts/eval/score.ts computes the metrics.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
ML = os.path.dirname(HERE)


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--set", required=True, help="the evaluation set folder")
    p.add_argument("--out", required=True, help="results folder")
    p.add_argument("--model", default="parakeet-v3", help="parakeet-v3 | gigaam-v3-e2e | gigaam-v4-e2e | parakeet-ultra")
    p.add_argument("--device", default="gpu", choices=["cpu", "gpu"])
    p.add_argument("--chunking", default="vad", choices=["fixed", "vad"])
    p.add_argument("--quant", default="fp32", choices=["fp32", "int8"])
    p.add_argument("--ffmpeg", default=None)
    p.add_argument("--allow-draft", action="store_true", help="also excerpts whose reference is not proofread")
    args = p.parse_args()

    # The worker reads its configuration at import (as when the app starts it).
    os.environ["CADENCE_ASR_MODEL"] = args.model
    os.environ["CADENCE_ASR_QUANT"] = args.quant
    os.environ["CADENCE_ASR_CHUNKING"] = args.chunking
    sys.argv = [sys.argv[0], "--device", args.device]
    sys.path.insert(0, ML)
    sys.path.insert(0, HERE)
    import onnx_worker as w  # noqa: E402
    from evalset import find_ffmpeg, load_excerpts, mono16k, write_json  # noqa: E402
    from measure import Timer, VramPeak, peak_ram_mb  # noqa: E402

    ffmpeg = find_ffmpeg(args.ffmpeg)
    excerpts = load_excerpts(args.set, args.allow_draft)
    if not excerpts:
        raise SystemExit("no excerpts found (see scripts/eval/README.md for the folder format)")
    config = f"{w.MODEL.id}-{w.QUANTIZATION or 'fp32'}-{w.CHUNKING}-{args.device}"
    out_dir = os.path.join(args.out, "asr", config)

    with Timer() as load_t, VramPeak() as load_v:
        model = w.get_asr()
        if w.CHUNKING == "vad":
            w.get_vad_asr()
    print(f"{config}: model loaded in {load_t.seconds} s on {w._device}")

    with tempfile.TemporaryDirectory() as tmp:
        for ex in excerpts:
            wav = mono16k(ffmpeg, ex["dir"], os.path.join(tmp, f"{ex['id']}.wav"))
            result, error = None, None
            with Timer() as t, VramPeak() as v:
                for line in w._transcribe_stream(model, wav):
                    msg = json.loads(line)
                    if msg.get("type") == "result":
                        result = msg["data"]
                    elif msg.get("type") == "error":
                        error = msg.get("message")
            write_json(
                os.path.join(out_dir, f"{ex['id']}.json"),
                {
                    "excerpt": ex["id"],
                    "config": config,
                    "model": w.MODEL.id,
                    "quantization": w.QUANTIZATION or "fp32",
                    "chunking": w.CHUNKING,
                    "device": w._device,
                    "seconds": t.seconds,
                    "loadSeconds": load_t.seconds,
                    "peakRamMb": peak_ram_mb(),
                    "peakVramMb": max(x for x in (v.peak_mb, load_v.peak_mb, 0.0) if x is not None),
                    "error": error,
                    "text": (result or {}).get("text", ""),
                    "words": (result or {}).get("words", []),
                    "failedRanges": (result or {}).get("failed_ranges", []),
                },
            )
            print(f"{ex['id']}: {t.seconds} s{' ERROR ' + error if error else ''}")
    print(f"done: {out_dir}")


if __name__ == "__main__":
    main()

"""Speaker-detection benchmark (plan item 3.4): runs one engine over whole meetings and records the
turns, the time, the peak RAM and video memory. scripts/eval/score.ts then computes, with the app's
own code (diar-post.ts, transcript.ts): speakers found, word attribution errors on the proofread
excerpts, labels in the first and last hour, and failures (no turn, or one over the whole file).

Standard library only; run it with any Python 3.10+ and Cadence closed:

  python ml\\eval\\bench_diar.py --engine pyannote-3.1 --python %APPDATA%\\transcriber\\ml-venv\\Scripts\\python.exe ^
      --set D:\\cadence-eval --records D:\\Transcriber\\Records --out D:\\cadence-eval\\results
  python ml\\eval\\bench_diar.py --engine community-1 --python %APPDATA%\\transcriber\\diar-community1-venv\\Scripts\\python.exe ...
  python ml\\eval\\bench_diar.py --engine nemotron --nemo-speech %APPDATA%\\transcriber\\nemo-speech-0.3.1-cuda\\...\\nemo-speech.exe ...

Meetings: the source meeting of every excerpt (excerpt.json "source.meeting", a folder name under
--records), plus any --meeting <folder> (the file longer than 3 h). Only read: the 16 kHz WAV is made
in a temporary folder. Writes <out>/diar/<engine>-<input>/<meeting>.json.
"""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

from evalset import find_ffmpeg, load_excerpts, meeting_mono16k, write_json  # noqa: E402
from measure import Timer, VramPeak, peak_ram_mb  # noqa: E402

PYANNOTE_MODELS = {
    "pyannote-3.1": "pyannote/speaker-diarization-3.1",
    "community-1": "pyannote/speaker-diarization-community-1",
}


def wav_seconds(path: str) -> float:
    import wave

    with wave.open(path, "rb") as w:
        return w.getnframes() / float(w.getframerate())


def parse_rttm(text: str):
    out = []
    for line in text.splitlines():
        f = line.split()
        if len(f) >= 8 and f[0] == "SPEAKER":
            try:
                start, dur = float(f[3]), float(f[4])
            except ValueError:
                continue
            if dur > 0:
                out.append({"start": start, "end": start + dur, "speaker": f[7]})
    return sorted(out, key=lambda s: s["start"])


def run_engine(args, wav: str, tmp: str):
    """(segments, peak RAM MB of the engine process, error or None)."""
    seg_file = os.path.join(tmp, "segments.json")
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    if args.engine == "nemotron":
        rttm = os.path.join(tmp, "out.rttm")
        cmd = [args.nemo_speech, "diarize", wav, "--format", "rttm", "--output", rttm, "--device", args.device]
        if args.diar_model:
            cmd += ["--diar-model", args.diar_model]
        env = dict(os.environ)
        if args.model_dir:
            env["NEMO_SPEECH_MODEL_DIR"] = args.model_dir
        proc = subprocess.Popen(cmd, env=env, creationflags=flags)
        proc.wait()
        ram = peak_ram_mb(proc._handle)  # noqa: SLF001
        if proc.returncode != 0:
            return [], ram, f"nemo-speech exited with {proc.returncode}"
        with open(rttm, encoding="utf-8") as fh:
            return parse_rttm(fh.read()), ram, None
    env = dict(os.environ, PYANNOTE_MODEL=PYANNOTE_MODELS[args.engine], PYTHONIOENCODING="utf-8", KMP_DUPLICATE_LIB_OK="TRUE")
    cmd = [args.python, os.path.join(HERE, "diar_once.py"), wav, seg_file, str(args.num_speakers or "")]
    proc = subprocess.Popen(cmd, env=env, creationflags=flags)
    proc.wait()
    ram = peak_ram_mb(proc._handle)  # noqa: SLF001
    if proc.returncode != 0:
        return [], ram, f"diarization exited with {proc.returncode}"
    with open(seg_file, encoding="utf-8") as fh:
        return json.load(fh)["segments"], ram, None


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--engine", required=True, choices=["pyannote-3.1", "community-1", "nemotron"])
    p.add_argument("--set", required=True)
    p.add_argument("--out", required=True)
    p.add_argument("--records", help="the folder with the app's meetings (source.meeting of the excerpts)")
    p.add_argument("--meeting", action="append", default=[], help="another meeting folder (e.g. the file longer than 3 h)")
    p.add_argument("--input", choices=["mixed", "system"], default=None, help="default: system for nemotron (as the app does when the tracks split), mixed otherwise")
    p.add_argument("--python", help="Python of the pyannote environment")
    p.add_argument("--nemo-speech", help="path to nemo-speech.exe")
    p.add_argument("--diar-model", help="nemo-speech --diar-model (default: what the app picks)")
    p.add_argument("--model-dir", help="NEMO_SPEECH_MODEL_DIR (the app uses %%APPDATA%%\\transcriber\\nemo-speech-models)")
    p.add_argument("--device", default="cuda:0", help="nemo-speech --device")
    p.add_argument("--num-speakers", type=int, default=None)
    p.add_argument("--ffmpeg", default=None)
    p.add_argument("--allow-draft", action="store_true")
    args = p.parse_args()
    if args.engine == "nemotron" and not args.nemo_speech:
        p.error("--nemo-speech is required for nemotron")
    if args.engine != "nemotron" and not args.python:
        p.error("--python is required for pyannote engines")
    mode = args.input or ("system" if args.engine == "nemotron" else "mixed")

    meetings = list(args.meeting)
    for ex in load_excerpts(args.set, args.allow_draft):
        src = (ex.get("source") or {}).get("meeting")
        if src and args.records:
            path = os.path.join(args.records, src)
            if path not in meetings:
                meetings.append(path)
    if not meetings:
        raise SystemExit("no meetings: give --records with excerpts that name source.meeting, or --meeting")

    ffmpeg = find_ffmpeg(args.ffmpeg)
    out_dir = os.path.join(args.out, "diar", f"{args.engine}-{mode}")
    for m in meetings:
        name = os.path.basename(os.path.normpath(m))
        with tempfile.TemporaryDirectory() as tmp:
            wav = meeting_mono16k(ffmpeg, m, os.path.join(tmp, "in.wav"), mode)
            duration = wav_seconds(wav)
            with Timer() as t, VramPeak() as v:
                segs, ram, error = run_engine(args, wav, tmp)
        write_json(
            os.path.join(out_dir, f"{name}.json"),
            {
                "meeting": name,
                "engine": args.engine,
                "input": mode,
                "durationSec": round(duration, 2),
                "seconds": t.seconds,
                "peakRamMb": ram,
                "peakVramMb": v.peak_mb,
                "numSpeakers": args.num_speakers,
                "error": error,
                "segments": segs,
            },
        )
        print(f"{name}: {len(segs)} turns in {t.seconds} s{' ERROR ' + error if error else ''}")
    print(f"done: {out_dir}")


if __name__ == "__main__":
    main()

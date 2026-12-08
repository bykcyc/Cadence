"""Tests of the evaluation helpers (ml/eval), no model needed: `python -m pytest ml/tests`."""
import json
import os
import sys
import tempfile
import wave

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "eval"))

from bench_diar import parse_rttm  # noqa: E402
from evalset import find_ffmpeg, load_excerpts, mono16k, run_ffmpeg  # noqa: E402
from measure import VramPeak, peak_ram_mb  # noqa: E402


def test_parse_rttm():
    text = "SPEAKER f 1 2.0 1.5 <NA> <NA> s1 <NA> <NA>\nSPEAKER f 1 0.5 1.0 <NA> <NA> s0 <NA> <NA>\nSPEAKER f 1 x 1 <NA> <NA> s2\n"
    assert parse_rttm(text) == [{"start": 0.5, "end": 1.5, "speaker": "s0"}, {"start": 2.0, "end": 3.5, "speaker": "s1"}]


def test_load_excerpts_skips_drafts():
    with tempfile.TemporaryDirectory() as d:
        for name, draft in (("a", False), ("b", True)):
            os.makedirs(os.path.join(d, "excerpts", name))
            with open(os.path.join(d, "excerpts", name, "excerpt.json"), "w", encoding="utf-8") as f:
                json.dump({"draft": draft}, f)
        assert [e["id"] for e in load_excerpts(d)] == ["a"]
        assert [e["id"] for e in load_excerpts(d, allow_draft=True)] == ["a", "b"]


def test_mono16k_mixes_the_two_tracks():
    ffmpeg = find_ffmpeg()
    with tempfile.TemporaryDirectory() as d:
        run_ffmpeg(ffmpeg, ["-f", "lavfi", "-i", "sine=f=300:d=2", os.path.join(d, "mic.flac")])
        run_ffmpeg(ffmpeg, ["-f", "lavfi", "-i", "sine=f=500:d=3", os.path.join(d, "system.flac")])
        out = mono16k(ffmpeg, d, os.path.join(d, "out.wav"))
        with wave.open(out, "rb") as w:
            assert w.getframerate() == 16000 and w.getnchannels() == 1
            assert abs(w.getnframes() / 16000.0 - 3.0) < 0.1
        out2 = mono16k(ffmpeg, d, os.path.join(d, "sys.wav"), mode="system")
        assert os.path.getsize(out2) > 0


def test_measure_works_without_a_gpu_tool():
    ram = peak_ram_mb()
    assert ram is None or ram > 1
    with VramPeak() as v:
        pass
    assert v.peak_mb is None or v.peak_mb >= -1000


if __name__ == "__main__":
    for name, fn in list(globals().items()):
        if name.startswith("test_") and callable(fn):
            fn()
    print("ok")

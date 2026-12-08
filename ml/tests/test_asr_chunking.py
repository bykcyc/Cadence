"""Tests of the worker's pure logic, no model needed: `python -m pytest ml/tests` or
`python ml/tests/test_asr_chunking.py`."""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))

from asr_chunking import (  # noqa: E402
    Segment,
    VadParams,
    WordSink,
    join_texts,
    segment_from_result,
    split_window,
    vad_params_from_env,
    valid_segments,
    words_from_tokens,
)
from asr_models import (  # noqa: E402
    MODELS,
    resolve_chunking,
    resolve_model,
    resolve_quantization,
    snapshot_patterns,
)


def seg(start, end, text="x", tokens=None, stamps=None):
    return Segment(start, end, text, [" x"] if tokens is None else tokens, [0.0] if stamps is None else stamps)


# ---- valid_segments ----


def test_valid_segments_drops_the_broken_ones_of_onnx_asr_0_11():
    window = 120.0
    segs = [
        seg(10.0, 12.0),
        seg(5.0, -62499999999.89),  # sentinel end (onnx-asr issue #119)
        seg(120.0, 121.0),  # starts at the window's end
        seg(30.0, 30.0),  # empty
        seg(40.0, 41.0, text="", tokens=[]),  # nothing recognized
        seg(float("nan"), 3.0),
        seg(1.0, 2.0),
    ]
    out = valid_segments(segs, window)
    assert [(s.start, s.end) for s in out] == [(1.0, 2.0), (10.0, 12.0)]


def test_valid_segments_clamps_to_the_window():
    out = valid_segments([seg(-0.2, 3.0), seg(118.0, 125.0)], 120.0)
    assert [(s.start, s.end) for s in out] == [(0.0, 3.0), (118.0, 120.0)]


# ---- split_window ----


def test_last_window_uses_everything():
    segs = [seg(0, 10), seg(50, 119.9)]
    used, nxt = split_window(segs, 120.0, is_last=True)
    assert used == segs and nxt == 120.0


def test_unfinished_segment_is_carried_into_the_next_window():
    segs = [seg(0, 10), seg(20, 44), seg(100, 119.8)]
    used, nxt = split_window(segs, 120.0, is_last=False)
    assert [s.start for s in used] == [0, 20]
    assert nxt == 100


def test_no_unfinished_segment_rereads_the_last_second():
    segs = [seg(0, 10), seg(60, 80)]
    used, nxt = split_window(segs, 120.0, is_last=False)
    assert len(used) == 2
    assert nxt == 119.0


def test_silent_window_moves_on():
    used, nxt = split_window([], 120.0, is_last=False)
    assert used == [] and nxt == 119.0


def test_no_endless_loop_when_the_cut_would_barely_move():
    segs = [seg(5, 119.9)]  # one segment over nearly the whole window
    used, nxt = split_window(segs, 120.0, is_last=False)
    assert used == segs and nxt == 120.0


def test_windows_cover_a_long_file_without_gaps_or_loops():
    # Simulate 10 minutes of speech in 20 s segments with 1 s pauses, cut in windows of 120 s.
    total = 600.0
    speech = []
    t = 0.5
    while t < total:
        speech.append((t, min(total, t + 20.0)))
        t += 21.0
    pos, used_all, steps = 0.0, [], 0
    while pos < total - 1e-3:
        steps += 1
        assert steps < 50
        end = min(total, pos + 120.0)
        window = end - pos
        segs = [seg(max(0.0, a - pos), min(window, b - pos)) for a, b in speech if b > pos and a < end]
        used, nxt = split_window(valid_segments(segs, window), window, end >= total - 1e-3)
        used_all += [(round(s.start + pos, 3), round(s.end + pos, 3)) for s in used]
        pos += nxt
    # every speech segment recognized whole, exactly once
    whole = [(round(a, 3), round(b, 3)) for a, b in speech]
    for w in whole:
        assert w in used_all, w
    assert len([u for u in used_all if u in whole]) == len(whole)


# ---- words ----


def test_words_from_parakeet_tokens_with_offset():
    tokens = [" При", "вет", ",", " как", " дела", "?"]
    stamps = [0.0, 0.08, 0.16, 0.4, 0.64, 0.8]
    words = words_from_tokens(tokens, stamps, offset=100.0, grid=0.08, end_hint=1.2)
    assert [w["word"] for w in words] == ["Привет,", "как", "дела?"]
    assert words[0]["start"] == 100.0 and words[0]["end"] == 100.4
    assert words[1]["start"] == 100.4
    assert words[2]["end"] == 101.2  # the segment's end


def test_words_on_the_gigaam_40ms_grid():
    # GigaAM e2e: a lone space token, then pieces; two words on the same 40 ms frame.
    tokens = [" ", "Ж", "ира", " и", " Kubernetes", "."]
    stamps = [0.0, 0.04, 0.08, 0.2, 0.2, 0.6]
    words = words_from_tokens(tokens, stamps, offset=0.0, grid=0.04)
    assert [w["word"] for w in words] == ["Жира", "и", "Kubernetes."]
    starts = [w["start"] for w in words]
    assert starts == sorted(starts)
    for w in words:
        assert w["end"] - w["start"] >= 0.04 - 1e-9


def test_punctuation_only_groups_join_the_word_before():
    tokens = [" да", " —", " нет", " ..."]
    stamps = [0.0, 0.2, 0.4, 0.6]
    words = words_from_tokens(tokens, stamps, offset=0.0)
    assert [w["word"] for w in words] == ["да —", "нет..."]


def test_starts_never_go_backwards():
    words = words_from_tokens([" a", " b", " c"], [0.5, 0.4, 0.6], offset=0.0, grid=0.04)
    assert [w["start"] for w in words] == [0.5, 0.5, 0.6]


def test_word_sink_drops_words_heard_twice_at_a_window_edge():
    sink = WordSink()
    sink.add([{"start": 1.0, "end": 1.2, "word": "a"}, {"start": 118.9, "end": 119.3, "word": "b"}])
    sink.add([{"start": 118.9, "end": 119.3, "word": "b"}, {"start": 119.5, "end": 119.9, "word": "c"}])
    assert [w["word"] for w in sink.words] == ["a", "b", "c"]


# ---- text ----


def test_join_texts_for_dictation():
    assert join_texts(["Привет , мир", "", "  второй сегмент .", "Ещё?"]) == "Привет, мир второй сегмент. Ещё?"


def test_segment_from_result_reads_onnx_asr_fields():
    class R:
        start, end, text = 1.5, 3.0, " hi"
        tokens = [" hi"]
        timestamps = [0.08]

    s = segment_from_result(R())
    assert (s.start, s.end, s.text, s.tokens, s.timestamps) == (1.5, 3.0, " hi", [" hi"], [0.08])


# ---- settings and models ----


def test_vad_defaults_are_in_the_planned_ranges():
    p = VadParams()
    assert 150 <= p.speech_pad_ms <= 250
    assert 400 <= p.min_silence_duration_ms <= 700
    assert 20 <= p.max_speech_duration_s <= 28
    assert set(p.kwargs()) == {
        "threshold",
        "speech_pad_ms",
        "min_silence_duration_ms",
        "min_speech_duration_ms",
        "max_speech_duration_s",
        "batch_size",
    }


def test_vad_params_from_env():
    os.environ["CADENCE_VAD_THRESHOLD"] = "0.35"
    os.environ["CADENCE_VAD_PAD_MS"] = "bad"
    try:
        p = vad_params_from_env()
        assert p.threshold == 0.35 and p.speech_pad_ms == VadParams().speech_pad_ms
    finally:
        del os.environ["CADENCE_VAD_THRESHOLD"]
        del os.environ["CADENCE_VAD_PAD_MS"]


def test_models_and_their_defaults():
    assert resolve_model(None).id == "parakeet-v3"
    assert resolve_model("nonsense").id == "parakeet-v3"
    assert resolve_model("gigaam-v3-e2e").onnx_name == "gigaam-v3-e2e-rnnt"
    assert resolve_model("gigaam-v4-e2e").next_env
    assert all("e2e" in m.onnx_name for m in MODELS.values() if m.id.startswith("gigaam"))
    ultra = resolve_model("parakeet-ultra")
    assert ultra.repo and len(ultra.revision) == 40


def test_gigaam_always_cuts_in_pauses_and_fits_30s():
    g = resolve_model("gigaam-v3-e2e")
    assert resolve_chunking("fixed", g) == "vad"
    assert g.max_single_sec <= 30 and VadParams().max_speech_duration_s <= g.max_single_sec
    assert resolve_chunking("fixed", resolve_model("parakeet-v3")) == "fixed"
    assert resolve_chunking("vad", resolve_model("parakeet-v3")) == "vad"
    assert resolve_chunking(None, resolve_model("parakeet-v3")) == "fixed"


def test_int8_only_on_the_cpu():
    assert resolve_quantization("int8", gpu=False) == "int8"
    assert resolve_quantization("int8", gpu=True) is None
    assert resolve_quantization("fp32", gpu=False) is None
    assert "encoder-model.int8.onnx" in snapshot_patterns("int8")
    assert "encoder-model.onnx.data" in snapshot_patterns(None)


if __name__ == "__main__":
    n = 0
    for name, fn in list(globals().items()):
        if name.startswith("test_") and callable(fn):
            fn()
            n += 1
    print(f"{n} tests passed")

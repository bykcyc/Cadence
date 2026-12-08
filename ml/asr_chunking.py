"""Pure logic of the speech recognition worker (onnx_worker.py): cutting a recording in pauses, words
from token timestamps, the text of a dictation. Standard library only, so tests run without onnx-asr,
numpy or a model: `python -m pytest ml/tests` (or `python ml/tests/test_asr_chunking.py`).

Silence-based chunking ("vad"): the recording is read in windows of WINDOW_SEC. Silero VAD (through
onnx-asr) cuts each window into speech segments of at most MAX_SPEECH_S, only in pauses; each segment
is recognized on its own. A segment that runs into the end of the window is unfinished: it is not
used, and the next window starts at its beginning, so a word is never cut at a window edge. The old
path ("fixed") cuts blindly every 120 s and stays available for comparison.
"""
from __future__ import annotations

import os
import re
from dataclasses import dataclass, field
from typing import Iterable, List, Optional, Sequence

# ---- settings (environment variables override them, for the evaluation in ml/eval) --------------


def _env_float(name: str, default: float) -> float:
    try:
        return float(os.environ.get(name, "") or default)
    except ValueError:
        return default


@dataclass(frozen=True)
class VadParams:
    """Silero VAD settings passed to onnx-asr's with_vad (names as onnx-asr takes them)."""

    threshold: float = 0.5
    # Padding added before and after each segment (plan: 150-250 ms).
    speech_pad_ms: int = 200
    # A pause at least this long ends a segment (plan: 400-700 ms).
    min_silence_duration_ms: int = 500
    # Shorter bursts are dropped as noise (onnx-asr's default).
    min_speech_duration_ms: int = 250
    # A segment is never longer (plan: 20-28 s; GigaAM takes at most 30 s).
    max_speech_duration_s: float = 24.0
    batch_size: int = 8

    def kwargs(self) -> dict:
        return {
            "threshold": self.threshold,
            "speech_pad_ms": self.speech_pad_ms,
            "min_silence_duration_ms": self.min_silence_duration_ms,
            "min_speech_duration_ms": self.min_speech_duration_ms,
            "max_speech_duration_s": self.max_speech_duration_s,
            "batch_size": self.batch_size,
        }


def vad_params_from_env() -> VadParams:
    d = VadParams()
    return VadParams(
        threshold=_env_float("CADENCE_VAD_THRESHOLD", d.threshold),
        speech_pad_ms=int(_env_float("CADENCE_VAD_PAD_MS", d.speech_pad_ms)),
        min_silence_duration_ms=int(_env_float("CADENCE_VAD_MIN_SILENCE_MS", d.min_silence_duration_ms)),
        min_speech_duration_ms=int(_env_float("CADENCE_VAD_MIN_SPEECH_MS", d.min_speech_duration_ms)),
        max_speech_duration_s=_env_float("CADENCE_VAD_MAX_SPEECH_S", d.max_speech_duration_s),
        batch_size=int(_env_float("CADENCE_VAD_BATCH", d.batch_size)),
    )


# Length of the window read at a time (seconds). Memory stays flat on a 7-hour file.
WINDOW_SEC = 120.0
# A segment that ends this close to the window's end (seconds) may continue past it: unfinished.
EDGE_GUARD_SEC = 1.0
# Each window must move on by at least this share of its length (guards against a loop when the VAD
# returns one segment covering the whole window).
MIN_ADVANCE_SHARE = 0.25


# ---- segments --------------------------------------------------------------------------------


@dataclass
class Segment:
    """One recognized speech segment of a window. start/end in seconds from the window's start;
    timestamps of the tokens in seconds from the segment's start (as onnx-asr gives them)."""

    start: float
    end: float
    text: str = ""
    tokens: List[str] = field(default_factory=list)
    timestamps: List[float] = field(default_factory=list)


def segment_from_result(r) -> Segment:
    """A Segment from onnx-asr's TimestampedSegmentResult (or anything with those fields)."""
    return Segment(
        start=float(getattr(r, "start", 0.0) or 0.0),
        end=float(getattr(r, "end", 0.0) or 0.0),
        text=str(getattr(r, "text", "") or ""),
        tokens=list(getattr(r, "tokens", None) or []),
        timestamps=[float(t) for t in (getattr(r, "timestamps", None) or [])],
    )


def valid_segments(segs: Iterable[Segment], window_len: float) -> List[Segment]:
    """Drops the broken segments onnx-asr 0.11 could return (fixed in 0.12.0: a segment built from
    sentinel values, e.g. end = -62499999999.89, or start at the window's end) and empty ones; clamps
    the rest to the window; sorts by start."""
    out = []
    for s in segs:
        if not (s.start == s.start and s.end == s.end):  # NaN
            continue
        if s.start < -0.5 or s.start >= window_len or s.end <= s.start:
            continue
        if not s.text.strip() and not any(t.strip() for t in s.tokens):
            continue
        out.append(
            Segment(
                start=max(0.0, s.start),
                end=min(window_len, s.end),
                text=s.text,
                tokens=s.tokens,
                timestamps=s.timestamps,
            )
        )
    out.sort(key=lambda s: s.start)
    return out


def split_window(segs: Sequence[Segment], window_len: float, is_last: bool, guard: float = EDGE_GUARD_SEC):
    """Which segments of a window to use now, and where the next window starts (seconds from this
    window's start).

    - Last window: everything, done.
    - A segment that ends within `guard` of the window's end may go on past it: it and every
      segment after it wait for the next window, which starts at its beginning.
    - With no such segment, the next window starts `guard` before this one ends: a word that began
      in the last moment, too short yet for the VAD, is heard again whole.
    - If that would move on by less than MIN_ADVANCE_SHARE of the window, everything is used and the
      next window starts at the end (no endless loop).
    Returns (used, next_start)."""
    segs = list(segs)
    if is_last:
        return segs, window_len
    cut = None
    for s in segs:
        if s.end > window_len - guard:
            cut = s.start
            break
    nxt = cut if cut is not None else window_len - guard
    if nxt < window_len * MIN_ADVANCE_SHARE:
        return segs, window_len
    used = [s for s in segs if s.start < nxt and (cut is None or s.start < cut)]
    return used, nxt


# ---- words -----------------------------------------------------------------------------------

_HAS_WORD_CHAR = re.compile(r"\w", re.UNICODE)


def words_from_tokens(
    tokens: Sequence[str],
    stamps: Sequence[float],
    offset: float,
    grid: float = 0.08,
    end_hint: Optional[float] = None,
    last_word_extra: float = 0.3,
):
    """Word-level {start,end,word} from onnx-asr's token timestamps (relative to `offset`).

    A word begins at a token that starts with a space (SentencePiece's word marker, which onnx-asr
    turns into a space; GigaAM's e2e vocabulary also has a lone space token followed by pieces). A
    group of only punctuation ("—", "...") is put on the word before it. On a coarse grid (GigaAM:
    40 ms, Parakeet: 80 ms) two words can share a timestamp: starts are kept non-decreasing and every
    word lasts at least one grid step. A word ends where the next begins; the last ends at `end_hint`
    (the segment's end, relative to `offset`) when given, else last_word_extra after its last token."""
    groups = []
    cur = None
    for tok, ts in zip(tokens, stamps):
        tok = str(tok)
        ts = float(ts)
        if cur is None or tok.startswith(" "):
            if cur:
                groups.append(cur)
            cur = {"start": ts, "end": ts, "toks": [tok]}
        else:
            cur["toks"].append(tok)
            cur["end"] = ts
    if cur:
        groups.append(cur)

    merged = []
    for g in groups:
        text = "".join(g["toks"]).strip()
        if not text:
            continue
        if merged and not _HAS_WORD_CHAR.search(text):
            merged[-1]["text"] += " " + text if _starts_with_dash(text) else text
            merged[-1]["end"] = max(merged[-1]["end"], g["end"])
            continue
        merged.append({"start": g["start"], "end": g["end"], "text": text})

    words = []
    prev_start = None
    for i, g in enumerate(merged):
        start = g["start"]
        if prev_start is not None and start < prev_start:
            start = prev_start
        if i + 1 < len(merged):
            end = max(merged[i + 1]["start"], start + grid)
        elif end_hint is not None:
            end = max(end_hint, start + grid)
        else:
            end = max(g["end"], start) + max(last_word_extra, grid)
        words.append({"start": round(start + offset, 2), "end": round(end + offset, 2), "word": g["text"]})
        prev_start = start
    return words


def _starts_with_dash(text: str) -> bool:
    return text[:1] in "-–—"


class WordSink:
    """Collects words across windows in time order. A word that does not start after the last one
    kept (a segment heard twice around a window edge) is dropped."""

    def __init__(self):
        self.words: List[dict] = []

    def add(self, words: Iterable[dict]) -> None:
        for w in words:
            if self.words and w["start"] <= self.words[-1]["start"]:
                continue
            self.words.append(w)


# ---- text ------------------------------------------------------------------------------------

_SPACE_BEFORE_PUNCT = re.compile(r"\s+([,.!?…:;)»])")
_SPACES = re.compile(r"\s+")


def join_texts(texts: Iterable[str]) -> str:
    """The text of several segments as one line: single spaces, none before punctuation. A dictation
    gets this text as it is."""
    s = " ".join(t.strip() for t in texts if t and t.strip())
    s = _SPACES.sub(" ", s)
    return _SPACE_BEFORE_PUNCT.sub(r"\1", s).strip()


"""Reading the evaluation set (format: scripts/eval/README.md) and preparing its audio. Standard
library only; ffmpeg does the audio work, as in the app."""
from __future__ import annotations

import glob
import json
import os
import shutil
import subprocess
from typing import Dict, List, Optional

AUDIO_EXT = (".flac", ".wav", ".ogg", ".mp3", ".m4a")


def find_ffmpeg(explicit: Optional[str] = None) -> str:
    """ffmpeg: --ffmpeg, else the one the app's node_modules ship, else PATH."""
    if explicit:
        return explicit
    here = os.path.dirname(os.path.abspath(__file__))
    bundled = os.path.join(here, "..", "..", "node_modules", "ffmpeg-static", "ffmpeg.exe")
    if os.path.exists(bundled):
        return os.path.abspath(bundled)
    found = shutil.which("ffmpeg")
    if not found:
        raise SystemExit("ffmpeg not found: pass --ffmpeg <path to ffmpeg.exe>")
    return found


def track(folder: str, name: str) -> Optional[str]:
    """<folder>/<name>.<flac|wav|...>, or None."""
    for ext in AUDIO_EXT:
        p = os.path.join(folder, name + ext)
        if os.path.exists(p):
            return p
    return None


def load_excerpts(set_dir: str, allow_draft: bool = False) -> List[Dict]:
    """Every excerpt of the set, with its folder. Drafts (reference not proofread yet) are skipped
    unless allow_draft."""
    out = []
    for f in sorted(glob.glob(os.path.join(set_dir, "excerpts", "*", "excerpt.json"))):
        with open(f, encoding="utf-8") as fh:
            ex = json.load(fh)
        ex["dir"] = os.path.dirname(f)
        ex.setdefault("id", os.path.basename(ex["dir"]))
        if ex.get("draft") and not allow_draft:
            print(f"skip {ex['id']}: draft (not proofread yet)")
            continue
        out.append(ex)
    return out


def run_ffmpeg(ffmpeg: str, args: List[str]) -> None:
    subprocess.run(
        [ffmpeg, "-v", "error", "-nostdin", "-y", *args],
        check=True,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )


def _to_mono16k(ffmpeg: str, t: Dict[str, Optional[str]], out_wav: str, mode: str, where: str) -> str:
    if mode == "system":
        if not t.get("system"):
            raise FileNotFoundError(f"{where}: no system track")
        run_ffmpeg(ffmpeg, ["-i", t["system"], "-ar", "16000", "-ac", "1", out_wav])
    elif t.get("mixed"):
        run_ffmpeg(ffmpeg, ["-i", t["mixed"], "-ar", "16000", "-ac", "1", out_wav])
    elif t.get("mic") and t.get("system"):
        run_ffmpeg(
            ffmpeg,
            ["-i", t["mic"], "-i", t["system"], "-filter_complex", "amix=inputs=2:duration=longest:normalize=0", "-ar", "16000", "-ac", "1", out_wav],
        )
    elif t.get("mic") or t.get("system"):
        run_ffmpeg(ffmpeg, ["-i", t.get("mic") or t.get("system"), "-ar", "16000", "-ac", "1", out_wav])
    else:
        raise FileNotFoundError(f"{where}: no audio")
    return out_wav


def mono16k(ffmpeg: str, folder: str, out_wav: str, mode: str = "mixed") -> str:
    """A 16 kHz mono WAV of an excerpt folder, as the app makes it: "mixed" = the saved mix, else the
    microphone and meeting tracks mixed (amix, no normalization), else the one track there is;
    "system" = the meeting track alone (what Nemotron hears when "me" comes from the tracks)."""
    t = {k: track(folder, k) for k in ("mic", "system", "mixed")}
    return _to_mono16k(ffmpeg, t, out_wav, mode, folder)


def meeting_tracks(meeting_dir: str) -> Dict[str, Optional[str]]:
    """Track files of an app meeting folder, from its meeting.json (audio.mic/system/mixed)."""
    with open(os.path.join(meeting_dir, "meeting.json"), encoding="utf-8") as fh:
        audio = (json.load(fh) or {}).get("audio") or {}
    return {k: (os.path.join(meeting_dir, audio[k]) if audio.get(k) else None) for k in ("mic", "system", "mixed")}


def meeting_mono16k(ffmpeg: str, meeting_dir: str, out_wav: str, mode: str = "mixed") -> str:
    """Like mono16k, for a meeting folder of the app (only read: the WAV goes to out_wav)."""
    return _to_mono16k(ffmpeg, meeting_tracks(meeting_dir), out_wav, mode, meeting_dir)


def write_json(path: str, data) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(data, fh, ensure_ascii=False, indent=1)

"""One pyannote diarization of a 16 kHz mono WAV with the app's worker code (worker.py), for
bench_diar.py. Runs in the diarization environment (ml-venv for pyannote 3.1, diar-community1-venv
for community-1); PYANNOTE_MODEL picks the pipeline, HF_TOKEN gives the token for its first download.

  python diar_once.py <in.wav> <out.json> [num_speakers]
"""
import json
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))

import worker as w  # noqa: E402  (blocks NeMo, loads torch)


def main():
    wav, out = sys.argv[1], sys.argv[2]
    num = int(sys.argv[3]) if len(sys.argv) > 3 and sys.argv[3] else None
    pipe = w.get_diar(os.environ.get("HF_TOKEN", ""))
    kwargs = {"num_speakers": num} if num else {}
    with w.torch.inference_mode():
        ann = pipe(w._audio_input(wav), **kwargs)
    ann = getattr(ann, "speaker_diarization", ann)
    segs = [{"start": float(t.start), "end": float(t.end), "speaker": lbl} for t, _, lbl in ann.itertracks(yield_label=True)]
    with open(out, "w", encoding="utf-8") as fh:
        json.dump({"segments": segs, "model": w.DIAR_MODEL, "device": w.DEVICE}, fh)


if __name__ == "__main__":
    main()

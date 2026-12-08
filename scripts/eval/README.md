# Phase 3 evaluation: speech models, chunking, speaker detection

Tools to compare the engines on the user's own meetings before any default changes. No data is kept
in the repository: the set lives outside it (it holds real conversations).

- `HOWTO.ru.md`: how to record and prepare the set (in Russian, for the user).
- `CRITERIA.md`: the win criteria, written before any result; the same thresholds are code in
  `src/main/eval/criteria.ts`.
- `ml/eval/run_asr.py`: recognition of every excerpt with one configuration, through the worker's own code.
- `ml/eval/bench_diar.py`: one speaker engine over whole meetings: turns, time, peak RAM and video memory.
- `scripts/eval/score.ts`: metrics and verdicts with the app's own code, written to `report.md`.
- `scripts/eval/make-excerpt.ts`: cuts an excerpt out of a meeting folder and drafts its reference.

## Folder format

```
<set>/
  excerpts/
    <id>/                      one excerpt, 10-15 minutes
      excerpt.json
      mic.flac                 the microphone track of the excerpt (any of .flac .wav .ogg .mp3 .m4a)
      system.flac              the meeting track of the excerpt
      mixed.flac               only when there are no separate tracks (a live meeting recorded as one)
      reference.json
```

`excerpt.json`:

```json
{
  "id": "headphones-1",
  "condition": "headphones",
  "language": "ru",
  "source": { "meeting": "2026-12-10_10-00-00", "offsetSec": 1800, "speakers": 4 },
  "terms": ["1С", "ЗУП"],
  "draft": false
}
```

- `condition`: free text, used to group the report (headphones, speakers, it-terms, long, live, quiet).
- `source.meeting`: the meeting folder name under the records folder, `offsetSec`: where the excerpt
  starts in it, `speakers`: how many people really spoke in the whole meeting (for the speaker count
  check). Needed only for the speaker benchmark.
- `terms`: extra terms written without Latin letters (every word with a Latin letter is a term anyway).
- `draft: true` until the reference is proofread; drafts are skipped.

`reference.json`: the proofread text as speaker turns, times in seconds from the start of the excerpt:

```json
{ "turns": [ { "start": 0.0, "end": 7.4, "speaker": "me", "text": "Открой задачу в Jira." },
             { "start": 7.4, "end": 15.0, "speaker": "Анна", "text": "Да, сейчас." } ] }
```

- `me` is the user (the owner of the microphone); other speakers by any stable name.
- A new turn at every change of speaker; times to about half a second are enough (words are matched
  to turns, not to exact word times). Overlapping speech: two turns that overlap.
- Text as a person writes it: punctuation and case do not matter (they are removed for scoring),
  numbers in digits, product names in their own spelling (Jira, 1С, Kubernetes).

## Running

With Cadence closed (one GPU model at a time) and `%APPDATA%\transcriber` environments the app built:

```
:: recognition, one line per configuration
set PY=%APPDATA%\transcriber\onnx-gpu-venv\Scripts\python.exe
%PY% ml\eval\run_asr.py --set D:\cadence-eval --out D:\cadence-eval\results --model parakeet-v3 --chunking fixed
%PY% ml\eval\run_asr.py --set D:\cadence-eval --out D:\cadence-eval\results --model parakeet-v3 --chunking vad
%PY% ml\eval\run_asr.py --set D:\cadence-eval --out D:\cadence-eval\results --model gigaam-v3-e2e
%PY% ml\eval\run_asr.py --set D:\cadence-eval --out D:\cadence-eval\results --model parakeet-ultra --chunking vad
%APPDATA%\transcriber\onnx-next-gpu-venv\Scripts\python.exe ml\eval\run_asr.py ... --model gigaam-v4-e2e
:: CPU rows: the CPU environment, fp32 and int8
%APPDATA%\transcriber\onnx-venv\Scripts\python.exe ml\eval\run_asr.py ... --device cpu --model gigaam-v3-e2e --quant int8

:: speakers, whole meetings (plus the file longer than 3 h)
python ml\eval\bench_diar.py --engine pyannote-3.1 --python %APPDATA%\transcriber\ml-venv\Scripts\python.exe --set D:\cadence-eval --records <Records> --out D:\cadence-eval\results --meeting <3h+ meeting folder>
python ml\eval\bench_diar.py --engine community-1 --python %APPDATA%\transcriber\diar-community1-venv\Scripts\python.exe ...
python ml\eval\bench_diar.py --engine nemotron --nemo-speech <...>\nemo-speech.exe --model-dir %APPDATA%\transcriber\nemo-speech-models ...

:: metrics and verdicts
node node_modules/vite-node/vite-node.mjs --config vitest.config.ts scripts/eval/score.ts --set D:\cadence-eval --out D:\cadence-eval\results
```

The environments appear once the matching choice was used in Settings, Experimental engines (or once
"By speakers" ran with that engine). `HF_TOKEN` must be set for the first download of a gated pyannote
model. The baseline of the verdicts is `parakeet-v3-fp32-fixed-gpu` and `pyannote-3.1-mixed`
(`--baseline`, `--diar-baseline` to change).

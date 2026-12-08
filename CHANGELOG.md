# Changelog

All notable changes to **Cadence** are documented here.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.4.6] - 2026-12-08

### Fixed
- **A key with no key code no longer breaks a held Ctrl+Win.** Some programs send such a key (for
  example to keep the Start menu shut when Win is released); while Ctrl+Win was held it counted as
  "another key", the press was taken for another shortcut and did not fire.
- **The empty-transcript hint no longer names Parakeet v3 and the GPU** whatever the chosen model;
  it says speech is recognized locally on this computer. The speaker-detection warm-up no longer
  logs a misleading "check the HF token and the license" warning before the model is downloaded.

### Added
- **main.log tells why a hotkey press did nothing.** A stop press of a first dictation right after
  the app started was seen to do nothing, twice, with no line in main.log. Now main.log says when
  the app's main thread was busy for over a second (hotkeys wait then), when a key event reached
  the app late, when another key broke a held Ctrl+Win, and, for a two-modifier chord, the recent
  modifier presses whenever they are more than the one press that fired (modifier keys by name,
  other keys only counted, never which).

## [0.4.5] - 2026-12-08

### Fixed
- **A dictation hotkey no longer ignores presses for up to 10 s after a missed key-up.** When the
  key hook misses the release of some key, that key counts as held, and a chord such as Ctrl+Win did
  not match until the key was forgotten after 10 s (seen: two presses to stop a dictation did
  nothing, the third worked). Now, when all keys of a chord go down while other keys still count as
  held from before it and have been silent for 2 s, those keys are taken as released and the press
  works. A key pressed on purpose just before the chord, or one that keeps repeating, still blocks it.
  main.log gets a line for such a press (modifier keys by name, other keys only counted, never which),
  and a press of a two-modifier chord after presses that did not fire logs the recent modifier keys,
  to tell a missed key-up from presses the hook never saw.

## [0.4.4] - 2026-12-08

### Changed
- **Dictation shows the speech model loading, and when it is ready.** A press while the model is
  unloaded (after a cold start or the idle unload in Settings) used to show only a small "Loading
  model…" line, which read as "wait". The audio is recorded from the press all the same, so the
  overlay now says "Speak, the model is loading" with a spinning ring around the icon (the level
  bars inside keep reacting to the voice), and when the model has loaded a green ring flashes with
  "Model ready" for a moment. A dictation stopped before that still shows "Loading model…" under
  the spinner of the recognition.

## [0.4.3] - 2026-12-08

### Fixed
- **Notes no longer hang on a model that thinks without end.** On a long meeting DeepSeek V4.1 Flash
  could think in a loop for 7 minutes (100,000-130,000 tokens, paid) and stop at its output limit
  without a word of notes. While no answer text has come, the thinking may now run to about 90,000
  characters or 4 minutes from its first piece; past that, or when the whole output limit went on
  thinking, the notes are asked for once more with the thinking off (DeepSeek thinking.type
  "disabled", OpenRouter reasoning.effort "none", Mistral and custom servers reasoning_effort
  "none"). If that fails too, the error says the model thought too long (or that the reply was cut
  off). While the model thinks, the notes show "The model is thinking" instead of 0 %. main.log gets
  one line with the size and time of the thinking, never its text.

## [0.4.2] - 2026-12-08

### Fixed
- Russian interface: the last English words about notes are translated (the "make notes" button,
  the LLM section description, the notes prompt heading and the automatic notes switch).

## [0.4.1] - 2026-12-08

### Fixed
- **Meeting notes show again.** In 0.4.0 (Electron 45, Chromium 156) the page was no longer allowed to
  fetch notes.md through the app's tmedia:// scheme, and the notes box showed the invitation to make
  notes although they were saved. Notes are now read through the main process. If they cannot be
  read, the box says so and where the file is, instead of offering to make them.
- The notes texts no longer name DeepSeek whatever provider is chosen; in Russian the Notes button and
  the notes heading are translated.

## [0.4.0] - 2026-12-08

### Added
- **"Record all output devices" (off by default, Settings, Recording).** The meeting track records
  what every app plays on any output device (Windows process loopback), not only the Windows default
  output, so switching headphones or a call that plays on the communications device no longer loses
  the other side. Cadence's own sound is left out. Whether Windows granted the mode is read from the
  track itself; where it is not available, the default output is recorded as before, with a warning
  and a line in main.log. Known limits, also in the setting's hint: the new Teams desktop app records
  as silence in this mode, notifications are recorded too, and a recording started while nothing
  plays can lose the meeting track after about 12 seconds (it is then opened again, the gap filled
  with silence). The re-open on device changes and the track warnings stay on as a safety net. The
  level check in Settings uses the same mode.
- **Your own OpenAI-compatible server as the LLM provider** (Settings, LLM provider, "Custom
  (OpenAI-compatible)"): Ollama, LM Studio, llama.cpp, vLLM or any service that speaks the OpenAI
  chat API, for notes, titles, dictation polish and translation. Fields: the server address (for
  example http://localhost:11434/v1; /v1 is added to a bare address), the model id ("Choose model"
  lists the server's models), an optional key (stored like the other keys: the window sees only its
  last 4 characters) and the server's context in tokens (4096 by default, what Ollama and LM Studio
  use unless it is raised). No key is required and none is checked. Requests to it get long time
  limits (15 minutes, 30 for notes). Before a request the text is counted roughly in tokens, and a
  text longer than the context is not sent: the error says how long it is and what to raise
  (Ollama would cut it from its beginning without a word). Titles and polish ask the model not to
  think first (reasoning_effort "none" and enable_thinking false; a server that refuses those
  fields is asked again without them), and thinking a model writes into its answer in <think> tags
  is left out.
- **Experimental engines (Settings, Experimental engines; all off by default).** Candidates to be
  tested on real meetings before any default changes. The defaults stay Parakeet v3, blind 120 s
  chunks and pyannote 3.1.
  - **Speech model:** "Russian and English (GigaAM-v3)" next to the multilingual Parakeet v3, and two
    test builds: GigaAM-v4 (onnx-asr from its git commit 685bfb2, in a separate environment) and
    Parakeet Ultra (an unofficial ONNX export at a pinned revision, CC BY 4.0). End-to-end GigaAM only
    (punctuation, case, digits). Words are read from GigaAM's 40 ms timestamp grid; a dictation still
    gets one clean line of text.
  - **Cutting long audio in pauses:** Silero VAD (through onnx-asr) cuts recordings only in pauses,
    in segments of at most 24 s with 200 ms of padding and a 500 ms pause; a segment unfinished at the
    end of a 120 s window is recognized with the next window, so no word is cut. The model is locked
    per batch of segments, so a dictation does not wait for a whole window. Broken empty segments of
    onnx-asr 0.11 are dropped. A dictation short enough for one call is recognized whole, as before.
  - **int8 weights on the CPU** for the speech model.
  - **Speaker detection:** pyannote community-1 (pyannote.audio 4.0.7 in its own pinned environment,
    embedding batch of 4 against its video memory spike) and Nemotron 3 Diarization (NVIDIA's
    prebuilt nemo-speech 0.3.1, downloaded once and checked against its published SHA-256). All engines
    share one word attribution path: turns of one speaker up to 1 s apart are joined, speakers with
    under 8 s of speech are merged into their nearest neighbour, and the chosen number of speakers is
    applied by merging labels after detection. Nemotron hears only the meeting track when "Me / Others"
    can be told from the two tracks; a meeting where it used all 8 speaker slots is marked
    (`speakerSlotsFull` in the transcript). If an experimental engine fails, finds no turn or one turn
    for the whole file, pyannote 3.1 runs instead.
- **Evaluation tools** (`scripts/eval`, `ml/eval`): word error rate, the share of Latin IT terms
  recognized and word-to-speaker attribution errors, computed with the app's own code, plus time,
  peak RAM and video memory, and speaker labels in the first and last hour. The win criteria are
  written down before any result (`scripts/eval/CRITERIA.md`), with a guide to preparing the test
  recordings and excerpts.
- `THIRD_PARTY_LICENSES.md`: licenses and attributions of the models and programs downloaded on first
  use, including OpenMDW-1.1 for Nemotron and CC BY 4.0 for Parakeet Ultra.

### Changed
- **Electron 45** (45.6.1, Chromium 156, Node 24) instead of the unsupported Electron 33: security
  fixes again. The clipboard calls are awaited (async since Electron 44), the renderer console is read
  in the new event format, a window that never gets "ready-to-show" (electron#54025) is shown after
  its page has loaded, the start-at-login entry no longer passes the removed openAsHidden (a minimized
  start stays the --hidden argument), and "Choose folder" opens at the current records folder instead
  of Downloads. `npm run dev` and `npm start` fetch the Electron binary first (`npx install-electron
  --no`), since the package no longer downloads it on install. CI runs on Node 24.
- **Paste and copy without PowerShell.** Dictation's Ctrl+V and read-aloud's Ctrl+C are sent from the
  app itself through the key hook library, with the same safety steps as before (release the held
  modifiers, wait about 80 ms, then a clean Ctrl+V). This drops a PowerShell start per paste (0.7-0.9
  s), so read-aloud starts almost a second sooner.
- **The clipboard comes back whole.** With "Restore clipboard" on, and after read-aloud's copy, every
  format is put back (an image, copied files, an Office range), not only its text; and nothing is put
  back over something you copied in the meantime.
- The global key hook runs only while a hotkey is on (dictation or read-aloud) or one is being set in
  Settings; with both off, no key or mouse event reaches the app.
- The meeting audio is kept flowing while the window is minimized: a constant, inaudible signal keeps
  the recorder's audio engine from being throttled.
- **The meeting screen stays light with long transcripts.** The window's shared state is split, so
  the recording timer no longer re-renders the open meeting, and its transcript re-renders only when
  the transcript, the speaker names or the playing segment change. The transcript renders only the
  segments near the visible part (a 30,000-word meeting stays smooth), and its rows are memoized. A click on a time still plays from there, and the segment the player
  is at is now marked. Notes progress reaches the window at most 4 times a second, and only when
  the whole percent changes. Find in page (Ctrl+F) sees only the segments on screen.
- The transcript's `engine` field names the speech model, and the cached recognition of a meeting is
  recognized again when the speech model or chunking changed since.

### Fixed
- **A cut-off reply no longer passes as finished text.** A reply that stopped at the model's
  output limit (finish_reason "length") is an error for titles, dictation polish and translation
  (the dictation then pastes the raw text, and the overlay says "reply cut off"). Notes cut off
  that way are kept, marked: a notice above them, and "truncated": true in meeting.json (API.md).
  A streamed reply that ends without [DONE] and without a finish_reason (the connection or the
  server broke off) is an error, and the notes are not saved.


## [0.3.0] - 2026-12-08

### Added
- **Automatic meeting titles (off by default).** With "Automatic titles" on (Settings, automatic
  processing), a meeting still named by its date gets a title naming its topic once its transcript is
  ready, or once its notes are, when notes are made after a recording. One short request to the LLM of
  the notes settings, in the meeting's language: the notes, or up to about 10,000 characters from the
  beginning, middle and end of the transcript, without its first minute. A recording with fewer than
  50 words keeps the date. Titles you typed are never replaced, and the folder name never changes (it
  stays the meeting's id for bots). On any error the date stays, and main.log gets the error without
  any text or title. A rename box opened before a title arrives and closed without typing changes
  nothing. Product names the speech engine spells out as words ("один эс", "зуп") come out
  in their proper form (1С, ЗУП, Битрикс24, Jira), and a title has no long dashes.
- **"Make the title again"** next to each meeting, and a small "auto" mark on titles made by the model.
- **"Name meetings without a title"** in Settings, a one-off for meetings recorded before: it first
  says how many meetings, which provider and which model, then sends one request at a time, can be
  stopped, and stops by itself after 3 failures in a row. Its progress stays visible when Settings is
  left and opened again; without an API key or a model it says so before asking anything.
- The meeting list shows the start time next to the day.
- The `language` field of meeting.json and of the transcript is filled in, from the words of the
  transcript (it was always empty).
- **Seeking in the player.** The player now jumps to any point of a long recording (the app answers
  the range requests a player makes), and a click on a time in the transcript plays from there.
- **"Me / Others" from the tracks (off by default, Settings, Recording).** A plain transcript of a
  call marks what you said into the microphone as "Me" and the rest as "Others", from how loud the
  microphone and meeting tracks are, with the echo of the meeting sound in the microphone measured
  and subtracted. Seconds instead of minutes, nothing to install. Where it cannot be told (a live
  meeting whose meeting track is silent, a silent microphone, no reliable echo estimate) the
  transcript stays one stream and main.log says why.
- **"Free speech model memory" (Settings, Recording):** stops the speech recognition engine after 10,
  15 or 30 minutes without use, giving back about 3.5 GB of video memory on the GPU. Off ("Never") by
  default: the next dictation would wait for the model to load.

### Changed
- **Deleting a meeting moves it to the Recycle Bin** instead of deleting it for good. Where the
  Recycle Bin cannot take it (a records folder on a network share), the app asks whether to delete it
  for good instead, with Cancel as the default.
- **A recording that is running or being saved is protected:** delete, transcribe, notes, title and
  rename are disabled for it. A meeting with a job running (transcript, speakers, notes or title)
  cannot be deleted until the job is done; renaming stays available. For a meeting whose meeting.json
  cannot be read, only Delete and Open folder stay available.
- **API keys no longer reach the window.** The settings page shows only the last 4 characters of a
  saved key (and of the Hugging Face token); a new key is pasted in to replace it.
- **The local API port must be 1024-65535.** The field refuses other values; a port that is taken or
  invalid turns the API off with a notification instead of failing silently.
- **Video memory on demand.** The speaker detection engine stops after 5 minutes without a job and
  frees the CUDA cache after each one; while it runs, a speech engine on the GPU that is not working
  is stopped to make room and started again afterwards when dictation is on.
- **Exact versions for the local engines.** The speech engine (CPU and GPU) and the speaker detection
  engine are now installed from fixed version lists (onnx-asr 0.12.0, onnxruntime 1.23.2 with its
  CUDA 12 set; pyannote.audio 3.4.0, torch 2.6.0, huggingface_hub below 1.0, numpy below 2) and
  marked with the list they were built from. An engine without a working install, or built from
  another list, is rebuilt from scratch at its next use; a working engine from an earlier version
  without the mark is kept as it is. nemo_toolkit is no longer installed.
- **uv ships with the app.** The installer and the portable build carry uv 0.12.12, checked by its
  SHA-256 before use, to build the local engines; the app no longer downloads and runs uv's install
  script from the internet.
- Autostart of the portable build points to the portable exe, not to its temporary unpacked copy.
- The notes prompt gets the date with the day of the week, in the language of the app (it was always
  Russian, without the weekday): deadlines like "by Friday" get the right date.
- The model shown next to Notes is the one notes will be made with.
- **A new default notes prompt in Russian.** With the app in Russian, the default notes prompt is a
  new one, checked on synthetic meetings (deadlines get their dates right). A prompt you edited is kept;
  other languages keep the general default.
- **The default DeepSeek model is `deepseek-flash`** (the current name; `deepseek-v4-flash` is a
  retired alias). Only for those who never picked a model. It thinks before it answers by default,
  so a reply can take longer.
- The verification flags (`--screenshots`, `--selftest-record`, `--selftest-transcribe`) work in an
  installed build only with `CADENCE_DEBUG=1` in its environment.

### Fixed
- **meeting.json changes are no longer lost.** Renames, speaker names, job statuses, notes, the end of
  a recording and the local API now change meeting.json one at a time: each reads the file again,
  changes only its own fields, and writes it atomically, trying again for about 1.5 s while Windows
  keeps the file locked (an antivirus scan, a bot reading it). Before, two changes at the same moment
  could undo each other, and a write could fail outright on a locked file.
- **A meeting.json that cannot be read is never overwritten.** Before, a cut-off or hand-edited file
  was replaced by a fresh record at the next change, losing its title and a bot's `processed` mark.
  Now the meeting shows "meeting.json damaged" with the reason, and nothing is written until the file
  is fixed. A file that cannot be read at all for the moment (another program holds it, a cloud file
  not downloaded yet, a drive or share not connected) shows "meeting.json not available" instead; the
  list is read again every 10 s while such a meeting is in it, and the local API leaves it out of
  `?processed=true` and `?processed=false`. Deleting a meeting while its drive is not connected now
  says so instead of reporting it deleted.
  Files with a byte order mark and UTF-16 files (Windows PowerShell 5.1 writes those) are read
  correctly.
- **The app always opens.** The window and the tray start first; a later part that fails to start is
  logged and reported in one notification, and a failure before the window shows an error message
  instead of leaving an invisible process that blocks the next start. A settings.json that cannot be
  read is kept as `settings.json.broken-<date>` and the settings are reset, with a notification (the
  API keys must be entered again). A broken dictation history file is set aside the same way, and if
  even that fails, dictation keeps working with a history kept in memory. Clearing the history also
  deletes such set-aside copies, since they hold dictated text.
- **A job started right after launch no longer races the cleanup of the previous run.** At startup
  the app fixes job statuses a crash left at "queued" or "running"; a transcription or notes started
  before that is done now waits for it, instead of having its temp audio deleted or its status reset.
- **An API key pasted with an invisible character works.** Spaces, line breaks and invisible
  characters (for example a zero-width space copied from a web page) are removed from a key when it
  is saved and when it is sent.
- **A transcript or title with "$&" or "{{title}}" goes into the notes prompt as it is.** Before, such
  text was expanded or filled in again by the prompt template.

### Removed
- **Noise suppression** (the DPDFNet step before recognition, off by default) and its setting. The
  `denoise-venv` folder an earlier version may have made in the app data is no longer used; it is
  left on disk.
- **Reloading settings.json changed by another program while the app runs.** The settings are read
  from the file at every use anyway; changed hotkeys now take effect at the next start.
- The unused `fluent-ffmpeg` dependency.

### Security
- **Local API:** no `Access-Control-Allow-Origin: *` any more, so web pages can no longer read your
  meetings through it; requests from web pages and requests to another host name (DNS rebinding) get
  403. POST needs `Content-Type: application/json` and a body of at most 64 KB; a body that is not
  JSON is refused with 400 (before, it marked the meeting processed). Meeting ids are checked
  everywhere (window and API): only `YYYY-MM-DD_HH-MM-SS`, so an id can no longer point outside the
  records folder. API.md lists the status codes. `GET /meetings` answers 500 when the records folder
  cannot be read, instead of an empty list.
- The window can no longer change the records folder or the ML Python path through the settings
  call (the folder changes only through its folder dialog), nor reach a stored key through a dotted
  settings name; the audio player serves only a file directly in a meeting folder.
- API.md: bots should re-read meeting.json right before marking a meeting and change only the
  `processed` fields; the title can change after a transcript is done, so the folder id is the key.

## [0.2.22] - 2026-12-08

### Fixed
- **Dictation with translation no longer leaves the model to guess which instruction wins.** The
  translate instruction was added after the prompt's closing "Transcript:" line, where the model
  expects the dictated text, while the default prompt says to keep the language of the input. With a
  prompt that also says not to follow instructions found in the dictation, Claude Haiku 5.5 left 4 of
  5 test translations untranslated. When the prompt ends with a short label line such as "Transcript:"
  or "Текст:" (followed only by the `{{text}}` slot, or in a prompt without the slot), the instruction
  now goes above that line; otherwise it goes at the end, as before. It also says that it overrides any
  instruction in the prompt about which language to write in. Plain polish sends the same prompt as
  before.

## [0.2.21] - 2026-12-07

### Fixed
- **"Key rejected" no longer shows up when the key is fine.** In 0.2.20 every HTTP 403 from the LLM
  provider was reported as a rejected API key. OpenRouter answers 403 when a content filter refused
  the text (its own, the upstream provider's, for example Alibaba's for some DeepSeek models, or the
  model's) or when a key spending limit is reached; a wrong key is 401. Such a refusal now reads
  "OpenRouter: content filter" under the dictation overlay, and the notification gives the provider's
  reason and suggests another model. Any other 403, including a guardrail you set up on the OpenRouter
  key, shows the provider's reason. The dictated text is still pasted without AI processing, as before.
- **A cut-off AI answer is no longer taken as finished.** A provider can report a failure inside a
  reply that already started: an error in the stream or next to the partial text (OpenRouter), a
  refusal by the model (finish reason "content_filter"), or a generation that broke off (DeepSeek's
  "insufficient_system_resource" and "aborted"). Before, dictation pasted the cut-off polish as the
  result, and the notes job saved cut-off notes as finished. Now dictation pastes the raw transcript
  with the right caption, and the notes job stops with the reason.
- **Mistral's reasoning models work for dictation and notes.** Their answer comes as a list of chunks
  with the model's thinking in front. Dictation polish and translation failed on it every time ("not
  processed by AI"), and notes lost their first words. Now the answer text is read from the list and
  the thinking is left out.
- **The log no longer gets your text from a moderation error.** OpenRouter's moderation error quotes
  the flagged part of the input (`flagged_input`); that field is now left out of main.log, and a
  model's refusal text is not put into the error message.
- **A track whose last audio could not be saved is marked as cut off.** When a write failed while the
  last audio was being flushed at Stop (for example the disk filled up just then), 0.2.20 described the
  track as complete. Now meeting.json gets the real end of the file (`endedAtSec`) and the error
  (`writeError`), and the badge says where the track is cut off.
- **The badge tells the truth when a file stopped during a device outage.** If a track's device went
  away and its file could no longer be written before the device came back, the badge said "cut off
  at" the moment of the write error and the outage disappeared. Now the track ends where the device went
  away, and the tooltip says both. A track whose device was missing from the start shows as not
  recorded. API.md explains how `writeError` and the last gap fit together.

### Changed
- The code that writes track health into meeting.json at every save moved from recording.ts into a
  module of its own with tests (`src/main/recording-files.ts`). Behavior is unchanged.

## [0.2.20] - 2026-12-07

### Added
- **Quit asks first when something would be lost.** Quitting while a meeting is being recorded or
  saved, or while a dictation is running, now shows a confirmation (Cancel is the default). After
  "Stop and quit" the meeting audio is saved within 10 seconds and finished at the next start, and the
  dictation's text recognized so far is copied to the clipboard and saved in the dictation history.
  When Windows shuts down or restarts during a recording or a dictation, the audio recorded so far and
  the dictation's text recognized so far are kept too.
- **Unfinished recordings are repaired at startup.** A recording cut short by a crash, a power loss, a
  Windows shutdown or a quit during the save is finished at the next start: real duration, FLAC files,
  no leftover WAVs. Until that is done, Start is disabled, and the window and the tray show "Restoring
  an unfinished recording…".
- **Long dictations in toggle mode.** A dictation started with a toggle hotkey now runs for up to 60
  minutes: it is recognized in 4.5-minute pieces while you keep talking, and the pieces are joined in
  order. Hold mode still stops after 5 minutes. In the last 30 seconds before either limit the overlay
  counts down.
- **The speech model loads at launch for people who dictate.** When dictation is on and was used in
  the last 14 days, the recognition model loads a few seconds after Cadence starts, so the first
  dictation after boot does not wait for it. From then on it holds about 3.5 GB of video memory on the
  GPU, or a few GB of RAM on the CPU.
- **Recording problems are reported.** The tray warns when the disk is nearly full at Start, when the
  audio can no longer be written (for example a full disk), and when the audio capture crashed (the
  recording is then saved with what it got). Messages raised within a few seconds of each other are
  shown in one notification.
- **Live meters while recording.** Two small meters (Microphone, Meeting) under the record button show
  that both tracks receive sound, and the tray tooltip shows the levels.
- **Warnings when a track is not recording.** A banner in the window and one tray notification per
  problem and recording: a track did not open or was disconnected, the selected microphone did not
  open and the default one is recorded instead, no sound from the microphone for 15 seconds, or no
  meeting audio for 3 minutes (90 seconds while you keep talking). The banner goes away when the
  problem is gone.
- **Each recording says which tracks worked.** meeting.json gets the optional `audio.tracks` field
  (documented in API.md). The meeting list and the meeting view show "Microphone not recorded",
  "Meeting audio not recorded", "Recorded with the default mic", or where a track cut off, dropped out or
  could not be written any further (for example a full disk). The marks are kept when Cadence quits during
  a recording or Windows shuts down; after a crash or a power loss they are missing.
- **Recording follows device changes.** When the Windows default output or microphone changes during
  a recording (headphones plugged in or out, a Bluetooth headset connecting) or a device disappears,
  Cadence re-opens that track within a few seconds. The gap is filled with silence, so both tracks stay
  aligned. Before, the meeting audio stayed on the old device and recorded silence after a switch.
- **A warning when calls play on another device.** Windows has a default device and a default
  communications device. When they differ, a call may play on a device Cadence does not record, so
  Cadence warns at Start and in Settings: "Calls may play on X, but Cadence records Y".

### Changed
- **Clear reasons when the AI step fails.** When the provider refuses a request (for example DeepSeek's
  402 "insufficient balance", a rejected key, a rate limit, a server error or no connection), a
  dictation still pastes or copies its text without AI processing, a short reason appears under the
  overlay icon, and the full reason comes as a notification. Meeting notes show the same messages. A
  long dictation goes to the AI in parts, and a part that fails keeps its raw text.
- **Hotkeys that overlap.** A toggle hotkey made of modifier keys only, such as Ctrl+Win, now fires
  when the keys are released, and not at all when another key joined: Win+Ctrl+Left switches the
  desktop without starting a dictation. When one hotkey contains another (Ctrl+Space and
  Ctrl+Alt+Space), the longer one wins. Settings rejects a hotkey that is already in use, and Esc
  cancels the key capture.
- **"Saving the recording…" instead of "Stopping…".** While a recording is being saved, the tray and
  the record button now say "Saving the recording…".

- **The selected microphone falls back to the default one.** If the selected microphone is missing or
  busy, Cadence records the default microphone and says so. Before, the microphone track stayed
  silently empty. Dictation and the level check in Settings use the same fallback, and a dictation
  recorded with the default microphone says so under the overlay icon.
- **"Recording" means audio is arriving.** A start switches to "recording" only once a real track
  delivers sound. If the capture does not answer, the start is cancelled with a message instead of
  recording nothing.
- **Device settings show what is really recorded.** The output device picker, which never had any
  effect, is replaced by a line naming the system audio device (the Windows default output), and the
  microphone list shows which devices "Default" and "Communications" stand for.
- **System audio is captured by Electron itself.** The electron-audio-loopback package is gone: one
  display-media handler, registered at startup, provides the loopback of the default output.

### Fixed
- **A stale result can no longer end a new dictation.** Every piece of dictation audio carries its
  session, so a late, empty result of an earlier dictation can no longer end, overwrite or paste into
  the current one. A press within 3 seconds after a dictation stopped by itself is ignored: it was
  meant to stop that one.
- **Saving a recording can no longer hang or fail silently.** A failure to write the audio is caught
  and reported, recordings longer than about 12 hours (4 GB) are kept, and a FLAC or mix step that
  hangs is stopped after a time limit instead of blocking the save.
- **A crash of the capture window during a dictation.** The dictation now ends at once with the text
  recognized before the crash and a notice that the rest was not recorded. Before, the overlay went
  on showing "recording", and up to an hour of speech ended as a clean "done" with only part of the
  text, or none, pasted.
- **A dictation pressed before Cadence is ready.** A dictation hotkey pressed while the capture window
  is not ready (in the first seconds after launch, or right after that window crashed) now shows
  "Capture unavailable" at once. Before, nothing was recorded and the press ended as an empty result
  or, 15 seconds after the release, as "No audio came from the microphone".
- **A start that never got any audio leaves no meeting behind.** When the capture does not answer or
  both devices fail to open, the empty folder is removed instead of listing a meeting with the seconds the
  start took as its length.
- **Stop works on a slow start.** The window's Stop button, offered after 4 seconds of starting, now also
  cancels a start that is still preparing, as the tray's Stop does.

## [0.2.19] - 2026-12-07

### Added
- **Partial transcripts are marked.** Recognition works in 2-minute pieces. When some of them fail, the
  transcript is still saved, but a notice above the text now says which parts are missing (for example
  "2 of 37 pieces failed: 4:00-6:00"), and the meeting list shows an amber marker. Before, failed pieces
  were skipped silently. Notes made from such a transcript are marked too. The new `partial` field is
  documented in API.md.
- **Failures now reach the log.** Microphone and system-audio start errors (with the device and the exact
  error), every step of saving a recording, the recognition engine's output around a failure, setup
  errors, errors in the app window and window crashes are written to main.log. Before, most of them were
  lost in the installed app, so empty microphone tracks and a stalled save could not be explained.

### Changed
- **Truthful GPU status.** The "recognition runs on the CPU" warning now appears only when GPU mode is on
  and the model really loaded on the CPU, and it names the actual cause (CUDA did not start) instead of
  claiming that no NVIDIA GPU was found. Before, the status was read before the model had loaded, so a
  CUDA failure during loading went unnoticed.
- **A silent recording no longer gets an empty "done" transcript.** If nothing at all was recognized, the
  transcript shows "No speech was recognized: the recording is empty or silent." and automatic notes are
  skipped.

### Fixed
- **Saving a recording is safer.** The WAV files are deleted only after meeting.json points at the FLAC
  files, so quitting during the save no longer leaves a meeting pointing at deleted audio. A rename made
  while the recording was being saved is kept. While a recording is being saved, the tray shows
  "Stopping…" instead of a Start item that did nothing.
- **Start and stop edge cases.** A Stop pressed while a recording is starting cancels it cleanly and
  releases the microphone. The start/stop safety timers no longer act on a newer recording. A failed
  start no longer leaves an empty 0:00 meeting behind. If the recording window crashes, the recording is
  saved and the window reloads, instead of every later recording coming out empty.
- **Read-aloud follow-ups.** A read-aloud cut off midway is now logged with its cause, and a read-aloud
  environment broken by an interrupted update repairs itself on the next use.

## [0.2.18] - 2026-12-07

### Fixed
- **Read-aloud stopped working (HTTP 403).** Since October 2026 Microsoft's speech service rejects
  edge-tts 7.2.x. Cadence now requires edge-tts 7.4.2 and upgrades an existing read-aloud environment
  automatically on start: it used to check only that the module imports, so old environments were never
  updated. A failed read-aloud now shows the error icon in the overlay and writes the reason (the
  edge-tts error output) to the log.

## [0.2.17] - 2026-12-07

### Changed
- **New OpenRouter model picker.** "Choose model…" opens a full-size window with the whole OpenRouter
  catalog (several hundred models): search by name or ID, a "Free only" filter, price per 1M tokens and
  context size for every model, keyboard navigation (arrows, Enter, Esc). The current model is
  highlighted on open; OK saves the choice. The model ID can still be typed by hand, and browsing the
  catalog no longer needs an API key. The old dropdown only ever showed models matching the text already
  in the field, so with a model set it showed just that one and could not be scrolled.

### Fixed
- **Transcriptions stuck "in progress" forever.** If the app was closed or restarted while a
  transcription was running, the recording stayed marked as running: spinner forever, buttons disabled,
  no way to start it again. On startup Cadence now detects these interrupted jobs: it restores the
  previous result if one exists, otherwise marks the job "Interrupted (the app was closed). Run it again.", and removes the
  leftover temporary audio.
- **Transcriptions failed after exactly 5 minutes ("stream lost" → "terminated").** The app's HTTP
  client silently dropped any request the recognition engine was quiet on for 5 minutes (busy with
  other jobs, downloading the model, clustering speakers), took that for a crash, killed the healthy
  engine and started over, which hit the same limit again. Engine requests no longer have that hidden
  limit, and the engines send a heartbeat during long silent steps.
- **Starting many transcriptions at once crashed the engine.** All jobs were sent to the recognition
  engine simultaneously; on long recordings it ran out of memory, and the automatic restart then
  started several engines that killed each other. Transcriptions now run **one at a time** (the rest
  show "Waiting in queue…"), and a crash triggers a single clean restart.
- **Very long recordings (several hours) used a lot of memory.** The engine now reads audio piece by
  piece instead of loading the whole file, and a recording where nothing could be recognized reports an
  error instead of an empty transcript.
- A recognition engine that stops responding is now detected (no progress for 10 minutes) and
  restarted, instead of a hard 1-hour limit that could cut off legitimately long jobs. Engine crashes are
  now written to the log with the reason.

## [0.2.16] — 2026-06-17

### Fixed
- **Couldn't delete a recording that had been played ("file in use").** The built-in audio player kept
  the recording's audio file (e.g. `mic.flac`) open, so deleting the recording — from the app, or even
  by hand in Explorer — failed with "file in use" on Windows. Cadence now releases the audio file
  handle when you leave a recording's player and again right before a delete, and the delete retries
  briefly in case the OS frees the handle a moment later.

## [0.2.15] — 2026-06-16

### Added
- **Diagnostic logging for "wrong API key" reports.** The log now records, at startup, the exact
  settings file + data directory the app is using (and the loaded API-key tail), and on every LLM
  request the provider, model, and key tail (last 4) actually sent. This pinpoints cases where a
  stale instance or a mismatched data dir caused an old key to be used — turning a confusing "!" into
  a one-line answer in the log.

## [0.2.14] — 2026-06-15

### Fixed
- **A lingering old instance could keep using a stale API key (or hotkeys).** If an out-of-date app
  instance survived an update (e.g. it wasn't fully closed), it kept the previous settings — including
  an old API key — in memory and could still handle the global dictation hotkeys. So dictation + AI
  would send the *old* key and fail with a 401 even though Settings (and disk) already showed the new
  one — which looked like "the app reverted my key after a build." Cadence now watches `settings.json`
  and reloads live whenever another process changes it, so the active API key and hotkey bindings
  always match what's saved. (The key is also read fresh from settings on every request.)

## [0.2.13] — 2026-06-15

### Changed
- **Clearer message when the LLM provider rejects your API key.** A 401/403 from the provider used
  to surface as a raw `provider API 401: {…}` blob in the dictation overlay — easy to misread as a
  generic glitch. It now shows a plain, actionable message ("API key rejected by {provider} ({status})
  — check it in Settings → LLM provider") for both dictation polish/translate and meeting notes; the
  raw provider response is still written to the log for diagnosis.
- **Settings → LLM provider now shows the last 4 characters of the saved API key** (`✓ Saved · …1234`),
  so it's always clear which key is actually active even though the field is masked.

## [0.2.12] — 2026-06-15

### Fixed (privacy)
- **Dictation could leave the microphone recording in the background.** A race between the
  asynchronous mic-capture *start* and an immediate *stop* (e.g. a quick start→stop double-press,
  common when "warming up" the model) could orphan the capture: it kept recording — even through a
  later meeting — and then dumped everything to the LLM on the next hotkey press. Fixed three ways:
  a stop during an in-flight start now aborts the capture (no orphan); a new dictation always starts
  a fresh capture instead of reusing a stale one; and the recorder enforces a hard duration cap so
  the mic can **never** keep recording in the background. Audio that arrives without an active
  dictation session is discarded. (Dictation only ever captures between your start and stop — it
  does not listen continuously.)

## [0.2.11] — 2026-06-10

### Added
- **Noise suppression before recognition (optional).** A new **Noise suppression** toggle in
  Settings → Recording cleans background noise from the audio before speech recognition — for
  **dictation** and **meeting transcription** (diarization still runs on the raw audio, since
  denoising can blur speaker cues). It uses **DPDFNet** (DeepFilterNet2 + dual-path RNN), an ONNX
  model that runs **on the CPU** (no GPU, no PyTorch); it's set up on first use. **Off by default**:
  it helps in noisy rooms but has little effect on already-clean audio (e.g. digital calls), and
  adds processing time on long meetings (~5× realtime on CPU). Apache-2.0 licensed.

## [0.2.10] — 2026-06-10

### Added
- **"✓ Saved" indicator next to the API key.** The key field saves automatically as you type (there
  is no Save button by design) — a green "✓ Saved" now appears whenever a key is stored, so you can
  be sure it persisted.

### Fixed
- **API keys are trimmed.** A key pasted from a web page often carries a trailing space or newline,
  which the provider then rejects as "invalid" (HTTP 401). Keys are now trimmed both on input and
  when sent, so a stray space no longer breaks meeting notes / dictation polish.

## [0.2.9] — 2026-06-09

### Fixed
- **Dictation now tells you when AI polish/translate was skipped.** With no LLM API key set (or if
  the call fails), dictation falls back to the raw recognized text — but it used to do so silently,
  so the result looked like the AI had just done a poor job. It now shows an alert with the reason
  (e.g. "No API key — Settings → LLM provider"). **Set an API key to actually get polished output.**

### Changed
- **Longer dictation limit (2 → 5 min)** so a long hold isn't auto-cut mid-sentence.
- **Read-aloud/dictation overlay** is more resilient — it re-syncs its state if the overlay window
  reloads, and now logs its show + on-screen position to help diagnose a missing popup.

## [0.2.8] — 2026-06-09

### Fixed
- **Dictation hotkey could get "stuck" and then fire on every keystroke.** If a global key-up was
  missed while holding the dictation hotkey (e.g. Ctrl+Space), the key stayed "pressed", and then
  any other key (Backspace, etc.) flipped the chord match — starting and stopping a dictation cycle
  on every keystroke (a burst of empty results). The hotkey now stays active only while its keys are
  actually held (extra keys are ignored instead of toggling it), and releasing the chord force-clears
  any stuck key so the next press starts clean.

## [0.2.7] — 2026-06-07

### Changed
- **Transcripts are split into sentence-sized, time-stamped lines** instead of one giant block for a
  long continuous monologue. A running utterance now also breaks at a sentence end (once it's a
  readable length), so you can scan and jump by sentence. No effect on recognition speed — it's only
  how the recognized words are grouped afterwards.

### Added
- **Read-aloud voice picker.** Settings → Read-aloud has a new **Voice** dropdown with female/male
  options per language (e.g. Russian Светлана / Дмитрий / Дарья). "Auto" keeps the per-language
  default; a chosen voice is used only when it matches the language being spoken (so an English
  passage is never read by a Russian voice).

## [0.2.6] — 2026-06-07

### Added
- **Progress bars for "By speakers" and Meeting notes** (like transcription has). Diarization now
  streams real per-step progress (segmentation → embeddings) as a live %, and notes generation
  streams the LLM response and shows a moving %. (The notes % is an estimate — an LLM call's final
  length isn't known up front — so it fills toward ~95% and snaps to 100% when the answer ends.)

### Fixed
- **Windows shows the app as "Cadence", not "Transcriber".** The Start-menu / search shortcut was
  still labelled "Transcriber"; it now matches the product name. Settings and downloaded models are
  untouched — only the display label changed.

## [0.2.5] — 2026-06-06

### Added
- **Choose the number of speakers for "By speakers".** A selector next to the button lets you pin
  the count (Auto / 2 / 3 / 4 / 5 / 6). On Auto, pyannote can over-split a 1-on-1 call into several
  "speakers" when the mic also picks up the other side (recording on speakers rather than
  headphones); setting the real number makes the result match the actual people.

## [0.2.4] — 2026-06-06

### Fixed
- **"By speakers" (diarization) no longer crashes.** On longer meetings it would spin for
  ~10 minutes and then fail with "fetch failed". Root cause: the diarization worker still
  imported NVIDIA NeMo at startup — a leftover, since speech recognition moved to ONNX back in
  0.1.9 — and pyannote transitively pulls NeMo in as well; the torch + NeMo native combination
  segfaults on Windows (a hard crash, not an out-of-memory or a slow run). The worker no longer
  touches NeMo at all, so diarization runs cleanly (verified end-to-end: an 84-minute meeting is
  diarized in ~2.5 min on an 8 GB GPU, peak ~4.3 GB).

## [0.2.3] — 2026-06-06

### Fixed
- **"Redo" on the transcript actually re-runs recognition again.** In 0.2.2 it instantly reused the
  cached result and looked like nothing happened. The ASR cache is now reused only by **"By
  speakers"** (diarization) — where skipping a second recognition pass is the whole point — while
  the plain transcript (and Redo) always re-runs ASR and refreshes the cache.
- **Meeting notes no longer fail with a timeout on long meetings.** A long transcript makes a large
  prompt; the LLM request timeout was raised (3 → 10 min) and, if it still times out, the error now
  explains the likely cause (transcript too long / slow provider) instead of a cryptic message.

## [0.2.2] — 2026-06-06

### Changed
- **"By speakers" no longer re-transcribes.** The speech-recognition result is cached per meeting,
  so adding speaker labels (or "Redo") reuses the existing transcription and only runs the
  diarization step — instead of repeating the slow ASR pass. (Speech recognition is the slow part,
  especially on CPU; diarization alone is much quicker.)

## [0.2.1] — 2026-06-06

### Changed
- **Transcription now always works on a single mixed stream** — the whole conversation on one
  timeline — instead of the mic and meeting-audio tracks separately. Splitting by track was only
  reliable with headphones; when the mic also picked up the other side it produced overlapping,
  out-of-order text. The plain **Transcript** is now one clean chronological stream. To label who
  said what, use **By speakers** (diarization), which runs on that same mixed stream. (Recording
  still keeps the separate mic/meeting tracks — for playback in the audio player.)

## [0.2.0] — 2026-06-06

### Fixed
- **Transcript now reads in the correct order.** Tracks are interleaved turn-by-turn by timestamp
  instead of shown as two big per-track blocks. And when the mic also picked up the other side
  (recording on speakers, not headphones — both tracks then contain the whole conversation), the
  transcript automatically collapses to a single chronological stream instead of a confusing
  "me answering myself" split. For true speaker separation in that case, use **By speakers**
  (diarization) or record with headphones.
- **Long transcripts scroll in a fixed window** (max height) instead of growing the page endlessly.
- **LLM model is remembered per provider.** Switching DeepSeek ↔ OpenRouter ↔ Mistral no longer
  leaves the previous provider's model behind — each keeps its own (mirrors the per-provider API keys).
- **OpenRouter model picker is discoverable.** After *Get models*, the list opens automatically and
  the field shows a ▾ chevron so it's clear you can click to choose a model.

## [0.1.9] — 2026-06-05

### Changed
- **GPU mode now runs the ONNX engine on your GPU — ~7× faster, all-ONNX.** Transcription is now a
  single engine (ONNX Parakeet) with a **CPU / GPU** switch in *Settings → Recording*. **GPU** uses
  `onnxruntime-gpu` and is ~7× faster than CPU on long meetings (an 84-min file goes from ~8 min to
  ~1 min; benchmarked on an RTX 2070 SUPER: ~1.5 s vs ~11 s per 120-s chunk). The first time you
  switch to GPU it downloads the CUDA libraries (~1.8 GB). NeMo/PyTorch is no longer used for
  transcription at all — it's kept only for **speaker diarization** ("By speakers"). Your previous
  choice is migrated automatically (lightweight → CPU, fast → GPU).
- **The progress bar now also works in GPU mode** (both CPU and GPU stream per-chunk progress).

### Fixed
- **Corrected a wrong earlier finding that "ONNX on the GPU gives no speedup."** That measurement was
  a *silent CPU fallback* — onnxruntime couldn't load CUDA (a missing `cublasLt64_12.dll`), so it
  quietly ran on the CPU and looked identical. With CUDA actually bound, ONNX on the GPU is ~7× faster.

## [0.1.8] — 2026-06-05

### Changed
- **The speech-recognition toggle is now labeled by what you get: CPU / GPU** (instead of the
  internal engine names NeMo/ONNX). **CPU** = the lightweight default — no GPU or PyTorch needed,
  great for short clips and dictation. **GPU** = much faster on long meetings, but needs an NVIDIA
  GPU and a larger one-time download. (Under the hood CPU = ONNX, GPU = NeMo; ONNX on a GPU gives no
  speedup — its decoder is CPU-bound — so the toggle exposes the choice that actually matters.)

### Added
- **A real percentage progress bar while transcribing on CPU.** The CPU engine streams its
  per-chunk progress, so long recordings show a live `0 → 100 %` bar instead of an open-ended
  spinner. (GPU transcription finishes in seconds, so it keeps a simple spinner.)

### Removed
- The "ONNX runs on the CPU" notice on the meeting view is gone — it was redundant on the default
  path. A warning now appears only in the genuinely-wrong case: **GPU** mode selected on a machine
  with no NVIDIA GPU (where it silently falls back to a slow CPU run).

## [0.1.7] — 2026-06-05

### Changed
- **ONNX is now the default speech-recognition engine.** New installs transcribe out of the box
  with the lightweight ONNX engine — no PyTorch/CUDA download, a much smaller and faster first-run
  setup, and none of the NeMo Windows crashes. The NeMo engine (PyTorch, GPU-accelerated, fastest
  on long meetings) is still one click away in **Settings → Recording**, and speaker diarization
  continues to use it. Existing users keep whichever engine they already selected.

### Fixed
- **ONNX no longer crashes partway through long recordings.** On long files (e.g. 84 min) the ONNX
  worker could die mid-way through ("fetch failed") because per-chunk inference buffers weren't
  released. The worker now frees them after each chunk (verified: 84 min → full transcript, 19 315
  chars / 3 203 words / 356 segments, no crash).

## [0.1.6] — 2026-06-05

### Fixed
- With the **ONNX** engine selected, the status banner now reads "ONNX runs on the CPU"
  instead of the misleading "No NVIDIA GPU detected" — CPU is the ONNX engine's design, not
  a missing GPU (the old warning only applies to the NeMo engine).

## [0.1.5] — 2026-06-05

### Added
- **Second speech-recognition engine — ONNX (lightweight).** In **Settings → Recording →
  "Speech recognition engine"** you can switch between:
  - **NeMo** (default) — Parakeet via PyTorch, most accurate, uses your NVIDIA GPU, heavy install.
  - **ONNX** — the same Parakeet v3 model via `onnx-asr`, **no PyTorch/CUDA**, installs tiny and
    runs on the CPU (~12× realtime). Same transcript quality, and it avoids the NeMo Windows
    crashes entirely. Speaker diarization still uses the NeMo engine.

## [0.1.4] — 2026-06-05

### Fixed
- **Transcription no longer fails with "fetch failed" on the second track.** The local ASR
  worker can hard-crash on a back-to-back transcribe call (a CUDA/NeMo bug on Windows — a fresh
  worker always handles its first call fine). The app now detects the dropped worker, restarts
  it, and retries the request once, so a meeting's mic + system tracks both transcribe.

## [0.1.3] — 2026-06-05

### Fixed
- **Long meetings now transcribe instead of failing.** A long recording (e.g. 84 min) was
  fed to the model in one pass → CUDA out-of-memory on smaller GPUs, producing an empty
  transcript or crashing the engine ("fetch failed"). Audio is now split into 120-second
  chunks and transcribed in a single low-memory pass (verified: 84 min → full transcript in
  ~28 s on an 8 GB GPU).
- **OpenRouter model picker is usable.** The model dropdown now scrolls and filters as you
  type (the previous list couldn't be scrolled with 300+ models).
- The Meeting-notes card shows the **currently-selected** model (updates when you switch
  provider/model), and a missing model gives a clear "No model selected" message instead of
  a cryptic provider error.

## [0.1.2] — 2026-06-05

### Fixed
- **Read-aloud / Alt hotkeys not firing.** Global hotkeys that use Alt (the default
  `Ctrl+Alt+R` read-aloud and `Ctrl+Alt+Space` dictate-and-translate) now match correctly
  when the right Alt / AltGr is used — left and right modifiers are treated as equivalent.

### Added
- **Read-aloud auto-detects the voice language** from the selected text (Cyrillic → Russian,
  CJK → Chinese/Japanese, Hangul → Korean, Arabic, Devanagari → Hindi; Latin → your default).
  A new **Voice language** setting lets you force a specific language or keep Auto-detect.
- **OpenRouter "Get models"** button in Settings: with your key entered, it fetches the list of
  available models into a searchable dropdown instead of typing the model id by hand.
- **API keys are stored per provider** — switching between DeepSeek / OpenRouter / Mistral now
  keeps each provider's key separately instead of sharing one field. Existing keys are migrated.

## [0.1.1] — 2026-06-05

### Added
- **Complete UI translations for all 14 languages.** The 12 non-English/Russian locales
  previously fell back to English for ~46 strings — the first-run onboarding, the read-aloud
  (text-to-speech) settings, the dictation translate mode, and ML/setup progress messages.
  These are now fully localized in Chinese, Spanish, French, German, Portuguese, Italian,
  Japanese, Korean, Arabic, Hindi, Turkish and Polish.

### Changed
- Added a test guard that fails if any locale drifts from the English key set.

## [0.1.0] — 2026-06-05

First public release.

### Added
- **Dual-track recording** — your microphone and the meeting/system audio captured as
  separate tracks (FLAC) plus a mixed track for playback, via WASAPI loopback (no virtual cable).
- **Local transcription** — NVIDIA Parakeet TDT v3 on your GPU.
- **Speaker diarization** — pyannote splits multiple remote speakers (optional, free Hugging Face token).
- **AI meeting notes** — summaries, action items and open questions via DeepSeek / OpenRouter / Mistral.
- **Voice dictation** — three global-hotkey modes: raw, DeepSeek-polished, and polished + translated.
- **Read aloud** — speak any selected text with Microsoft Edge neural voices (text-to-speech).
- **14 interface languages** with a language switcher.
- **Self-sufficient setup** — installs `uv`, a Python environment, PyTorch (CUDA) and the models on
  first transcription; no console, no manual steps. Aborts early with a clear message if disk is low.
- First-run onboarding, CPU-fallback warning, file logging with rotation.
- One-click NSIS installer and a no-install portable build.

### Notes
- Builds are unsigned, so Windows SmartScreen may warn on first launch (More info → Run anyway).
- An NVIDIA GPU is recommended; the app falls back to CPU, which works but is slow.

[0.1.6]: https://github.com/bykcyc/Cadence/releases/tag/v0.1.6
[0.1.5]: https://github.com/bykcyc/Cadence/releases/tag/v0.1.5
[0.1.4]: https://github.com/bykcyc/Cadence/releases/tag/v0.1.4
[0.1.3]: https://github.com/bykcyc/Cadence/releases/tag/v0.1.3
[0.1.2]: https://github.com/bykcyc/Cadence/releases/tag/v0.1.2
[0.1.1]: https://github.com/bykcyc/Cadence/releases/tag/v0.1.1
[0.1.0]: https://github.com/bykcyc/Cadence/releases/tag/v0.1.0

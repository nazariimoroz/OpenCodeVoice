# OpenCode Voice

Windows push-to-talk for OpenCode TUI. Hold the mouse Back button (`XButton1`) to record; release it to transcribe. Whisper Turbo runs locally. The text is appended to the unsent draft, not submitted. While the worker runs, the button no longer navigates back.

## Setup

From this directory in PowerShell, with [uv](https://docs.astral.sh/uv/) installed:

```powershell
uv venv --python 3.12
uv pip install --python .venv\Scripts\python.exe -r requirements.txt
```

In `~/.config/opencode/cli.json`, add `C:/path/to/OpenCodeVoice` to the existing `plugins` array (use your actual checkout path). Open a fresh OpenCode TUI with the new-chat prompt or an existing session's composer visible. You can then use Back from another app without bringing OpenCode to the foreground. Exit all OpenCode TUIs to restore ordinary Back. The first transcription downloads the model from Hugging Face; subsequent recognition is local. No API key, audio uploads, or always-on recording.

## Current limits

- The last focused OpenCode TUI owns push-to-talk. Switching temporarily to
  another app does not clear ownership. Closing that TUI gives ownership back
  to the most recently focused remaining TUI; if focus events are unavailable,
  launch order is the fallback. Switching focus does not restart the shared
  mouse hook or model. A recording in progress does not move between TUIs.
  OpenCode Desktop is not supported.
- Insertion deliberately fails closed if the composer or session changes during recording or transcription. The initial version does not keep a transcript history.
- The composer check uses OpenCode 2.6.x TUI implementation details rather than a public draft API. Recheck after upgrading OpenCode. Windows secure desktops and some mouse drivers may not expose Back as `XButton1`.
- The microphone opens on press, so leave a brief beat before speaking.

For compatible NVIDIA GPUs, install the optional CUDA runtime into this
project's virtual environment with
`uv pip install --python .venv\Scripts\python.exe -r requirements-gpu.txt`.
In `auto` mode (the default), the worker tries NVIDIA CUDA first, then Intel
integrated graphics through OpenVINO, then CPU. It preloads a previously
downloaded model when OpenCode starts.

For Intel integrated graphics, also install `requirements-intel.txt`. To prefer
Intel over NVIDIA, use a plugin entry of
`{"package":"C:/path/to/OpenCodeVoice","options":{"device":"intel"}}`.
This uses OpenVINO with a separate INT4 Whisper Turbo download and a local
compilation cache. NPU inference is not enabled. `/voice-status` shows the
selected backend and the last recording, recognition, or insertion state.
If Intel inference is unavailable, this mode tries NVIDIA CUDA when the
optional CUDA runtime is installed, then CPU.
The composer also shows an inline indicator while recording or recognizing
speech; the indicator clears when the work finishes.

After dictating, tap the configured mouse button twice quickly to cancel the
last dictation. It will not be inserted if it is still processing. If it was
already inserted, the plugin only removes it from the original, unchanged
draft; it does not edit a message that was sent.

An established recording has a 140 ms release grace period. Repressing within
that gap keeps the same recording open; otherwise it starts transcribing.
To cancel, tap twice after the indicator switches from recording to
transcribing.

Use `/voice-settings` in OpenCode TUI to choose the push-to-talk mouse button
and enable, disable, or reorder speech languages. The menu lists all 100
languages shared by both bundled Whisper backends. Defaults: **Back** and
**Ukrainian (`uk`) → Russian (`ru`) → English (`en`)** enabled in that order.
The button you choose is reserved for dictation while the worker is running.
Changes apply when you restart OpenCode TUI.
Whisper decodes only one of the selected languages. On NVIDIA and CPU, the
order breaks close detection scores; a confident out-of-list detection is
rejected. OpenVINO ranks only the selected languages, so it can mistake
foreign speech for an allowed language. Choosing one language skips
detection and forces that language.

Checks without a microphone:

```powershell
npm test
uv run --no-project --python 3.12 python -m unittest -v test_worker
```

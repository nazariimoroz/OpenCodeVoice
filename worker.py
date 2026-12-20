"""Windows push-to-talk worker; stdout is reserved for JSON events."""

import argparse
from contextlib import contextmanager
import ctypes
from ctypes import wintypes
from dataclasses import dataclass, field
import json
import os
from pathlib import Path
import queue
import sys
import threading
import time


WM_XBUTTONDOWN = 0x020B
WM_XBUTTONUP = 0x020C
WM_MBUTTONDOWN = 0x0207
WM_MBUTTONUP = 0x0208
MOUSE_BUTTONS = {
    "back": (WM_XBUTTONDOWN, WM_XBUTTONUP, 1),
    "forward": (WM_XBUTTONDOWN, WM_XBUTTONUP, 2),
    "middle": (WM_MBUTTONDOWN, WM_MBUTTONUP, None),
}
DEFAULT_LANGUAGES = ("uk", "ru", "en")
LANGUAGE_TIE_MARGIN = 0.05
FOREIGN_LANGUAGE_CONFIDENCE = 0.5
TARGET_RATE = 16000
MIN_SECONDS = 0.2
TAP_MAX_SECONDS = 0.18
DOUBLE_TAP_GAP = 0.35
RELEASE_GRACE = 0.14


def emit(kind, id_, text=None):
    event = {"type": kind, "id": id_}
    if text is not None:
        event["text"] = text
    with output_lock:
        print(json.dumps(event), flush=True)


output_lock = threading.Lock()


@dataclass
class Hold:
    id: int
    released: threading.Event = field(default_factory=threading.Event)
    cancelled: threading.Event = field(default_factory=threading.Event)
    tap: bool = False
    release_deadline: float | None = None
    _pending: tuple | None = None
    _lock: threading.Lock = field(default_factory=threading.Lock)

    def finish_cancellation(self, send):
        with self._lock:
            self._pending = None
            send("cancelled", self.id)

    def report(self, send, kind, *args):
        with self._lock:
            if not self.cancelled.is_set():
                send(kind, self.id, *args)

    def enqueue(self, jobs, send, chunks, rate):
        with self._lock:
            if not self.cancelled.is_set():
                self._pending = chunks, rate
                send("processing", self.id)
                jobs.put(self)

    def take_audio(self):
        with self._lock:
            pending, self._pending = self._pending, None
            return None if self.cancelled.is_set() else pending


class ButtonState:
    """Runs on the hook thread; never opens audio or writes to stdout."""

    def __init__(self, events, button="back", *, clock=time.monotonic):
        self.events = events
        self.down, self.up, self.xbutton = MOUSE_BUTTONS[button]
        self.clock = clock
        self.pressed = False

    def handle(self, message, mouse_data):
        if message not in (self.down, self.up):
            return False
        if self.xbutton is not None and (mouse_data >> 16) & 0xFFFF != self.xbutton:
            return False
        pressed = message == self.down
        if pressed != self.pressed:
            self.pressed = pressed
            self.events.put(("down" if pressed else "up", self.clock()))
        return True


def protected_events(events, clock=time.monotonic):
    """Translate physical edges into logical holds on the capture thread."""
    hold = latest_hold = previous_tap_up = None
    next_id = 1
    pressed_at = 0.0
    while True:
        deadline = hold.release_deadline if hold else None
        try:
            if deadline is None:
                item = events.get()
            else:
                item = events.get(timeout=max(0.0, deadline - clock()))
        except queue.Empty:
            # No repress was queued by the deadline.
            item = ("expire", deadline)
        if item is None:
            if hold is not None:
                hold.released.set()
            return
        kind, now = item
        if deadline is not None and now >= deadline:
            hold.released.set()
            latest_hold, hold = hold, None
            yield "up", latest_hold
        if kind == "down":
            if hold is not None:
                hold.release_deadline = None
                continue
            hold = Hold(next_id)
            next_id += 1
            pressed_at = now
            yield "down", hold
        elif kind == "up" and hold is not None:
            # Short presses remain discrete cancellation taps. Once a press
            # qualifies as a recording, every brief gap may join that hold.
            if now - pressed_at > TAP_MAX_SECONDS:
                previous_tap_up = None
                hold.release_deadline = now + RELEASE_GRACE
                continue
            tap, hold = hold, None
            tap.tap = True
            tap.released.set()
            cancelled = None
            if latest_hold is not None:
                if previous_tap_up is not None and pressed_at - previous_tap_up <= DOUBLE_TAP_GAP:
                    latest_hold.cancelled.set()
                    cancelled = latest_hold
                    latest_hold = previous_tap_up = None
                else:
                    previous_tap_up = now
            yield "up", tap
            if cancelled is not None:
                yield "cancelled", cancelled


@contextmanager
def worker_mutex():
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    create = kernel32.CreateMutexW
    create.argtypes = (ctypes.c_void_p, wintypes.BOOL, wintypes.LPCWSTR)
    create.restype = wintypes.HANDLE
    close = kernel32.CloseHandle
    close.argtypes = (wintypes.HANDLE,)
    close.restype = wintypes.BOOL
    ctypes.set_last_error(0)
    handle = create(None, False, r"Local\OpenCodeVoiceMouseHook")
    status = ctypes.get_last_error()
    if not handle:
        raise ctypes.WinError(status)
    try:
        yield status != 183  # ERROR_ALREADY_EXISTS
    finally:
        close(handle)


def open_capture(sd, hold, chunks):
    device = sd.query_devices(kind="input")
    try:
        sd.check_input_settings(channels=1, dtype="float32", samplerate=TARGET_RATE)
        rate = TARGET_RATE
    except sd.PortAudioError:
        rate = int(device["default_samplerate"])

    def callback(indata, frames, time_info, status):
        deadline = hold.release_deadline
        if not hold.released.is_set() and (deadline is None or time.monotonic() < deadline):
            chunks.append(indata[:, 0].copy())

    stream = sd.InputStream(
        channels=1, dtype="float32", samplerate=rate, callback=callback
    )
    try:
        if not hold.released.is_set():
            stream.start()
    except Exception:
        stream.close()
        raise
    return stream, rate


def capture_loop(logical_events, jobs, sd, send=emit):
    stream = failure = None
    chunks = []
    rate = TARGET_RATE
    for kind, hold in logical_events:
        if kind == "cancelled":
            hold.finish_cancellation(send)
            continue
        if kind == "down":
            send("down", hold.id)
            chunks, failure = [], None
            if not hold.released.is_set():
                try:
                    stream, rate = open_capture(sd, hold, chunks)
                except Exception as exc:
                    failure = f"Microphone unavailable: {exc}"
            continue

        if stream is not None:
            try:
                stream.close()  # PortAudio aborts an active stream on close.
            except Exception as exc:
                failure = f"Could not close the microphone: {exc}"
            finally:
                stream = None
        send("up", hold.id)
        if not hold.tap:
            if failure is not None:
                hold.report(send, "error", failure)
            elif sum(len(chunk) for chunk in chunks) < rate * MIN_SECONDS:
                hold.report(send, "error", "Recording too short or no microphone audio captured")
            else:
                hold.enqueue(jobs, send, chunks, rate)
        chunks = []
    if stream is not None:
        stream.close()


def resample(samples, rate, av, np):
    if rate == TARGET_RATE:
        return samples
    frame = av.AudioFrame.from_ndarray(samples.reshape(1, -1), format="flt", layout="mono")
    frame.sample_rate = rate
    converter = av.AudioResampler(format="flt", layout="mono", rate=TARGET_RATE)
    frames = converter.resample(frame) + converter.resample(None)
    return np.concatenate([part.to_ndarray().reshape(-1) for part in frames])


def cuda_dll_paths():
    root = Path(sys.prefix) / "Lib" / "site-packages" / "nvidia"
    return sorted({str(dll.parent) for dll in root.rglob("*.dll")})


class UnsupportedSpeechLanguage(Exception):
    pass


def parse_languages(value):
    supported = set(json.loads(Path(__file__).with_name("languages.json").read_text(encoding="utf-8")))
    languages = tuple(value.split(","))
    if (
        len(languages) != len(set(languages))
        or any(language not in supported for language in languages)
    ):
        raise argparse.ArgumentTypeError("expected distinct supported language codes separated by commas")
    return languages


def select_language(model, audio, languages):
    if len(languages) == 1:
        return languages[0]
    detected, probability, ranked = model.detect_language(audio)
    if detected not in languages and probability >= FOREIGN_LANGUAGE_CONFIDENCE:
        raise UnsupportedSpeechLanguage(
            f"Detected speech language '{detected}' is not enabled ({', '.join(languages)})"
        )
    probabilities = dict(ranked)
    best = max(probabilities[language] for language in languages)
    return next(
        language for language in languages
        if probabilities[language] >= best - LANGUAGE_TIE_MARGIN
    )


def transcribe_text(model, audio, languages, cancelled=None):
    if cancelled is not None and cancelled.is_set():
        return ""
    if hasattr(model, "generate"):
        if len(languages) == 1:
            options = {"language": languages[0]}
        else:
            # OpenVINO Whisper's internal detector ranks only tokens in this map.
            tokens = [f"<|{language}|>" for language in languages]
            config = model.get_generation_config()
            language_ids = config.lang_to_id
            config.lang_to_id = {token: language_ids[token] for token in tokens}
            config.language = None
            options = {"generation_config": config}
        if cancelled is not None:
            from openvino_genai import StreamingStatus

            def streamer(_text):
                return int(StreamingStatus.CANCEL if cancelled.is_set() else StreamingStatus.RUNNING)

            options["streamer"] = streamer
        return "".join(model.generate(audio.tolist(), task="transcribe", **options).texts).strip()
    language = select_language(model, audio, languages)
    if cancelled is not None and cancelled.is_set():
        return ""
    segments, _ = model.transcribe(audio, vad_filter=True, language=language)
    texts = []
    for segment in segments:
        if cancelled is not None and cancelled.is_set():
            return ""
        texts.append(segment.text)
    return "".join(texts).strip()


def transcribe_loop(jobs, model_factory, av, np, devices, languages, send=emit):
    remaining = iter(devices)
    device = next(remaining)

    def preload():
        try:
            return model_factory(device, local_only=True)
        except Exception:
            return None  # The first recording can still download the model.

    model = preload()
    while True:
        hold = jobs.get()
        if hold is None:
            return
        pending = hold.take_audio()
        if pending is None:
            continue
        audio = None
        try:
            audio = resample(np.concatenate(pending[0]), pending[1], av, np)
            pending = None
            text = ""
            while not hold.cancelled.is_set():
                try:
                    if model is None:
                        model = model_factory(device)
                    text = transcribe_text(model, audio, languages, hold.cancelled)
                    break
                except UnsupportedSpeechLanguage:
                    raise
                except Exception:
                    if hold.cancelled.is_set():
                        break
                    fallback = next(remaining, None)
                    if fallback is None:
                        raise
                    device, model = fallback, None
                    send("backend", 0, device)
            if not hold.cancelled.is_set():
                if text:
                    hold.report(send, "text", text)
                else:
                    hold.report(send, "error", "No speech recognized")
        except UnsupportedSpeechLanguage as exc:
            hold.report(send, "error", str(exc))
        except Exception as exc:
            hold.report(send, "error", f"Transcription failed: {exc}")
        finally:
            audio = pending = None


def run_hook(button):
    user32 = ctypes.WinDLL("user32", use_last_error=True)
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    result = ctypes.c_ssize_t
    hook_proc = ctypes.WINFUNCTYPE(result, ctypes.c_int, wintypes.WPARAM, wintypes.LPARAM)

    class MouseData(ctypes.Structure):
        _fields_ = [
            ("pt", wintypes.POINT),
            ("mouseData", wintypes.DWORD),
            ("flags", wintypes.DWORD),
            ("time", wintypes.DWORD),
            ("dwExtraInfo", ctypes.c_size_t),
        ]

    def bind(dll, name, returns, *args):
        fn = getattr(dll, name)
        fn.restype = returns
        fn.argtypes = args
        return fn

    handle = wintypes.HANDLE
    msg_p = ctypes.POINTER(wintypes.MSG)
    uint = wintypes.UINT
    boolean = wintypes.BOOL
    dword = wintypes.DWORD
    wparam, lparam = wintypes.WPARAM, wintypes.LPARAM
    get_module = bind(kernel32, "GetModuleHandleW", handle, wintypes.LPCWSTR)
    get_thread = bind(kernel32, "GetCurrentThreadId", dword)
    set_hook = bind(user32, "SetWindowsHookExW", handle, ctypes.c_int, hook_proc, handle, dword)
    next_hook = bind(user32, "CallNextHookEx", result, handle, ctypes.c_int, wparam, lparam)
    unhook = bind(user32, "UnhookWindowsHookEx", boolean, handle)
    peek = bind(user32, "PeekMessageW", boolean, msg_p, handle, uint, uint, uint)
    get_msg = bind(user32, "GetMessageW", ctypes.c_int, msg_p, handle, uint, uint)
    dispatch = bind(user32, "DispatchMessageW", result, msg_p)
    post = bind(user32, "PostThreadMessageW", boolean, dword, uint, wparam, lparam)

    @hook_proc
    def callback(code, message, data):
        if code == 0 and message in (button.down, button.up):
            mouse = ctypes.cast(data, ctypes.POINTER(MouseData)).contents
            if button.handle(message, mouse.mouseData):
                return 1
        return next_hook(None, code, message, data)

    thread_id = get_thread()
    msg = wintypes.MSG()
    peek(ctypes.byref(msg), None, 0, 0, 0)  # Ensure thread message queue exists.
    hook = set_hook(14, callback, get_module(None), 0)  # WH_MOUSE_LL
    if not hook:
        raise ctypes.WinError(ctypes.get_last_error())
    emit("ready", 0)

    def watch_stdin():
        try:
            while sys.stdin.buffer.read(4096):
                pass
        finally:
            post(thread_id, 0x0012, 0, 0)  # WM_QUIT

    try:
        threading.Thread(target=watch_stdin, daemon=True).start()
        while True:
            status = get_msg(ctypes.byref(msg), None, 0, 0)
            if status == -1:
                raise ctypes.WinError(ctypes.get_last_error())
            if status == 0:
                break
            dispatch(ctypes.byref(msg))
    finally:
        unhook(hook)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--device", choices=("auto", "cpu", "cuda", "intel"), default="auto")
    parser.add_argument("--button", choices=MOUSE_BUTTONS, default="back")
    parser.add_argument("--languages", type=parse_languages, default=DEFAULT_LANGUAGES)
    args = parser.parse_args()
    if sys.platform != "win32":
        emit("error", 0, "The mouse hook requires Windows")
        return 1
    try:
        with worker_mutex() as available:
            if not available:
                emit("error", 0, "Another OpenCode voice worker is active in this Windows session")
                return 1
            return run_worker(args)
    except OSError as exc:
        emit("error", 0, f"Could not start the Windows voice worker: {exc}")
        return 1


def run_worker(args):
    dll_paths = cuda_dll_paths() if args.device != "cpu" else []
    dll_handles = [os.add_dll_directory(path) for path in dll_paths]
    if dll_paths:
        os.environ["PATH"] = os.pathsep.join([*dll_paths, os.environ.get("PATH", "")])
    try:
        import av
        import ctranslate2
        import numpy as np
        import sounddevice as sd
        from faster_whisper import WhisperModel
    except (ImportError, OSError) as exc:
        emit("error", 0, f"Could not load worker dependencies: {exc}")
        return 1

    cuda_available = False
    if dll_handles:
        try:
            cuda_available = ctranslate2.get_cuda_device_count() > 0
        except RuntimeError:
            pass
    devices = backend_order(args.device, cuda_available)
    emit("backend", 0, devices[0])

    def model_factory(device, local_only=False):
        if device == "intel":
            return intel_model(local_only)
        return WhisperModel(
            "turbo", device=device,
            compute_type="int8" if device == "cpu" else "float16",
            local_files_only=local_only,
        )

    events, jobs, output = queue.SimpleQueue(), queue.SimpleQueue(), queue.SimpleQueue()

    def send(*event):
        output.put(event)

    def write_output():
        for event in iter(output.get, None):
            emit(*event)

    writer = threading.Thread(target=write_output, daemon=True)
    capture = threading.Thread(
        target=capture_loop, args=(protected_events(events), jobs, sd, send), daemon=True
    )
    transcription = threading.Thread(
        target=transcribe_loop, args=(jobs, model_factory, av, np, devices, args.languages, send),
        daemon=True,
    )
    writer.start()
    capture.start()
    transcription.start()
    try:
        run_hook(ButtonState(events, args.button))
    except OSError as exc:
        emit("error", 0, f"Windows mouse hook failed: {exc}")
        return 1
    finally:
        events.put(None)
        capture.join(timeout=0.5)
        output.put(None)
        writer.join(timeout=0.5)
    return 0


def backend_order(device, cuda_available):
    if device == "auto":
        return (["cuda"] if cuda_available else []) + ["intel", "cpu"]
    if device == "intel":
        return ["intel"] + (["cuda"] if cuda_available else []) + ["cpu"]
    return ["cuda", "cpu"] if device == "cuda" else ["cpu"]


def intel_model(local_only):
    import openvino as ov
    import openvino_genai as genai
    from huggingface_hub import snapshot_download

    core = ov.Core()
    gpu = next((name for name in core.available_devices
                if name.startswith("GPU") and "(iGPU)" in core.get_property(name, "FULL_DEVICE_NAME")), None)
    if gpu is None:
        raise RuntimeError("OpenVINO cannot find the Intel integrated GPU")
    model = snapshot_download(
        "OpenVINO/whisper-large-v3-turbo-int4-ov",
        revision="ae50b4d9a9dbaf16f2df59c23f3984e42f864dfc",
        allow_patterns=["*.xml", "*.bin", "*.json", "merges.txt"],
        local_files_only=local_only,
    )
    cache = Path(os.environ.get("HF_HUB_CACHE", ".models")) / "openvino-cache"
    return genai.ASRPipeline(model, gpu, CACHE_DIR=str(cache))


if __name__ == "__main__":
    sys.exit(main())

import argparse
from contextlib import nullcontext
import queue
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

from worker import (
    ButtonState, Hold, UnsupportedSpeechLanguage, WM_MBUTTONDOWN, WM_MBUTTONUP,
    WM_XBUTTONDOWN, WM_XBUTTONUP, capture_loop, main, parse_languages,
    protected_events, transcribe_loop, transcribe_text,
)


BACK = 1 << 16
FORWARD = 2 << 16


class ButtonStateTests(unittest.TestCase):
    def setUp(self):
        self.events = queue.SimpleQueue()
        self.button = ButtonState(self.events)

    def test_only_back_is_suppressed(self):
        self.assertFalse(self.button.handle(WM_XBUTTONDOWN, FORWARD))
        self.assertFalse(self.button.handle(WM_XBUTTONUP, FORWARD))
        self.assertFalse(self.button.handle(0x0201, BACK))
        self.assertTrue(self.button.handle(WM_XBUTTONUP, BACK))
        self.assertTrue(self.events.empty())

    def test_callback_enqueues_only_edges_without_writing_stdout(self):
        button = ButtonState(self.events, clock=Mock(side_effect=[0, .6]))
        with patch("worker.emit") as emit, patch("builtins.print") as print_:
            self.assertTrue(button.handle(WM_XBUTTONDOWN, BACK))
            self.assertTrue(button.handle(WM_XBUTTONDOWN, BACK))
            self.assertTrue(button.handle(WM_XBUTTONUP, BACK))
        emit.assert_not_called()
        print_.assert_not_called()
        self.assertEqual(self.events.get_nowait(), ("down", 0))
        self.assertEqual(self.events.get_nowait(), ("up", .6))
        self.assertTrue(self.events.empty())

    def test_forward_and_middle_only_suppress_the_selected_button(self):
        clicks = [
            ("back", WM_XBUTTONDOWN, WM_XBUTTONUP, BACK),
            ("forward", WM_XBUTTONDOWN, WM_XBUTTONUP, FORWARD),
            ("middle", WM_MBUTTONDOWN, WM_MBUTTONUP, 0),
        ]
        for selected in ("forward", "middle"):
            events = queue.SimpleQueue()
            button = ButtonState(events, selected)
            for name, down, up, data in clicks:
                with self.subTest(selected=selected, clicked=name):
                    self.assertEqual(button.handle(down, data), selected == name)
                    self.assertEqual(button.handle(up, data), selected == name)
            self.assertEqual(events.get_nowait()[0], "down")
            self.assertEqual(events.get_nowait()[0], "up")
            self.assertTrue(events.empty())

    def test_double_tap_cancels_only_latest_long_hold_and_once(self):
        clock = Mock(side_effect=[0, .6, 1, 1.6, 2, 2.08, 2.3, 2.4, 2.5, 2.6, 2.7, 2.8])
        button = ButtonState(self.events, "forward", clock=clock)

        for _ in range(6):
            button.handle(WM_XBUTTONDOWN, FORWARD)
            self.assertFalse(button.handle(WM_XBUTTONUP, BACK))
            button.handle(WM_XBUTTONUP, FORWARD)
        self.events.put(None)
        logical = list(protected_events(self.events, clock=lambda: 3))
        prior, target = logical[0][1], logical[2][1]
        self.assertFalse(prior.tap)
        self.assertFalse(target.tap)
        self.assertEqual([event for event in logical if event[0] == "cancelled"],
                         [("cancelled", target)])
        self.assertTrue(target.cancelled.is_set())
        self.assertFalse(prior.cancelled.is_set())
        self.assertTrue(self.events.empty())

    def test_wide_gap_does_not_cancel_and_long_hold_resets_tap_sequence(self):
        clock = Mock(side_effect=[0, .6, 1, 1.08, 1.5, 1.6, 1.7, 2.2, 2.4, 2.5])
        button = ButtonState(self.events, clock=clock)
        for _ in range(5):
            button.handle(WM_XBUTTONDOWN, BACK)
            button.handle(WM_XBUTTONUP, BACK)
        self.events.put(None)
        logical = protected_events(self.events, clock=lambda: 3)
        self.assertEqual([kind for kind, _ in logical], ["down", "up"] * 5)
        self.assertTrue(self.events.empty())


class LanguageTests(unittest.TestCase):
    def test_parse_validates_and_preserves_order(self):
        self.assertEqual(parse_languages("en,uk"), ("en", "uk"))
        self.assertEqual(parse_languages("es,yue,jw,uk"), ("es", "yue", "jw", "uk"))
        for value in ("", "zz", "uk,uk", "uk,ru,en,uk", "uk,"):
            with self.subTest(value=value), self.assertRaises(argparse.ArgumentTypeError):
                parse_languages(value)

    def make_whisper(self, detection):
        model = Mock(spec=["detect_language", "transcribe"])
        model.detect_language.return_value = detection
        model.transcribe.return_value = iter([SimpleNamespace(text=" text ")]), None
        return model

    def test_single_language_is_forced_without_detection(self):
        audio = object()
        model = self.make_whisper(None)
        self.assertEqual(transcribe_text(model, audio, ("uk",)), "text")
        model.detect_language.assert_not_called()
        model.transcribe.assert_called_once_with(audio, vad_filter=True, language="uk")

    def test_preference_breaks_near_ties_but_not_clear_winners(self):
        audio = object()
        for score, expected in ((0.37, "uk"), (0.25, "ru")):
            with self.subTest(score=score):
                model = self.make_whisper(("ru", 0.4, [("ru", 0.4), ("uk", score)]))
                transcribe_text(model, audio, ("uk", "ru"))
                model.detect_language.assert_called_once_with(audio)
                model.transcribe.assert_called_once_with(audio, vad_filter=True, language=expected)

    def test_uncertain_foreign_guess_stays_within_whitelist(self):
        audio = object()
        model = self.make_whisper(("fr", 0.4, [("fr", 0.4), ("en", 0.31), ("uk", 0.1)]))
        transcribe_text(model, audio, ("uk", "en"))
        model.transcribe.assert_called_once_with(audio, vad_filter=True, language="en")

    def test_confident_foreign_speech_is_rejected_before_decode(self):
        model = self.make_whisper(("fr", 0.8, [("fr", 0.8), ("en", 0.1), ("uk", 0.1)]))
        with self.assertRaisesRegex(UnsupportedSpeechLanguage, "'fr' is not enabled"):
            transcribe_text(model, object(), ("en", "uk"))
        model.transcribe.assert_not_called()

    def test_intel_uses_a_restricted_detection_map_or_fixed_language(self):
        model = Mock(spec=["generate", "get_generation_config"])
        config = SimpleNamespace(
            lang_to_id={"<|uk|>": 1, "<|en|>": 2, "<|fr|>": 3},
            language="<|fr|>",
        )
        model.get_generation_config.return_value = config
        model.generate.return_value = SimpleNamespace(texts=[" text "])
        audio = SimpleNamespace(tolist=lambda: [0.0])
        self.assertEqual(transcribe_text(model, audio, ("uk", "en")), "text")
        self.assertEqual(config.lang_to_id, {"<|uk|>": 1, "<|en|>": 2})
        self.assertIsNone(config.language)
        model.generate.assert_called_once_with([0.0], task="transcribe", generation_config=config)
        model.reset_mock()
        self.assertEqual(transcribe_text(model, audio, ("uk",)), "text")
        model.get_generation_config.assert_not_called()
        model.generate.assert_called_once_with([0.0], task="transcribe", language="uk")


class CaptureTests(unittest.TestCase):
    def test_released_tap_never_queues_or_reports_short(self):
        events, jobs = queue.SimpleQueue(), queue.SimpleQueue()
        button = ButtonState(events, clock=Mock(side_effect=[0, 0.1]))
        button.handle(WM_XBUTTONDOWN, BACK)
        button.handle(WM_XBUTTONUP, BACK)
        events.put(None)
        sent = []
        with patch("worker.open_capture", return_value=(Mock(), 16000)):
            capture_loop(protected_events(events), jobs, None, lambda *event: sent.append(event))
        self.assertEqual(sent, [("down", 1), ("up", 1)])
        self.assertTrue(jobs.empty())

    def test_stream_closed_before_up_and_capture_queued(self):
        events, jobs = queue.SimpleQueue(), queue.SimpleQueue()
        hold = Hold(1)
        events.put(("down", hold))
        order = []

        class FakeStream:
            def close(self):
                order.append("close")

        def fake_open(sd, active, chunks):
            self.assertFalse(active.released.is_set())
            chunks.append([0] * 9600)
            active.released.set()
            events.put(("up", active))
            events.put(None)
            return FakeStream(), 48000

        with patch("worker.open_capture", fake_open):
            capture_loop(iter(events.get, None), jobs, None, lambda kind, *_: order.append(kind))
        self.assertEqual(order, ["down", "close", "up", "processing"])
        queued = jobs.get_nowait()
        self.assertIs(queued, hold)
        chunks, rate = queued.take_audio()
        self.assertEqual((len(chunks[0]), rate), (9600, 48000))

    def test_brief_repress_reuses_stream_and_expires_once_without_another_edge(self):
        events = Mock()
        events.get.side_effect = [
            ("down", 1.0), ("up", 1.5), ("down", 1.52), ("up", 2.0),
            queue.Empty, None,
        ]
        jobs = queue.SimpleQueue()
        sent = Mock()
        stream = Mock()

        def fake_open(_sd, _hold, chunks):
            chunks.append([0] * 4000)
            return stream, 16000

        with patch("worker.open_capture", side_effect=fake_open) as open_:
            capture_loop(protected_events(events, clock=Mock(side_effect=[1.5, 2.0])),
                         jobs, None, sent)
        open_.assert_called_once()
        stream.close.assert_called_once()
        self.assertEqual([call.args for call in sent.call_args_list],
                         [("down", 1), ("up", 1), ("processing", 1)])
        self.assertEqual(jobs.get_nowait().id, 1)
        self.assertTrue(jobs.empty())
        self.assertAlmostEqual(events.get.call_args_list[4].kwargs["timeout"], .14)

    def test_double_tap_after_grace_cancels_the_protected_recording(self):
        events = queue.SimpleQueue()
        for edge in [("down", 1.0), ("up", 1.5), ("down", 1.52), ("up", 2.0),
                     ("down", 2.2), ("up", 2.25), ("down", 2.28), ("up", 2.33), None]:
            events.put(edge)
        jobs, sent = queue.SimpleQueue(), Mock()

        def fake_open(_sd, _hold, chunks):
            chunks.append([0] * 4000)
            return Mock(), 16000

        with patch("worker.open_capture", side_effect=fake_open):
            capture_loop(protected_events(events, clock=lambda: 3), jobs, None, sent)
        hold = jobs.get_nowait()
        self.assertEqual(hold.id, 1)
        self.assertTrue(hold.cancelled.is_set())
        self.assertIsNone(hold.take_audio())
        self.assertIn(("processing", 1), [call.args for call in sent.call_args_list])
        self.assertEqual([call.args for call in sent.call_args_list if call.args[0] == "cancelled"],
                         [("cancelled", 1)])
        self.assertTrue(jobs.empty())

    def test_eof_during_release_grace_closes_without_queuing_audio(self):
        events, jobs = queue.SimpleQueue(), queue.SimpleQueue()
        for edge in [("down", 1.0), ("up", 1.5), None]:
            events.put(edge)
        stream, sent = Mock(), Mock()
        with patch("worker.open_capture", return_value=(stream, 16000)):
            capture_loop(protected_events(events, clock=lambda: 1.5), jobs, None, sent)
        sent.assert_called_once_with("down", 1)
        stream.close.assert_called_once()
        self.assertTrue(jobs.empty())


class CancellationTests(unittest.TestCase):
    def cancel(self, hold, sent):
        hold.cancelled.set()
        events = queue.SimpleQueue()
        events.put(("cancelled", hold))
        events.put(None)
        capture_loop(iter(events.get, None), queue.SimpleQueue(), None, sent)

    def test_queued_cancel_releases_audio_and_skips_decode_but_keeps_earlier_job(self):
        jobs = queue.SimpleQueue()
        sent = Mock()
        earlier, target = Hold(1), Hold(2)
        earlier.enqueue(jobs, sent, [[1]], 16000)
        target.enqueue(jobs, sent, [[2]], 16000)
        self.cancel(target, sent)
        jobs.put(None)
        with patch("worker.transcribe_text", return_value="earlier") as decode:
            transcribe_loop(jobs, Mock(), None, SimpleNamespace(concatenate=lambda chunks: chunks[0]),
                            ["cpu"], ("en",), sent)
        self.assertIsNone(target.take_audio())
        decode.assert_called_once()
        self.assertEqual(decode.call_args.args[1], [1])
        self.assertEqual(sent.call_args_list[-1].args, ("text", 1, "earlier"))

    def test_cancel_during_inference_fences_result_and_error_without_fallback(self):
        for raises in (False, True):
            with self.subTest(raises=raises):
                jobs = queue.SimpleQueue()
                sent, factory = Mock(), Mock()
                hold = Hold(1)
                hold.enqueue(jobs, sent, [[1]], 16000)
                jobs.put(None)

                def decode(*_args):
                    self.cancel(hold, sent)
                    if raises:
                        raise RuntimeError("cancelled by backend")
                    return "stale text"

                with patch("worker.transcribe_text", side_effect=decode):
                    transcribe_loop(jobs, factory, None, SimpleNamespace(concatenate=lambda chunks: chunks[0]),
                                    ["intel", "cpu"], ("en",), sent)
                factory.assert_called_once_with("intel", local_only=True)
                self.assertEqual([call.args for call in sent.call_args_list],
                                 [("processing", 1), ("cancelled", 1)])

    def test_completed_hold_remains_cancellable_and_fences_later_errors(self):
        hold, sent = Hold(1), Mock()
        hold.report(sent, "text", "already emitted")
        self.cancel(hold, sent)
        hold.report(sent, "error", "stale error")
        self.assertEqual([call.args for call in sent.call_args_list],
                         [("text", 1, "already emitted"), ("cancelled", 1)])

    def test_openvino_streamer_requests_cancel_when_hold_is_cancelled(self):
        hold, sent = Hold(1), Mock()
        model = Mock(spec=["generate"])
        statuses = []

        def generate(_audio, *, streamer, **_options):
            statuses.append(streamer("first piece"))
            self.cancel(hold, sent)
            statuses.append(streamer("second piece"))
            return SimpleNamespace(texts=[])

        model.generate.side_effect = generate
        fake_genai = SimpleNamespace(StreamingStatus=SimpleNamespace(RUNNING=0, CANCEL=2))
        with patch.dict("sys.modules", {"openvino_genai": fake_genai}):
            transcribe_text(model, SimpleNamespace(tolist=lambda: [0.0]), ("en",), hold.cancelled)
        self.assertEqual(statuses, [0, 2])
        sent.assert_called_once_with("cancelled", 1)


class StartupTests(unittest.TestCase):
    def test_busy_session_never_starts_worker(self):
        with (
            patch("worker.sys.argv", ["worker.py"]),
            patch("worker.sys.platform", "win32"),
            patch("worker.worker_mutex", return_value=nullcontext(False)),
            patch("worker.run_worker") as start,
            patch("worker.emit") as send,
        ):
            self.assertEqual(main(), 1)
        start.assert_not_called()
        kind, id_, message = send.call_args.args
        self.assertEqual((kind, id_), ("error", 0))
        self.assertIn("Another OpenCode voice worker", message)


if __name__ == "__main__":
    unittest.main()

import io
import json
from pathlib import Path
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from PIL import Image
from store import Store
import translation_progress as tp


def slot(prompt=753, cached=716, processed=0, decoded=0, busy=True):
    return {'is_processing': busy, 'n_prompt_tokens': prompt + decoded, 'n_prompt_tokens_cache': cached,
            'n_prompt_tokens_processed': processed, 'next_token': [{'n_decoded': decoded}]}


class Clock:
    def __init__(self):
        self.now = 100.0

    def __call__(self):
        return self.now


class EstimatorTest(unittest.TestCase):
    profile = {'prompt_tokens_per_second': 10.0, 'generation_tokens_per_second': 5.0, 'output_tokens_per_char': 1.0}

    def test_prompt_phase_counts_only_uncached_tokens_and_the_expected_output(self):
        estimator = tp.Estimator(753, 50, self.profile, Clock())
        state = estimator.update(slot(processed=17))
        self.assertEqual(state['phase'], 'prompt')
        self.assertAlmostEqual(state['eta_seconds'], 20 / 10 + 50 / 5)

    def test_prompt_phase_counts_down_when_the_server_reports_no_progress(self):
        clock = Clock()
        estimator = tp.Estimator(753, 50, self.profile, clock)
        self.assertAlmostEqual(estimator.update(slot(processed=0))['eta_seconds'], 37 / 10 + 50 / 5)
        clock.now += 2
        self.assertAlmostEqual(estimator.update(slot(processed=0))['eta_seconds'], (37 / 10 - 2) + 50 / 5)
        clock.now += 10
        self.assertAlmostEqual(estimator.update(slot(processed=0))['eta_seconds'], 1.0 + 50 / 5)

    def test_prompt_processed_in_batches_keeps_counting_down_between_reports(self):
        clock = Clock()
        estimator = tp.Estimator(1637, 50, self.profile, clock)  # 716 cached, 921 new
        clock.now += 30
        first = estimator.update(slot(prompt=1637, processed=512))['eta_seconds']
        self.assertAlmostEqual(first, 409 / (512 / 30) + 50 / 5)
        clock.now += 10
        self.assertAlmostEqual(estimator.update(slot(prompt=1637, processed=512))['eta_seconds'], first - 10)

    def test_generation_uses_the_measured_speed_after_two_seconds(self):
        clock = Clock()
        estimator = tp.Estimator(753, 50, self.profile, clock)
        estimator.update(slot(processed=37, decoded=1))
        clock.now += 1
        self.assertAlmostEqual(estimator.update(slot(processed=37, decoded=6))['eta_seconds'], (50 - 6) / 5)
        clock.now += 1
        state = estimator.update(slot(processed=37, decoded=21))  # 20 tokens in 2 s
        self.assertEqual(state['phase'], 'generating')
        self.assertAlmostEqual(state['eta_seconds'], (50 - 21) / 10)

    def test_a_longer_output_than_expected_keeps_a_small_positive_estimate(self):
        state = tp.Estimator(753, 20, self.profile, Clock()).update(slot(processed=37, decoded=40))
        self.assertEqual(state['expected'], 47)
        self.assertGreater(state['eta_seconds'], 0)

    def test_no_slot_means_waiting_without_an_estimate(self):
        self.assertEqual(tp.Estimator(753, 20, self.profile, Clock()).update(None), {'phase': 'waiting', 'eta_seconds': None})

    def test_the_request_is_found_by_its_prompt_length(self):
        other, mine = slot(prompt=400, decoded=30), slot(prompt=753, decoded=12)
        self.assertIs(tp.find_slot([other, mine], 753), mine)
        self.assertIs(tp.find_slot([slot(busy=False), mine], 999), mine)  # the only busy slot
        self.assertIsNone(tp.find_slot([other, slot(prompt=500)], 753))


class ProfileTest(unittest.TestCase):
    def test_defaults_until_three_samples_then_medians(self):
        self.assertEqual(tp.profile_from_samples([]), tp.DEFAULT_PROFILE)
        samples = [{'generation_tokens_per_second': v} for v in (3.0, 4.0, 8.0)]
        self.assertEqual(tp.profile_from_samples(samples)['generation_tokens_per_second'], 4.0)
        self.assertEqual(tp.profile_from_samples(samples)['prompt_tokens_per_second'], 15.0)

    def test_samples_skip_tiny_or_missing_timings(self):
        metrics = {'timings': {'prompt_n': 37, 'prompt_per_second': 16.0, 'predicted_n': 4, 'predicted_per_second': 9.0},
                   'usage': {'completion_tokens': 40}}
        self.assertEqual(tp.sample_from_metrics(metrics, 50),
                         {'prompt_tokens_per_second': 16.0, 'output_tokens_per_char': 0.8})
        self.assertIsNone(tp.sample_from_metrics({}, 50))


class ProgressFileTest(unittest.TestCase):
    def test_estimates_age_and_expire(self):
        with tempfile.TemporaryDirectory() as tmp:
            file = Path(tmp) / 'progress.json'
            self.assertIsNone(tp.job_progress(file, 1.0))
            file.write_text(json.dumps({'phase': 'generating', 'eta_seconds': 30.4, 'updated': 1000.0}))
            self.assertEqual(tp.job_progress(file, 990.0, now=1004.0), {'phase': 'generating', 'eta_seconds': 26, 'elapsed_seconds': 14})
            self.assertIsNone(tp.job_progress(file, 990.0, now=1000.0 + tp.STALE_SECONDS + 1))

    def test_reporter_writes_estimates_from_slots(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(tp, 'INTERVAL', 0.02):
            file = Path(tmp) / 'progress.json'
            reporter = tp.Reporter(file, 'http://127.0.0.1:1', None, 753, 50, tp.DEFAULT_PROFILE)
            with patch.object(reporter, 'slots', return_value=[slot(processed=37, decoded=10)]):
                reporter.start()
                deadline = time.monotonic() + 2
                while not file.exists() and time.monotonic() < deadline:
                    time.sleep(0.01)
                reporter.stop()
            state = json.loads(file.read_text())
        self.assertEqual((state['phase'], state['generated']), ('generating', 10))

    def test_polling_errors_do_not_escape(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(tp, 'INTERVAL', 0.02):
            reporter = tp.Reporter(Path(tmp) / 'progress.json', 'http://127.0.0.1:1', None, 753, 50, tp.DEFAULT_PROFILE)
            with patch.object(reporter, 'slots', side_effect=OSError('no slots endpoint')):
                reporter.start()
                time.sleep(0.1)
                reporter.stop()
            self.assertFalse(reporter.is_alive())


class StoreProgressTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.release, self.translating = threading.Event(), threading.Event()
        self.payloads = []
        self.store = Store(self.temp.name, {}, self.runner)
        stream = io.BytesIO()
        Image.new('RGB', (100, 120), 'white').save(stream, 'JPEG')
        self.doc = self.store.create({'media_id': 1, 'item_id': 1, 'image_url': 'https://example.org/i.jpg'}, stream.getvalue())

    def tearDown(self):
        self.release.set()
        self.store.close()
        self.temp.cleanup()

    def runner(self, payload, folder):
        self.payloads.append(payload)
        if payload['operation'] == 'translate':
            (Path(folder) / 'progress.json').write_text(json.dumps({'phase': 'generating', 'eta_seconds': 42, 'updated': time.time()}))
            self.translating.set()
            self.release.wait(5)
            return {'translation': {'text': '訳', 'input': payload['input_text']},
                    'metrics': {'source_chars': 20, 'usage': {'completion_tokens': 18},
                                'timings': {'prompt_n': 30, 'prompt_per_second': 12.0, 'predicted_n': 18, 'predicted_per_second': 6.0}}}
        lines = [dict(id='a', x=10, y=10, width=15, height=80, readingOrder=1, classId=1, confidence=0.7, raw='春はあけぼの', machineRaw='春はあけぼの')]
        return {'lines': lines, 'regions': [], 'metrics': {}}

    def wait(self, predicate):
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            doc = self.store.get(self.doc['id'])
            if predicate(doc):
                return doc
            time.sleep(0.01)
        self.fail('condition not reached')

    def test_running_translation_reports_remaining_time_and_records_its_speed(self):
        layout = [dict(id='a', x=10, y=10, width=15, height=80, readingOrder=1, classId=1, confidence=0.7)]
        doc = self.store.save_layout(self.doc['id'], {'base_revision': self.doc['revision'], 'lines': layout})
        self.store.submit(self.doc['id'], {'operation': 'recognize', 'base_revision': doc['revision']})
        doc = self.wait(lambda d: d.get('job', {}).get('status') == 'completed')
        self.store.submit(self.doc['id'], {'operation': 'translate', 'base_revision': doc['revision']})
        self.assertTrue(self.translating.wait(5))
        running = self.store.get(self.doc['id'])['job']
        self.assertEqual(running['progress']['phase'], 'generating')
        self.assertIn(running['progress']['eta_seconds'], (41, 42))
        self.assertEqual(self.payloads[-1]['speed_profile'], tp.DEFAULT_PROFILE)
        self.release.set()
        done = self.wait(lambda d: d.get('job', {}).get('status') == 'completed')
        self.assertNotIn('progress', done['job'])
        saved = json.loads((Path(self.temp.name) / 'translation-speed.json').read_text())
        self.assertEqual(saved[-1]['generation_tokens_per_second'], 6.0)


if __name__ == '__main__':
    unittest.main()

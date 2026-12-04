"""Remaining-time estimates for a running local translation.

While its completion request runs, the engine polls llama-server's /slots about
once a second and writes progress.json beside the run. The slot that serves the
request is the one whose prompt length minus generated tokens equals the
engine's own prompt token count. The estimate is

    remaining prompt tokens / prompt speed + remaining output tokens / generation speed

where speeds measured during this request replace the medians of recent jobs
(the speed profile) once enough has been observed, and the expected output
length is the source length times the recent output-tokens-per-character ratio.
Polling or file errors never affect the translation. The worker reads the file
when a job's status is requested and drops estimates older than STALE_SECONDS.
"""
import json
import os
from pathlib import Path
import statistics
import threading
import time
import urllib.request

DEFAULT_PROFILE = {'prompt_tokens_per_second': 15.0, 'generation_tokens_per_second': 4.5,
                   'output_tokens_per_char': 0.9}
INTERVAL = 1.0
STALE_SECONDS = 15
MIN_OBSERVATION = 2.0
SAMPLES = 20


def profile_from_samples(samples):
    """Medians of recent successful translations; defaults until three samples exist."""
    profile = dict(DEFAULT_PROFILE)
    for key in profile:
        values = [s[key] for s in samples if isinstance(s.get(key), (int, float)) and s[key] > 0]
        if len(values) >= 3:
            profile[key] = statistics.median(values)
    return profile


def sample_from_metrics(metrics, source_chars):
    """One speed sample from a finished engine run, or None when timings are missing."""
    timings, usage = metrics.get('timings') or {}, metrics.get('usage') or {}
    sample = {}
    if (timings.get('prompt_n') or 0) >= 16 and timings.get('prompt_per_second'):
        sample['prompt_tokens_per_second'] = float(timings['prompt_per_second'])
    if (timings.get('predicted_n') or 0) >= 8 and timings.get('predicted_per_second'):
        sample['generation_tokens_per_second'] = float(timings['predicted_per_second'])
    if usage.get('completion_tokens') and source_chars >= 10:
        sample['output_tokens_per_char'] = usage['completion_tokens'] / source_chars
    return sample or None


def expected_output_tokens(source_chars, profile):
    return max(8, round(source_chars * profile['output_tokens_per_char']))


def find_slot(slots, prompt_tokens):
    busy = [slot for slot in slots if isinstance(slot, dict) and slot.get('is_processing')]
    for slot in busy:
        decoded = ((slot.get('next_token') or [{}])[0] or {}).get('n_decoded', 0) or 0
        if abs((slot.get('n_prompt_tokens') or 0) - decoded - prompt_tokens) <= 4:
            return slot
    return busy[0] if len(busy) == 1 else None


class Estimator:
    """Turns successive slot snapshots into a phase and a remaining time in seconds."""

    def __init__(self, prompt_tokens, expected_output, profile, clock=time.monotonic):
        self.prompt_tokens, self.expected, self.profile, self.clock = prompt_tokens, expected_output, profile, clock
        self.started = clock()
        self.generation_started = None
        self.first_decoded = 0
        self.processed = 0
        self.processed_at = self.started
        self.prompt_speed = None

    def update(self, slot):
        now = self.clock()
        if slot is None:
            return {'phase': 'waiting', 'eta_seconds': None}
        cached = slot.get('n_prompt_tokens_cache') or 0
        processed = slot.get('n_prompt_tokens_processed') or 0
        decoded = ((slot.get('next_token') or [{}])[0] or {}).get('n_decoded', 0) or 0
        prompt_speed = self.profile['prompt_tokens_per_second']
        generation_speed = self.profile['generation_tokens_per_second']
        if decoded == 0:
            new_tokens = max(0, self.prompt_tokens - cached)
            # llama.cpp reports processed prompt tokens per batch (e.g. 512 at a time),
            # and on CPU possibly only when the whole prompt is done. Measure the speed
            # when the count changes and count down from that report in between.
            if processed > self.processed:
                if now - self.started >= MIN_OBSERVATION:
                    self.prompt_speed = max(processed / (now - self.started), 0.1)
                self.processed, self.processed_at = processed, now
            speed = self.prompt_speed or prompt_speed
            remaining_prompt = max(1.0, max(0, new_tokens - self.processed) / speed - (now - self.processed_at))
            eta = remaining_prompt + self.expected / generation_speed
            return {'phase': 'prompt', 'eta_seconds': eta, 'generated': 0, 'expected': self.expected}
        if self.generation_started is None:
            self.generation_started, self.first_decoded = now, decoded
        elapsed = now - self.generation_started
        if elapsed >= MIN_OBSERVATION and decoded > self.first_decoded:
            generation_speed = max((decoded - self.first_decoded) / elapsed, 0.1)
        expected = self.expected if decoded < self.expected else round(decoded * 1.15) + 1
        return {'phase': 'generating', 'eta_seconds': (expected - decoded) / generation_speed,
                'generated': decoded, 'expected': expected}


def write_progress(file, state):
    temporary = Path(file).with_suffix('.tmp')
    temporary.write_text(json.dumps({**state, 'updated': time.time()}, ensure_ascii=False))
    os.replace(temporary, file)


class Reporter(threading.Thread):
    def __init__(self, file, base, token_file, prompt_tokens, expected_output, profile):
        super().__init__(daemon=True)
        self.file, self.base, self.token_file = Path(file), base.rstrip('/'), token_file
        self.estimator = Estimator(prompt_tokens, expected_output, profile)
        self.stopped = threading.Event()

    def slots(self):
        headers = {}
        if self.token_file:
            headers['Authorization'] = 'Bearer ' + Path(self.token_file).read_text().strip()
        with urllib.request.urlopen(urllib.request.Request(self.base + '/slots', headers=headers), timeout=2) as response:
            return json.load(response)

    def run(self):
        while not self.stopped.wait(INTERVAL):
            try:
                state = self.estimator.update(find_slot(self.slots(), self.estimator.prompt_tokens))
                write_progress(self.file, state)
            except Exception:
                # A missing /slots endpoint or a full disk must not stop the translation.
                pass

    def stop(self):
        self.stopped.set()
        self.join(timeout=2)


def job_progress(file, started_at, now=None):
    """Progress fields for a status response, or None when absent or stale."""
    now = time.time() if now is None else now
    try:
        state = json.loads(Path(file).read_text())
    except (OSError, ValueError):
        return None
    age = now - state.get('updated', 0)
    if age > STALE_SECONDS or state.get('eta_seconds') is None:
        return None
    eta = max(0, round(state['eta_seconds'] - age))
    return {'phase': state.get('phase', ''), 'eta_seconds': eta,
            'elapsed_seconds': max(0, round(now - started_at)) if started_at else None}

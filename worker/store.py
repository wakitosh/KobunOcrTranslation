"""Versioned storage and a bounded, shared OCR/LLM inference scheduler."""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import copy
import hashlib
import io
import json
import math
import os
from pathlib import Path
import re
import subprocess
import sys
import threading
import time
import uuid

from cache_storage import CacheStorage
from cache_policy import CACHE_WORKFLOWS, VERSION
from execution_policy import load_policy, validate_policy as validate_execution_policy, llm_parallel
import translation_progress
import word_hint_dictionaries


class Problem(Exception):
    def __init__(self, message, status=400, **details):
        super().__init__(message)
        self.status = status
        self.details = details


def atomic_json(file, value):
    temp = file.with_suffix(".tmp")
    temp.write_text(json.dumps(value, ensure_ascii=False, allow_nan=False, indent=2))
    os.replace(temp, file)


def validate_lines(lines, width, height):
    if not isinstance(lines, list) or len(lines) > 500:
        raise Problem("行は500件以内の配列で指定してください。")
    result, ids = [], set()
    for i, line in enumerate(lines):
        if not isinstance(line, dict) or not isinstance(line.get('id'), str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,80}", line['id']):
            raise Problem("行IDが不正です。")
        if line["id"] in ids:
            raise Problem("行IDが重複しています。")
        ids.add(line["id"])
        coords = []
        for key in ("x", "y", "width", "height"):
            value = line.get(key)
            if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
                raise Problem("枠の座標には有限の数値が必要です。")
            coords.append(round(value))
        x, y, w, h = coords
        if x < 0 or y < 0 or w < 4 or h < 4 or x+w > width or y+h > height:
            raise Problem("枠が画像の範囲外、または小さすぎます。")
        raw = line.get("raw")
        if raw is not None and (not isinstance(raw, str) or len(raw) > 4000):
            raise Problem("1行の翻刻は4000文字以内で指定してください。")
        row = {"id": line["id"], "x": x, "y": y, "width": w, "height": h,
            "readingOrder": i+1, "classId": 1, "confidence": 0,
            "direction": "vertical" if w < h else "horizontal"}
        if raw is not None:
            row["raw"] = raw
        result.append(row)
    return result


def validate_reading_direction(value):
    if value not in ('auto', 'ltr', 'rtl'):
        raise Problem('読み方向は自動、左から右、右から左のいずれかで指定してください。')
    return value


def validate_workflow(value):
    if value not in ('editorial', 'assist', 'assist_translation'):
        raise Problem('作業区分が不正です。')
    return value


TRANSCRIPTION_METADATA_LIMITS = {
    'title': 500, 'contributors': 2000, 'contributor_identifiers': 2000,
    'affiliation': 1000, 'contribution_note': 2000,
    'journal_title': 500, 'journal_issue': 200, 'journal_identifiers': 500,
    'publication_year': 20, 'publication_date': 30,
    'publication_pages': 100, 'publisher': 500, 'doi': 300, 'publication_url': 2000,
    'rights_status': 30, 'rights_holder': 500, 'rights_statement': 2000,
    'license_label': 300, 'license_url': 2000, 'citation': 3000,
}


def validate_transcription_metadata(value):
    if value is None:
        return {}
    if not isinstance(value, dict) or set(value) - set(TRANSCRIPTION_METADATA_LIMITS):
        raise Problem('研究成果・権利情報の項目が不正です。')
    result = {}
    for key, limit in TRANSCRIPTION_METADATA_LIMITS.items():
        text = value.get(key, '')
        if not isinstance(text, str) or len(text) > limit:
            raise Problem('研究成果・権利情報の文字数が上限を超えています。')
        text = text.strip()
        if text:
            result[key] = text
    if result.get('rights_status') not in (None, 'copyrighted', 'not_asserted', 'undetermined', 'other'):
        raise Problem('権利状態が不正です。')
    if result.get('rights_status') == 'copyrighted' and not result.get('rights_holder'):
        raise Problem('「著作権あり」を選ぶ場合は権利者を入力してください。')
    if result.get('rights_status') == 'other' and not result.get('rights_statement'):
        raise Problem('「その他・個別条件」を選ぶ場合は権利に関する説明を入力してください。')
    for key in ('publication_url', 'license_url'):
        url = result.get(key)
        if url and not re.fullmatch(r'https?://[^\s]{1,1990}', url):
            raise Problem('掲載先・ライセンスのURLはhttpまたはhttpsで入力してください。')
    return result


class Store(CacheStorage):
    def __init__(self, root, config, runner=None, llm_capacity=None):
        self.root = Path(root)
        self.root.mkdir(parents=True, exist_ok=True)
        self.config = config
        self.lock = threading.RLock()
        self.execution_policy = load_policy(self.root)
        self.executor = ThreadPoolExecutor(max_workers=8, thread_name_prefix="kobun")
        self._waiting = []
        self._running = {}
        self._llm_capacity = llm_capacity
        self._idle = threading.Condition(self.lock)
        self._closing = False
        self.pending = 0
        self.maintenance = False
        self.runner = runner or self.run_engine
        self._speed_file = self.root/'translation-speed.json'
        try:
            self.speed_samples = [s for s in json.loads(self._speed_file.read_text()) if isinstance(s, dict)][-translation_progress.SAMPLES:]
        except (OSError, ValueError, TypeError):
            self.speed_samples = []
        self._init_cache()
        # Interrupted work is visible and can be retried; never silently restarted.
        for file in self._document_files():
            doc = json.loads(file.read_text())
            if doc.get("job", {}).get("status") in ("queued", "running"):
                doc["job"].update(status="error", error="実行部が停止しました。保存済み状態から再実行してください。")
                doc["status"] = "error"
                if doc.get('workflow') in CACHE_WORKFLOWS:
                    doc['cache_completed_at'] = time.time()
                self.commit(doc, "interrupted", doc['job'].get('actor'))
        self._start_cache_cleanup()

    def directory(self, ident):
        if not isinstance(ident, str) or not re.fullmatch(r"[a-f0-9]{24}", ident):
            raise Problem("作業IDが不正です。", 404)
        temporary = self.temporary_root/ident
        return temporary if temporary.exists() else self.root/ident

    def get(self, ident):
        with self.lock:
            doc = self._check_cache(self._read_raw(ident))
            self._index_doc(doc)
            job = doc.get('job', {})
            job.pop('queue_position', None)
            job.pop('jobs_ahead', None)
            job.pop('progress', None)
            if job.get('status') == 'running' and job.get('operation') == 'translate' and job.get('id'):
                progress = translation_progress.job_progress(
                    self.directory(ident)/'runs'/job['id']/'progress.json', job.get('started_at'))
                if progress:
                    job['progress'] = progress
            if job.get('status') == 'queued':
                index = next((i for i, (_, queued) in enumerate(self._waiting) if queued['id'] == job['id']), None)
                job['queue_position'] = index + 1 if index is not None else 0
                job['jobs_ahead'] = len(self._running) + index if index is not None else 0
            return doc

    @staticmethod
    def _kind(job):
        return 'llm' if job['operation'] == 'translate' else 'ocr'

    def _llm_limit(self):
        requested = llm_parallel(self.execution_policy)
        return min(requested, max(1, int(self._llm_capacity()))) if self._llm_capacity else requested

    def execution_status(self):
        with self.lock:
            actual = max(1, int(self._llm_capacity())) if self._llm_capacity else llm_parallel(self.execution_policy)
            return {'policy': dict(self.execution_policy), 'running': len(self._running),
                'waiting': len(self._waiting), 'pending': self.pending,
                'running_ocr': sum(self._kind(job) == 'ocr' for _, job in self._running.values()),
                'running_llm': sum(self._kind(job) == 'llm' for _, job in self._running.values()),
                'effective_llm_concurrency': self._llm_limit(),
                'llm_restart_required': actual != llm_parallel(self.execution_policy)}

    def _can_start(self, job):
        kind = self._kind(job)
        limit = self._llm_limit() if kind == 'llm' else self.execution_policy['ocr_concurrency']
        return len(self._running) < self.execution_policy['total_concurrency'] and sum(
            self._kind(active) == kind for _, active in self._running.values()) < limit

    def _check_admission(self, operation, request_scope=None):
        if self.maintenance or self._closing:
            raise Problem('実行サービスの切替中です。少し待ってから再実行してください。', 503)
        if request_scope is not None:
            if not isinstance(request_scope, str) or not re.fullmatch(r'[a-f0-9]{64}', request_scope):
                raise Problem('閲覧セッションの指定が不正です。')
            unfinished = [*self._waiting, *self._running.values()]
            if sum(job.get('request_scope') == request_scope for _, job in unfinished) >= self.execution_policy['session_pending']:
                raise Problem('このブラウザでは別のページを処理中、または処理待ちです。先の処理が完了してからお試しください。',
                    429, error_reason='session_busy')
        if len(self._waiting) >= self.execution_policy['max_waiting'] and not self._can_start({'operation': operation}):
            raise Problem('現在混雑しています。少し待ってからお試しください。', 429, error_reason='queue_full')

    def _dispatch(self):
        # Reserve both the common slot and the operation slot before submitting.
        # A blocked OCR/LLM class does not leave the other class's slots idle.
        while True:
            index = next((i for i, (_, job) in enumerate(self._waiting) if self._can_start(job)), None)
            if index is None:
                return
            ident, job = self._waiting.pop(index)
            self._running[job['id']] = (ident, job)
            self.executor.submit(self.perform, ident, copy.deepcopy(job))

    def set_execution_policy(self, value):
        try:
            policy = validate_execution_policy(value)
        except ValueError as exc:
            raise Problem(str(exc)) from exc
        with self.lock:
            if policy != self.execution_policy:
                atomic_json(self.root/'execution-policy.json', policy)
                self.execution_policy = policy
                self._dispatch()
            return self.execution_status()

    def list(self):
        with self.lock:
            docs = [json.loads(f.read_text()) for f in sorted(self.root.glob("*/document.json"), reverse=True)]
            return [doc for doc in docs if doc.get('workflow', 'editorial') == 'editorial']

    def history(self, ident):
        self.get(ident)
        with self.lock:
            return [json.loads(f.read_text()) for f in sorted((self.directory(ident)/"history").glob("*.json"))]

    def write(self, doc):
        atomic_json(self.directory(doc["id"])/"document.json", doc)
        self._index_doc(doc)

    def commit(self, doc, event, actor=None):
        doc["revision"] += 1
        doc["history_count"] = doc["revision"]
        folder = self.directory(doc["id"])/"history"
        folder.mkdir(exist_ok=True)
        record = {"event": event, "recorded_at": time.time(), "document": doc}
        if doc.get('workflow') in CACHE_WORKFLOWS:
            record.pop('document')
            record['document_id'] = doc['id']
        if actor is not None:
            record['actor'] = actor
        atomic_json(folder/f'{doc["revision"]:06d}.json', record)
        self.write(doc)

    def existing(self, source):
        workflow = validate_workflow(source.get('workflow', 'editorial'))
        scope = self.cache_scope(source)
        with self.lock:
            rows = self._cache_db.execute('SELECT id FROM documents WHERE workflow=? AND media=? AND url=? AND scope=?',
                (workflow, source['media_id'], source['image_url'], scope)).fetchall()
            for (ident,) in rows:
                try:
                    return self.get(ident)
                except Problem as exc:
                    if exc.status not in (404, 410):
                        raise
        return None

    def create(self, source, data, fetch_ms=0):
        from PIL import Image
        Image.MAX_IMAGE_PIXELS = 25_000_000
        with Image.open(io.BytesIO(data)) as image:
            width, height = image.size
            if width < 4 or height < 4 or width*height > 25_000_000 or image.format != "JPEG":
                raise Problem("入力は2500万画素以下のJPEG画像で指定してください。")
            image.load()
        digest = hashlib.sha256(data).hexdigest()
        workflow = validate_workflow(source.get('workflow', 'editorial'))
        # Preserve identifiers made before workflows were introduced.
        identity = f'{source["media_id"]}:{digest}' if workflow == 'editorial' else f'{workflow}:{source["media_id"]}:{digest}'
        ident = hashlib.sha256(identity.encode()).hexdigest()[:24] if workflow == 'editorial' else uuid.uuid4().hex[:24]
        with self.lock:
            if workflow in CACHE_WORKFLOWS:
                self.cache_scope(source)
                self._ensure_cache_capacity(len(data) + 2 * 1024**2)
            folder = self.root/ident if workflow == 'editorial' else self.temporary_root/ident
            if (folder/"document.json").exists():
                return self.get(ident)
            folder.mkdir(exist_ok=True)
            (folder/"image.jpg").write_bytes(data)
            doc = {"id": ident, "workflow": workflow, "publication_state": "draft", "source": source,
                "width": width, "height": height, "image_sha256": digest,
                "revision": 0, "history_count": 0, "lines": [], "regions": [], "translation": None,
                "reading_direction": "auto", "status": "image", "created_at": time.time(),
                "last_metrics": {"image_fetch_ms": fetch_ms}}
            if workflow in CACHE_WORKFLOWS:
                doc.update(retention_version=VERSION, ocr_fingerprint=self._fingerprints.ocr(),
                    translation_fingerprint=self._fingerprints.translation())
            self.commit(doc, "image_saved")
            return doc

    def check_revision(self, doc, revision):
        if type(revision) is not int or revision != doc["revision"]:
            raise Problem("別の画面で更新されました。ページを開き直してから調整してください。", 409)
        if doc.get("job", {}).get("status") in ("queued", "running"):
            raise Problem("処理中のため変更できません。", 409)

    def save_layout(self, ident, body):
        with self.lock:
            doc = self.get(ident)
            self.check_revision(doc, body.get("base_revision"))
            reading_direction = validate_reading_direction(body.get('reading_direction', doc.get('reading_direction', 'auto')))
            direction_changed = reading_direction != doc.get('reading_direction', 'auto')
            lines = validate_lines(body.get("lines"), doc["width"], doc["height"])
            previous = {line["id"]: line for line in doc["lines"]}
            for line in lines:
                if direction_changed:
                    line.pop("raw", None)
                    line.pop("machineRaw", None)
                old = previous.get(line["id"])
                same_box = old and all(line[k] == old[k] for k in ("x", "y", "width", "height"))
                if same_box:
                    for key in ("confidence", "ndlClass"):
                        if key in old:
                            line[key] = old[key]
                    if not direction_changed and 'machineRaw' in old:
                        line['machineRaw'] = old['machineRaw']
                elif old:
                    # A stale transcription must not be associated with a changed crop.
                    line.pop("raw", None)
            doc.update(lines=lines, reading_direction=reading_direction,
                translation=None, translation_draft=None, status="edited", publication_state='draft')
            self.commit(doc, "human_edit")
            return doc

    def recognize_private_layout(self, ident, body):
        """Fork visitor adjustments into the current view; never edit a shared source."""
        allowed = {'scope', 'base_revision', 'lines', 'reading_direction', 'request_scope'}
        if set(body) - allowed or not {'scope', 'base_revision', 'lines', 'reading_direction'} <= set(body):
            raise Problem('レイアウトの指定が不正です。')
        scope = self.cache_scope({'cache_scope': body['scope']})
        if scope == 'shared':
            raise Problem('個人用の閲覧セッションが必要です。', 403)
        with self.lock:
            parent = self.get(ident)
            if parent.get('workflow') != 'assist':
                raise Problem('確認・公開用データのレイアウトは変更できません。', 409)
            if self.cache_scope(parent['source']) not in ('shared', scope):
                raise Problem('結果が見つかりません。', 404)
            self.check_revision(parent, body['base_revision'])
            direction = validate_reading_direction(body['reading_direction'])
            # Text, source URLs and publication metadata cannot be supplied here.
            if not isinstance(body['lines'], list) or any(not isinstance(line, dict)
                or set(line) - {'id', 'x', 'y', 'width', 'height'} for line in body['lines']):
                raise Problem('行枠の指定が不正です。')
            lines = validate_lines(body['lines'], parent['width'], parent['height'])
            if not lines:
                raise Problem('文字認識する行枠を1つ以上指定してください。')
            if sum(line['width'] * line['height'] for line in lines) > 2 * parent['width'] * parent['height']:
                raise Problem('行枠の合計面積が大きすぎます。重なった枠や大きすぎる枠を減らしてください。')
            if self.maintenance:
                raise Problem('実行サービスの切替中です。少し待ってから再実行してください。', 503)
            request_scope = body.get('request_scope', scope)
            # Reject a full queue before copying an image or changing any layout.
            self._check_admission('recognize', request_scope)
            personal = parent
            created = False
            if self.cache_scope(parent['source']) == 'shared':
                source = {**parent['source'], 'cache_scope': scope}
                personal = self.existing(source)
                if personal:
                    self.check_revision(personal, personal['revision'])
                else:
                    self._cache_protected.add(ident)
                    try:
                        personal = self.create(source, (self.directory(ident)/'image.jpg').read_bytes())
                        created = True
                    finally:
                        self._cache_protected.discard(ident)
            original = copy.deepcopy(personal)
            try:
                personal = self.save_layout(personal['id'], {'base_revision': personal['revision'],
                    'lines': lines, 'reading_direction': direction})
                personal.update(visitor_layout=True, regions=copy.deepcopy(parent['regions']))
                self.write(personal)
                return self.submit(personal['id'], {'operation': 'recognize',
                    'base_revision': personal['revision'], 'request_scope': request_scope})
            except Exception:
                if created:
                    self._delete_cache_doc(personal)
                else:
                    self.write(original)
                raise

    def save_transcription(self, ident, body):
        """Update line text only; geometry, order, OCR output and history remain attributable."""
        with self.lock:
            doc = self.get(ident)
            self.check_revision(doc, body.get('base_revision'))
            submitted = body.get('lines')
            if not isinstance(submitted, list) or len(submitted) != len(doc['lines']):
                raise Problem('翻刻の行数が保存済みレイアウトと一致しません。')
            values = {}
            for line in submitted:
                if not isinstance(line, dict) or set(line) != {'id', 'raw'}:
                    raise Problem('翻刻には行IDと本文だけを指定してください。')
                ident_value, raw = line['id'], line['raw']
                if not isinstance(ident_value, str) or ident_value in values:
                    raise Problem('翻刻の行IDが不正です。')
                if not isinstance(raw, str) or len(raw) > 4000:
                    raise Problem('1行の翻刻は4000文字以内で指定してください。')
                values[ident_value] = raw
            stored_ids = [line['id'] for line in doc['lines']]
            if list(values) != stored_ids:
                raise Problem('翻刻の行と読み順が保存済みレイアウトと一致しません。')
            if not any(raw.strip() for raw in values.values()):
                raise Problem('翻刻を1文字以上入力してください。')
            actor = body.get('actor')
            if (not isinstance(actor, dict) or type(actor.get('id')) is not int or actor['id'] <= 0
                or not isinstance(actor.get('name'), str) or not actor['name'] or len(actor['name']) > 200
                or not isinstance(actor.get('role'), str) or not re.fullmatch(r'[a-z_]{1,80}', actor['role'])):
                raise Problem('編集者の記録が不正です。')
            changed = False
            for line in doc['lines']:
                if line.get('raw') != values[line['id']]:
                    line['raw'] = values[line['id']]
                    changed = True
            if not changed:
                return doc
            recorded_at = time.time()
            doc.update(translation=None, translation_draft=None, status='transcription', publication_state='draft',
                transcription_updated_at=recorded_at, transcription_editor=actor)
            self.commit(doc, 'transcription_edit', actor)
            return doc

    def translation_input(self, doc, body):
        selected = body.get('line_ids')
        lines = doc['lines']
        if not isinstance(selected, list) or not selected or any(not isinstance(s, str) for s in selected):
            raise Problem('翻訳する行の範囲を指定してください。')
        ids = [line['id'] for line in lines]
        if len(set(selected)) != len(selected) or not set(selected).issubset(ids):
            raise Problem('翻訳対象の行が不正です。')
        first = ids.index(selected[0])
        if ids[first:first+len(selected)] != selected:
            raise Problem('読み順に連続した行を指定してください。')
        text = body.get('text')
        if not isinstance(text, str) or not text.strip() or len(text) > 16000:
            raise Problem('翻訳用本文は1〜16000文字で入力してください。')
        targets = lines[first:first+len(selected)]
        if any('raw' not in line for line in targets):
            raise Problem('範囲内に未認識の行があります。翻刻を確認してください。')
        return {'text': text, 'line_ids': selected,
            'source_transcription': '\n'.join(line['raw'] for line in targets)}

    def save_translation_input(self, ident, body):
        with self.lock:
            doc = self.get(ident)
            self.check_revision(doc, body.get('base_revision'))
            draft = self.translation_input(doc, body)
            if doc.get('translation_draft') == draft:
                return doc
            doc.update(translation_draft=draft, translation=None, publication_state='draft')
            self.commit(doc, 'translation_input_edit')
            return doc

    def delete_translation(self, ident, body):
        """Remove the current generated translation while retaining input and version history."""
        with self.lock:
            doc = self.get(ident)
            self.check_revision(doc, body.get('base_revision'))
            if doc.get('translation') is None:
                return doc
            actor = body.get('actor')
            if (not isinstance(actor, dict) or type(actor.get('id')) is not int or actor['id'] <= 0
                or not isinstance(actor.get('name'), str) or not actor['name'] or len(actor['name']) > 200
                or not isinstance(actor.get('role'), str) or not re.fullmatch(r'[a-z_]{1,80}', actor['role'])):
                raise Problem('削除者の記録が不正です。')
            doc.update(translation=None, status='translation_deleted', publication_state='draft')
            self.commit(doc, 'translation_delete', actor)
            return doc

    def save_manual_translation(self, ident, body):
        """Save an editorial translation, including browser-imported commercial output."""
        with self.lock:
            doc = self.get(ident)
            if doc.get('workflow', 'editorial') != 'editorial':
                raise Problem('公開閲覧用の機械処理結果には訳文を入力できません。')
            self.check_revision(doc, body.get('base_revision'))
            if any(key in body for key in ('api_key', 'key', 'passphrase')):
                raise Problem('APIキーやパスフレーズはサーバへ送信できません。')
            method = body.get('method', 'manual')
            if method not in ('manual', 'commercial'):
                raise Problem('現代語訳の作成方法が不正です。')
            provider, model, prompt_revision = '', '', ''
            if method == 'commercial':
                provider, model = body.get('provider'), body.get('model')
                prompt_revision = body.get('prompt_revision')
                if (provider not in ('openai', 'anthropic', 'google')
                    or not isinstance(model, str) or not re.fullmatch(r'[A-Za-z0-9._-]{1,120}', model)
                    or prompt_revision != 'kobun-browser-translation-1'
                    or type(body.get('human_edited', False)) is not bool):
                    raise Problem('商用LLMのモデル・生成情報が不正です。')
            text = body.get('text')
            if not isinstance(text, str) or not text.strip() or len(text) > 32000:
                raise Problem('現代語訳は1〜32000文字で入力してください。')
            source = self.translation_input(doc, {
                'text': body.get('input'), 'line_ids': body.get('line_ids'),
            })
            actor = body.get('actor')
            if (not isinstance(actor, dict) or type(actor.get('id')) is not int or actor['id'] <= 0
                or not isinstance(actor.get('name'), str) or not actor['name'] or len(actor['name']) > 200
                or not isinstance(actor.get('role'), str) or not re.fullmatch(r'[a-z_]{1,80}', actor['role'])):
                raise Problem('訳文入力者の記録が不正です。')
            translation = {
                'text': text.strip(), 'input': source['text'], 'line_ids': source['line_ids'],
                'source_transcription': source['source_transcription'],
                'input_edited': source['text'] != source['source_transcription'].replace('\n', ''),
                'method': method, 'model': model, 'uncertainties': [], 'review_warnings': [],
                'editor': actor, 'edited_at': time.time(),
            }
            if method == 'commercial':
                from translation_policy import check_text
                from translation_input import model_input
                try:
                    translation['text'], warnings, _ = check_text(text, model_input(source['text'])[1])
                except ValueError as error:
                    raise Problem(str(error)) from error
                translation.update(provider=provider, prompt_revision=prompt_revision,
                    human_edited=body.get('human_edited', False),
                    origin='browser_import',
                    review_warnings=['商用LLMの生成結果を管理者がブラウザから取り込んだ訳です。内容を確認してください。', *warnings])
            if doc.get('translation') == translation:
                return doc
            event = 'translation_commercial' if method == 'commercial' else 'translation_manual'
            doc.update(translation=translation, translation_draft=source,
                status=event, publication_state='draft')
            self.commit(doc, event, actor)
            return doc

    def save_review(self, ident, body):
        """Record an accountable editorial decision without changing generated content."""
        with self.lock:
            doc = self.get(ident)
            if doc.get('workflow', 'editorial') != 'editorial':
                raise Problem('公開閲覧用の機械処理結果は審査対象にできません。')
            self.check_revision(doc, body.get('base_revision'))
            state = body.get('state')
            if state not in ('draft', 'reviewed', 'published'):
                raise Problem('公開状態が不正です。')
            if state in ('reviewed', 'published'):
                if not doc.get('lines') or any('raw' not in line for line in doc['lines']):
                    raise Problem('全行の翻刻を確認してから状態を変更してください。')
            if (state == 'published'
                    and doc.get('publication_state', 'draft') not in ('reviewed', 'published')):
                raise Problem('先に確認済みにしてください。', 409)
            actor = body.get('actor')
            if (not isinstance(actor, dict) or type(actor.get('id')) is not int or actor['id'] <= 0
                or not isinstance(actor.get('name'), str) or not actor['name'] or len(actor['name']) > 200
                or not isinstance(actor.get('role'), str) or not re.fullmatch(r'[a-z_]{1,80}', actor['role'])):
                raise Problem('確認者の記録が不正です。')
            note = body.get('note', '')
            if not isinstance(note, str) or len(note) > 2000:
                raise Problem('確認メモは2000文字以内で入力してください。')
            credit = body.get('credit', '')
            if not isinstance(credit, str) or len(credit) > 500:
                raise Problem('翻刻責任者は500文字以内で入力してください。')
            credit = credit.strip()
            if state in ('reviewed', 'published') and not credit:
                raise Problem('確認済みまたは公開にするには、翻刻責任者を入力してください。')
            metadata = validate_transcription_metadata(body.get('metadata'))
            state_changed = doc.get('publication_state', 'draft') != state
            if (not state_changed and doc.get('review_note', '') == note
                    and doc.get('transcription_credit', '') == credit
                    and doc.get('transcription_metadata', {}) == metadata):
                return doc
            doc.update(publication_state=state, reviewed_at=time.time(), reviewer=actor,
                       review_note=note, transcription_credit=credit, transcription_metadata=metadata)
            self.commit(doc, 'publication_' + state if state_changed else 'publication_metadata', actor)
            return doc

    def set_maintenance(self, enabled):
        if type(enabled) is not bool:
            raise Problem('保守状態には真偽値を指定してください。')
        with self.lock:
            if enabled and self.pending:
                raise Problem('処理中のジョブがあります。完了後に操作してください。', 409)
            self.maintenance = enabled
            return {'maintenance': self.maintenance}

    def manage_cache(self, ident, body, *, before_regenerate=None):
        """Maintain shared assistance results, independently of editorial data."""
        if set(body) - {'word_hint_dictionary'} != {'target', 'action', 'base_revision', 'actor'}:
            raise Problem('キャッシュ操作の指定が不正です。')
        target, action, actor = body['target'], body['action'], body['actor']
        if target not in ('transcription', 'translation') or action not in ('delete', 'regenerate'):
            raise Problem('キャッシュ操作の指定が不正です。')
        if 'word_hint_dictionary' in body and (target, action) != ('translation', 'regenerate'):
            raise Problem('語の手掛かりの辞書は現代語訳の再生成にだけ指定できます。')
        if (not isinstance(actor, dict) or set(actor) != {'id', 'name', 'role'}
            or type(actor.get('id')) is not int or actor['id'] <= 0
            or not isinstance(actor.get('name'), str) or not actor['name'].strip() or len(actor['name']) > 200
            or actor.get('role') != 'global_admin'):
            raise Problem('共有キャッシュの操作には全体管理者の権限が必要です。', 403)
        with self.lock:
            doc = self.get(ident)
            if doc.get('workflow') != 'assist':
                raise Problem('確認・公開用のデータはキャッシュ操作の対象外です。', 409)
            if self.cache_scope(doc['source']) != 'shared':
                raise Problem('閲覧ごとの一時結果は共有キャッシュ操作の対象外です。', 409)
            if target == 'translation' and self.cache_policy['translation_mode'] != 'shared':
                raise Problem('機械現代語訳は閲覧ごとの一時結果として扱います。', 403)
            self.check_revision(doc, body['base_revision'])
            if action == 'regenerate':
                if before_regenerate:
                    before_regenerate(target)
                return self.submit(ident, {
                    'operation': 'ocr' if target == 'transcription' else 'translate',
                    'base_revision': body['base_revision'],
                    'word_hint_dictionary': body.get('word_hint_dictionary'),
                }, cache_actor=actor)
            self._scrub_translation(doc, event=None)
            doc.update(translation=None, translation_draft=None)
            provenance = doc.setdefault('provenance', {})
            provenance.pop('translate', None)
            if target == 'transcription':
                doc.update(lines=[], regions=[], status='cache_deleted', last_metrics={})
                doc.pop('job', None)
                for operation in ('layout', 'recognize', 'ocr'):
                    provenance.pop(operation, None)
            else:
                doc['status'] = 'recognize' if doc['lines'] and all('raw' in line for line in doc['lines']) else 'image'
                if doc.get('job', {}).get('operation') == 'translate':
                    doc.pop('job', None)
                    doc['last_metrics'] = {}
            self.commit(doc, f'cache_{target}_deleted', actor)
            return doc

    def submit(self, ident, body, *, cache_actor=None):
        with self.lock:
            if self.maintenance:
                raise Problem('実行サービスの切替中です。少し待ってから再実行してください。', 503)
            doc = self.get(ident)
            operation = body.get("operation")
            if operation not in ("layout", "recognize", "translate") and not (operation == 'ocr' and cache_actor):
                raise Problem("未対応の処理です。")
            if operation == 'translate' and doc.get('workflow') == 'assist' and (
                self.cache_policy['translation_mode'] != 'shared' or self.cache_scope(doc['source']) != 'shared'):
                raise Problem('機械現代語訳は閲覧ごとの一時処理として実行してください。', 409)
            selected = body.get('line_ids')
            hints = self._word_hint_choice(doc, operation, body)
            draft = doc.get('translation_draft') if operation == 'translate' and not cache_actor else None
            if draft:
                if selected is not None and selected != draft['line_ids']:
                    raise Problem('保存した翻訳用本文と行範囲が一致しません。')
                selected = draft['line_ids']
            # A double click joins an existing identical operation, without spawning a process.
            current = doc.get("job", {})
            if current.get("status") in ("queued", "running"):
                if (current["operation"] == operation and current.get("line_ids") == selected
                        and current.get('word_hint_dictionary') == hints):
                    return doc
                raise Problem("このページは処理中です。", 409)
            self.check_revision(doc, body.get("base_revision"))
            if operation == "layout" and doc["lines"] and not body.get("force"):
                raise Problem("レイアウトの再認識には確認が必要です。", 409)
            if operation in ("recognize", "translate") and not doc["lines"]:
                raise Problem("先にレイアウトを認識・調整してください。")
            if selected is not None and (not isinstance(selected, list) or not selected
                or any(not isinstance(s, str) for s in selected) or len(set(selected)) != len(selected)
                or not set(selected).issubset({line["id"] for line in doc["lines"]})):
                raise Problem("翻訳対象の行が不正です。")
            if operation == "translate":
                targets = [line for line in doc["lines"] if selected is None or line["id"] in selected]
                if any("raw" not in line for line in targets) or not any(line.get("raw", "").strip() for line in targets):
                    raise Problem("未認識の行があります。先に文字認識または翻刻入力を行ってください。")
            request_scope = body.get('request_scope')
            if request_scope is None and doc.get('workflow') in CACHE_WORKFLOWS:
                scope = self.cache_scope(doc['source'])
                request_scope = None if scope == 'shared' else scope
            self._check_admission(operation, request_scope)
            job = {"id": uuid.uuid4().hex, "operation": operation, "status": "queued", "line_ids": selected,
                "input_revision": doc["revision"], "accepted_at": time.time()}
            if request_scope is not None:
                job['request_scope'] = request_scope
            if operation == 'translate':
                job['input_text'] = draft['text'] if draft else ''.join(line.get('raw', '') for line in targets)
                if hints is not None:
                    job['word_hint_dictionary'] = hints
                if doc.get('workflow') == 'assist':
                    doc['translation_attempted_at'] = job['accepted_at']
            if cache_actor:
                job['cache_target'] = 'transcription' if operation == 'ocr' else 'translation'
                job['actor'] = cache_actor
                # Admission and its history entry are one locked operation.
                # Keep the previous usable result until inference succeeds.
                job['input_revision'] = doc['revision'] + 1
            doc["job"] = job
            if cache_actor:
                self.commit(doc, f"cache_{job['cache_target']}_regeneration_requested", cache_actor)
            else:
                self.write(doc)
            self.pending += 1
            self._waiting.append((ident, copy.deepcopy(job)))
            self._dispatch()
            return self.get(ident)

    def _word_hint_choice(self, doc, operation, body):
        """Dictionary chosen for this request ('' for none), or None to use the runtime default."""
        if body.get('word_hint_dictionary') is None:
            return None
        if operation != 'translate':
            raise Problem('語の手掛かりの辞書は現代語訳にだけ指定できます。')
        try:
            choice = word_hint_dictionaries.resolve(body['word_hint_dictionary'])
        except ValueError as exc:
            raise Problem(str(exc)) from exc
        if choice and not word_hint_dictionaries.directory(choice, self.config):
            raise Problem('指定した語の手掛かりの辞書は導入されていません。')
        # Omeka sends the item's dictionary, so a shared cached translation depends on the item, not on who asked.
        return choice

    def word_hint_dictionaries(self):
        return word_hint_dictionaries.listing(self.config)

    def run_engine(self, payload, folder):
        atomic_json(folder/"input.json", payload)
        started = time.perf_counter()
        try:
            completed = subprocess.run([sys.executable, str(Path(__file__).with_name("engine.py")),
                "--input", str(folder/"input.json"), "--output", str(folder/"output.json")],
                capture_output=True, text=True, timeout=self.config.get("job_timeout", 300))
        except subprocess.TimeoutExpired as exc:
            (folder/'stdout.log').write_bytes(exc.stdout or b'')
            (folder/'stderr.log').write_bytes(exc.stderr or b'')
            raise
        (folder/"stdout.log").write_text(completed.stdout)
        (folder/"stderr.log").write_text(completed.stderr)
        if completed.returncode:
            reason = completed.stderr.strip().splitlines()[-1] if completed.stderr.strip() else "文字認識処理が終了しました。"
            raise Problem(reason[:600], 500)
        result = json.loads((folder/"output.json").read_text())
        result["metrics"]["subprocess_wall_ms"] = (time.perf_counter()-started)*1000
        return result

    def perform(self, ident, job):
        try:
            with self.lock:
                doc = self.get(ident)
                job.update(status="running", started_at=time.time())
                doc["job"] = job
                self.write(doc)
                folder = self.directory(ident)/"runs"/job["id"]
                folder.mkdir(parents=True)
                payload = {"config": self.config, "operation": job["operation"], "line_ids": job.get("line_ids"),
                    "run_dir": str(folder),
                    "image_path": str(self.directory(ident)/"image.jpg"), "lines": doc["lines"], "regions": doc["regions"],
                    "reading_direction": doc.get('reading_direction', 'auto')}
                if job['operation'] == 'translate':
                    payload['input_text'] = job['input_text']
                    payload['speed_profile'] = translation_progress.profile_from_samples(self.speed_samples)
                    if 'word_hint_dictionary' in job:
                        payload['word_hint_dictionary'] = job['word_hint_dictionary']
                        payload['word_hint_dictionary_dir'] = word_hint_dictionaries.directory(job['word_hint_dictionary'], self.config)
            if job['operation'] == 'ocr':
                stages = {}
                for operation in ('layout', 'recognize'):
                    stage_folder = folder/operation
                    stage_folder.mkdir()
                    with self.lock:
                        doc = self.get(ident)
                        job['phase'] = operation
                        doc['job'] = job
                        self.write(doc)
                    payload.update(operation=operation, run_dir=str(stage_folder))
                    result = self.runner(payload, stage_folder)
                    validate_lines(result['lines'], doc['width'], doc['height'])
                    if not result['lines']:
                        raise Problem('画像から文字行を検出できませんでした。')
                    if operation == 'recognize' and any('raw' not in line for line in result['lines']):
                        raise Problem('文字認識が完了しなかったため、以前の結果を保持しました。')
                    stages[operation] = result['metrics']
                    payload.update(lines=result['lines'], regions=result.get('regions', []))
                result['stage_metrics'] = stages
            else:
                result = self.runner(payload, folder)
            with self.lock:
                doc = self.get(ident)
                if doc["revision"] != job["input_revision"] or doc["job"]["id"] != job["id"]:
                    raise Problem("入力の版が変わったため結果を採用しませんでした。", 409)
                if job["operation"] in ("layout", "recognize", "ocr"):
                    validate_lines(result["lines"], doc["width"], doc["height"])
                    if doc.get('workflow') == 'assist':
                        self._scrub_translation(doc, event=None, keep_run=job['id'])
                    doc.update(lines=result["lines"], regions=result.get("regions", []), translation=None, translation_draft=None)
                    doc.setdefault('provenance', {}).pop('translate', None)
                    if doc.get('workflow') == 'assist':
                        self._invalidate_children(ident)
                        doc['ocr_fingerprint'] = self._fingerprints.ocr()
                        if job['operation'] in ('recognize', 'ocr'):
                            doc['ocr_generated_at'] = time.time()
                else:
                    if doc.get('workflow') == 'assist' and self.cache_policy['translation_mode'] != 'shared':
                        raise Problem('保存方針が変更されたため共有訳を保存しませんでした。', 409)
                    if doc.get('workflow') == 'assist':
                        self._scrub_translation(doc, event=None, keep_run=job['id'])
                    doc["translation"] = result["translation"]
                    self._record_speed(result['metrics'])
                    if doc.get('workflow') in CACHE_WORKFLOWS:
                        doc.update(translation_generated_at=time.time(), translation_fingerprint=self._fingerprints.translation())
                metrics = {**result["metrics"], "queue_ms": (job["started_at"]-job["accepted_at"])*1000,
                    "end_to_end_ms": (time.time()-job["accepted_at"])*1000}
                job.update(status="completed", finished_at=time.time(), metrics=metrics)
                provenance = doc.setdefault('provenance', {})
                for operation, stage_metrics in result.get('stage_metrics', {job['operation']: metrics}).items():
                    provenance[operation] = {key: stage_metrics[key] for key in (
                        'ndl_revision', 'weights_sha256', 'llm_model_sha256', 'llama_revision',
                        'prompt_revision', 'word_hint_dictionary', 'word_hint_revision', 'engine_ms', 'end_to_end_ms')
                        if key in stage_metrics}
                    provenance[operation]['recorded_at'] = time.time()
                doc.update(job=job, last_metrics=metrics, status=job["operation"], publication_state='draft')
                if doc.get('workflow') in CACHE_WORKFLOWS:
                    doc['cache_completed_at'] = time.time()
                event = f"cache_{job['cache_target']}_regenerated" if job.get('cache_target') else job['operation']
                self.commit(doc, event, job.get('actor'))
        except Exception as exc:
            with self.lock:
                doc = self.get(ident)
                error = "処理が制限時間を超えたため停止しました。" if isinstance(exc, subprocess.TimeoutExpired) else str(exc)
                metrics = {'end_to_end_ms': (time.time()-job['accepted_at'])*1000,
                    'queue_ms': (job.get('started_at', time.time())-job['accepted_at'])*1000,
                    'failure_type': type(exc).__name__, 'job_timeout_seconds': self.config.get('job_timeout', 300)}
                job.update(status="error", error=error, finished_at=time.time(), metrics=metrics)
                doc.update(job=job, status="error", last_metrics=metrics)
                if doc.get('workflow') in CACHE_WORKFLOWS:
                    doc['cache_completed_at'] = time.time()
                self.commit(doc, "error", job.get('actor'))
        finally:
            with self.lock:
                self._running.pop(job['id'], None)
                self.pending -= 1
                self._dispatch()
                self._idle.notify_all()
                self.cleanup_cache()

    def _record_speed(self, metrics):
        sample = translation_progress.sample_from_metrics(metrics, metrics.get('source_chars') or 0)
        if sample:
            self.speed_samples = [*self.speed_samples, sample][-translation_progress.SAMPLES:]
            try:
                atomic_json(self._speed_file, self.speed_samples)
            except OSError:
                pass

    def close(self):
        with self._idle:
            self._closing = True
            while self.pending:
                self._idle.wait()
        self._cache_stop.set()
        if self._cache_thread:
            self._cache_thread.join(timeout=5)
        self.executor.shutdown(wait=True)
        self._cache_db.close()

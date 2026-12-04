import copy
import io
import json
from pathlib import Path
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from PIL import Image

from assets import catalog
from cache_policy import DEFAULTS
from engine import translate
from store import Problem, Store
import word_hint_dictionaries

LINE = {'id': 'l1', 'x': 10, 'y': 10, 'width': 10, 'height': 80, 'readingOrder': 1, 'raw': '春はあけぼの'}
SOURCE = {'media_id': 1, 'item_id': 1, 'image_url': 'https://example.org/page.jpg'}
SCOPE = 'a' * 64


def install(root, dictionary_id):
    entry = next(e for e in catalog()['dictionaries'] if e['id'] == dictionary_id)
    target = Path(root) / dictionary_id
    target.mkdir(parents=True)
    for name in entry['files']:
        (target / name).write_bytes(b'x')
    (target / '.source.json').write_text(json.dumps({'id': dictionary_id, 'sha256': entry['sha256']}))
    return target


class WordHintSelectionTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        root = Path(self.temp.name) / 'dictionaries'
        chuko = install(root, 'unidic-chuko')
        install(root, 'unidic-kinsei-edo')
        self.config = {'gloss_dictionaries_root': str(root), 'gloss_dictionary': 'unidic-chuko', 'gloss_dictionary_dir': str(chuko)}
        self.payloads, self.release = [], threading.Event()
        self.store = Store(Path(self.temp.name) / 'data', self.config, self.runner)
        self.store.set_cache_policy({**DEFAULTS, 'translation_mode': 'shared'})
        image = io.BytesIO()
        Image.new('RGB', (100, 120), 'white').save(image, 'JPEG')
        self.image = image.getvalue()

    def tearDown(self):
        self.release.set()
        self.store.close()
        self.temp.cleanup()

    def runner(self, payload, folder):
        self.payloads.append(copy.deepcopy(payload))
        self.release.wait(5)
        used = payload.get('word_hint_dictionary', self.config['gloss_dictionary'])
        return {'translation': {'text': '春は夜明けがよい。', 'model': 'test'},
                'metrics': {'word_hint_dictionary': used, 'word_hint_revision': 'test-revision'}}

    def doc(self, workflow='editorial'):
        source = {**SOURCE, 'workflow': workflow} if workflow != 'editorial' else SOURCE
        doc = self.store.create(source, self.image)
        doc.update(lines=[copy.deepcopy(LINE)], status='recognize')
        self.store.commit(doc, 'recognized')
        return self.store.get(doc['id'])

    def finish(self, ident):
        self.release.set()
        deadline = time.monotonic() + 5
        while self.store.pending and time.monotonic() < deadline:
            time.sleep(.01)
        return self.store.get(ident)

    def translate(self, doc, **body):
        return self.store.submit(doc['id'], {'operation': 'translate', 'base_revision': doc['revision'], **body})

    def test_listing_shows_the_default_and_which_catalog_dictionaries_are_installed(self):
        listing = self.store.word_hint_dictionaries()
        self.assertEqual(listing['default'], 'unidic-chuko')
        installed = {d['id']: d['installed'] for d in listing['dictionaries']}
        self.assertEqual(installed, {'unidic-chuko': True, 'unidic-chusei-bungo': False, 'unidic-kinsei-bungo': False,
                                     'unidic-chusei-kougo': False, 'unidic-kinsei-edo': True, 'unidic-kinsei-kamigata': False})

    def test_a_request_can_choose_another_installed_dictionary_and_it_is_recorded(self):
        doc = self.doc()
        self.translate(doc, word_hint_dictionary='unidic-kinsei-edo')
        done = self.finish(doc['id'])
        self.assertEqual(self.payloads[-1]['word_hint_dictionary'], 'unidic-kinsei-edo')
        self.assertEqual(self.payloads[-1]['word_hint_dictionary_dir'], str(Path(self.config['gloss_dictionaries_root']) / 'unidic-kinsei-edo'))
        self.assertEqual(done['provenance']['translate']['word_hint_dictionary'], 'unidic-kinsei-edo')
        self.assertEqual(done['provenance']['translate']['word_hint_revision'], 'test-revision')

    def test_none_disables_hints_and_no_choice_keeps_the_default(self):
        first = self.doc()
        self.translate(first, word_hint_dictionary='none')
        self.finish(first['id'])
        self.assertEqual((self.payloads[-1]['word_hint_dictionary'], self.payloads[-1]['word_hint_dictionary_dir']), ('', ''))
        self.release.clear()
        doc = self.store.get(first['id'])
        self.translate(doc)
        self.finish(doc['id'])
        self.assertNotIn('word_hint_dictionary', self.payloads[-1])

    def test_unknown_missing_or_misplaced_choices_are_refused_before_any_job(self):
        doc = self.doc()
        for value, message in (('unidic-unknown', '指定が不正'), (3, '指定が不正'), ('unidic-chusei-bungo', '導入されていません')):
            with self.subTest(value=value), self.assertRaises(Problem) as error:
                self.translate(doc, word_hint_dictionary=value)
            self.assertIn(message, str(error.exception))
        with self.assertRaises(Problem):
            self.store.submit(doc['id'], {'operation': 'recognize', 'base_revision': doc['revision'], 'word_hint_dictionary': 'none'})
        self.assertEqual(self.payloads, [])
        self.assertNotIn('job', self.store.get(doc['id']))

    def test_a_shared_cached_translation_uses_the_dictionary_omeka_sends_for_the_item(self):
        doc = self.doc('assist')
        self.translate(doc, word_hint_dictionary='unidic-kinsei-edo')
        done = self.finish(doc['id'])
        self.assertEqual(self.payloads[-1]['word_hint_dictionary'], 'unidic-kinsei-edo')
        self.assertEqual(done['provenance']['translate']['word_hint_dictionary'], 'unidic-kinsei-edo')

    def test_regenerating_a_shared_translation_may_carry_the_item_dictionary(self):
        doc = self.doc('assist')
        actor = {'id': 1, 'name': 'Admin', 'role': 'global_admin'}
        for target, action in (('translation', 'delete'), ('transcription', 'regenerate')):
            with self.subTest(target=target, action=action), self.assertRaises(Problem) as error:
                self.store.manage_cache(doc['id'], {'target': target, 'action': action, 'base_revision': doc['revision'],
                                                    'actor': actor, 'word_hint_dictionary': 'none'})
            self.assertIn('再生成にだけ', str(error.exception))
        self.store.manage_cache(doc['id'], {'target': 'translation', 'action': 'regenerate', 'base_revision': doc['revision'],
                                            'actor': actor, 'word_hint_dictionary': 'unidic-kinsei-edo'})
        self.finish(doc['id'])
        self.assertEqual(self.payloads[-1]['word_hint_dictionary'], 'unidic-kinsei-edo')
        self.release.clear()
        doc = self.store.get(doc['id'])
        self.store.manage_cache(doc['id'], {'target': 'translation', 'action': 'regenerate', 'base_revision': doc['revision'], 'actor': actor})
        self.finish(doc['id'])
        self.assertNotIn('word_hint_dictionary', self.payloads[-1])

    def test_a_private_translation_may_choose_its_dictionary(self):
        parent = self.doc('assist')
        child, created = self.store.start_private_translation(parent['id'], {
            'scope': SCOPE, 'base_revision': parent['revision'], 'word_hint_dictionary': 'unidic-kinsei-edo'})
        self.assertTrue(created)
        self.finish(child['id'])
        self.assertEqual(self.payloads[-1]['word_hint_dictionary'], 'unidic-kinsei-edo')

    def test_the_directory_is_empty_when_a_dictionary_is_removed_after_submission(self):
        self.assertEqual(word_hint_dictionaries.directory('unidic-chusei-bungo', self.config), '')
        self.assertEqual(word_hint_dictionaries.directory('', self.config), '')


class EngineChoiceTest(unittest.TestCase):
    def test_the_request_choice_replaces_the_runtime_default(self):
        response = {'choices': [{'finish_reason': 'stop', 'message': {'content': '春は夜明けがよい。'}}]}
        config = {'llm_url': 'http://local', 'llm_model': 'test', 'gloss_dictionary': 'unidic-chuko', 'gloss_dictionary_dir': '/default'}
        with tempfile.TemporaryDirectory() as tmp, patch('engine.morph_gloss.hint_block', return_value=('', 'disabled')) as hints, \
                patch('engine.local_json', side_effect=[{'prompt': 'p'}, {'tokens': [1]}, response]):
            result = translate({'lines': [{'id': 'a', 'raw': '春はあけぼの'}], 'run_dir': tmp,
                                'word_hint_dictionary': 'unidic-kinsei-edo', 'word_hint_dictionary_dir': '/edo'}, config)
        used = hints.call_args.args[1]
        self.assertEqual((used['gloss_dictionary'], used['gloss_dictionary_dir']), ('unidic-kinsei-edo', '/edo'))
        self.assertEqual(result['metrics']['word_hint_dictionary'], 'unidic-kinsei-edo')
        self.assertEqual(config['gloss_dictionary'], 'unidic-chuko')

    def test_an_empty_choice_sends_no_hints(self):
        response = {'choices': [{'finish_reason': 'stop', 'message': {'content': '春は夜明けがよい。'}}]}
        with tempfile.TemporaryDirectory() as tmp, \
                patch('engine.local_json', side_effect=[{'prompt': 'p'}, {'tokens': [1]}, response]):
            result = translate({'lines': [{'id': 'a', 'raw': '春はあけぼの'}], 'run_dir': tmp,
                                'word_hint_dictionary': '', 'word_hint_dictionary_dir': ''},
                               {'llm_url': 'http://local', 'llm_model': 'test', 'gloss_dictionary': 'unidic-chuko', 'gloss_dictionary_dir': '/default'})
        self.assertEqual((result['metrics']['word_hints'], result['metrics']['word_hint_dictionary']), ('disabled', ''))


if __name__ == '__main__':
    unittest.main()

import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import zipfile

import assets
from engine import translate
import morph_gloss
from morph_gloss import Analyzer, chunks, glosses, hint_block, HEADER
from translation_policy import MODERN_PROMPT

LOCAL_DICTIONARY = Path(os.environ.get('KOBUN_TEST_UNIDIC', Path(__file__).resolve().parents[3]
                        / 'var/kobun-ocr-translation/evaluations/dictionaries/unidic-chuko-v202512'))


def token(surface, pos, lemma, reading='', prob=1.0):
    return {'surface': surface, 'pos': pos, 'lemma': lemma, 'reading': reading, 'prob': prob}


class GlossRulesTest(unittest.TestCase):
    def test_kana_content_words_get_headwords_and_auxiliaries_their_function(self):
        lines = glosses([
            token('なかめ', '動詞-一般', '眺める', 'ナガメル'), token('ん', '助動詞-*', 'む'),
            token('あか', '動詞-一般', '飽く', 'アク'), token('す', '助動詞-*', 'ず'), token('ぬ', '助動詞-*', 'ず')])
        self.assertEqual(lines, ['・「なかめ」＝眺める（ながめる、動詞）', '・「あか」＝飽く（あく、動詞）',
                                 '・助動詞：「ん」はむ（推量・意志・婉曲）、「す・ぬ」はず（打消）'])

    def test_uncertain_short_common_or_unchanged_words_are_left_out(self):
        self.assertEqual(glosses([
            token('おし', '名詞-普通名詞', '鴛鴦', 'オシ', prob=0.49),  # likely misanalysed
            token('き', '動詞-一般', '着る', 'キル'),                    # single kana
            token('こと', '名詞-普通名詞', '事', 'コト'),                 # common headword
            token('硯', '名詞-普通名詞', '硯', 'スズリ'),                 # already written in kanji
            token('なり', '助動詞-*', '未知の語')]), [])

    def test_classical_auxiliaries_with_modern_lemmas_show_both_names(self):
        lines = glosses([token('るる', '助動詞-*', 'れる'), token('させ', '助動詞-*', 'させる'), token('しむ', '助動詞-*', 'しめる')])
        self.assertEqual(lines, ['・助動詞：「るる」はる・れる（受身・尊敬・自発・可能）、「させ」はさす・させる（使役・尊敬）、'
                                 '「しむ」はしむ・しめる（使役・尊敬）'])

    def test_colloquial_auxiliaries_get_their_function(self):
        lines = glosses([token('なんだ', '助動詞-*', 'なんだ'), token('しやんす', '助動詞-*', 'しゃんす'),
                         token('やがる', '助動詞-*', 'やがる'), token('いす', '助動詞-*', 'いす', prob=0.87)])
        self.assertEqual(lines, ['・助動詞：「なんだ」はなんだ（過去の打消）、「しやんす」はしゃんす（尊敬）、「やがる」はやがる（軽蔑・ののしり）'])

    def test_duplicates_are_listed_once_and_the_list_is_capped(self):
        words = [token(f'かな{i}', '名詞-普通名詞', f'仮名{i}') for i in range(20)]
        self.assertEqual(len(glosses(words + words)), 12)

    def test_voicing_is_added_only_where_the_analysis_improves(self):
        analyzer = Analyzer.__new__(Analyzer)
        analyzer.cost = lambda text: 0 if text == 'あかず' else 10 if 'が' in text or 'ざ' in text else 5
        self.assertEqual(analyzer.restore_dakuten('あかす'), 'あかず')

    def test_long_pages_are_restored_by_sentence(self):
        text = 'あ' * 150 + '。' + 'い' * 100 + '。'
        self.assertEqual(chunks(text), ['あ' * 150 + '。', 'い' * 100 + '。'])
        self.assertEqual(chunks('うえお。'), ['うえお。'])


class HintBlockTest(unittest.TestCase):
    def test_disabled_or_missing_dictionary_sends_no_hints(self):
        self.assertEqual(hint_block('あかす', {}), ('', 'disabled'))
        with tempfile.TemporaryDirectory() as tmp:
            config = {'gloss_dictionary': 'unidic-chuko', 'gloss_dictionary_dir': tmp}
            self.assertEqual(hint_block('あかす', config), ('', 'unavailable: dictionary not installed'))
        # A chosen dictionary that disappeared before the job ran is reported, not treated as disabled.
        self.assertEqual(hint_block('あかす', {'gloss_dictionary': 'unidic-kinsei-edo', 'gloss_dictionary_dir': None}),
                         ('', 'unavailable: dictionary not installed'))

    def test_hints_carry_the_header_and_status(self):
        with tempfile.TemporaryDirectory() as tmp:
            Path(tmp, 'sys.dic').write_bytes(b'')
            with patch.object(morph_gloss, 'Analyzer'), patch.object(morph_gloss, 'gloss_lines', return_value=['・「あか」＝飽く（あく、動詞）']):
                block, status = hint_block('あかす', {'gloss_dictionary': 'unidic-chuko', 'gloss_dictionary_dir': tmp})
        self.assertEqual(block, HEADER + '\n・「あか」＝飽く（あく、動詞）')
        self.assertEqual(status, 'ok: 1 lines')

    def test_translation_request_appends_hints_after_the_text(self):
        raw = 'あかすむかはまほし。'
        block = HEADER + '\n・「あか」＝飽く（あく、動詞）'
        response = {'choices': [{'finish_reason': 'stop', 'message': {'content': '飽きずに向かい合っていたい。'}}]}
        with tempfile.TemporaryDirectory() as tmp, patch('engine.morph_gloss.hint_block', return_value=(block, 'ok: 1 lines')), \
                patch('engine.local_json', side_effect=[{'prompt': MODERN_PROMPT + raw + block}, {'tokens': [1]}, response]):
            result = translate({'lines': [{'id': 'a', 'raw': raw}], 'run_dir': tmp},
                               {'llm_url': 'http://local', 'llm_model': 'test', 'gloss_dictionary': 'unidic-chuko'})
            request = json.loads((Path(tmp) / 'llm-request.json').read_text())
        self.assertEqual(request['messages'][1]['content'], raw + '\n\n' + block)
        self.assertEqual(result['translation']['input'], raw)
        self.assertEqual(result['metrics']['word_hints'], 'ok: 1 lines')
        self.assertEqual(result['metrics']['word_hint_dictionary'], 'unidic-chuko')


@unittest.skipUnless((LOCAL_DICTIONARY / 'sys.dic').is_file(), 'UniDic dictionary not available locally')
class RealDictionaryTest(unittest.TestCase):
    def test_voicing_restoration_fixes_the_reading_of_akazu(self):
        lines = morph_gloss.gloss_lines('あかすむかはまほしけれ。', Analyzer(LOCAL_DICTIONARY))
        self.assertIn('・「あか」＝飽く（あく、動詞）', lines)
        self.assertTrue(any('はず（打消）' in line for line in lines))


    def test_quoted_forms_stay_aligned_after_line_breaks_and_spaces(self):
        analyzer = Analyzer(LOCAL_DICTIONARY)
        self.assertIn('・「めづらしい」＝珍しい（めずらしい、形容詞）', morph_gloss.gloss_lines('これは\nおめづらしい', analyzer))
        self.assertIn('・「うつくしう」＝美しい（うつくしい、形容詞）', morph_gloss.gloss_lines('いと うつくしうて', analyzer))
        self.assertTrue(any('「るる」はる・れる' in line for line in morph_gloss.gloss_lines('人に\n笑はるることもあり。', analyzer)))

    def test_passive_ru_is_explained_although_its_lemma_is_the_modern_form(self):
        lines = morph_gloss.gloss_lines('人に笑はるることもあり。', Analyzer(LOCAL_DICTIONARY))
        self.assertTrue(any('「るる」はる・れる（受身・尊敬・自発・可能）' in line for line in lines))


class CatalogTest(unittest.TestCase):
    def test_every_dictionary_entry_is_complete_and_unique(self):
        entries = json.loads((Path(__file__).with_name('models.json')).read_text())['dictionaries']
        self.assertEqual([e['id'] for e in entries], ['unidic-chuko', 'unidic-chusei-bungo', 'unidic-kinsei-bungo',
                                                      'unidic-chusei-kougo', 'unidic-kinsei-edo', 'unidic-kinsei-kamigata'])
        for entry in entries:
            self.assertRegex(entry['sha256'], r'^[0-9a-f]{64}$')
            self.assertTrue(entry['url'].startswith('https://clrd.ninjal.ac.jp/') and entry['url'].endswith('/' + entry['filename']))
            self.assertEqual(entry['license'], 'CC-BY-NC-SA-4.0')
            self.assertGreater(entry['extracted_bytes'], entry['size_bytes'])
            self.assertIn('sys.dic', entry['files'])


class DictionaryAcquisitionTest(unittest.TestCase):
    def archive(self, names):
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, 'w') as bundle:
            for name in names:
                bundle.writestr(name, b'x')
        return buffer.getvalue()

    def entry(self):
        return {'id': 'unidic-test', 'filename': 'test.zip', 'sha256': 'f' * 64, 'url': 'https://example.invalid/test.zip',
                'license': 'CC-BY-NC-SA-4.0', 'attribution': 'test', 'files': ['sys.dic', 'dicrc']}

    def test_archive_is_extracted_and_marked_with_its_digest(self):
        entry = self.entry()
        with tempfile.TemporaryDirectory() as tmp:
            def fake_acquire(file, _entry):
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_bytes(self.archive(['sys.dic', 'dicrc', 'README.md']))
            with patch.object(assets, 'acquire', side_effect=fake_acquire):
                assets.acquire_dictionary(tmp, entry)
            target = assets.dictionary_dir(tmp, entry)
            self.assertTrue(assets.verify_dictionary(target, entry))
            self.assertFalse((target.parent / 'test.zip').exists())

    def test_paths_in_the_archive_are_refused(self):
        entry = self.entry()
        with tempfile.TemporaryDirectory() as tmp:
            def fake_acquire(file, _entry):
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_bytes(self.archive(['sys.dic', 'dicrc', '../escape']))
            with patch.object(assets, 'acquire', side_effect=fake_acquire), self.assertRaises(ValueError):
                assets.acquire_dictionary(tmp, entry)
            self.assertFalse(assets.dictionary_dir(tmp, entry).exists())


if __name__ == '__main__':
    unittest.main()

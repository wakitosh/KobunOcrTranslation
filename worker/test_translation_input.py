import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from engine import translate
from translation_input import NOTES_HEADER, model_input, split_annotations
from translation_policy import MODERN_PROMPT


class TranslationInputTest(unittest.TestCase):
    def test_plain_text_is_sent_unchanged(self):
        text = '春はあけぼの。やうやう白くなりゆく山ぎは、すこしあかりて。'
        self.assertEqual(model_input(text), (text, text, []))

    def test_glosses_and_headnotes_leave_the_running_text(self):
        text = 'しはすの月夜〈頭注枕冊子〉なれと東宮御^(（の）)方。権の大夫しこう_(（伺　候）)したる'
        running, notes = split_annotations(text)
        self.assertEqual(running, 'しはすの月夜なれと東宮御方。権の大夫しこうしたる')
        self.assertEqual(notes, [
            {'kind': 'headnote', 'anchor': 'しはすの月夜', 'content': '枕冊子'},
            {'kind': 'right', 'anchor': 'なれと東宮御', 'content': '（の）'},
            {'kind': 'left', 'anchor': 'の大夫しこう', 'content': '（伺　候）'}])

    def test_footnotes_are_notes_too(self):
        running, notes = split_annotations('ゆくへもしらす〈脚注ここは一字空白〉なりにけり')
        self.assertEqual(running, 'ゆくへもしらすなりにけり')
        self.assertEqual(notes, [{'kind': 'footnote', 'anchor': 'くへもしらす', 'content': 'ここは一字空白'}])
        self.assertTrue(model_input('あ〈脚注い〉')[0].endswith('・脚注：い'))

    def test_older_headnote_label_and_note_numbers(self):
        running, notes = split_annotations('院の御か〈^(頭注)（後宇多）〉。三人ね^(注七)ぬる^(　注八 )')
        self.assertEqual(running, '院の御か。三人ねぬる')
        self.assertEqual(notes, [{'kind': 'headnote', 'anchor': '院の御か', 'content': '（後宇多）'}])

    def test_unbalanced_or_nested_markers(self):
        self.assertEqual(split_annotations('あ^(い'), ('あ^(い', []))
        self.assertEqual(split_annotations('かな_(a(b)c)し'), ('かなし', [{'kind': 'left', 'anchor': 'かな', 'content': 'a(b)c'}]))
        self.assertEqual(split_annotations('〈頭注〉本文'), ('本文', []))

    def test_notes_follow_the_text_with_a_label(self):
        prompt, running, notes = model_input('こうあん_(（弘安）)三年')
        self.assertEqual(running, 'こうあん三年')
        self.assertEqual(prompt, 'こうあん三年\n\n' + NOTES_HEADER + '\n・「こうあん」の左傍（横書きでは下）：（弘安）')
        self.assertEqual(len(notes), 1)

    def test_translation_keeps_saved_input_and_checks_running_text(self):
        raw = 'こうあん_(（弘安）)三年ふしみとのゝ御せん法とて院の御か〈^(頭注)（後宇多）〉'
        prompt_source, running, _ = model_input(raw)
        translated = '弘安三年、伏見殿での御懺法として、院の'
        response = {'choices': [{'finish_reason': 'stop', 'message': {'content': translated}}]}
        with tempfile.TemporaryDirectory() as tmp, patch('engine.local_json', side_effect=[
                {'prompt': MODERN_PROMPT + prompt_source}, {'tokens': [1]}, response]):
            result = translate({'lines': [{'id': 'a', 'raw': raw}], 'run_dir': tmp},
                               {'llm_url': 'http://local', 'llm_model': 'test'})
            request = json.loads((Path(tmp) / 'llm-request.json').read_text())
        self.assertEqual(request['messages'][1], {'role': 'user', 'content': prompt_source})
        self.assertNotIn('^(', request['messages'][1]['content'])
        self.assertIn('・頭注：（後宇多）', request['messages'][1]['content'])
        self.assertEqual(result['translation']['input'], raw)
        self.assertEqual(len(result['translation']['input_notes']), 2)
        self.assertEqual(result['metrics']['input_notes'], 2)
        self.assertEqual(result['metrics']['input_preparation'], 'kobun-input-notes-1')
        self.assertTrue(running.endswith('院の御か'))


if __name__ == '__main__':
    unittest.main()

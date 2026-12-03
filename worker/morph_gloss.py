"""Word hints for classical Japanese from a historical UniDic dictionary (optional).

Transcriptions usually omit voicing marks, which the dictionaries expect, so a
mark is added at a kana position only when it lowers the MeCab best-path cost;
the restored spelling is used for analysis only and never sent as the text.
Kana-written content words get their dictionary headword and reading, and
auxiliary verbs their usual grammatical function. Words whose marginal
probability is below 0.9 are left out, because misanalysed words tend to score
lower and a wrong hint is copied into the translation. Requires mecab-python3
and a dictionary fetched with assets.py; without them no hints are produced.
"""
from pathlib import Path
import re

REVISION = 'kobun-morph-gloss-1'
HEADER = '【語の手掛かり（形態素解析による機械的な推定です。文脈に合わないものは無視し、訳文には書かないでください）】'
MIN_PROB = 0.9
LIMIT = 12
THETA = 1 / 800
CHUNK_CHARS = 200
VOICED = dict(zip('かきくけこさしすせそたちつてとはひふへほカキクケコサシスセソタチツテトハヒフヘホゝヽ',
                  'がぎぐげござじずぜぞだぢづでどばびぶべぼガギグゲゴザジズゼゾダヂヅデドバビブベボゞヾ'))
CONTENT = ('名詞-普通名詞', '動詞-一般', '形容詞-一般', '形状詞-一般', '副詞')
STOP_LEMMAS = {'有る', '為る', '居る', '成る', '事', '物', '方', '様', '所', '時', '此の', '其の', '彼の', '又'}
# Usual functions of classical auxiliary verbs (school grammar), keyed by UniDic lemma.
AUXILIARY = {
    'ず': '打消', 'じ': '打消推量・打消意志', 'まじ': '打消推量・不可能など', 'む': '推量・意志・婉曲',
    'むず': '推量・意志', 'べし': '推量・意志・当然・可能など', 'らむ': '現在推量', 'けむ': '過去推量',
    'まし': '反実仮想', 'めり': '推定・婉曲', 'らし': '推定', 'なり-伝聞': '伝聞・推定', 'なり-断定': '断定・存在',
    'たり-断定': '断定', 'き': '過去', 'けり': '過去・詠嘆', 'つ': '完了・強意', 'ぬ': '完了・強意',
    'たり-完了': '完了・存続', 'り': '完了・存続', 'まほし': '希望', 'たし': '希望', 'ごとし': '比況・例示',
    'る': '受身・尊敬・自発・可能', 'らる': '受身・尊敬・自発・可能', 'す': '使役・尊敬', 'さす': '使役・尊敬',
    'しむ': '使役・尊敬', 'たい': '希望', 'ない': '打消', 'た': '過去・完了', 'だ': '断定', 'です': '丁寧な断定',
    'ます': '丁寧', 'ぬ-打消': '打消', 'う': '推量・意志', 'よう': '推量・意志', 'まい': '打消推量・打消意志',
}


def _hiragana(text):
    return ''.join(chr(ord(c) - 0x60) if 'ァ' <= c <= 'ヶ' else c for c in text)


class Analyzer:
    def __init__(self, dictionary, mecab=None):
        if mecab is None:
            import MeCab as mecab
        self.mecab = mecab
        args = f'-r /dev/null -d {Path(dictionary)}'
        self.tagger = mecab.Tagger(args)
        self.marginal = mecab.Tagger(args + ' -m')

    def cost(self, text):
        node, last = self.tagger.parseToNode(text), None
        while node:
            last, node = node, node.next
        return last.cost

    def restore_dakuten(self, text, passes=3):
        chars, best = list(text), self.cost(text)
        for _ in range(passes):
            changed = False
            for i, c in enumerate(chars):
                if c in VOICED:
                    trial = chars[:i] + [VOICED[c]] + chars[i + 1:]
                    cost = self.cost(''.join(trial))
                    if cost < best:
                        chars, best, changed = trial, cost, True
            if not changed:
                break
        return ''.join(chars)

    def tokens(self, text):
        lattice = self.mecab.Lattice()
        lattice.set_sentence(text)
        lattice.add_request_type(self.mecab.MECAB_MARGINAL_PROB)
        lattice.set_theta(THETA)
        self.marginal.parse(lattice)
        out, node = [], lattice.bos_node()
        while node:
            if node.stat not in (self.mecab.MECAB_BOS_NODE, self.mecab.MECAB_EOS_NODE):
                f = node.feature.split(',') + [''] * 12
                out.append({'surface': node.surface, 'pos': f'{f[0]}-{f[1]}', 'reading': f[6], 'lemma': f[7],
                            'prob': round(node.prob, 4)})
            node = node.next
        return out


def chunks(text):
    """Long pages are restored sentence by sentence; restoration cost grows with length squared."""
    if len(text) <= CHUNK_CHARS:
        return [text]
    return [part for part in re.split(r'(?<=[。！？\n])', text) if part]


def glosses(tokens, limit=LIMIT, min_prob=MIN_PROB):
    content, auxiliaries, seen = [], {}, set()
    for t in tokens:
        lemma, source = t['lemma'], t.get('source', t['surface'])
        if t['prob'] < min_prob:
            continue
        if t['pos'].startswith(CONTENT) and re.search(r'[ぁ-ゖァ-ヺ]', source) and re.search(r'[一-龥々]', lemma):
            if lemma in STOP_LEMMAS or len(source) < 2 or source == lemma or (source, lemma) in seen:
                continue
            seen.add((source, lemma))
            reading = _hiragana(t['reading']) if t['reading'] not in ('', '*') else ''
            kind = t['pos'].split('-')[0]
            content.append(f'・「{source}」＝{lemma}' + (f'（{reading}、{kind}）' if reading else f'（{kind}）'))
        elif t['pos'].startswith('助動詞') and lemma in AUXILIARY:
            auxiliaries.setdefault(lemma, []).append(source)
    lines = content[:limit]
    if auxiliaries:
        lines.append('・助動詞：' + '、'.join(f'「{"・".join(dict.fromkeys(forms))}」は{lemma.split("-")[0]}（{AUXILIARY[lemma]}）'
                                          for lemma, forms in auxiliaries.items()))
    return lines


def gloss_lines(text, analyzer):
    tokens = []
    for part in chunks(text):
        restored = analyzer.restore_dakuten(part)
        position = 0
        for token in analyzer.tokens(restored):
            token['source'] = part[position:position + len(token['surface'])]
            position += len(token['surface'])
            tokens.append(token)
    return glosses(tokens)


def hint_block(text, config):
    """Return (block to append or '', status for the run record)."""
    dictionary = config.get('gloss_dictionary_dir')
    if not config.get('gloss_dictionary') or not dictionary:
        return '', 'disabled'
    if not (Path(dictionary) / 'sys.dic').is_file():
        return '', 'unavailable: dictionary not installed'
    try:
        lines = gloss_lines(text, Analyzer(dictionary))
    except ImportError:
        return '', 'unavailable: mecab-python3 not installed'
    except RuntimeError as exc:
        return '', f'unavailable: {exc}'
    return (HEADER + '\n' + '\n'.join(lines) if lines else ''), f'ok: {len(lines)} lines'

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

REVISION = 'kobun-morph-gloss-3'
HEADER = '【語の手掛かり（形態素解析による機械的な推定です。文脈に合わないものは無視し、訳文には書かないでください）】'
MIN_PROB = 0.9
LIMIT = 12
THETA = 1 / 800
CHUNK_CHARS = 200
VOICED = dict(zip('かきくけこさしすせそたちつてとはひふへほカキクケコサシスセソタチツテトハヒフヘホゝヽ',
                  'がぎぐげござじずぜぞだぢづでどばびぶべぼガギグゲゴザジズゼゾダヂヅデドバビブベボゞヾ'))
CONTENT = ('名詞-普通名詞', '動詞-一般', '形容詞-一般', '形状詞-一般', '副詞')
STOP_LEMMAS = {'有る', '為る', '居る', '成る', '事', '物', '方', '様', '所', '時', '此の', '其の', '彼の', '又'}
# Usual functions of auxiliary verbs, keyed by UniDic lemma. Since ver. 2023.08 the
# dictionaries give several classical auxiliaries the lemma of their modern form
# (る → れる, らる → られる, さす → させる, しむ → しめる); AUXILIARY_NAMES shows both
# names. Colloquial auxiliaries are listed only where the function is settled.
AUXILIARY = {
    'ず': '打消', 'じ': '打消推量・打消意志', 'まじ': '打消推量・不可能など', 'む': '推量・意志・婉曲',
    'むず': '推量・意志', 'べし': '推量・意志・当然・可能など', 'らむ': '現在推量', 'けむ': '過去推量',
    'まし': '反実仮想', 'めり': '推定・婉曲', 'らし': '推定', 'なり-伝聞': '伝聞・推定', 'なり-断定': '断定・存在',
    'たり-断定': '断定', 'き': '過去', 'けり': '過去・詠嘆', 'つ': '完了・強意', 'ぬ': '完了・強意',
    'たり-完了': '完了・存続', 'り': '完了・存続', 'まほし': '希望', 'たし': '希望', 'ごとし': '比況・例示',
    'る': '受身・尊敬・自発・可能', 'らる': '受身・尊敬・自発・可能', 'す': '使役・尊敬', 'さす': '使役・尊敬',
    'しむ': '使役・尊敬', 'たい': '希望', 'ない': '打消', 'た': '過去・完了', 'だ': '断定', 'です': '丁寧な断定',
    'ます': '丁寧', 'ぬ-打消': '打消', 'う': '推量・意志', 'よう': '推量・意志', 'まい': '打消推量・打消意志',
    'れる': '受身・尊敬・自発・可能', 'られる': '受身・尊敬・自発・可能', 'せる': '使役・尊敬', 'させる': '使役・尊敬',
    'しめる': '使役・尊敬', 'まうし': '打消の希望', 'けらし': '過去の推定', 'べらなり': '推量', 'ましじ': '打消推量',
    'ゆ': '受身・自発・可能', 'らゆ': '可能', 'ふ': '反復・継続', 'やらむ': '疑問を含む推量', '非ず': '打消', '候': '丁寧',
    'じゃ': '断定', 'なんだ': '過去の打消', 'たがる': '希望', 'らしい': '推定', 'ろう': '推量', 'げな': '伝聞・推定',
    'べい': '推量・意志', 'ずら': '推量', 'へん': '打消', 'やがる': '軽蔑・ののしり', 'てる': '存続・進行',
    'ちまう': '完了', 'ちゃう': '完了', 'しゃる': '尊敬', 'さしゃる': '尊敬', 'やしゃる': '尊敬', 'しゃれる': '尊敬',
    'さしゃれる': '尊敬', 'しゃんす': '尊敬', 'さしゃんす': '尊敬', 'やしゃんす': '尊敬', 'さんす': '尊敬',
    'やさんす': '尊敬', 'はる': '尊敬', 'やはる': '尊敬', 'やる': '軽い尊敬', 'しゃます': '尊敬・丁寧',
    'やんす': '丁寧', 'んす': '丁寧', 'いす': '丁寧', 'いんす': '丁寧', 'ざます': '丁寧', 'ざんす': '丁寧',
    'げす': '丁寧', 'でえす': '丁寧な断定', 'だす': '丁寧な断定', 'どす': '丁寧な断定',
}
AUXILIARY_NAMES = {'れる': 'る・れる', 'られる': 'らる・られる', 'せる': 'す・せる', 'させる': 'さす・させる',
                   'しめる': 'しむ・しめる'}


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
        lines.append('・助動詞：' + '、'.join(f'「{"・".join(dict.fromkeys(forms))}」は{AUXILIARY_NAMES.get(lemma, lemma.split("-")[0])}（{AUXILIARY[lemma]}）'
                                          for lemma, forms in auxiliaries.items()))
    return lines


def gloss_lines(text, analyzer):
    tokens = []
    for part in chunks(text):
        restored = analyzer.restore_dakuten(part)
        position = 0
        for token in analyzer.tokens(restored):
            # MeCab drops spaces, tabs and line breaks before a token; skip them so the quoted form lines up.
            while (position < len(restored) and restored[position].isspace()
                   and not restored.startswith(token['surface'], position)):
                position += 1
            token['source'] = part[position:position + len(token['surface'])]
            position += len(token['surface'])
            tokens.append(token)
    return glosses(tokens)


def hint_block(text, config):
    """Return (block to append or '', status for the run record)."""
    dictionary = config.get('gloss_dictionary_dir')
    if not config.get('gloss_dictionary'):
        return '', 'disabled'
    if not dictionary or not (Path(dictionary) / 'sys.dic').is_file():
        return '', 'unavailable: dictionary not installed'
    try:
        lines = gloss_lines(text, Analyzer(dictionary))
    except ImportError:
        return '', 'unavailable: mecab-python3 not installed'
    except RuntimeError as exc:
        return '', f'unavailable: {exc}'
    return (HEADER + '\n' + '\n'.join(lines) if lines else ''), f'ok: {len(lines)} lines'

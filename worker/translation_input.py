"""Separate transcription notation from the text sent to a translation model.

Transcriptions store right/upper glosses as ^(...), left/lower notes as _(...)
and marginal notes as 〈頭注...〉 or 〈脚注...〉 (older Word imports: 〈^(頭注)...〉).
Saved data keeps this notation. Only the model input is rewritten: the notation
is taken out of the running text, so that marginal notes do not split sentences
and markup is not copied into translations, and its content is appended as
labelled notes, because glosses such as era names carry information the reading
needs.
Note-number references such as ^(注七) are dropped; their note bodies are not
part of the stored transcription. The public reader uses the same ruby markers.
"""
import re

REVISION = 'kobun-input-notes-1'
MARGINAL = re.compile(r'〈(?:\^\((頭注|脚注)\)|(頭注|脚注))([^〈〉]*)〉')
MARGINAL_KINDS = {'頭注': 'headnote', '脚注': 'footnote'}
NOTE_NUMBER = re.compile(r'[注註][〇一二三四五六七八九十百0-9０-９]+')
NOTES_HEADER = '【翻刻者の注記（本文ではありません。読解の手掛かりにだけ使い、訳文には含めないでください）】'
ANCHOR_CHARS = 6
SIDES = {'right': '右傍（横書きでは上）', 'left': '左傍（横書きでは下）'}
LABELS = {'headnote': '頭注', 'footnote': '脚注'}


def _closing(text, opening):
    depth = 0
    for position in range(opening, len(text)):
        if text[position] == '(':
            depth += 1
        elif text[position] == ')':
            depth -= 1
            if depth == 0:
                return position
    return None


def split_annotations(text):
    """Return (running text without notation, notes). Unbalanced markers stay as text."""
    notes, out, index = [], [], 0
    marginal = {m.start(): m for m in MARGINAL.finditer(text)}
    while index < len(text):
        found = marginal.get(index)
        if found:
            content = split_annotations(found.group(3))[0].strip(' 　')
            if content:
                notes.append({'kind': MARGINAL_KINDS[found.group(1) or found.group(2)],
                              'anchor': ''.join(out)[-ANCHOR_CHARS:], 'content': content})
            index = found.end()
            continue
        if text[index] in '^_' and text.startswith('(', index + 1):
            end = _closing(text, index + 1)
            if end is not None:
                content = text[index + 2:end].strip(' 　')
                if content and not NOTE_NUMBER.fullmatch(content):
                    notes.append({'kind': 'right' if text[index] == '^' else 'left',
                                  'anchor': ''.join(out)[-ANCHOR_CHARS:], 'content': content})
                index = end + 1
                continue
        out.append(text[index])
        index += 1
    return ''.join(out), notes


def notes_block(notes):
    lines = [f'・{LABELS[note["kind"]]}：{note["content"]}' if note['kind'] in LABELS
             else f'・「{note["anchor"]}」の{SIDES[note["kind"]]}：{note["content"]}' for note in notes]
    return NOTES_HEADER + '\n' + '\n'.join(lines)


def model_input(text):
    """Return (text for the model, running text for checks, notes)."""
    running, notes = split_annotations(text)
    return (running + '\n\n' + notes_block(notes) if notes else running), running, notes

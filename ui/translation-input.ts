/**
 * Same rules as worker/translation_input.py. Saved transcriptions keep ^(...), _(...),
 * 〈頭注...〉 and 〈脚注...〉; only the text sent to a model moves them out of the running
 * text and lists their content afterwards, so marginal notes do not split sentences
 * and glosses such as era names still inform the reading. Note numbers are dropped.
 */
export const inputPreparationRevision = 'kobun-input-notes-1';
export const notesHeader = '【翻刻者の注記（本文ではありません。読解の手掛かりにだけ使い、訳文には含めないでください）】';
export type InputNote = { kind: 'headnote' | 'footnote' | 'right' | 'left'; anchor: string; content: string };

const marginal = /〈(?:\^\((頭注|脚注)\)|(頭注|脚注))([^〈〉]*)〉/g;
const noteNumber = /^[注註][〇一二三四五六七八九十百0-9０-９]+$/;
const sides = { right: '右傍（横書きでは上）', left: '左傍（横書きでは下）' } as const;
const labels = { headnote: '頭注', footnote: '脚注' } as const;
const trim = (value: string) => value.replace(/^[ 　]+|[ 　]+$/g, '');
const anchor = (text: string) => Array.from(text).slice(-6).join('');

function closing(text: string, opening: number): number | null {
  let depth = 0;
  for (let position = opening; position < text.length; position++) {
    if (text[position] === '(') depth++;
    else if (text[position] === ')' && --depth === 0) return position;
  }
  return null;
}

export function splitAnnotations(text: string): [string, InputNote[]] {
  const notes: InputNote[] = [], found = new Map<number, RegExpMatchArray>();
  for (const match of text.matchAll(marginal)) found.set(match.index!, match);
  let running = '', index = 0;
  while (index < text.length) {
    const note = found.get(index);
    if (note) {
      const content = trim(splitAnnotations(note[3])[0]);
      if (content) notes.push({ kind: (note[1] ?? note[2]) === '脚注' ? 'footnote' : 'headnote', anchor: anchor(running), content });
      index += note[0].length;
      continue;
    }
    if ((text[index] === '^' || text[index] === '_') && text[index + 1] === '(') {
      const end = closing(text, index + 1);
      if (end !== null) {
        const content = trim(text.slice(index + 2, end));
        if (content && !noteNumber.test(content)) notes.push({ kind: text[index] === '^' ? 'right' : 'left', anchor: anchor(running), content });
        index = end + 1;
        continue;
      }
    }
    running += text[index++];
  }
  return [running, notes];
}

/** Returns [text for the model, running text for output checks, notes]. */
export function modelInput(text: string): [string, string, InputNote[]] {
  const [running, notes] = splitAnnotations(text);
  if (!notes.length) return [running, running, notes];
  const lines = notes.map(note => note.kind === 'headnote' || note.kind === 'footnote'
    ? `・${labels[note.kind]}：${note.content}` : `・「${note.anchor}」の${sides[note.kind]}：${note.content}`);
  return [`${running}\n\n${notesHeader}\n${lines.join('\n')}`, running, notes];
}

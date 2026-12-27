import { Annotation, Compartment, EditorSelection, EditorState, Prec, Text, Transaction, type Extension } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { languages } from '@codemirror/language-data';
import { oneDark } from '@codemirror/theme-one-dark';
import { basicSetup } from 'codemirror';

const theme = new Compartment();
const lightTheme: Extension = [];
const lineSeparator = new Compartment();
const external = Annotation.define<boolean>();
const editorStyle = EditorView.theme({
  '&': { height: '100%', backgroundColor: 'var(--bg)', color: 'var(--text)' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': {
    fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace',
    fontSize: '13px',
    lineHeight: '1.65',
  },
  '.cm-content': { padding: '16px 0 32px', caretColor: 'var(--text)' },
  '.cm-line': { padding: '0 12px' },
  '.cm-gutters': { backgroundColor: 'var(--bg)', color: 'var(--muted)', borderColor: 'var(--border)' },
  '.cm-activeLine, .cm-activeLineGutter': { backgroundColor: 'var(--hover)' },
});
const proseStyle = Prec.high(EditorView.theme({
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--markdown-caret)' },
  '.cm-activeLine, .cm-activeLineGutter': { backgroundColor: 'var(--markdown-active-line)' },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground': {
    backgroundColor: 'var(--markdown-selection)',
  },
  // The selection layer is drawn behind the text, including the active line.
  '&:has(.cm-selectionBackground) .cm-activeLine': { backgroundColor: 'transparent' },
  // On iOS the primary selection is native rather than a drawn rectangle.
  '.cm-line::selection, .cm-line ::selection': { backgroundColor: 'var(--markdown-selection)' },
}));

function separator(value: string) {
  return value.includes('\r\n') && !/(^|[^\r])\n/.test(value) ? '\r\n' : '\n';
}

export function wrap(before: string, after = before, placeholder = 'text') {
  return (view: EditorView) => {
    const { state } = view;
    view.dispatch(state.changeByRange(range => {
      const selected = state.sliceDoc(range.from, range.to);
      if (selected.startsWith(before) && selected.endsWith(after) && selected.length >= before.length + after.length) {
        const insert = selected.slice(before.length, selected.length - after.length);
        return {
          changes: { from: range.from, to: range.to, insert },
          range: EditorSelection.range(range.from, range.from + state.toText(insert).length),
        };
      }
      const content = selected || placeholder;
      const from = range.from + before.length;
      return {
        changes: { from: range.from, to: range.to, insert: `${before}${content}${after}` },
        range: EditorSelection.range(from, from + state.toText(content).length),
      };
    }), { scrollIntoView: true, userEvent: 'input' });
    return true;
  };
}

export const bold = wrap('**');
export const italic = wrap('*');
export const inlineCode = wrap('`', '`', 'code');
export const insertLink = wrap('[', '](url)', 'link text');

export function toggleHeading(view: EditorView) {
  const { state } = view;
  const line = state.doc.lineAt(state.selection.main.from);
  const marker = /^#{1,6}\s+/.exec(line.text);
  view.dispatch({
    changes: { from: line.from, to: line.from + (marker?.[0].length ?? 0), insert: marker ? '' : '## ' },
    scrollIntoView: true,
    userEvent: 'input',
  });
  return true;
}

export function makeEditor(parent: HTMLElement, value: string, dark: boolean, diagram: boolean, onChange: (value: string) => void) {
  return new EditorView({
    parent,
    state: EditorState.create({
      doc: value,
      extensions: [
        editorStyle, basicSetup, EditorView.lineWrapping,
        EditorView.contentAttributes.of(diagram ? {
          'aria-label': 'Mermaid source',
        } : {
          'aria-label': 'Markdown source',
          inputmode: 'text',
          spellcheck: 'true',
          autocorrect: 'on',
          writingsuggestions: 'true',
        }),
        theme.of(dark ? oneDark : lightTheme),
        lineSeparator.of(EditorState.lineSeparator.of(separator(value))),
        diagram ? [] : [
          proseStyle,
          markdown({ base: markdownLanguage, codeLanguages: languages }),
          keymap.of([
            { key: 'Mod-b', run: bold, preventDefault: true },
            { key: 'Mod-i', run: italic, preventDefault: true },
            { key: 'Mod-Shift-k', run: insertLink, preventDefault: true },
          ]),
        ],
        EditorView.updateListener.of(update => {
          if (update.docChanged && !update.transactions.some(transaction => transaction.annotation(external))) {
            onChange(update.state.sliceDoc());
          }
        }),
      ],
    }),
  });
}

export function updateEditor(view: EditorView, value: string, dark: boolean) {
  const nextTheme = dark ? oneDark : lightTheme;
  const effects = theme.get(view.state) === nextTheme ? [] : [theme.reconfigure(nextTheme)];
  if (view.state.sliceDoc() === value) {
    if (effects.length) view.dispatch({ effects });
    return;
  }
  const eol = separator(value);
  effects.push(lineSeparator.reconfigure(EditorState.lineSeparator.of(eol)));
  view.dispatch({
    changes: { from: 0, to: view.state.doc.length, insert: Text.of(value.split(/\r\n|\r|\n/)) },
    effects,
    annotations: [external.of(true), Transaction.addToHistory.of(false)],
  });
}

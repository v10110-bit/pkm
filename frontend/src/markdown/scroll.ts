import type { EditorView } from '@codemirror/view';

export function previewOffset(scroller: HTMLElement, node: HTMLElement) {
  return node.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
}

function editorOffset(view: EditorView, line: number) {
  const doc = view.state.doc;
  const block = view.lineBlockAt(doc.line(Math.min(doc.lines, Math.floor(line) + 1)).from);
  const origin = view.documentTop - view.scrollDOM.getBoundingClientRect().top + view.scrollDOM.scrollTop;
  return origin + block.top + block.height * (line % 1);
}

function editorLine(view: EditorView) {
  const height = view.scrollDOM.getBoundingClientRect().top - view.documentTop;
  const block = view.lineBlockAtHeight(height);
  const progress = block.height ? (height - block.top) / block.height : 0;
  return view.state.doc.lineAt(block.from).number - 1 + Math.max(0, Math.min(1, progress));
}

function previewPoints(scroller: HTMLElement, lines: number) {
  const points = [{ line: 0, offset: 0 }];
  for (const node of scroller.querySelectorAll<HTMLElement>('[data-md-line]')) {
    const line = Number(node.dataset.mdLine);
    const previous = points[points.length - 1]!;
    if (line > previous.line && line < lines) {
      points.push({ line, offset: Math.max(previous.offset, previewOffset(scroller, node)) });
    }
  }
  points.push({ line: lines, offset: scroller.scrollHeight });
  return points;
}

function interpolate(points: { line: number; offset: number }[], input: number, along: 'line' | 'offset') {
  const across = along === 'line' ? 'offset' : 'line';
  for (let index = 1; index < points.length; index += 1) {
    const start = points[index - 1]!;
    const end = points[index]!;
    if (input <= end[along] && end[along] > start[along]) {
      const ratio = (input - start[along]) / (end[along] - start[along]);
      return start[across] + (end[across] - start[across]) * Math.max(0, ratio);
    }
  }
  return points[points.length - 1]![across];
}

export function synchronizeScroll(view: EditorView, preview: HTMLElement, fromEditor: boolean, diagram: boolean) {
  const source = fromEditor ? view.scrollDOM : preview;
  const target = fromEditor ? preview : view.scrollDOM;
  const sourceRange = source.scrollHeight - source.clientHeight;
  const targetRange = target.scrollHeight - target.clientHeight;
  if (sourceRange <= 1 || targetRange <= 1 || !source.clientHeight || !target.clientHeight) return;
  if (source.scrollTop >= sourceRange - 1) target.scrollTop = targetRange;
  else if (source.scrollTop <= 1) target.scrollTop = 0;
  else if (diagram) target.scrollTop = source.scrollTop / sourceRange * targetRange;
  else {
    const points = previewPoints(preview, view.state.doc.lines);
    target.scrollTop = fromEditor
      ? interpolate(points, editorLine(view), 'line')
      : editorOffset(view, interpolate(points, preview.scrollTop, 'offset'));
  }
}

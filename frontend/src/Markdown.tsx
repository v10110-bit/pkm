import { useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Bold, Braces, Code2, Eye, Heading2, Italic, Link2, ListTree,
  PanelsLeftRight, PencilLine, Redo2, Undo2, X,
} from 'lucide-react';
import { redo, undo } from '@codemirror/commands';
import { EditorView } from '@codemirror/view';
import { Backlinks } from './markdown/Backlinks';
import { bold, inlineCode, insertLink, italic, makeEditor, toggleHeading, updateEditor } from './markdown/editor';
import { basename, fileKind, resolveReference, slug, type Reference } from './markdown/links';
import { MarkdownPreview, MermaidPreview } from './markdown/Preview';
import { renderMarkdown } from './markdown/render';
import { previewOffset, synchronizeScroll } from './markdown/scroll';
import './markdown.css';

type Props = { path: string; value: string; onChange: (value: string) => void; onOpen: (path: string) => void; dark: boolean };
type Mode = 'write' | 'split' | 'preview';
type Location = { line: number } | { heading: string };
type Preference = { mode: Mode; source: number; preview: number };
type LinkNotice = { message: string; paths?: string[]; heading?: string };

const modes = [
  { value: 'write', label: 'Write', Icon: PencilLine },
  { value: 'split', label: 'Split', Icon: PanelsLeftRight },
  { value: 'preview', label: 'Preview', Icon: Eye },
] as const;
const formatting = [
  { label: 'Heading', Icon: Heading2, run: toggleHeading },
  { label: 'Bold (Ctrl/⌘+B)', Icon: Bold, run: bold },
  { label: 'Italic (Ctrl/⌘+I)', Icon: Italic, run: italic },
  { label: 'Inline code', Icon: Code2, run: inlineCode },
  { label: 'Insert link (Ctrl/⌘+Shift+K)', Icon: Link2, run: insertLink },
] as const;

let pendingLocation: { path: string; location: Location; expires: number } | undefined;

function preferenceKey(path: string) {
  return `pkm:markdown:v1:${path}`;
}

function readPreference(path: string): Preference {
  const fallback: Preference = { mode: fileKind(path) === 'mermaid' ? 'split' : 'write', source: 0, preview: 0 };
  try {
    const value = JSON.parse(localStorage.getItem(preferenceKey(path)) ?? 'null') as Partial<Preference> | null;
    return {
      mode: modes.find(item => item.value === value?.mode)?.value ?? fallback.mode,
      source: Number.isFinite(value?.source) ? Math.max(0, value!.source!) : 0,
      preview: Number.isFinite(value?.preview) ? Math.max(0, value!.preview!) : 0,
    };
  } catch {
    return fallback;
  }
}

export function Markdown({ path, value, onChange, onOpen, dark }: Props) {
  const diagram = fileKind(path) === 'mermaid';
  const [initial] = useState(() => readPreference(path));
  const [mode, setMode] = useState<Mode>(initial.mode);
  const [panel, setPanel] = useState<'outline' | 'backlinks'>();
  const [notice, setNotice] = useState<LinkNotice>();
  const [location, setLocation] = useState<Location>();
  const editorHost = useRef<HTMLDivElement>(null);
  const editor = useRef<EditorView | null>(null);
  const preview = useRef<HTMLDivElement>(null);
  const previewContent = useRef<HTMLDivElement>(null);
  const side = useRef<HTMLElement>(null);
  const navigation = useRef<AbortController | null>(null);
  const positions = useRef({ ...initial });
  const incoming = useRef({ value, dark, onChange });
  const deferred = useDeferredValue(value);
  const rendered = useMemo(() => !diagram && (mode !== 'write' || panel === 'outline' || location)
    ? renderMarkdown(path, deferred)
    : undefined, [path, deferred, diagram, mode, panel, location]);

  useLayoutEffect(() => {
    incoming.current = { value, dark, onChange };
    if (editor.current) updateEditor(editor.current, value, dark);
  }, [value, dark, onChange]);

  useLayoutEffect(() => {
    if (!editorHost.current) return;
    const view = makeEditor(editorHost.current, incoming.current.value, incoming.current.dark, diagram,
      text => incoming.current.onChange(text));
    editor.current = view;
    return () => {
      editor.current = null;
      view.destroy();
    };
  }, [diagram]);

  useEffect(() => {
    const request = pendingLocation;
    if (request?.path === path && request.expires >= Date.now()) {
      pendingLocation = undefined;
      setLocation(request.location);
    }
    return () => navigation.current?.abort();
  }, [path]);

  useLayoutEffect(() => {
    const view = editor.current;
    const renderedPane = preview.current;
    if (!view) return;
    positions.current.mode = mode;
    const sourcePane = view.scrollDOM;
    const save = () => {
      try {
        localStorage.setItem(preferenceKey(path), JSON.stringify(positions.current));
      } catch {
        // Preferences are best effort.
      }
    };
    let timer = 0;
    let frame = 0;
    let restored = false;
    let expectedSource: number | undefined;
    let expectedPreview: number | undefined;
    const remember = () => {
      if (sourcePane.clientHeight) positions.current.source = sourcePane.scrollTop;
      if (renderedPane?.clientHeight) positions.current.preview = renderedPane.scrollTop;
      window.clearTimeout(timer);
      timer = window.setTimeout(save, 180);
    };
    const fromSource = () => {
      if (restored && mode === 'split' && renderedPane && expectedSource !== sourcePane.scrollTop) {
        synchronizeScroll(view, renderedPane, true, diagram);
        expectedPreview = renderedPane.scrollTop;
      }
      expectedSource = undefined;
      if (restored) remember();
    };
    const fromPreview = () => {
      if (restored && mode === 'split' && renderedPane && expectedPreview !== renderedPane.scrollTop) {
        synchronizeScroll(view, renderedPane, false, diagram);
        expectedSource = sourcePane.scrollTop;
      }
      expectedPreview = undefined;
      if (restored) remember();
    };
    if (mode !== 'preview') sourcePane.addEventListener('scroll', fromSource, { passive: true });
    renderedPane?.addEventListener('scroll', fromPreview, { passive: true });
    frame = window.requestAnimationFrame(() => {
      sourcePane.scrollTop = positions.current.source;
      if (renderedPane) renderedPane.scrollTop = positions.current.preview;
      expectedSource = sourcePane.scrollTop;
      expectedPreview = renderedPane?.scrollTop;
      restored = true;
      save();
    });
    return () => {
      window.cancelAnimationFrame(frame);
      window.clearTimeout(timer);
      sourcePane.removeEventListener('scroll', fromSource);
      renderedPane?.removeEventListener('scroll', fromPreview);
      save();
    };
  }, [mode, path, diagram]);

  useLayoutEffect(() => {
    const view = editor.current;
    if (!location || !view || (mode !== 'write' && deferred !== value)) return;
    const line = 'line' in location ? location.line : rendered?.headings.find(heading =>
      heading.id === location.heading || heading.id === slug(location.heading))?.line;
    const frame = window.requestAnimationFrame(() => {
      if (line === undefined) {
        setNotice({ message: 'Heading not found in this note.' });
      } else {
        if (mode !== 'preview') {
          const position = view.state.doc.line(Math.min(view.state.doc.lines, line + 1)).from;
          view.dispatch({ selection: { anchor: position }, effects: EditorView.scrollIntoView(position, { y: 'start', yMargin: 16 }) });
          if (mode === 'write') view.focus();
        }
        const pane = preview.current;
        const elements = previewContent.current?.querySelectorAll<HTMLElement>('[data-md-line]');
        if (pane && elements?.length) {
          const nodes = Array.from(elements);
          const firstAfter = nodes.findIndex(node => Number(node.dataset.mdLine) > line);
          const block = firstAfter < 0 ? nodes.at(-1) : nodes[Math.max(0, firstAfter - 1)];
          if (block) pane.scrollTop = previewOffset(pane, block) - 16;
        }
      }
      setLocation(undefined);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [location, rendered, mode, deferred, value]);

  function open(destination: string, target?: Location) {
    setNotice(undefined);
    if (destination === path) {
      if (target) setLocation(target);
      return;
    }
    if (target) pendingLocation = { path: destination, location: target, expires: Date.now() + 10_000 };
    onOpen(destination);
  }

  async function navigate(reference: Reference) {
    navigation.current?.abort();
    const controller = new AbortController();
    navigation.current = controller;
    setNotice(undefined);
    try {
      const { paths, heading } = await resolveReference(path, reference, controller.signal);
      if (controller.signal.aborted) return;
      if (paths.length === 1) open(paths[0]!, heading ? { heading } : undefined);
      else if (paths.length) setNotice({ message: 'Several files match this link.', paths, heading });
      else setNotice({ message: 'This link does not resolve to a workspace file.' });
    } catch {
      if (!controller.signal.aborted) setNotice({ message: 'Could not look up this link.' });
    }
  }

  function command(run: (view: EditorView) => boolean) {
    if (!editor.current) return;
    run(editor.current);
    editor.current.focus();
  }

  return (
    <section className="md-workspace" aria-label={diagram ? 'Mermaid editor' : 'Markdown editor'}>
      <div className="md-toolbar">
        <div className="md-modes" role="group" aria-label="View mode">
          {modes.map(({ value: viewMode, label, Icon }) => (
            <button type="button" className="md-control" aria-pressed={mode === viewMode} key={viewMode}
              onClick={() => setMode(viewMode)}>
              <Icon size={15} />{label}
            </button>
          ))}
        </div>
        {mode !== 'preview' && (
          <div className="md-format" role="group" aria-label="Formatting">
            {!diagram && formatting.map(({ label, Icon, run }) => (
              <button type="button" className="md-control md-icon" key={label} aria-label={label} title={label}
                onMouseDown={event => event.preventDefault()} onClick={() => command(run)}>
                <Icon size={16} />
              </button>
            ))}
            <button type="button" className="md-control md-icon" aria-label="Undo" title="Undo"
              onMouseDown={event => event.preventDefault()} onClick={() => command(undo)}><Undo2 size={16} /></button>
            <button type="button" className="md-control md-icon" aria-label="Redo" title="Redo"
              onMouseDown={event => event.preventDefault()} onClick={() => command(redo)}><Redo2 size={16} /></button>
          </div>
        )}
        {diagram && <span className="md-type"><Braces size={14} /> Mermaid</span>}
        <div className="md-navigation" role="group" aria-label="Document navigation">
          {!diagram && <button type="button" className="md-control md-icon" aria-label="Outline" title="Outline"
            aria-pressed={panel === 'outline'} onClick={() => setPanel(panel === 'outline' ? undefined : 'outline')}><ListTree size={17} /></button>}
          <button type="button" className="md-control md-icon" aria-label="Backlinks" title="Backlinks"
            aria-pressed={panel === 'backlinks'} onClick={() => setPanel(panel === 'backlinks' ? undefined : 'backlinks')}><Link2 size={17} /></button>
        </div>
      </div>
      {notice && (
        <div className="md-notice">
          <div>
            <span role="status">{notice.message}</span>
            {notice.paths?.map(destination => <button type="button" key={destination}
              onClick={() => open(destination, notice.heading ? { heading: notice.heading } : undefined)}>{destination}</button>)}
          </div>
          <button type="button" className="md-control md-icon" aria-label="Dismiss link message" onClick={() => setNotice(undefined)}><X size={15} /></button>
        </div>
      )}
      <div className="md-body">
        <div className={`md-panes md-mode-${mode}`}>
          <div className="md-source" ref={editorHost} hidden={mode === 'preview'} />
          {mode !== 'write' && <div className="md-preview" ref={preview} tabIndex={0} role="region" aria-label="Document preview">
            {diagram
              ? <div className="md-prose md-diagram"><MermaidPreview source={deferred} dark={dark} /></div>
              : rendered && <MarkdownPreview path={path} rendered={rendered} dark={dark} content={previewContent} onNavigate={navigate} />}
          </div>}
        </div>
        {panel && <aside ref={side} className="md-side" aria-label={panel === 'outline' ? 'Outline' : 'Backlinks'}>
          <div className="md-side-heading">
            <strong>{panel === 'outline' ? 'Outline' : 'Backlinks'}</strong>
            <button type="button" className="md-control md-icon" aria-label="Close document navigation" onClick={() => setPanel(undefined)}><X size={15} /></button>
          </div>
          {panel === 'outline' ? (
            rendered?.headings.length ? <ul className="md-outline">
              {rendered.headings.map(heading => <li key={heading.id}>
                <button type="button" data-level={heading.level} title={heading.label} onClick={() => {
                  if (side.current && getComputedStyle(side.current).position === 'absolute') {
                    if (mode !== 'write') preview.current?.focus({ preventScroll: true });
                    setPanel(undefined);
                  }
                  setLocation({ line: heading.line });
                }}>{heading.label}</button>
              </li>)}
            </ul> : <p className="md-panel-empty">No headings in {basename(path)}.</p>
          ) : <Backlinks path={path} onOpen={(destination, line) => open(destination, { line })} />}
        </aside>}
      </div>
    </section>
  );
}

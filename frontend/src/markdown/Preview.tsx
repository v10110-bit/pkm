import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import DOMPurify from 'dompurify';
import { fileKind, fileUrl, resolveReference, type Reference } from './links';
import type { Embed, renderMarkdown } from './render';

type Rendered = ReturnType<typeof renderMarkdown>;
const DrawingPreview = lazy(async () => ({ default: (await import('../Drawing')).DrawingPreview }));

export function MermaidPreview({ source, dark }: { source: string; dark: boolean }) {
  const [result, setResult] = useState<{ source: string; dark: boolean; url?: string; error?: string }>();
  const current = result?.source === source && result.dark === dark ? result : undefined;
  useEffect(() => {
    let active = true;
    let url: string | undefined;
    const render = async () => {
      try {
        const { default: mermaid } = await import('mermaid');
        if (!active) return;
        const { svg } = await mermaid.render('diagram', source, {
          config: {
            theme: dark ? 'dark' : 'default',
            securityLevel: 'stricter',
            linkSchemes: [],
            deterministic: true,
            maxTextSize: 50_000,
            maxEdges: 500,
          },
        });
        if (!active) return;
        const clean = DOMPurify.sanitize(svg, {
          USE_PROFILES: { svg: true, svgFilters: true },
          FORBID_TAGS: ['foreignObject', 'image', 'a', 'script'],
          FORBID_ATTR: ['href', 'xlink:href'],
        });
        // SVG image mode isolates markup and disables scripts and external resources.
        url = URL.createObjectURL(new Blob([clean], { type: 'image/svg+xml' }));
        setResult({ source, dark, url });
      } catch {
        if (active) setResult({ source, dark, error: 'Could not render Mermaid. Check the diagram syntax or size.' });
      }
    };
    const timer = window.setTimeout(() => {
      if (!source.trim()) setResult({ source, dark, error: 'Write Mermaid source to see a diagram.' });
      else if (source.length > 50_000) setResult({ source, dark, error: 'This Mermaid diagram exceeds the preview size limit.' });
      else void render();
    }, 200);
    return () => {
      active = false;
      window.clearTimeout(timer);
      if (url) URL.revokeObjectURL(url);
    };
  }, [source, dark]);

  if (!current?.url) return <span className="md-embed-status" role="status">{current?.error ?? 'Rendering diagram…'}</span>;
  return <img className="md-mermaid-image" src={current.url} alt="Mermaid diagram" />;
}

function MermaidFile({ path, dark }: { path: string; dark: boolean }) {
  const [source, setSource] = useState<string>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void fetch(fileUrl(path), { cache: 'no-store', signal: controller.signal }).then(async response => {
      if (!response.ok) throw new Error();
      const text = await response.text();
      if (!controller.signal.aborted) setSource(text);
    }).catch(() => {
      if (!controller.signal.aborted) setFailed(true);
    });
    return () => controller.abort();
  }, [path]);
  return source !== undefined
    ? <MermaidPreview source={source} dark={dark} />
    : <span className="md-embed-status" role="status">{failed ? 'Diagram unavailable.' : 'Loading diagram…'}</span>;
}

function EmbeddedFile({ path, embed, dark }: { path: string; embed: Extract<Embed, { kind: 'file' }>; dark: boolean }) {
  const { target: requested, wiki } = embed.reference;
  const [resolution, setResolution] = useState<{ paths: string[] }>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void resolveReference(path, { target: requested, wiki }, controller.signal).then(result => {
      if (!controller.signal.aborted) setResolution(result);
    }).catch(() => {
      if (!controller.signal.aborted) setFailed(true);
    });
    return () => controller.abort();
  }, [path, requested, wiki]);
  const target = resolution?.paths[0];
  if (failed || (resolution && !target)) return <span className="md-embed-status">Embed unavailable · {embed.label}</span>;
  if (!target) return <span className="md-embed-status" role="status">Loading {embed.label}…</span>;
  if (resolution.paths.length > 1) return <span className="md-embed-status">Ambiguous embed · {embed.label}</span>;
  switch (fileKind(target)) {
    case 'image': return <img loading="lazy" decoding="async" src={fileUrl(target)} alt={embed.label} />;
    case 'mermaid': return <MermaidFile key={target} path={target} dark={dark} />;
    case 'drawing': return <Suspense fallback={<span className="md-embed-status">Loading drawing…</span>}>
      <DrawingPreview path={target} dark={dark} />
    </Suspense>;
    default: return <span className="md-embed-status">Unsupported embed · {embed.label}</span>;
  }
}

export function MarkdownPreview({ path, rendered, dark, content, onNavigate }: {
  path: string;
  rendered: Rendered;
  dark: boolean;
  content: RefObject<HTMLDivElement | null>;
  onNavigate: (reference: Reference) => void;
}) {
  const [slots, setSlots] = useState<{ html: string; nodes: HTMLElement[] }>();
  const { html, links, embeds } = rendered;
  const markup = useMemo(() => ({ __html: html }), [html]);
  const htmlRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const nodes = Array.from(htmlRef.current?.querySelectorAll<HTMLElement>('[data-md-embed]') ?? []);
    setSlots({ html, nodes });
  }, [html]);

  const follow = (target: EventTarget | null) => {
    if (!(target instanceof Element)) return;
    const node = target.closest<HTMLElement>('[data-md-link]');
    if (!node) return;
    const link = links[Number(node.dataset.mdLink)];
    if (link) onNavigate(link);
  };
  return (
    <div className="md-prose" ref={content}
      onClick={event => follow(event.target)}
      onKeyDown={event => {
        if ((event.key === 'Enter' || event.key === ' ') &&
            event.target instanceof Element && event.target.matches('[data-md-link]')) {
          event.preventDefault();
          follow(event.target);
        }
      }}>
      {html ? <div ref={htmlRef} dangerouslySetInnerHTML={markup} /> : <p className="md-empty">Nothing to preview yet.</p>}
      {slots?.html === html && slots.nodes.map(node => {
        const index = Number(node.dataset.mdEmbed);
        const embed = embeds[index];
        if (!embed) return null;
        return createPortal(embed.kind === 'mermaid'
          ? <MermaidPreview source={embed.source} dark={dark} />
          : <EmbeddedFile key={embed.reference.target} path={path} embed={embed} dark={dark} />,
        node, String(index));
      })}
    </div>
  );
}

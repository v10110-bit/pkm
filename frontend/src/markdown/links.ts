export { fileUrl } from '../documents';

export type Reference = { target: string; wiki: boolean };
export type SearchHit = { path: string; line?: number; text?: string };

export async function search(q: string, mode: 'name' | 'text', signal: AbortSignal) {
  const response = await fetch(`/api/search?${new URLSearchParams({ q, mode })}`, { cache: 'no-store', signal });
  if (!response.ok) throw new Error('Search is unavailable.');
  return await response.json() as SearchHit[];
}

export function basename(path: string) {
  return path.slice(path.lastIndexOf('/') + 1);
}

export function slug(heading: string) {
  return heading.trim().toLowerCase().replace(/[^\p{L}\p{N}\p{M} _-]/gu, '').replace(/ /g, '-');
}

function decode(text: string) {
  try {
    return decodeURIComponent(text);
  } catch {
    return null;
  }
}

export function relativePath(source: string, target: string): string | null {
  if (/^[\/\\]|[:\\\u0000-\u001f\u007f]/u.test(target)) return null;
  const parts = source.split('/').slice(0, -1);
  for (const part of target.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!parts.length) return null;
      parts.pop();
    } else {
      if (part.toLowerCase() === '.git') return null;
      parts.push(part);
    }
  }
  return parts.join('/') || null;
}

export function parseTarget({ target, wiki }: Reference) {
  const hash = target.indexOf('#');
  const rawPath = hash === -1 ? target : target.slice(0, hash);
  if ((!wiki && rawPath.includes('?')) || /^[a-z][a-z\d+.-]*:|^[/\\]/iu.test(rawPath)) return null;
  const path = wiki ? rawPath : decode(rawPath);
  const rawHeading = hash === -1 ? '' : target.slice(hash + 1);
  const heading = wiki ? rawHeading : decode(rawHeading);
  return path === null || heading === null || (!path && hash === -1) ? null : { path, heading };
}

export function fileKind(path: string) {
  if (/\.m(?:md|ermaid)$/i.test(path)) return 'mermaid';
  if (/\.excalidraw$/i.test(path)) return 'drawing';
  if (/\.(?:png|jpe?g|gif|webp|avif|bmp|ico)$/i.test(path)) return 'image';
  return 'other';
}

export async function resolveReference(source: string, reference: Reference, signal: AbortSignal) {
  const target = parseTarget(reference);
  if (!target) return { paths: [], heading: '' };
  const { path, heading } = target;
  if (!path) return { paths: [source], heading };
  const relative = relativePath(source, path);
  if (!relative) return { paths: [], heading };
  if (!reference.wiki) return { paths: [relative], heading };
  const explicit = /^(?:\.{1,2}\/)/.test(path);
  const name = basename(relative);
  const hasExtension = /\.[^.]+$/.test(name);
  const matches = (file: string) => file === name || (!hasExtension && file === `${name}.md`);
  const hits = await search(name, 'name', signal);
  const candidates = [...new Set(hits.map(hit => hit.path))].filter(file => matches(basename(file)));
  const exact = (base: string | null) => candidates.filter(file =>
    base !== null && (file === base || (!hasExtension && file === `${base}.md`)));

  const nearby = exact(relative);
  if (nearby.length || explicit) return { paths: nearby, heading };
  const rooted = exact(relativePath('', path));
  if (rooted.length || path.includes('/')) return { paths: rooted, heading };
  return { paths: candidates.sort(), heading };
}

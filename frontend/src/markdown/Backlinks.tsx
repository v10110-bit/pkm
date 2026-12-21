import { useEffect, useState } from 'react';
import { basename, fileUrl, parseTarget, resolveReference, search } from './links';
import { documentLinks } from './render';

type Backlink = { path: string; line: number; text: string };

async function findBacklinks(path: string, signal: AbortSignal) {
  const name = basename(path);
  const stem = name.replace(/\.[^.]+$/, '');
  const queries = [...new Set([stem, encodeURIComponent(stem)].filter(Boolean))];
  const results = await Promise.all(queries.map(query => search(query, 'text', signal)));
  const paths = [...new Set(results.flat().map(hit => hit.path))]
    .filter(candidate => candidate !== path && /\.md$/i.test(candidate))
    .slice(0, 40);
  const links: Backlink[] = [];
  const resolutions = new Map<string, ReturnType<typeof resolveReference>>();
  async function inspect(candidate: string) {
    const response = await fetch(fileUrl(candidate), { cache: 'no-store', signal });
    if (!response.ok) return;
    const value = await response.text();
    const lines = value.split(/\r?\n/);
    const seen = new Set<number>();
    for (const { reference, line } of documentLinks(value)) {
      const target = parseTarget(reference);
      if (!target || !target.path || seen.has(line)) continue;
      const requested = basename(target.path);
      if (requested !== name && !(reference.wiki && requested === stem)) continue;
      const key = JSON.stringify([candidate, reference]);
      const resolved = resolutions.get(key) ?? resolveReference(candidate, reference, signal);
      resolutions.set(key, resolved);
      const { paths: destinations } = await resolved;
      if (destinations.length !== 1 || destinations[0] !== path) continue;
      seen.add(line);
      links.push({ path: candidate, line, text: lines[line - 1]?.trim().slice(0, 200) ?? '' });
    }
  }
  const queue = paths.values();
  await Promise.all(Array.from({ length: Math.min(paths.length, 6) }, async () => {
    for (const candidate of queue) {
      signal.throwIfAborted();
      await inspect(candidate);
    }
  }));
  return links.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line);
}

export function Backlinks({ path, onOpen }: { path: string; onOpen: (path: string, line: number) => void }) {
  const [results, setResults] = useState<Backlink[]>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void findBacklinks(path, controller.signal).then(links => {
      if (!controller.signal.aborted) setResults(links);
    }).catch(() => {
      if (!controller.signal.aborted) setFailed(true);
    });
    return () => controller.abort();
  }, [path]);

  if (failed || !results?.length) {
    return <p className="md-panel-empty" role="status">{failed ? 'Could not load backlinks.' : results ? 'No confirmed backlinks.' : 'Finding backlinks…'}</p>;
  }
  return (
    <ul className="md-backlinks">
      {results.map(link => (
        <li key={`${link.path}:${link.line}`}>
          <button type="button" onClick={() => onOpen(link.path, link.line - 1)} title={link.path}>
            <span>{basename(link.path)}:{link.line}</span>
            <small>{link.text || link.path}</small>
          </button>
        </li>
      ))}
    </ul>
  );
}

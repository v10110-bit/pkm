import MarkdownIt, { type Token } from 'markdown-it';
import DOMPurify from 'dompurify';
import { fileKind, fileUrl, parseTarget, relativePath, slug, type Reference } from './links';

export type Heading = { id: string; label: string; level: number; line: number };
export type Embed = { kind: 'mermaid'; source: string } | { kind: 'file'; reference: Reference; label: string };
type Environment = { path: string; links: Reference[]; embeds: Embed[] };

const md = new MarkdownIt({ html: false, linkify: true });
const escape = md.utils.escapeHtml;
const renderToken = md.renderer.renderToken.bind(md.renderer);

md.inline.ruler.before('link', 'wiki', (state, silent) => {
  const start = state.pos;
  const embed = state.src[start] === '!';
  if (state.src.slice(start + Number(embed), start + Number(embed) + 2) !== '[[') return false;
  const match = /^!?\[\[([^\][\r\n|]+)(?:\|([^\][\r\n]*))?\]\]/.exec(state.src.slice(start, state.posMax));
  if (!match) return false;
  if (!silent) {
    const token = state.push(embed ? 'wiki_embed' : 'wiki_link', '', 0);
    const target = match[1]!.trim();
    token.meta = { target };
    token.content = match[2]?.trim() || target;
  }
  state.pos += match[0].length;
  return true;
});

function linkMarkup(reference: Reference, env: Environment) {
  const index = env.links.length;
  env.links.push(reference);
  return `<span role="link" tabindex="0" class="md-inline-link" data-md-link="${index}">`;
}

function embedMarkup(embed: Embed, env: Environment) {
  const index = env.embeds.length;
  if (index >= 24) return '<span class="md-embed-unavailable">Preview embed limit reached.</span>';
  env.embeds.push(embed);
  return `<span class="md-embed-slot" data-md-embed="${index}"></span>`;
}

function externalLink(target: string) {
  return /^(?:https?:\/\/|mailto:)/i.test(target);
}

function wikiReference(token: Token): Reference {
  return { target: String(token.meta?.target ?? ''), wiki: true };
}

const linkClose = md.renderer.rules.link_close;
md.renderer.rules.link_open = (tokens, index, options, env) => {
  const token = tokens[index]!;
  const target = String(token.attrGet('href') ?? '');
  if (externalLink(target)) {
    token.attrSet('target', '_blank');
    token.attrSet('rel', 'noopener noreferrer');
    return renderToken(tokens, index, options);
  }
  return linkMarkup({ target, wiki: false }, env as Environment);
};
md.renderer.rules.link_close = (tokens, index, options, env, renderer) => {
  for (let cursor = index - 1; cursor >= 0; cursor--) {
    const token = tokens[cursor]!;
    if (token.type === 'link_open' && token.level === tokens[index]!.level) {
      return externalLink(String(token.attrGet('href') ?? ''))
        ? (linkClose ?? renderToken)(tokens, index, options, env, renderer)
        : '</span>';
    }
  }
  return '</span>';
};
md.renderer.rules.wiki_link = (tokens, index, _options, env) => {
  const token = tokens[index]!;
  return `${linkMarkup(wikiReference(token), env as Environment)}${escape(token.content)}</span>`;
};
md.renderer.rules.wiki_embed = (tokens, index, _options, env) => {
  const token = tokens[index]!;
  return embedMarkup({ kind: 'file', reference: wikiReference(token), label: token.content }, env as Environment);
};
md.renderer.rules.image = (tokens, index, options, env, renderer) => {
  const token = tokens[index]!;
  const label = renderer.renderInlineAsText(token.children ?? [], options, env);
  const reference = { target: String(token.attrGet('src') ?? ''), wiki: false };
  const target = parseTarget(reference);
  const environment = env as Environment;
  const path = target?.path && relativePath(environment.path, target.path);
  if (path) {
    switch (fileKind(path)) {
      case 'image':
        return `<img loading="lazy" decoding="async" src="${escape(fileUrl(path))}" alt="${escape(label)}">`;
      case 'drawing':
      case 'mermaid':
        return embedMarkup({ kind: 'file', reference, label }, environment);
    }
  }
  return `<span class="md-embed-unavailable">Image unavailable${label ? ` · ${escape(label)}` : ''}</span>`;
};
const fence = md.renderer.rules.fence!;
md.renderer.rules.fence = (tokens, index, options, env, renderer) => {
  const token = tokens[index]!;
  if (/^mermaid(?:\s|$)/i.test(token.info.trim())) {
    return `<div data-md-line="${token.map?.[0] ?? 0}">${embedMarkup({ kind: 'mermaid', source: token.content }, env as Environment)}</div>`;
  }
  return `<div data-md-line="${token.map?.[0] ?? 0}">${fence(tokens, index, options, env, renderer)}</div>`;
};
const codeBlock = md.renderer.rules.code_block!;
md.renderer.rules.code_block = (tokens, index, options, env, renderer) =>
  `<div data-md-line="${tokens[index]!.map?.[0] ?? 0}">${codeBlock(tokens, index, options, env, renderer)}</div>`;
md.renderer.rules.s_open = () => '<del>';
md.renderer.rules.s_close = () => '</del>';
md.renderer.rules.table_open = (tokens, index, options) => `<div class="md-table-scroll">${renderToken(tokens, index, options)}`;
md.renderer.rules.table_close = (tokens, index, options) => `${renderToken(tokens, index, options)}</div>`;
const renderText = md.renderer.rules.text!;
md.renderer.rules.text = (tokens, index, options, env, renderer) => {
  const task = tokens[index]!.meta?.task;
  const text = renderText(tokens, index, options, env, renderer);
  return task === undefined
    ? text
    : `<input type="checkbox" disabled aria-label="Task" ${task ? 'checked' : ''}> ${text}`;
};

export function renderMarkdown(path: string, value: string) {
  const env: Environment = { path, links: [], embeds: [] };
  const tokens = md.parse(value, env);
  const headings: Heading[] = [];
  const slugs = new Set<string>();
  const suffixes = new Map<string, number>();
  tokens.forEach((token, index) => {
    if (token.map && token.tag && token.type !== 'fence' && token.type !== 'code_block' && !token.hidden) {
      token.attrSet('data-md-line', String(token.map[0]));
    }
    if (token.type === 'th_open' || token.type === 'td_open') {
      const align = /^text-align:(left|center|right)$/.exec(String(token.attrGet('style') ?? ''))?.[1];
      if (align) token.attrSet('align', align);
    }
    if (token.type === 'heading_open') {
      const label = md.renderer.renderInlineAsText(tokens[index + 1]?.children ?? [], md.options, env)
        || tokens[index + 1]?.content || 'Untitled heading';
      const base = slug(label) || 'heading';
      let id = base;
      if (slugs.has(id)) {
        let suffix = suffixes.get(base) ?? 1;
        do {
          id = `${base}-${suffix++}`;
        } while (slugs.has(id));
        suffixes.set(base, suffix);
      }
      slugs.add(id);
      headings.push({ id, label, level: Number(token.tag.slice(1)), line: token.map?.[0] ?? 0 });
    }
    if (token.type === 'list_item_open' && tokens[index + 1]?.type === 'paragraph_open') {
      const children = tokens[index + 2]?.children;
      const text = children?.[0];
      if (text?.type !== 'text') return;
      const match = /^\[([ xX])\][ \t]+/.exec(text.content);
      if (!match) return;
      text.meta = { task: match[1] !== ' ' };
      text.content = text.content.slice(match[0].length);
      token.attrJoin('class', 'md-task-item');
    }
  });
  const html = DOMPurify.sanitize(md.renderer.render(tokens, md.options, env), {
    USE_PROFILES: { html: true },
    FORBID_ATTR: ['style'],
    ADD_ATTR: ['target', 'align', 'loading', 'decoding', 'disabled', 'checked'],
  });
  return { html, headings, links: env.links, embeds: env.embeds };
}

export function documentLinks(value: string) {
  const references: { reference: Reference; line: number }[] = [];
  for (const block of md.parse(value, {})) {
    for (const token of block.children ?? []) {
      const target = String(token.attrGet(token.type === 'image' ? 'src' : 'href') ?? '');
      if (token.type === 'wiki_link' || token.type === 'wiki_embed') {
        references.push({ reference: wikiReference(token), line: (block.map?.[0] ?? 0) + 1 });
      } else if (target && !externalLink(target)) {
        references.push({ reference: { target, wiki: false }, line: (block.map?.[0] ?? 0) + 1 });
      }
    }
  }
  return references;
}

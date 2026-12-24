import { marked } from 'marked';

marked.setOptions({
  gfm: true,
  breaks: true
});

const ALLOWED_TAGS = new Set([
  'p',
  'br',
  'hr',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'strong',
  'b',
  'em',
  'i',
  'u',
  's',
  'del',
  'ins',
  'code',
  'pre',
  'blockquote',
  'ul',
  'ol',
  'li',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'th',
  'td',
  'a',
  'img',
  'span',
  'div',
  'sup',
  'sub',
  'kbd',
  'mark',
  'details',
  'summary'
]);

const DROP_SUBTREE_TAGS = new Set([
  'script',
  'style',
  'iframe',
  'object',
  'embed',
  'svg',
  'math',
  'noscript',
  'template',
  'base',
  'form',
  'link',
  'meta',
  'title',
  'textarea',
  'select',
  'option',
  'input',
  'button'
]);

function escapeHtmlPlain(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isSafeLinkHref(raw: string): boolean {
  // Strip ASCII C0 control characters, whitespace, and DEL that WHATWG URL parser ignores
  const cleaned = raw.replace(/[\u0000-\u0020\u007f]+/g, '').trim();
  if (!cleaned) return false;
  if (/^(?:https?:\/\/|mailto:|tel:|#)/i.test(cleaned)) return true;
  // Allow safe relative paths without protocol schemes (reject //protocol-relative or scheme:)
  if (cleaned.startsWith('/') && !cleaned.startsWith('//')) return true;
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(cleaned) && !cleaned.startsWith('//')) return true;
  return false;
}

function isSafeImageSrc(raw: string): boolean {
  const cleaned = raw.replace(/[\u0000-\u0020\u007f]+/g, '').trim();
  if (!cleaned) return false;
  if (/^https?:\/\//i.test(cleaned)) return true;
  if (cleaned.startsWith('/api/') && !cleaned.startsWith('//')) return true;
  return false;
}

function cloneSanitizedNode(src: Node, targetDoc: Document): Node | null {
  if (src.nodeType === Node.TEXT_NODE) {
    return targetDoc.createTextNode(src.nodeValue || '');
  }
  if (src.nodeType !== Node.ELEMENT_NODE) {
    return null;
  }

  const el = src as HTMLElement;
  const tag = el.tagName.toLowerCase();
  if (DROP_SUBTREE_TAGS.has(tag)) {
    return null;
  }

  if (!ALLOWED_TAGS.has(tag)) {
    // Unwrap unknown benign wrappers into their sanitized children
    const frag = targetDoc.createDocumentFragment();
    el.childNodes.forEach((child) => {
      const cleanChild = cloneSanitizedNode(child, targetDoc);
      if (cleanChild) frag.appendChild(cleanChild);
    });
    return frag;
  }

  const clean = targetDoc.createElement(tag);

  // Strict per-tag attribute allowlist (never copies on*, style, id, name, data-*, form*, xlink:href)
  const titleVal = el.getAttribute('title');
  if (titleVal) clean.setAttribute('title', titleVal.slice(0, 300));

  if (tag === 'code') {
    const cls = el.getAttribute('class') || '';
    const langMatch = cls.match(/\blanguage-([\w+-]+)\b/);
    if (langMatch) clean.setAttribute('class', `language-${langMatch[1]}`);
  }

  if (tag === 'th' || tag === 'td') {
    const align = (el.getAttribute('align') || '').toLowerCase();
    if (align === 'left' || align === 'center' || align === 'right') {
      clean.setAttribute('align', align);
    }
    const colspan = Number(el.getAttribute('colspan'));
    if (Number.isInteger(colspan) && colspan >= 1 && colspan <= 32) {
      clean.setAttribute('colspan', String(colspan));
    }
    const rowspan = Number(el.getAttribute('rowspan'));
    if (Number.isInteger(rowspan) && rowspan >= 1 && rowspan <= 32) {
      clean.setAttribute('rowspan', String(rowspan));
    }
  }

  if (tag === 'a') {
    const rawHref = (el.getAttribute('href') || '').trim();
    if (isSafeLinkHref(rawHref)) {
      clean.setAttribute('href', rawHref);
      clean.setAttribute('target', '_blank');
      clean.setAttribute('rel', 'noopener noreferrer');
    }
  }

  if (tag === 'img') {
    const rawSrc = (el.getAttribute('src') || '').trim();
    if (!isSafeImageSrc(rawSrc)) {
      return null;
    }
    clean.setAttribute('src', rawSrc);
    const alt = el.getAttribute('alt');
    if (alt !== null) clean.setAttribute('alt', alt.slice(0, 300));
    clean.setAttribute('loading', 'lazy');
  }

  if (tag === 'details' && el.hasAttribute('open')) {
    clean.setAttribute('open', '');
  }

  el.childNodes.forEach((child) => {
    const cleanChild = cloneSanitizedNode(child, targetDoc);
    if (cleanChild) clean.appendChild(cleanChild);
  });

  return clean;
}

export function sanitizeHtml(html: string): string {
  if (!html) return '';
  if (typeof window === 'undefined' || typeof DOMParser === 'undefined') {
    return escapeHtmlPlain(html);
  }
  const parser = new DOMParser();
  const srcDoc = parser.parseFromString(html, 'text/html');
  const outDoc = document.implementation.createHTMLDocument('');
  srcDoc.body.childNodes.forEach((child) => {
    const clean = cloneSanitizedNode(child, outDoc);
    if (clean) outDoc.body.appendChild(clean);
  });
  return outDoc.body.innerHTML;
}

export function renderMarkdown(markdown: string): string {
  if (!markdown) return '';
  const raw = marked.parse(markdown, { async: false });
  return sanitizeHtml(typeof raw === 'string' ? raw : '');
}

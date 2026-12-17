/** 完整文档专用。无 DOM 依赖，不改聊天消息的轻量渲染器或全局 Marked 配置。 */
import { Marked, Renderer } from '../vendor/marked/marked.esm.js';

const markdown = new Marked({ gfm: true, async: false });
const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escape = (value) => String(value).replace(/[&<>"']/g, (ch) => entities[ch]);

function plainText(tokens) {
  return tokens.map((token) => {
    if (token.type === 'br') return ' ';
    if (token.type === 'html') return '';
    return token.tokens ? plainText(token.tokens) : token.text || '';
  }).join('');
}

function createSlugger() {
  // 兼容既有大纲的中文、重复标题及 section 占位，避免大量同名标题时反复从 1 开始查找。
  const next = new Map();
  return (text) => {
    const base = text.toLowerCase().replace(/&(?:#\d+|#x[\da-f]+|[a-z]+);/g, '')
      .replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/[\s-]+/g, '-').replace(/^-|-$/g, '') || 'section';
    let index = next.get(base) || 0;
    let id = base;
    while (next.has(id)) id = `${base}-${++index}`;
    next.set(base, index);
    if (id !== base) next.set(id, 0);
    return id;
  };
}

function parseBase(value) {
  try {
    const url = new URL(value);
    if (['https:', 'http:', 'file:'].includes(url.protocol)) return url;
  } catch { /* 粘贴的文档不一定有来源；不可相对于扩展页面解析。 */ }
  return undefined;
}

function resolveUrl(href, base, image) {
  const raw = href.trim().replace(/&amp;/gi, '&');
  if (!raw || /[\u0000-\u001f\u007f]/.test(raw)) return '';
  if (raw.startsWith('#')) return image ? '' : raw;
  try {
    const url = new URL(raw, base);
    if (url.protocol === 'https:' || url.protocol === 'http:') return url.href;
    if (!image && url.protocol === 'mailto:') return url.href;
    // 只有本地文档可引用本机文件；不将网络路径作为 file: 资源请求。
    if (url.protocol === 'file:' && base?.protocol === 'file:' && !url.host) return url.href;
  } catch { /* 地址无效时只显示文字。 */ }
  return '';
}

class DocumentRenderer extends Renderer {
  constructor(baseUrl) {
    super();
    this.base = parseBase(baseUrl);
    this.slug = createSlugger();
  }

  html({ text }) {
    return escape(text);
  }

  text(token) {
    // 原始 HTML 内的文本也不能直接信任（Marked 可能标为 escaped）。
    if (token.escaped) return escape(token.text);
    return super.text(token);
  }

  heading({ tokens, depth }) {
    const id = this.slug(plainText(tokens));
    return `<h${depth} id="${id}">${this.parser.parseInline(tokens)}</h${depth}>\n`;
  }

  link({ tokens, href, title }) {
    const label = this.parser.parseInline(tokens);
    const url = resolveUrl(href, this.base, false);
    if (!url) return label;
    const target = url.startsWith('#') ? '' : ' target="_blank" rel="noopener noreferrer"';
    const tip = title ? ` title="${escape(title)}"` : '';
    return `<a href="${escape(url)}"${target}${tip}>${label}</a>`;
  }

  image({ tokens, href, title }) {
    const alt = escape(plainText(tokens));
    const url = resolveUrl(href, this.base, true);
    if (!url) return alt;
    const tip = title ? ` title="${escape(title)}"` : '';
    return `<img src="${escape(url)}" alt="${alt}"${tip} loading="lazy" referrerpolicy="no-referrer">`;
  }

  code({ text, lang }) {
    const language = lang?.trim().split(/\s+/, 1)[0];
    const attr = language ? ` data-lang="${escape(language)}"` : '';
    return `<pre class="code"${attr}><code>${escape(text)}</code></pre>\n`;
  }

  codespan({ text }) {
    return `<code class="inline">${escape(text)}</code>`;
  }

  checkbox({ checked }) {
    return `<span class="task-box">${checked ? '☑' : '☐'}</span> `;
  }

  listitem(item) {
    return `<li${item.task ? ' class="task-item"' : ''}>${this.parser.parse(item.tokens)}</li>\n`;
  }

  table(token) {
    return `<div class="table-wrap">${super.table(token)}</div>\n`;
  }

  tablecell({ header, align, tokens }) {
    const tag = header ? 'th' : 'td';
    const style = align ? ` style="text-align:${align}"` : '';
    return `<${tag}${style}>${this.parser.parseInline(tokens)}</${tag}>`;
  }
}

/** baseUrl 为 Markdown 源文件 URL（不是侧边栏 URL）。无来源时保留锚点及可信绝对地址。 */
export function renderDocument(source, baseUrl) {
  const text = String(source ?? '').replace(/^\uFEFF/, '');
  return markdown.parse(text, { renderer: new DocumentRenderer(baseUrl) });
}

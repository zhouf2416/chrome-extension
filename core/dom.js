/** DOM 与字符串小工具：不引框架，保持零构建。 */

/** 建元素：h('div', { class: 'x', onclick: fn }, '文本', 子元素) */
export function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props ?? {})) {
    if (value == null || value === false) continue;
    if (key === 'class') el.className = value;
    else if (key === 'dataset') Object.assign(el.dataset, value);
    else if (key === 'style' && typeof value === 'object') Object.assign(el.style, value);
    else if (key === 'html') el.innerHTML = value;
    else if (key.startsWith('on') && typeof value === 'function') {
      el.addEventListener(key.slice(2).toLowerCase(), value);
    } else el.setAttribute(key, value === true ? '' : String(value));
  }
  appendChildren(el, children);
  return el;
}

function appendChildren(el, children) {
  for (const child of children.flat(Infinity)) {
    if (child == null || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
}

export function clear(el) {
  el.replaceChildren();
}

/**
 * 建 SVG 元素：必须走 createElementNS，用 h('svg') 建出来的是 HTMLUnknownElement，
 * 浏览器不会渲染。用法同 h()：svgEl('svg', {...}, svgEl('path', { d: '...' }))
 */
export function svgEl(tag, props = {}, ...children) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(props ?? {})) {
    if (value == null || value === false) continue;
    if (key === 'class') el.setAttribute('class', value);
    else if (key === 'dataset') Object.assign(el.dataset, value);
    else if (key.startsWith('on') && typeof value === 'function') {
      el.addEventListener(key.slice(2).toLowerCase(), value);
    } else el.setAttribute(key, value === true ? '' : String(value));
  }
  appendChildren(el, children);
  return el;
}

export function text(value) {
  return document.createTextNode(String(value ?? ''));
}

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function debounce(fn, ms = 300) {
  let timer = 0;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
}

export function timeAgo(timestamp) {
  const diff = Date.now() - Number(timestamp || 0);
  if (!Number.isFinite(diff) || diff < 0) return '';
  const minute = 60_000;
  if (diff < minute) return '刚刚';
  if (diff < 60 * minute) return `${Math.floor(diff / minute)} 分钟前`;
  if (diff < 24 * 60 * minute) return `${Math.floor(diff / (60 * minute))} 小时前`;
  const date = new Date(Number(timestamp));
  return `${date.getMonth() + 1} 月 ${date.getDate()} 日`;
}

/* ------------------------------------------------------------------ */
/* Markdown                                                            */
/* ------------------------------------------------------------------ */

/**
 * 行级解析的 Markdown 渲染器：支持标题、列表（含嵌套与任务项）、表格、
 * 引用、代码块、分隔线、图片与链接。先转义再拼 HTML，链接只放行安全协议。
 * 每个标题都会带上 id，方便目录跳转、写锚点链接。
 */
export function renderMarkdown(source) {
  const lines = String(source ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/^\t+/, (match) => '    '.repeat(match.length)));
  return renderBlocks(lines, createSlugger());
}

/** GitHub 风格：转小写、去标点、空白转连字符，同名标题依次加 -1、-2 */
function createSlugger() {
  const used = new Set();
  return (raw) => {
    const base =
      String(raw)
        .toLowerCase()
        .trim()
        .replace(/<[^>]*>/g, '')
        .replace(/[^\p{L}\p{N}\s_-]/gu, '')
        .replace(/\s+/g, '-')
        .replace(/-{2,}/g, '-')
        .replace(/^-+|-+$/g, '') || 'section';
    let slug = base;
    for (let n = 1; used.has(slug); n += 1) slug = `${base}-${n}`;
    used.add(slug);
    return slug;
  };
}

const HR_PATTERN = /^ {0,3}((\*[ \t]*){3,}|(-[ \t]*){3,}|(_[ \t]*){3,})$/;
const LIST_ITEM_PATTERN = /^([ \t]*)([-*+]|\d+[.)])[ \t]+(.*)$/;

function renderBlocks(lines, slug) {
  const out = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // 围栏代码块
    const fence = line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*([a-zA-Z0-9+#._-]*)[ \t]*$/);
    if (fence) {
      const marker = fence[1][0];
      const end = new RegExp(`^ {0,3}${marker}{3,}[ \\t]*$`);
      const body = [];
      i += 1;
      while (i < lines.length && !end.test(lines[i])) {
        body.push(lines[i]);
        i += 1;
      }
      i += 1; // 跳过结束围栏
      const lang = fence[2] ? ` data-lang="${escapeHtml(fence[2])}"` : '';
      out.push(`<pre class="code"${lang}><code>${escapeHtml(body.join('\n'))}</code></pre>`);
      continue;
    }

    // 标题
    const heading = line.match(/^ {0,3}(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*$/);
    if (heading) {
      const level = Math.min(heading[1].length, 4);
      out.push(`<h${level} id="${slug(heading[2])}">${inline(heading[2])}</h${level}>`);
      i += 1;
      continue;
    }

    // 分隔线
    if (HR_PATTERN.test(line)) {
      out.push('<hr>');
      i += 1;
      continue;
    }

    // 引用（内部再走一遍块解析）
    if (/^ {0,3}>/.test(line)) {
      const body = [];
      while (i < lines.length && /^ {0,3}>/.test(lines[i])) {
        body.push(lines[i].replace(/^ {0,3}>[ \t]?/, ''));
        i += 1;
      }
      out.push(`<blockquote>${renderBlocks(body, slug)}</blockquote>`);
      continue;
    }

    // 表格
    if (isTableStart(lines, i)) {
      const header = splitRow(lines[i]);
      const aligns = splitRow(lines[i + 1]).map(cellAlign);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        rows.push(splitRow(lines[i]));
        i += 1;
      }
      out.push(buildTable(header, aligns, rows));
      continue;
    }

    // 列表
    if (LIST_ITEM_PATTERN.test(line)) {
      const [markup, next] = renderList(lines, i);
      out.push(markup);
      i = next;
      continue;
    }

    // 段落
    const paragraph = [];
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines, i)) {
      paragraph.push(lines[i]);
      i += 1;
    }
    if (paragraph.length) out.push(`<p>${paragraph.map(inline).join('<br>')}</p>`);
    else i += 1; // 防御：任何情况下都要前进
  }

  return out.join('');
}

function isBlockStart(lines, index) {
  const line = lines[index];
  if (/^ {0,3}(`{3,}|~{3,})/.test(line)) return true;
  if (/^ {0,3}#{1,6}[ \t]+/.test(line)) return true;
  if (HR_PATTERN.test(line)) return true;
  if (/^ {0,3}>/.test(line)) return true;
  if (isTableStart(lines, index)) return true;
  return LIST_ITEM_PATTERN.test(line);
}

/* ---------------- 表格 ---------------- */

function isTableStart(lines, index) {
  if (index + 1 >= lines.length) return false;
  if (!lines[index].includes('|')) return false;
  return /^[ \t]*\|?[ \t]*:?-{3,}:?[ \t]*(\|[ \t]*:?-{3,}:?[ \t]*)+\|?[ \t]*$/.test(lines[index + 1]);
}

function splitRow(line) {
  let value = String(line).trim();
  if (value.startsWith('|')) value = value.slice(1);
  if (value.endsWith('|')) value = value.slice(0, -1);
  return value.split('|').map((cell) => cell.trim());
}

function cellAlign(cell) {
  const value = cell.trim();
  const left = value.startsWith(':');
  const right = value.endsWith(':');
  if (left && right) return 'center';
  if (right) return 'right';
  return left ? 'left' : '';
}

function buildTable(header, aligns, rows) {
  const alignStyle = (align) => (align ? ` style="text-align:${align}"` : '');
  const head = header
    .map((cell, index) => `<th${alignStyle(aligns[index])}>${inline(cell)}</th>`)
    .join('');
  const body = rows
    .map(
      (row) =>
        `<tr>${header
          .map((_, index) => `<td${alignStyle(aligns[index])}>${inline(row[index] ?? '')}</td>`)
          .join('')}</tr>`,
    )
    .join('');
  return `<div class="table-wrap"><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
}

/* ---------------- 列表 ---------------- */

function renderList(lines, start) {
  const baseIndent = (lines[start].match(/^[ \t]*/) ?? [''])[0].length;
  const ordered = /^\s*\d+[.)]\s/.test(lines[start]);
  const items = [];
  let i = start;

  while (i < lines.length) {
    const match = lines[i].match(LIST_ITEM_PATTERN);
    if (!match) break;

    const indent = match[1].length;
    if (indent < baseIndent) break;

    if (indent > baseIndent) {
      if (!items.length) break;
      const [nested, next] = renderList(lines, i);
      items[items.length - 1].children.push(nested);
      i = next;
      continue;
    }

    if (items.length && /\d/.test(match[2]) !== ordered) break;

    items.push({ text: [match[3]], children: [] });
    i += 1;

    // 缩进更深的普通文本算作上一项的续行
    while (i < lines.length && /^[ \t]+\S/.test(lines[i]) && !LIST_ITEM_PATTERN.test(lines[i])) {
      items[items.length - 1].text.push(lines[i].trim());
      i += 1;
    }
  }

  if (!items.length) return ['', start + 1];

  const tag = ordered ? 'ol' : 'ul';
  const html = items
    .map((item) => {
      let content = item.text.join(' ');
      let prefix = '';
      const task = content.match(/^\[([ xX])\][ \t]+([\s\S]*)$/);
      if (task) {
        prefix = `<span class="task-box">${task[1].toLowerCase() === 'x' ? '☑' : '☐'}</span> `;
        content = task[2];
      }
      return `<li${task ? ' class="task-item"' : ''}>${prefix}${inline(content)}${item.children.join('')}</li>`;
    })
    .join('');

  return [`<${tag}>${html}</${tag}>`, i];
}

/* ---------------- 行内 ---------------- */

function inline(raw) {
  const codes = [];
  let html = escapeHtml(raw);

  // 行内代码先抽走，避免里面的 * _ 被当成强调
  html = html.replace(/`([^`\n]+)`/g, (_match, code) => {
    codes.push(code);
    return `\u0001${codes.length - 1}\u0001`;
  });

  html = html.replace(/!\[([^\]]*)\]\(([^()\s]+)\)/g, (_match, alt, src) => {
    const url = safeImageUrl(src);
    return url ? `<img src="${url}" alt="${alt}" loading="lazy" referrerpolicy="no-referrer">` : alt;
  });

  html = html.replace(/\[([^\]\n]+)\]\(([^()\s]+)\)/g, (_match, label, href) => {
    const url = safeLinkUrl(href);
    return url ? `<a href="${url}" target="_blank" rel="noreferrer">${label}</a>` : label;
  });

  html = html.replace(
    /(^|[\s(])(https?:\/\/[^\s<)]+)/g,
    (_match, prefix, url) => `${prefix}<a href="${url}" target="_blank" rel="noreferrer">${url}</a>`,
  );

  html = html.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  html = html.replace(/(^|[^\w*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
  html = html.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');

  return html.replace(/\u0001(\d+)\u0001/g, (_match, index) => `<code class="inline">${codes[Number(index)]}</code>`);
}

function safeLinkUrl(value) {
  const url = String(value ?? '').trim();
  return /^(https?:\/\/|mailto:|\/|#|\.{1,2}\/)/i.test(url) ? url : '';
}

function safeImageUrl(value) {
  const url = String(value ?? '').trim();
  return /^(https?:\/\/|\/|\.{1,2}\/)/i.test(url) ? url : '';
}

/* ------------------------------------------------------------------ */
/* 提示与剪贴板                                                        */
/* ------------------------------------------------------------------ */

/**
 * 轻提示。duration 传 0 表示常驻，返回的句柄可以改文案或手动关掉（长任务进度用）。
 */
export function toast(message, tone = '', { duration = 2200 } = {}) {
  let host = document.querySelector('.toast-host');
  if (!host) {
    host = h('div', { class: 'toast-host' });
    document.body.append(host);
  }
  const node = h('div', { class: 'toast', dataset: tone ? { tone } : {} }, message);
  host.append(node);
  if (duration > 0) setTimeout(() => node.remove(), duration);

  return {
    update(textContent) {
      node.textContent = String(textContent ?? '');
    },
    remove() {
      node.remove();
    },
  };
}

/** 复制文本，优先用扩展可用的剪贴板 API */
export async function copyText(value) {
  try {
    await navigator.clipboard.writeText(String(value ?? ''));
    return true;
  } catch {
    const area = h('textarea', { style: { position: 'fixed', opacity: '0' } });
    area.value = String(value ?? '');
    document.body.append(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  }
}

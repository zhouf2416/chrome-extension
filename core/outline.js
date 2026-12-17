/** 阅读器和编辑器共用的目录。位置由宿主维护：网页贴右边，编辑器相对预览区左边。 */
export function createOutline({ page = false, viewport, onMove, onCommit, onCollapse }) {
  const prefix = page ? 'aih-ol' : 'md-outline';
  const root = document.createElement('div');
  root.hidden = true;
  root.setAttribute('role', 'navigation');
  root.setAttribute('aria-label', '文档大纲');
  const icon = (path) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
    stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg>`;
  const list = icon('M8 6h13M8 12h13M8 18h9M3 6h.01M3 12h.01M3 18h.01');
  // 模板仅含固定图标和组件类名；来自文档的标题始终通过 textContent 写入。
  root.innerHTML = `
    <div class="${prefix}-panel" id="${prefix}-panel">
      <div class="${prefix}-${page ? 'head' : 'title'}" title="拖动调整位置，双击收起">
        ${list}<span class="${prefix}-label">大纲</span><span class="${prefix}-count"></span>
        <button type="button" class="${prefix}-collapse" title="收起大纲" aria-label="收起大纲">${icon('M15 18l-6-6 6-6')}</button>
      </div>
      <div class="${prefix}-body"></div>
    </div>
    <button type="button" class="${prefix}-toggle" title="展开大纲" aria-label="展开大纲" aria-controls="${prefix}-panel">${list}</button>`;
  const panel = root.firstElementChild;
  const head = panel.firstElementChild;
  const body = panel.lastElementChild;
  const toggle = root.lastElementChild;
  const count = head.querySelector(`.${prefix}-count`);
  if (page) head.firstElementChild.classList.add('aih-ol-icon');
  else root.className = 'md-outline';
  let items = [], active = null, drag = null;
  let jumpUntil = 0;

  function setCollapsed(value) {
    root.dataset.collapsed = String(value);
    toggle.setAttribute('aria-expanded', String(!value));
  }
  setCollapsed(false);
  toggle.addEventListener('click', () => onCollapse(false));
  head.querySelector('button').addEventListener('click', () => onCollapse(true));
  head.addEventListener('dblclick', event => {
    if (!event.target.closest('button')) onCollapse(true);
  });
  if (!page) root.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || root.dataset.collapsed === 'true') return;
    event.stopPropagation();
    onCollapse(true);
    toggle.focus();
  });

  function highlight(item) {
    if (!item || item === active) return;
    active?.node.classList.remove('is-active');
    active?.node.removeAttribute('aria-current');
    active = item;
    item.node.classList.add('is-active');
    item.node.setAttribute('aria-current', 'true');
    if (root.dataset.collapsed === 'true') return;
    const bounds = body.getBoundingClientRect();
    const rect = item.node.getBoundingClientRect();
    if (rect.top < bounds.top) body.scrollTop += rect.top - bounds.top;
    else if (rect.bottom > bounds.bottom) body.scrollTop += rect.bottom - bounds.bottom;
  }

  function jump(item) {
    if (!item) return;
    jumpUntil = performance.now() + 700;
    highlight(item);
    const top = item.heading.getBoundingClientRect().top + (page ? window.scrollY - 28 :
      viewport.scrollTop - viewport.getBoundingClientRect().top - 12);
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    viewport.scrollTo({ top: Math.max(0, top), behavior: reduce ? 'auto' : 'smooth' });
  }

  function spy() {
    if (root.hidden || !items.length || performance.now() < jumpUntil) return;
    const scroller = page ? document.documentElement : viewport;
    if (!page && !scroller.clientHeight) return;
    const bottom = page ? window.scrollY + window.innerHeight : scroller.scrollTop + scroller.clientHeight;
    if (bottom >= scroller.scrollHeight - 2) return highlight(items.at(-1));
    const line = page ? 28 : viewport.getBoundingClientRect().top + 24;
    let current = items[0];
    for (const item of items) {
      if (item.heading.getBoundingClientRect().top > line) break;
      current = item;
    }
    highlight(current);
  }

  function sync(scope) {
    const headings = [...scope.querySelectorAll('h1, h2, h3, h4, h5, h6')].filter(h => h.textContent.trim());
    root.hidden = !headings.length;
    if (headings.length === items.length && headings.every((h, i) => h === items[i].heading)) return;
    active = null;
    jumpUntil = 0;
    body.replaceChildren();
    const minLevel = headings.reduce((min, h) => Math.min(min, Number(h.tagName[1])), 6);
    items = headings.map(heading => {
      const node = document.createElement('button');
      const item = { node, heading };
      node.type = 'button';
      node.className = `${prefix}-item`;
      node.dataset.level = heading.tagName[1];
      node.style.paddingLeft = `${(page ? 10 : 8) + Math.min(4, Number(node.dataset.level) - minLevel) * 12}px`;
      const text = document.createElement('span');
      text.className = `${prefix}-text`;
      text.textContent = node.title = heading.textContent.trim();
      node.append(text);
      node.addEventListener('click', () => jump(item));
      body.append(node);
      return item;
    });
    body.scrollTop = 0;
    count.textContent = items.length ? String(items.length) : '';
  }

  head.addEventListener('pointerdown', event => {
    if (drag || root.hidden || event.target.closest('button') || (event.pointerType === 'mouse' && event.button !== 0)) return;
    event.preventDefault();
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY, rect: root.getBoundingClientRect(), moved: false };
    root.classList.add('is-dragging');
    try { head.setPointerCapture(drag.id); } catch { /* 仍可用窗口事件 */ }
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', endDrag);
    window.addEventListener('pointercancel', endDrag);
  });

  function move(event) {
    if (event.pointerId !== drag.id) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (!drag.moved && Math.abs(dx) < 3 && Math.abs(dy) < 3) return;
    drag.moved = true;
    onMove(drag.rect, dx, dy);
  }

  function endDrag(event) {
    if (!drag || (event && event.pointerId !== drag.id)) return;
    const { id, moved } = drag;
    drag = null;
    root.classList.remove('is-dragging');
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', endDrag);
    window.removeEventListener('pointercancel', endDrag);
    try { head.releasePointerCapture(id); } catch { /* 指针已释放 */ }
    if (event && moved) onCommit();
  }

  function hide() {
    endDrag();
    sync(document.createDocumentFragment()); // 释放正文节点引用
  }
  return { root, panel, head, body, setCollapsed, spy, sync, hide, jumpToId: id => jump(items.find(i => i.heading.id === id)) };
}

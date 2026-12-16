/**
 * modules/markdown/module.js ——「MD 预览」
 *
 * 三件事：
 *   1. 草稿本：左边写，右边实时渲染，草稿自动存 chrome.storage。
 *   2. 大纲目录：预览区右上角浮着一个可拖动的小目录，按标题层级缩进，
 *      滚动时自动高亮当前位置，点一下跳到对应标题；可收起，
 *      位置和展开状态都记在 chrome.storage 里。
 *   3. 页面识别：如果当前标签页本身就是 Markdown 原文（.md 链接、text/markdown，
 *      或整页只有一坨带 Markdown 特征的文本），自动把它载进来；还能一键
 *      把渲染结果覆盖到页面上看，随时还原。
 */

import { h, clear, renderMarkdown, toast, copyText, debounce } from '../../core/dom.js';

const DRAFT_KEY = 'markdown.draft';
const VIEW_KEY = 'markdown.view';
const OUTLINE_KEY = 'markdown.outline';

// 拖动时与预览区边缘保持的距离，以及目录自身的尺寸上限
const OUTLINE_MARGIN = 8;
const OUTLINE_MAX_H = 420;
const OUTLINE_MIN_H = 80;
const DRAG_THRESHOLD = 3;

const REASON_LABEL = {
  url: '.md 链接',
  'content-type': 'text/markdown',
  heuristic: '正文特征',
  preview: '正在页面预览',
};

// 整个面板只会挂载一次模块，监听器用一个模块级开关保证只注册一次
let previewListenerBound = false;

const SAMPLE = [
  '# Markdown 预览',
  '',
  '在左边写 Markdown，右边实时渲染。',
  '',
  '## 支持哪些写法',
  '',
  '- **粗体**、*斜体*、~~删除线~~、`行内代码`',
  '- 链接：[Chrome 文档](https://developer.chrome.com/docs/extensions)',
  '- 有序 / 无序列表，支持嵌套：',
  '  - 这是第二层',
  '- 任务列表：',
  '- [x] 写个渲染器',
  '- [ ] 加点样式',
  '',
  '> 引用块里也可以写 **Markdown**，比如这句。',
  '',
  '| 语法 | 效果 |',
  '| :--- | ---: |',
  '| `# 标题` | 一级标题 |',
  '| `- 项目` | 无序列表 |',
  '',
  '```js',
  'const greet = (name) => `你好，${name}`;',
  '```',
  '',
  '---',
  '',
  '写完点右上角的「复制 HTML」，可以直接粘进富文本编辑器。',
].join('\n');

export default {
  styles: [new URL('./markdown.css', import.meta.url).href],

  mount(root, ctx) {
    const state = {
      text: '',
      view: 'split',
      pageUrl: '',
      pageSource: '',
      pageActive: false, // 页面是否处于 MD 预览状态
      noteButton: null,
      noteKind: '',
      outline: null, // 位置 / 收起状态，null 表示还没从存储读到
    };

    let detecting = false;

    /* ---------------- 结构 ---------------- */

    const viewButtons = new Map();
    const segmented = h('div', { class: 'segmented', role: 'tablist' });
    for (const [id, label] of [
      ['edit', '编辑'],
      ['split', '分屏'],
      ['preview', '预览'],
    ]) {
      const button = h('button', { type: 'button', role: 'tab', 'aria-selected': 'false', onclick: () => setView(id) }, label);
      viewButtons.set(id, button);
      segmented.append(button);
    }

    const pageBtn = h('button', { class: 'md-action md-action-strong', type: 'button', onclick: () => togglePagePreview() }, '页面预览');
    const readBtn = h('button', { class: 'md-action', type: 'button', title: '读取当前标签页的 Markdown 原文', onclick: () => detectPage({ force: true }) }, '读取页面');
    const grabBtn = h('button', { class: 'md-action', type: 'button', title: '取当前网页选中的文字', onclick: grabSelection }, '取选中');
    const copyBtn = h('button', { class: 'md-action', type: 'button', title: '复制渲染后的 HTML', onclick: copyHtml }, '复制 HTML');
    const downloadBtn = h('button', { class: 'md-action', type: 'button', title: '下载 .md 文件', onclick: download }, '下载');
    const clearBtn = h('button', { class: 'md-action', type: 'button', title: '清空草稿', onclick: clearAll }, '清空');

    const head = h(
      'div',
      { class: 'md-head' },
      segmented,
      h('div', { class: 'md-actions' }, pageBtn, readBtn, grabBtn, copyBtn, downloadBtn, clearBtn),
    );

    const note = h('div', { class: 'md-note', hidden: true });

    const editor = h('textarea', {
      class: 'md-editor',
      placeholder: '# 在这里写 Markdown\n\n左侧输入，下方实时预览。\n打开一个 .md 链接时，会自动把页面内容读进来。',
      spellcheck: 'false',
      oninput: onInput,
    });

    const preview = h('div', { class: 'md-preview md' });
    const previewWrap = h('div', { class: 'md-preview-wrap' }, preview);
    const outline = buildOutline();
    previewWrap.append(outline.layer);
    const panes = h('div', { class: 'md-panes', dataset: { view: 'split' } }, editor, previewWrap);

    const stats = h('span', { class: 'md-stats' }, '0 行 · 0 字');
    const saveState = h('span', { class: 'md-save' }, '');
    const foot = h('div', { class: 'md-foot' }, stats, saveState);

    root.append(head, note, panes, foot);

    /* ---------------- 渲染 ---------------- */

    const renderSoon = debounce(() => renderPreview(), 90);

    function renderPreview() {
      if (state.view === 'edit') return;
      const source = state.text;
      clear(preview);

      if (!source.trim()) {
        preview.append(
          h(
            'div',
            { class: 'empty' },
            h('strong', {}, '还没有内容'),
            h('span', {}, '直接写，打开 .md 链接会自动读取，也可以载入示例。'),
            h('button', { class: 'chip', type: 'button', onclick: loadSample }, '载入示例'),
          ),
        );
        outline.sync();
        return;
      }

      preview.innerHTML = renderMarkdown(source);
      outline.sync();
    }

    function updateStats() {
      const lines = state.text ? state.text.split('\n').length : 0;
      stats.textContent = `${lines} 行 · ${state.text.length} 字`;
    }

    function onInput() {
      state.text = editor.value;
      saveState.textContent = '未保存';
      updateStats();
      renderSoon();
      saveSoon();
    }

    /* ---------------- 持久化 ---------------- */

    const saveSoon = debounce(async () => {
      try {
        await ctx.store.writeState(DRAFT_KEY, state.text);
        saveState.textContent = '已自动保存';
      } catch {
        saveState.textContent = '保存失败';
      }
    }, 500);

    async function persistNow() {
      try {
        await ctx.store.writeState(DRAFT_KEY, state.text);
        saveState.textContent = '已自动保存';
      } catch {
        saveState.textContent = '保存失败';
      }
    }

    async function load() {
      // 草稿、视图、大纲位置一次读完（一次 IPC），不用等网络
      const stored = await ctx.store.readStates([DRAFT_KEY, VIEW_KEY, OUTLINE_KEY]);
      const draft = stored?.[DRAFT_KEY] ?? '';
      const view = stored?.[VIEW_KEY] ?? 'split';
      const outlineState = stored?.[OUTLINE_KEY] ?? null;
      state.text = typeof draft === 'string' ? draft : '';
      editor.value = state.text;
      updateStats();
      if (outlineState && typeof outlineState === 'object') {
        // x / y 是相对预览区左上角的像素坐标；坏数据直接丢掉，回到默认位置
        const x = Number(outlineState.x);
        const y = Number(outlineState.y);
        if (Number.isFinite(x) && Number.isFinite(y)) {
          state.outline = { x, y, collapsed: Boolean(outlineState.collapsed) };
        }
      }
      setView(['edit', 'split', 'preview'].includes(view) ? view : 'split');
      saveState.textContent = state.text ? '草稿已恢复' : '';
    }

    /* ---------------- 大纲目录（悬浮 + 可拖动） ---------------- */

    // 每次渲染预览都会重建标题，目录跟着重建；节点和激活状态放在 buildOutline 的闭包里
    let outlineItems = []; // [{ node, heading }]
    let activeHeading = null;
    let jumpLockUntil = 0; // 点目录跳转时先锁住滚动高亮，免得平滑滚动途中跳成别的标题

    function buildOutline() {
      const collapseBtn = h(
        'button',
        { class: 'md-outline-collapse', type: 'button', title: '收起大纲', 'aria-label': '收起大纲' },
        icon('chevron'),
      );
      const count = h('span', { class: 'md-outline-count' }, '');
      const title = h(
        'div',
        { class: 'md-outline-title', title: '拖动调整位置，双击收起' },
        icon('list'),
        h('span', { class: 'md-outline-label' }, '大纲'),
        count,
        collapseBtn,
      );
      const body = h('div', { class: 'md-outline-body' });
      const panel = h('div', { class: 'md-outline-panel', id: 'md-outline-panel' }, title, body);
      const toggleBtn = h(
        'button',
        {
          class: 'md-outline-toggle',
          type: 'button',
          title: '展开大纲',
          'aria-label': '展开大纲',
          'aria-controls': 'md-outline-panel',
        },
        icon('list'),
      );
      const root = h('div', { class: 'md-outline', role: 'navigation', 'aria-label': '文档大纲' }, panel, toggleBtn);
      // 目录放在一个和预览区完全重合的透明层里：只让面板本身接收指针，滚轮照常落到正文
      const layer = h('div', { class: 'md-outline-layer' }, root);

      let collapsed = false;
      let dragging = null; // { pointerId, clientX, clientY, x, y, moved }
      let persistTimer = 0;

      root.hidden = true;
      root.dataset.collapsed = 'false';
      toggleBtn.setAttribute('aria-expanded', 'false');

      toggleBtn.addEventListener('click', () => setCollapsed(false));
      collapseBtn.addEventListener('click', () => setCollapsed(true));
      title.addEventListener('pointerdown', onPointerDown);
      title.addEventListener('dblclick', (event) => {
        if (!event.target.closest('button')) setCollapsed(true);
      });

      // 预览区滚动：高亮跟着走，目录本身不跟着滚
      preview.addEventListener(
        'scroll',
        () => {
          if (isVisible()) spy();
        },
        { passive: true },
      );

      // 侧边栏宽 / 高变了，重新量高度并夹住位置
      const resizeObserver = new ResizeObserver(() => {
        if (!isVisible() || root.hidden) return;
        applySize();
      });
      resizeObserver.observe(previewWrap);

      /* ----- 位置 ----- */

      function isVisible() {
        return Boolean(previewWrap.offsetParent);
      }

      function panelWidth() {
        return collapsed ? root.offsetWidth : panel.offsetWidth;
      }

      function panelHeight() {
        return collapsed ? root.offsetHeight : panel.offsetHeight;
      }

      /**
       * 把坐标夹在预览区内显示，但不覆盖用户存下的位置：
       * 侧边栏短暂变窄时只是临时挪一下，恢复宽度后还能回到原处。
       */
      function place({ save = false, commit = false } = {}) {
        if (!isVisible() || root.hidden) return;

        const rect = previewWrap.getBoundingClientRect();
        const maxX = Math.max(OUTLINE_MARGIN, rect.width - panelWidth() - OUTLINE_MARGIN);
        const maxY = Math.max(OUTLINE_MARGIN, rect.height - panelHeight() - OUTLINE_MARGIN);

        if (!state.outline) {
          state.outline = { x: maxX, y: OUTLINE_MARGIN, collapsed };
          save = true;
        }

        const x = clamp(Number(state.outline.x), OUTLINE_MARGIN, maxX);
        const y = clamp(Number(state.outline.y), OUTLINE_MARGIN, maxY);

        root.style.left = `${Math.round(x)}px`;
        root.style.top = `${Math.round(y)}px`;

        // 只有拖动结束（commit）才把夹取后的坐标写回存储
        if (commit && (state.outline.x !== x || state.outline.y !== y)) {
          state.outline = { ...state.outline, x, y };
          save = true;
        }
        if (save) persistSoon();
      }

      /** 高度跟着内容走，最多占满预览区；超出部分在列表内部滚动 */
      function applySize() {
        if (!isVisible() || root.hidden) return;

        if (collapsed) {
          panel.style.maxHeight = '';
        } else {
          const rect = previewWrap.getBoundingClientRect();
          const room = Math.max(OUTLINE_MIN_H, Math.floor(rect.height - OUTLINE_MARGIN * 2));
          const limit = Math.min(OUTLINE_MAX_H, room);
          const content = title.offsetHeight + body.scrollHeight + 2;
          panel.style.maxHeight = `${Math.min(limit, Math.max(OUTLINE_MIN_H, content))}px`;
        }
        place();
      }

      /* ----- 展开 / 收起 ----- */

      function setCollapsed(next, { save = true } = {}) {
        const wasCollapsed = collapsed;
        const area = previewWrap.getBoundingClientRect();
        const before = root.getBoundingClientRect();
        const rightEdge = before.right - area.left;

        collapsed = Boolean(next);
        root.dataset.collapsed = String(collapsed);
        toggleBtn.setAttribute('aria-expanded', String(!collapsed));
        if (state.outline) state.outline = { ...state.outline, collapsed };
        applySize();

        // 收起 / 展开时保持原来面板的右边缘，小按钮不会突然跳到左边
        if (wasCollapsed !== collapsed && state.outline) {
          const width = collapsed ? root.offsetWidth : panel.offsetWidth;
          state.outline = { ...state.outline, x: Math.max(OUTLINE_MARGIN, rightEdge - width) };
          place();
        }

        if (!collapsed) spy();
        if (save) persistSoon();
      }

      /* ----- 拖动 ----- */

      function onPointerDown(event) {
        if (!isVisible() || root.hidden) return;
        if (event.target.closest('button')) return; // 收起按钮自己处理点击
        if (event.pointerType === 'mouse' && event.button !== 0) return;
        if (!state.outline) return;

        event.preventDefault();
        // 从「当前实际看到的位置」开始拖，避免位置被窄窗口临时夹过之后出现死区
        const area = previewWrap.getBoundingClientRect();
        const rect = root.getBoundingClientRect();
        dragging = {
          pointerId: event.pointerId,
          clientX: event.clientX,
          clientY: event.clientY,
          x: rect.left - area.left,
          y: rect.top - area.top,
          moved: false,
        };
        root.classList.add('is-dragging');
        try {
          title.setPointerCapture(event.pointerId);
        } catch {
          /* 指针已失效时仍能拖，只是移出窗口会断 */
        }
        window.addEventListener('pointermove', onPointerMove);
        window.addEventListener('pointerup', onPointerUp);
        window.addEventListener('pointercancel', onPointerUp);
      }

      function onPointerMove(event) {
        if (!dragging || event.pointerId !== dragging.pointerId) return;
        const dx = event.clientX - dragging.clientX;
        const dy = event.clientY - dragging.clientY;
        if (!dragging.moved && Math.abs(dx) < DRAG_THRESHOLD && Math.abs(dy) < DRAG_THRESHOLD) return;
        dragging.moved = true;
        if (!state.outline) return;
        // 先记原始坐标，place() 会把越界的位置夹回预览区
        state.outline = { ...state.outline, x: dragging.x + dx, y: dragging.y + dy };
        place();
      }

      function onPointerUp(event) {
        if (!dragging || event.pointerId !== dragging.pointerId) return;
        const moved = dragging.moved;
        endDrag(event.pointerId);
        if (moved) {
          place({ commit: true });
          persist();
        }
      }

      function endDrag(pointerId) {
        dragging = null;
        root.classList.remove('is-dragging');
        window.removeEventListener('pointermove', onPointerMove);
        window.removeEventListener('pointerup', onPointerUp);
        window.removeEventListener('pointercancel', onPointerUp);
        try {
          title.releasePointerCapture(pointerId);
        } catch {
          /* ignore */
        }
      }

      root.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && !collapsed) {
          event.stopPropagation();
          setCollapsed(true);
          toggleBtn.focus();
        }
      });

      function persist() {
        if (!state.outline) return;
        clearTimeout(persistTimer);
        persistTimer = 0;
        ctx.store.writeState(OUTLINE_KEY, state.outline).catch(() => {});
      }

      function persistSoon() {
        if (!state.outline) return;
        clearTimeout(persistTimer);
        persistTimer = setTimeout(persist, 300);
      }

      /** 滚动高亮：把「刚滚过预览区顶部 24px 的那个标题」当作当前章节 */
      function spy() {
        if (!outlineItems.length || !isVisible() || root.hidden) return;
        // 视图刚切换时预览区可能还没有高度，这时量出来全是 0，先不判定
        if (!preview.clientHeight) return;
        // 刚点了目录：等平滑滚动结束再交回给滚动监听
        if (performance.now() < jumpLockUntil) return;

        let index = 0;
        if (preview.scrollTop + preview.clientHeight >= preview.scrollHeight - 2) {
          index = outlineItems.length - 1; // 滚到底了，最后一条一定是当前
        } else {
          const previewTop = preview.getBoundingClientRect().top;
          const line = 24;
          for (let i = 0; i < outlineItems.length; i += 1) {
            if (outlineItems[i].heading.getBoundingClientRect().top - previewTop <= line) index = i;
            else break;
          }
        }

        setActive(outlineItems[index].heading);
      }

      function setActive(heading) {
        if (!heading || heading === activeHeading) return;
        activeHeading = heading;
        for (const item of outlineItems) {
          const on = item.heading === activeHeading;
          item.node.classList.toggle('is-active', on);
          if (on) item.node.setAttribute('aria-current', 'true');
          else item.node.removeAttribute('aria-current');
        }

        if (collapsed) return;

        // 当前项滚出列表可视区时把它带回来（只在列表内部滚，不动正文）
        const current = outlineItems.find((item) => item.heading === heading);
        if (!current) return;
        const bodyRect = body.getBoundingClientRect();
        const nodeRect = current.node.getBoundingClientRect();
        if (nodeRect.top < bodyRect.top) body.scrollTop -= bodyRect.top - nodeRect.top;
        else if (nodeRect.bottom > bodyRect.bottom) body.scrollTop += nodeRect.bottom - bodyRect.bottom;
      }

      /* ----- 列表 ----- */

      return {
        layer,

        /** 跟随预览内容重建；节点没换就只重新匹配一次高亮 */
        sync() {
          const headings = [...preview.querySelectorAll('h1, h2, h3, h4, h5, h6')].filter((node) => node.textContent.trim());
          // 预览重新渲染会换掉所有标题节点：即便文字相同也要重建目录，否则会拿着旧节点量位置
          const unchanged =
            headings.length === outlineItems.length &&
            headings.every((heading, index) => heading === outlineItems[index].heading);

          if (unchanged) {
            spy();
            return;
          }

          if (!headings.length) {
            clear(body);
            outlineItems = [];
            activeHeading = null;
            count.textContent = '';
            root.hidden = true;
            return;
          }

          clear(body);
          const levels = headings.map((node) => Number(node.tagName.slice(1)));
          const minLevel = Math.min(...levels);
          outlineItems = headings.map((heading, index) => {
            const indent = Math.min(4, levels[index] - minLevel);
            const node = h(
              'button',
              {
                class: 'md-outline-item',
                type: 'button',
                title: heading.textContent.trim(),
                dataset: { level: String(levels[index]) },
                style: { paddingLeft: `${8 + indent * 12}px` },
                onclick: () => jumpTo(heading),
              },
              h('span', { class: 'md-outline-text' }, heading.textContent.trim()),
            );
            body.append(node);
            return { node, heading };
          });

          count.textContent = String(outlineItems.length);
          root.hidden = false;
          activeHeading = null;
          body.scrollTop = 0;
          applySize();
          spy();
        },

        spy,

        /** 点目录时立即高亮目标，并锁住滚动高亮一小段时间 */
        activate(heading) {
          jumpLockUntil = performance.now() + 700;
          setActive(heading);
        },

        place,
        applySize,

        /** 切视图、窗口尺寸变了之后重新量一遍 */
        refresh() {
          if (state.outline && typeof state.outline.collapsed === 'boolean') {
            collapsed = state.outline.collapsed;
          }
          root.dataset.collapsed = String(collapsed);
          toggleBtn.setAttribute('aria-expanded', String(!collapsed));
          applySize();
          spy();
        },

        persist,
      };
    }

    function jumpTo(heading) {
      // 用滚动代替改 hash：侧边栏里不会因此跳走焦点
      outline.activate(heading);
      const rect = preview.getBoundingClientRect();
      const top = preview.scrollTop + heading.getBoundingClientRect().top - rect.top - 12;
      const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      preview.scrollTo({ top: Math.max(0, top), behavior: reduce ? 'auto' : 'smooth' });
    }

    function clamp(value, min, max) {
      const number = Number.isFinite(value) ? value : min;
      return Math.min(Math.max(number, min), Math.max(min, max));
    }

    function icon(name) {
      const paths = {
        list: 'M8 6h13M8 12h13M8 18h9M3 6h.01M3 12h.01M3 18h.01',
        chevron: 'M15 18l-6-6 6-6',
      };
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.setAttribute('fill', 'none');
      svg.setAttribute('stroke', 'currentColor');
      svg.setAttribute('stroke-width', '2');
      svg.setAttribute('stroke-linecap', 'round');
      svg.setAttribute('stroke-linejoin', 'round');
      svg.setAttribute('aria-hidden', 'true');
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', paths[name] ?? paths.list);
      svg.append(path);
      return svg;
    }

    /* ---------------- 视图 ---------------- */

    function setView(view) {
      state.view = view;
      panes.dataset.view = view;
      for (const [id, button] of viewButtons) button.setAttribute('aria-selected', String(id === view));
      if (view !== 'edit') renderPreview();
      else outline.sync();
      // 切到预览 / 分屏时预览区刚从隐藏变成可见，尺寸和位置要重新量一遍
      outline.refresh();
      // 上一步可能量到 0 高（grid 还没重排），下一帧再补一次高亮与夹取
      requestAnimationFrame(() => {
        if (state.view === view) outline.refresh();
      });
      if (view !== 'preview') editor.focus();
      ctx.store.writeState(VIEW_KEY, view).catch(() => {});
    }

    /* ---------------- 当前页识别 ---------------- */

    async function detectPage({ force = false } = {}) {
      if (detecting) return;
      detecting = true;

      let info;
      try {
        info = await ctx.page.markdownInfo({ fresh: force });
      } catch (error) {
        if (force) toast(error?.message || '读取页面失败', 'error');
        return;
      } finally {
        detecting = false;
      }

      if (!info?.isMarkdown || !info.source) {
        if (force) toast('当前页面看起来不是 Markdown 原文');
        note.hidden = true;
        return;
      }

      const label = REASON_LABEL[info.reason] || '页面内容';

      // 草稿恰好等于上一次自动载入的页面内容 → 说明用户没动过，可以跟着换页自动更新
      const untouched = !state.text.trim() || state.text === state.pageSource;
      const changedPage = (info.url || '') !== state.pageUrl;

      if (force || (untouched && changedPage)) {
        loadFromPage(info, label);
      } else if (untouched) {
        showNote(`当前页面是 Markdown（${label}）· 已载入 ${state.text.length} 字`, previewLabel(), () => togglePagePreview(), 'preview');
      } else {
        showNote(`当前页面是 Markdown（${label}）`, '载入当前页', () => loadFromPage(info, label), 'load');
      }
    }

    function loadFromPage(info, label) {
      state.text = info.source;
      state.pageUrl = info.url || '';
      state.pageSource = info.source;
      editor.value = info.source;
      updateStats();
      if (state.view === 'edit') setView('split');
      else renderPreview();
      persistNow();
      showNote(`当前页面是 Markdown（${label}）· 已载入 ${state.text.length} 字`, previewLabel(), () => togglePagePreview(), 'preview');
    }

    function showNote(message, actionLabel, action, kind = '') {
      clear(note);
      note.hidden = false;
      note.append(h('span', { class: 'md-note-text' }, message));
      state.noteButton = null;
      state.noteKind = '';
      if (actionLabel) {
        const button = h('button', { class: 'md-note-btn', type: 'button', onclick: action }, actionLabel);
        note.append(button);
        state.noteButton = button;
        state.noteKind = kind;
      }
    }

    /* ---------------- 页面预览（可切换） ---------------- */

    function previewLabel() {
      return state.pageActive ? '还原页面' : '在页面中预览';
    }

    function syncPreviewUi() {
      pageBtn.textContent = state.pageActive ? '还原页面' : '页面预览';
      pageBtn.title = state.pageActive ? '把页面切回原文' : '把渲染结果覆盖到当前页面';
      pageBtn.classList.toggle('is-on', state.pageActive);
      if (state.noteButton && state.noteKind === 'preview') {
        state.noteButton.textContent = previewLabel();
      }
    }

    async function refreshPreviewState() {
      try {
        const info = await ctx.page.previewState();
        state.pageActive = Boolean(info?.active);
      } catch {
        state.pageActive = false;
      }
      syncPreviewUi();
    }

    async function togglePagePreview() {
      if (!state.text.trim()) {
        toast('还没有内容');
        return;
      }

      try {
        const result = state.pageActive
          ? await ctx.page.restorePage()
          : await ctx.page.renderOnPage({
              html: renderMarkdown(state.text),
              source: state.text,
              title: 'Markdown 预览',
            });

        if (result?.error) {
          toast(result.error, 'error');
          return;
        }

        state.pageActive = Boolean(result?.active ?? !state.pageActive);
        syncPreviewUi();
        toast(state.pageActive ? '已在页面中渲染，右上角可切回原文' : '已还原页面原文');
      } catch (error) {
        toast(error?.message || '操作失败', 'error');
      }
    }

    /* ---------------- 动作 ---------------- */

    function loadSample() {
      state.text = SAMPLE;
      editor.value = SAMPLE;
      updateStats();
      renderPreview();
      void persistNow();
      toast('已载入示例');
    }

    function appendText(value) {
      const insert = String(value ?? '');
      if (!insert) return;
      const start = editor.selectionStart ?? editor.value.length;
      const end = editor.selectionEnd ?? start;
      const before = editor.value.slice(0, start);
      const after = editor.value.slice(end);
      const padding = before && !before.endsWith('\n') ? '\n\n' : '';
      editor.value = `${before}${padding}${insert}${after}`;
      const caret = before.length + padding.length + insert.length;
      editor.setSelectionRange?.(caret, caret);
      onInput();
    }

    async function grabSelection() {
      try {
        const text = await ctx.page.selection();
        if (!text) {
          toast('页面上没有选中内容');
          return;
        }
        appendText(text);
        toast('已插入选中内容');
      } catch (error) {
        toast(error?.message || '读取选区失败', 'error');
      }
    }

    async function copyHtml() {
      if (!state.text.trim()) {
        toast('还没有内容');
        return;
      }
      const ok = await copyText(renderMarkdown(state.text));
      toast(ok ? 'HTML 已复制' : '复制失败', ok ? '' : 'error');
    }

    function download() {
      if (!state.text.trim()) {
        toast('还没有内容');
        return;
      }
      if (typeof URL?.createObjectURL !== 'function') {
        toast('当前环境不支持下载', 'error');
        return;
      }
      const blob = new Blob([state.text], { type: 'text/markdown;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const link = h('a', { href: url, download: `note-${new Date().toISOString().slice(0, 10)}.md` });
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1500);
      toast('已导出 .md');
    }

    function clearAll() {
      state.text = '';
      editor.value = '';
      note.hidden = true;
      state.noteButton = null;
      state.noteKind = '';
      updateStats();
      renderPreview();
      void persistNow();
      editor.focus();
    }

    /* ---------------- 生命周期 ---------------- */

    const ready = load().catch((error) => {
      clear(root);
      root.append(h('div', { class: 'banner', dataset: { tone: 'error' } }, String(error?.message || error)));
    });

    // 页面上的浮动条被点击时，面板里的按钮文案也要跟着变
    if (!previewListenerBound && typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
      previewListenerBound = true;
      chrome.runtime.onMessage.addListener((message) => {
        if (message?.type !== 'page.preview-changed') return;
        state.pageActive = Boolean(message.active);
        syncPreviewUi();
      });
    }

    return {
      show(payload) {
        // 等草稿恢复完再判断当前页，避免把刚恢复的草稿覆盖掉。
        // 面板与页面状态、页面识别互不依赖，并行做，别串成两段等待。
        ready.then(() => {
          if (payload?.text) appendText(payload.text);
          if (state.view === 'preview') renderPreview();
          editor.focus();
          void refreshPreviewState();
          void detectPage();
        });
      },
    };
  },
};

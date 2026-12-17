/** 独立 Markdown 编辑器：仅临时内容自动恢复，磁盘文件只由用户显式保存。 */

import { h, clear, toast, copyText, debounce } from '../../core/dom.js';
import { createOutline } from '../../core/outline.js';
import { renderDocument } from '../../core/document.js';
import { openFile, saveFile } from './files.js';

const DRAFT_KEY = 'markdown.draft';
const VIEW_KEY = 'markdown.view';
const OUTLINE_KEY = 'markdown.outline';

// 拖动时与预览区边缘保持的距离，以及目录自身的尺寸上限
const OUTLINE_MARGIN = 8;
const OUTLINE_MAX_H = 420;
const OUTLINE_MIN_H = 80;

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
      outline: null, // 位置 / 收起状态，null 表示还没从存储读到
    };

    let draftRevision = 0;
    let saveTimer = 0;
    let file = null;
    let detached = Boolean(ctx.readOriginal || ctx.detached);
    let busy = false;
    let recoveryPending = false;
    const dirty = () => detached ? state.text !== (file?.text ?? '') : recoveryPending;

    /* ---------------- 结构 ---------------- */

    const viewButtons = new Map();
    const segmented = h('div', { class: 'segmented', role: 'tablist', 'aria-label': '切换视图' });
    for (const [id, label] of [
      ['edit', '编辑'],
      ['split', '分屏'],
      ['preview', '预览'],
    ]) {
      const button = h('button', { type: 'button', role: 'tab', 'aria-selected': 'false', onclick: () => setView(id) }, label);
      viewButtons.set(id, button);
      segmented.append(button);
    }

    const copyBtn = h('button', { class: 'md-action', type: 'button', title: '复制渲染后的 HTML', onclick: copyHtml }, '复制 HTML');
    const downloadBtn = h('button', { class: 'md-action', type: 'button', title: '下载为新的 Markdown 文件', onclick: download }, '下载副本');
    const title = h('strong', { class: 'md-title' }, 'Markdown 编辑器');
    const action = (label, hint, run, primary = false) => h('button', {
      class: primary ? 'md-action md-download' : 'md-action', type: 'button', title: hint, onclick: run,
    }, label);
    const clearBtn = h('button', { class: 'md-action', type: 'button', title: '清空编辑器内容', onclick: clearAll }, '清空');

    const head = h(
      'div',
      { class: 'md-head' },
      title,
      segmented,
      h('div', { class: 'md-actions' },
        action('打开', '选择本地 Markdown 文件', () => runFileAction('open')),
        clearBtn, copyBtn, downloadBtn,
        action('另存为', '另存为 (Ctrl+Shift+S)', () => runFileAction('as')),
        action('保存', '保存 (Ctrl+S)', () => runFileAction('save'), true)),
    );

    const editor = h('textarea', {
      class: 'md-editor',
      'aria-label': 'Markdown 源码',
      placeholder: '# 在这里写 Markdown\n\n也可以粘贴内容，或点击「打开」选择本地文件。',
      spellcheck: 'false',
      oninput: () => onInput(),
    });

    const preview = h('div', { class: 'md-preview md' });
    preview.addEventListener('click', (event) => {
      const hash = event.target.closest('a[href^="#"]')?.hash;
      if (!hash) return;
      event.preventDefault();
      let id;
      try { id = decodeURIComponent(hash.slice(1)); } catch { return; }
      outline.jumpToId(id);
    });
    const previewWrap = h('div', { class: 'md-preview-wrap' }, preview);
    const outline = buildOutline();
    previewWrap.append(outline.layer);
    const panes = h('div', { class: 'md-panes', dataset: { view: 'split' } }, editor, previewWrap);

    const stats = h('span', { class: 'md-stats' }, '0 行 · 0 字');
    const saveState = h('span', { class: 'md-save', role: 'status' }, '正在恢复编辑内容…');
    const foot = h('div', { class: 'md-foot' }, stats, saveState);

    editor.readOnly = true;
    head.inert = true;
    root.append(head, panes, foot);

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
            h('span', {}, '切换到编辑或分屏视图输入内容，也可以载入示例。'),
            h('button', { class: 'chip', type: 'button', onclick: loadSample }, '载入示例'),
          ),
        );
        outline.sync();
        return;
      }

      try {
        preview.innerHTML = renderDocument(source, file?.url);
      } catch {
        preview.append(h('div', { class: 'banner', dataset: { tone: 'error' } }, '渲染失败，以下为完整原文。'), h('pre', {}, source));
      }
      outline.sync();
    }

    function updateStats() {
      const lines = state.text ? state.text.split('\n').length : 0;
      stats.textContent = `${lines} 行 · ${state.text.length} 字`;
    }

    function onInput(immediate = false) {
      if (editor.readOnly) return;
      state.text = editor.value;
      draftRevision++;
      if (detached) updateFileStatus();
      else {
        recoveryPending = true;
        saveState.textContent = '未保存';
      }
      updateStats();
      if (immediate) renderPreview();
      else renderSoon();
      if (!detached) {
        clearTimeout(saveTimer);
        saveTimer = setTimeout(persistNow, 500);
      }
    }

    function updateFileStatus() {
      const name = file?.name || '未命名.md';
      title.textContent = `${dirty() ? '● ' : ''}${name}`;
      title.title = name;
      document.title = `${title.textContent} · Markdown 编辑器`;
      saveState.dataset.tone = '';
      saveState.textContent = [dirty() ? '未保存' : '', file?.handle
        ? `UTF-8${file.bom ? ' BOM' : ''} · ${file.eol === '\r\n' ? 'CRLF' : 'LF'}`
        : file ? '首次保存请选择原文件' : '请打开文件或另存为'].filter(Boolean).join(' · ');
    }

    async function runFileAction(mode) {
      if (busy || editor.readOnly) return;
      const opening = mode === 'open';
      if (opening && detached && dirty() && !window.confirm('尚未保存，确定放弃修改并打开其他文件？')) return;
      busy = true;
      head.inert = editor.readOnly = true;
      try {
        let next;
        if (opening) {
          next = await openFile();
        } else {
          next = await saveFile(file, state.text, { as: mode === 'as' });
          if (mode === 'save' && file?.url) next.url = file.url;
        }
        // 打开磁盘文件前，确保切换不会丢弃编辑器中尚未落库的临时内容。
        if (!detached && recoveryPending && !(await persistNow()) && opening) {
          throw new Error('当前内容未能保存在浏览器中，请先下载副本');
        }
        detached = true;
        file = next;
        ctx.detach?.();
        if (opening) {
          state.text = editor.value = file.text;
          editor.scrollTop = preview.scrollTop = 0;
          updateStats();
          setView('split');
        } else {
          if (mode === 'as') renderPreview();
          toast(`已保存 ${file.name}`);
        }
        updateFileStatus();
      } catch (error) {
        if (error.name === 'AbortError') return;
        saveState.dataset.tone = 'error';
        saveState.textContent = error.name === 'NotAllowedError' ? '没有文件权限，请重新授权或另存为' : error.message || '文件操作失败';
        toast(saveState.textContent, 'error');
      } finally {
        busy = false;
        head.inert = editor.readOnly = false;
      }
    }

    window.addEventListener('keydown', event => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.key.toLowerCase() !== 's') return;
      event.preventDefault();
      if (!event.repeat) void runFileAction(event.shiftKey ? 'as' : 'save');
    });
    window.addEventListener('beforeunload', event => {
      if (!dirty() && !busy) return;
      event.preventDefault();
      event.returnValue = true;
    });

    /* ---------------- 持久化 ---------------- */

    async function persistNow() {
      if (detached) return false;
      clearTimeout(saveTimer);
      saveTimer = 0;
      const revision = draftRevision;
      let saved = false;
      try {
        await ctx.store.writeState(DRAFT_KEY, state.text);
        saved = true;
      } catch {
        // 不丢弃内存中的内容，允许用户下载备份。
      }
      if (!detached && revision === draftRevision) {
        recoveryPending = !saved;
        saveState.textContent = saved ? '已自动保存到浏览器' : '保存失败，请下载备份';
        saveState.dataset.tone = saved ? '' : 'error';
      }
      return saved;
    }

    async function load() {
      // 编辑内容、视图、大纲位置一次读完（一次 IPC），不用等网络
      const stored = await ctx.store.readStates(detached ? [VIEW_KEY, OUTLINE_KEY] : [DRAFT_KEY, VIEW_KEY, OUTLINE_KEY]);
      const draft = stored?.[DRAFT_KEY] ?? '';
      const view = stored?.[VIEW_KEY] ?? 'split';
      const outlineState = stored?.[OUTLINE_KEY] ?? null;
      if (ctx.readOriginal) {
        try { file = await ctx.readOriginal(); }
        catch { toast('无法读取来源页，请点击「打开」重新选择文件', 'error'); }
      }
      state.text = detached ? file?.text ?? '' : typeof draft === 'string' ? draft : '';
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
      head.inert = false;
      editor.readOnly = false;
      state.view = !detached && ['edit', 'split', 'preview'].includes(view) ? view : 'split';
      setView(state.view);
      saveState.textContent = state.text ? '已恢复上次编辑内容' : '仅保存在此浏览器';
      if (detached) updateFileStatus();
    }

    /* ---------------- 大纲目录（悬浮 + 可拖动） ---------------- */

    function buildOutline() {
      let collapsed = false;
      let persistTimer = 0;
      const list = createOutline({
        viewport: preview,
        onCollapse: setCollapsed,
        onMove(rect, dx, dy) {
          const area = previewWrap.getBoundingClientRect();
          state.outline = { x: rect.left - area.left + dx, y: rect.top - area.top + dy, collapsed };
          place();
        },
        onCommit() {
          place(true);
          persist();
        },
      });
      const { root, panel, head: title, body, spy } = list;
      const layer = h('div', { class: 'md-outline-layer' }, root);
      preview.addEventListener('scroll', spy, { passive: true });
      new ResizeObserver(() => applySize()).observe(previewWrap);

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
       * 窗口短暂变窄时只是临时挪一下，恢复宽度后还能回到原处。
       */
      function place(commit = false) {
        if (!isVisible() || root.hidden) return;

        const rect = previewWrap.getBoundingClientRect();
        const maxX = Math.max(OUTLINE_MARGIN, rect.width - panelWidth() - OUTLINE_MARGIN);
        const maxY = Math.max(OUTLINE_MARGIN, rect.height - panelHeight() - OUTLINE_MARGIN);

        if (!state.outline) {
          state.outline = { x: maxX, y: OUTLINE_MARGIN, collapsed };
          persistSoon();
        }

        const x = clamp(Number(state.outline.x), OUTLINE_MARGIN, maxX);
        const y = clamp(Number(state.outline.y), OUTLINE_MARGIN, maxY);

        root.style.left = `${Math.round(x)}px`;
        root.style.top = `${Math.round(y)}px`;

        // 只有拖动结束（commit）才把夹取后的坐标写回存储
        if (commit && (state.outline.x !== x || state.outline.y !== y)) {
          state.outline = { ...state.outline, x, y };
        }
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

      function setCollapsed(next) {
        const wasCollapsed = collapsed;
        const area = previewWrap.getBoundingClientRect();
        const before = root.getBoundingClientRect();
        const rightEdge = before.right - area.left;

        collapsed = Boolean(next);
        list.setCollapsed(collapsed);
        if (state.outline) state.outline = { ...state.outline, collapsed };
        applySize();

        // 收起 / 展开时保持原来面板的右边缘，小按钮不会突然跳到左边
        if (wasCollapsed !== collapsed && state.outline) {
          const width = collapsed ? root.offsetWidth : panel.offsetWidth;
          state.outline = { ...state.outline, x: Math.max(OUTLINE_MARGIN, rightEdge - width) };
          place();
        }

        if (!collapsed) spy();
        persistSoon();
      }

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

      return {
        layer,
        jumpToId: list.jumpToId,
        sync() {
          list.sync(preview);
          applySize();
          spy();
        },
        refresh() {
          collapsed = Boolean(state.outline?.collapsed);
          list.setCollapsed(collapsed);
          applySize();
          spy();
        },
      };
    }

    function clamp(value, min, max) {
      const number = Number.isFinite(value) ? value : min;
      return Math.min(Math.max(number, min), Math.max(min, max));
    }

    /* ---------------- 视图 ---------------- */

    function setView(view) {
      if (view !== state.view) ctx.store.writeState(VIEW_KEY, view).catch(() => {});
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
    }

    /* ---------------- 动作 ---------------- */

    function loadSample() {
      if (editor.readOnly || editor.value.trim()) return;
      editor.value = SAMPLE;
      onInput();
      void persistNow();
      toast('已载入示例');
    }

    async function appendText(text) {
      if (typeof text !== 'string' || !text.trim()) throw new Error('没有可追加的文字');
      if (!(await ready)) throw new Error('编辑器加载失败，未追加选区');
      if (detached || busy) throw new Error('正在处理本地文件，请重新打开编辑器后追加');
      // 无论光标、选区在哪里，都只追加到末尾，保留尚未自动保存的手动编辑。
      const before = editor.value;
      const padding = !before || before.endsWith('\n\n') ? '' : before.endsWith('\n') ? '\n' : '\n\n';
      editor.value = before + padding + text;
      onInput(true);
      editor.setSelectionRange(editor.value.length, editor.value.length);
      editor.scrollTop = editor.scrollHeight;
      preview.scrollTop = preview.scrollHeight;
      if (!(await persistNow())) throw new Error('选区已追加，但保存失败，请下载备份');
      toast('已追加到文末');
    }

    async function copyHtml() {
      if (!state.text.trim()) {
        toast('还没有内容');
        return;
      }
      try {
        const ok = await copyText(renderDocument(state.text, file?.url));
        toast(ok ? 'HTML 已复制' : '复制失败', ok ? '' : 'error');
      } catch {
        toast('渲染失败，未复制 HTML', 'error');
      }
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
      if (editor.readOnly || !editor.value || !window.confirm('确定清空当前编辑内容？')) return;
      editor.value = '';
      onInput();
      void persistNow();
      editor.focus();
    }

    /* ---------------- 生命周期 ---------------- */

    const ready = load().then(() => true, (error) => {
      clear(root);
      root.append(h('div', { class: 'banner', dataset: { tone: 'error' } }, String(error?.message || error)));
      return false;
    });
    window.addEventListener('pagehide', () => {
      if (saveTimer) void persistNow();
    });

    return {
      appendText,
      async show() {
        if (await ready) outline.refresh();
      },
    };
  },
};

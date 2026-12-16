/**
 * content/content.js —— 注入到网页里的脚本
 *
 * 读选中文字、读正文、页面内查找、跳到某个命中；
 * 以及「这个页面本身是不是 Markdown」的判定、整页预览，
 * 和整页预览时浮在页面上的可拖动大纲。
 * 不引入任何依赖，也不和页面 JS 共享作用域（隔离世界）。
 */

(function () {
  const HIT_CLASS = 'aih-hit';
  const FLASH_CLASS = 'aih-flash';
  const STYLE_ID = 'aih-style';
  const PREVIEW_HOST_ID = 'aih-md-host';
  const PREVIEW_BAR_ID = 'aih-md-bar';
  const PREVIEW_STYLE_ID = 'aih-md-style';
  const OUTLINE_ID = 'aih-md-outline';
  const OUTLINE_STORAGE_KEY = 'markdown.pageOutline';
  const OUTLINE_MARGIN = 12;
  const OUTLINE_DEFAULT_RIGHT = 16;
  const OUTLINE_DEFAULT_TOP = 64;
  const MAX_TEXT = 120000;
  const MAX_MARKDOWN = 200000;
  const MAX_HITS = 50;
  const MARKDOWN_CACHE_TTL = 10_000;

  /*
   * 这个脚本现在注入到每个 frame（manifest 里的 all_frames）。页面自己的 DOM 只在当前文档里，
   * 正文却常常整个躺在 iframe 里（飞书文档、内嵌编辑器都是这样），所以读正文时由顶层文档
   * 用 postMessage 往下问一圈，各层把自己的文本直接推给顶层汇总，见「读取」一节。
   * 页面级界面（Markdown 预览、悬浮大纲）只在顶层文档里做；选区工具栏和快捷键每个 frame 都要有。
   */
  const FRAME_TAG = 'aih-frame-v1';
  const FRAME_BUDGET = 1200; // 普通读取最多等这么久
  const FRAME_DEEP_BUDGET = 9000; // 深读要滚动，放宽
  const FRAME_QUIET = 80; // 这么久没有新动静就算收齐了
  const FRAME_MAX_DEPTH = 8;
  const FRAME_MIN_TEXT = 40; // 少于这么多字当导航 / 广告丢掉
  const FRAME_MAX_TEXT = 60000; // 单个 frame 的正文上限
  const DEEP_MAX_STEPS = 24; // 深读最多滚几屏
  const DEEP_TIME_BUDGET = 2600; // 深读最多花这么久
  const DEEP_TEXT_LIMIT = 12000; // 已经读到这么多字就不用滚了
  const DEEP_MIN_ROOM = 1.5; // 可滚区域至少 1.5 屏才值得滚

  const IS_TOP_FRAME = (() => {
    try {
      return window.top === window;
    } catch {
      return false;
    }
  })();

  let hitMarks = [];
  let flashTimer = 0;
  let previewState = null; // { html, source, title, host, hidden, active }
  let pageOutline = null; // 整页预览时浮在页面上的大纲
  let outlinePrefs = { right: null, top: null, collapsed: false };
  let outlinePrefsLoaded = false;
  let outlineSaveTimer = 0;
  let outlineSpyFrame = 0;
  let outlineJumpLock = 0;
  let markdownCache = null; // { key, at, info }
  let frameCollect = null; // 正在等子框架回话：{ id, entries, hello, text, deep }

  // 命中样式等到真正查找时再插入，页面加载阶段不碰 DOM
  // 大纲位置只有顶层文档用得上，别让每个 iframe 都去读一遍存储
  if (IS_TOP_FRAME) loadOutlinePrefs();

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    const type = message?.type;

    // 这两个要问一圈子框架，回答是异步的：返回 true 把消息通道留住
    if (type === 'page.content') return replyAsync(readPage({ deep: message?.deep === true }), sendResponse);
    if (type === 'page.selection') return replyAsync(readPageSelection(), sendResponse);

    try {
      switch (type) {
        case 'page.find':
          sendResponse({ ok: true, ...findText(message.keyword) });
          break;
        case 'page.focusMatch':
          sendResponse({ ok: true, ...focusMatch(message.index) });
          break;
        case 'page.clearMarks':
          sendResponse({ ok: true, removed: clearMarks() });
          break;
        case 'page.markdown':
          sendResponse({ ok: true, ...detectMarkdown(message) });
          break;
        case 'page.renderPreview':
          sendResponse({ ok: true, ...renderPagePreview(message) });
          break;
        case 'page.previewState':
          sendResponse({ ok: true, ...previewStatus() });
          break;
        case 'page.restorePreview':
          sendResponse({ ok: true, ...restorePagePreview() });
          break;
        default:
          sendResponse({ ok: false, error: `未知消息：${message?.type}` });
      }
    } catch (error) {
      sendResponse({ ok: false, error: error?.message || '页面脚本出错' });
    }
  });

  function replyAsync(task, sendResponse) {
    task.then(
      (result) => sendResponse({ ok: true, ...result }),
      (error) => sendResponse({ ok: false, error: error?.message || '页面脚本出错' }),
    );
    return true;
  }

  /* ---------------- 全局快捷键 ---------------- */

  const SETTINGS_KEY = 'assistant.settings';
  const DEFAULT_OPEN_SHORTCUT = 'Ctrl+M';
  const LEGACY_DEFAULT_SHORTCUTS = new Set(['Mod+K', 'Mod+Z', 'Mod+Shift+Z', 'Mod+Shift+K', 'Mod+/', 'Mod+0', 'Mod+P']);
  const MODIFIER_KEYS = new Set(['Control', 'Shift', 'Alt', 'Meta', 'OS']);

  const isMac = /Mac|iPhone|iPad|iPod/.test(
    navigator.userAgentData?.platform || navigator.platform || navigator.userAgent,
  );

  let openCombo = parseShortcut(DEFAULT_OPEN_SHORTCUT);

  function parseShortcut(text) {
    const combo = { mod: false, ctrl: false, alt: false, shift: false, meta: false, key: '' };
    for (const raw of String(text || '').split('+')) {
      const part = raw.trim();
      if (!part) continue;
      const token = part.toLowerCase();
      if (token === 'mod') combo.mod = true;
      else if (token === 'ctrl' || token === 'control') combo.ctrl = true;
      else if (token === 'alt' || token === 'option') combo.alt = true;
      else if (token === 'shift') combo.shift = true;
      else if (token === 'meta' || token === 'cmd' || token === 'command') combo.meta = true;
      else if (!combo.key) combo.key = part.toUpperCase();
    }
    return combo.key ? combo : null;
  }

  function shortcutMatches(event) {
    if (!openCombo) return false;
    const needCtrl = openCombo.ctrl || (openCombo.mod && !isMac);
    const needMeta = openCombo.meta || (openCombo.mod && isMac);
    if (event.ctrlKey !== needCtrl) return false;
    if (event.metaKey !== needMeta) return false;
    if (event.altKey !== openCombo.alt) return false;

    const key = openCombo.key;
    const isLetter = /^[A-Z]$/.test(key);
    const isDigit = /^[0-9]$/.test(key);
    const isFunction = /^F([1-9]|1[0-2])$/.test(key);
    // 符号键的 Shift 由键盘布局决定（某些布局的 / 要按 Shift），不强制匹配
    if ((isLetter || isDigit || isFunction) && event.shiftKey !== openCombo.shift) return false;

    if (isLetter) return event.code === `Key${key}` || event.key.toUpperCase() === key;
    if (isDigit) return event.code === `Digit${key}` || event.key === key;
    return event.key.toUpperCase() === key;
  }

  function applyShortcut(value) {
    openCombo = parseShortcut(value);
  }

  // 与 core/store.js 的 effectiveShortcut 保持一致（content script 不能 import）
  function effectiveShortcut(shortcut) {
    if (!shortcut || typeof shortcut.openPanel !== 'string') return DEFAULT_OPEN_SHORTCUT;
    if (shortcut.custom === true) return shortcut.openPanel;
    if (shortcut.custom === false) return DEFAULT_OPEN_SHORTCUT;
    return LEGACY_DEFAULT_SHORTCUTS.has(shortcut.openPanel) ? DEFAULT_OPEN_SHORTCUT : shortcut.openPanel;
  }

  function readOpenShortcut() {
    try {
      chrome.storage.local
        .get(SETTINGS_KEY)
        .then((stored) => {
          const settings = stored?.[SETTINGS_KEY];
          applyShortcut(effectiveShortcut(settings?.shortcut));
          applySelectionBarPref(settings?.behavior?.selectionBar);
        })
        .catch(() => {});
    } catch {
      /* 扩展刚更新、旧标签页里 chrome.storage 暂时不可用时，保留默认快捷键 */
    }
  }

  function watchShortcut() {
    try {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local' || !changes[SETTINGS_KEY]) return;
        const settings = changes[SETTINGS_KEY].newValue;
        applyShortcut(effectiveShortcut(settings?.shortcut));
        applySelectionBarPref(settings?.behavior?.selectionBar);
      });
    } catch {
      /* 同上 */
    }
  }

  readOpenShortcut();
  watchShortcut();

  /*
   * 快捷键在页面里自己监听，设置页才能自由改键；打开侧边栏需要用户手势，
   * keydown 就是手势，交给后台转发时 Chrome 会带上（Chrome 116+）。
   */
  window.addEventListener(
    'keydown',
    (event) => {
      if (!event.isTrusted) return;
      if (!openCombo || event.defaultPrevented || event.isComposing || event.repeat) return;
      if (MODIFIER_KEYS.has(event.key)) return;
      if (!shortcutMatches(event)) return;
      event.preventDefault();
      event.stopPropagation();
      try {
        chrome.runtime.sendMessage({ type: 'assistant.togglePanel' }).catch(() => {});
      } catch {
        /* 扩展重新加载后旧页面里的 chrome.runtime 会失效 */
      }
    },
    true,
  );

  /* ---------------- 选中文字浮动工具栏 ---------------- */

  const SEL_HOST_ID = 'aih-selection-bar';
  const SEL_MAX_TEXT = 4000;
  const SEL_GAP = 8;
  const SEL_MARGIN = 8;
  const SEL_RATE = 0.95;
  const SEL_NAV_KEYS = new Set([
    'ArrowLeft',
    'ArrowRight',
    'ArrowUp',
    'ArrowDown',
    'Home',
    'End',
    'PageUp',
    'PageDown',
    'Backspace',
    'Delete',
  ]);

  // 顺序即按钮顺序；moduleId / intent 由 background.js 兜底决定，这里只发动作名
  const SEL_ACTIONS = [
    { id: 'explain', label: '解释' },
    { id: 'translate', label: '翻译' },
    { id: 'read', label: '精读' },
    { id: 'search', label: '搜索' },
  ];

  const SEL_ICONS = {
    speak:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 5 6.5 9H3v6h3.5L11 19z"/><path d="M15 8.6a4.8 4.8 0 0 1 0 6.8"/><path d="M17.9 5.7a8.9 8.9 0 0 1 0 12.6"/></svg>',
    stop:
      '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="7" y="7" width="10" height="10" rx="2"/></svg>',
    explain:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 3.6l1.6 4.4 4.4 1.6-4.4 1.6L11 15.6 9.4 11.2 5 9.6l4.4-1.6z"/><path d="M18 14.4l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8z"/></svg>',
    translate:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 5.6h8.6"/><path d="M8.3 3.6v2c0 4.3-2.4 7.5-6 9.2"/><path d="M5.4 9.4c1.1 2.5 3.1 4.3 5.8 5.4"/><path d="M12.8 20l4-9.4 4 9.4"/><path d="M14.3 16.5h5"/></svg>',
    read:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.5 5.6A2.6 2.6 0 0 1 7.1 3H20v15.4H7.1a2.6 2.6 0 0 0-2.6 2.6z"/><path d="M4.5 5.6v15.4"/><path d="M8 7.6h8"/><path d="M8 11h5.5"/></svg>',
    search:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="6.3"/><path d="m16 16 4.6 4.6"/></svg>',
    ask:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 5.5h16v9.8H9.4L4 20z"/><path d="M8 9.2h8"/><path d="M8 12.3h5"/></svg>',
    close:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="m6.5 6.5 11 11"/><path d="M17.5 6.5l-11 11"/></svg>',
  };

  const SEL_CSS = `
    .bar {
      display: flex;
      align-items: center;
      gap: 1px;
      padding: 5px 6px;
      border: 1px solid rgba(15, 23, 42, 0.09);
      border-radius: 22px;
      background: #fff;
      box-shadow: 0 12px 34px rgba(15, 23, 42, 0.16), 0 2px 7px rgba(15, 23, 42, 0.07);
      color: #353b49;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB",
        "Microsoft YaHei", sans-serif;
      font-size: 13px;
      line-height: 1;
      white-space: nowrap;
      user-select: none;
      -webkit-user-select: none;
      animation: aih-sel-pop 0.14s ease-out;
    }
    .bar button {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 5px;
      height: 32px;
      padding: 0 9px;
      border: 0;
      border-radius: 16px;
      background: transparent;
      color: #4a5162;
      font: inherit;
      font-size: 13px;
      line-height: 1;
      cursor: pointer;
      -webkit-appearance: none;
      appearance: none;
      transition: background-color 0.12s, color 0.12s;
    }
    .bar button:hover { background: #f1f4ff; color: #3d5afe; }
    .bar button:active { background: #e5eaff; }
    .bar button:focus-visible { outline: 2px solid #4d6bfe; outline-offset: 1px; }
    .bar button svg { display: block; width: 15px; height: 15px; flex: none; }
    .bar button[data-state="on"] { background: #eef1ff; color: #3d5afe; }
    .bar .sep { flex: none; width: 1px; height: 16px; margin: 0 4px; background: #edeff5; }
    .bar .ask {
      margin-left: 1px;
      padding: 0 13px;
      border-radius: 16px;
      background: #4d6bfe;
      color: #fff;
      font-weight: 500;
    }
    .bar .ask:hover { background: #3a56e0; color: #fff; }
    .bar .ask:active { background: #3350d6; }
    .bar .ask svg { width: 14px; height: 14px; }
    .bar .close { width: 26px; padding: 0; margin-left: 1px; color: #a4aab8; }
    .bar .close:hover { background: #f3f4f8; color: #4a5162; }
    .bar .close svg { width: 13px; height: 13px; }
    .toast {
      position: absolute;
      right: 0;
      bottom: calc(100% + 8px);
      max-width: 260px;
      padding: 7px 10px;
      border-radius: 10px;
      background: rgba(28, 31, 40, 0.95);
      box-shadow: 0 8px 24px rgba(15, 23, 42, 0.24);
      color: #fff;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      font-size: 12px;
      line-height: 1.5;
      text-align: left;
      white-space: normal;
    }
    @keyframes aih-sel-pop {
      from { opacity: 0; transform: translateY(3px) scale(0.98); }
    }
    @media (prefers-color-scheme: dark) {
      .bar {
        border-color: #343a49;
        background: #23262f;
        color: #d8dbe4;
        box-shadow: 0 14px 36px rgba(0, 0, 0, 0.55), 0 2px 8px rgba(0, 0, 0, 0.35);
      }
      .bar button { color: #c3c8d4; }
      .bar button:hover { background: #2e3442; color: #a9baff; }
      .bar button:active { background: #353c4d; }
      .bar button[data-state="on"] { background: #2a3355; color: #a9baff; }
      .bar .sep { background: #383e4c; }
      .bar .ask { background: #5c78ff; color: #0f1220; }
      .bar .ask:hover { background: #7189ff; color: #0f1220; }
      .bar .ask:active { background: #4f6bf0; }
      .bar .close { color: #8b92a2; }
      .bar .close:hover { background: #2e3442; color: #d8dbe4; }
      .toast { background: rgba(12, 14, 19, 0.96); color: #eef0f6; }
    }
    @media (max-width: 600px) {
      .bar button { width: 34px; padding: 0; }
      .bar button span { display: none; }
      .bar .ask { width: auto; padding: 0 12px; }
      .bar .ask span { display: inline; }
      .bar .close { width: 26px; }
    }
    @media (prefers-reduced-motion: reduce) {
      .bar { animation: none; }
      .bar button { transition: none; }
    }
  `;

  let selBar = null; // { host, root, bar, toast, text, rect, speaking, toastTimer }
  let selBarOn = true;
  let selBarCheckTimer = 0;

  function selectionBarMarkup() {
    const actions = SEL_ACTIONS.map(
      (action) =>
        `<button type="button" data-act="${action.id}" title="${action.label}选中内容">${SEL_ICONS[action.id]}<span>${action.label}</span></button>`,
    ).join('');
    return `
      <div class="bar" role="toolbar" aria-label="选中文字操作">
        <button type="button" data-act="speak" title="朗读选中的文字" aria-pressed="false">${SEL_ICONS.speak}<span>朗读</span></button>
        <span class="sep" aria-hidden="true"></span>
        ${actions}
        <span class="sep" aria-hidden="true"></span>
        <button type="button" class="ask" data-act="ask" title="把这段文字发给 AI 助手">${SEL_ICONS.ask}<span>问助手</span></button>
        <button type="button" class="close" data-act="close" title="不再显示（可在设置里重新开启）" aria-label="关闭选中工具栏">${SEL_ICONS.close}</button>
      </div>
      <div class="toast" role="status" hidden></div>
    `;
  }

  function buildSelectionBar() {
    const host = document.createElement('div');
    host.id = SEL_HOST_ID;
    // all: initial 先清掉页面继承下来的字体/行高等，再固定定位；页面自己的 div 规则基本影响不到它
    host.style.cssText = [
      'all: initial',
      'position: fixed',
      'left: 0',
      'top: 0',
      'z-index: 2147483647',
      'display: none',
      'margin: 0',
      'padding: 0',
      'border: 0',
      'background: transparent',
      'width: auto',
      'height: auto',
      'font: initial',
      'color-scheme: light dark',
    ].join('; ');

    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = selectionBarMarkup();
    // 用 constructable stylesheet，页面 CSP 限制 inline <style> 时样式也不会丢
    try {
      if (typeof CSSStyleSheet === 'function' && 'adoptedStyleSheets' in root) {
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(SEL_CSS);
        root.adoptedStyleSheets = [sheet];
      } else {
        const style = document.createElement('style');
        style.textContent = SEL_CSS;
        root.prepend(style);
      }
    } catch {
      const style = document.createElement('style');
      style.textContent = SEL_CSS;
      root.prepend(style);
    }

    // 点工具栏不把页面里的选区弄丢，也不要让页面自己的 mousedown 逻辑跟着跑
    root.addEventListener(
      'mousedown',
      (event) => {
        event.preventDefault();
        event.stopPropagation();
      },
      true,
    );

    root.addEventListener(
      'click',
      (event) => {
        const button = event.target?.closest?.('[data-act]');
        if (!button) return;
        event.preventDefault();
        event.stopPropagation();
        runSelectionAction(button.dataset.act);
      },
      true,
    );

    (document.documentElement || document.body).append(host);

    selBar = {
      host,
      root,
      bar: root.querySelector('.bar'),
      toast: root.querySelector('.toast'),
      text: '',
      rect: null,
      speaking: false,
      toastTimer: 0,
    };
    return selBar;
  }

  function selectionBarEvent(event) {
    return Boolean(selBar && event.composedPath?.().includes(selBar.host));
  }

  function insideExtensionUi(node) {
    const element = node?.nodeType === 1 ? node : node?.parentElement;
    if (!element?.closest) return false;
    return Boolean(
      element.closest(`#${SEL_HOST_ID}, #${PREVIEW_HOST_ID}, #${PREVIEW_BAR_ID}, #${OUTLINE_ID}`),
    );
  }

  /** 选区第一行的矩形（工具栏贴着第一行更自然）+ 整个选区的包围盒（贴顶时翻到下方用） */
  function selectionGeometry(range) {
    const bounds = range.getBoundingClientRect();
    let anchor = null;
    for (const rect of range.getClientRects()) {
      if (rect.width > 0 || rect.height > 0) {
        anchor = rect;
        break;
      }
    }
    if (!anchor) anchor = bounds.width > 0 || bounds.height > 0 ? bounds : null;
    if (!anchor) return null;
    return { anchor, bounds };
  }

  /* textarea / 单行输入框里的选区不会进 window.getSelection()，只能单独读、单独量 */

  const TEXT_INPUT_TYPES = new Set(['text', 'search', 'url', 'tel', 'email']);

  function isTextControl(node) {
    if (!node || node.nodeType !== 1 || node.disabled) return false;
    if (node.tagName === 'TEXTAREA') return true;
    return node.tagName === 'INPUT' && TEXT_INPUT_TYPES.has(String(node.type || '').toLowerCase());
  }

  function focusedTextControl() {
    let node = document.activeElement;
    // 编辑器挂在 open shadow root 里时 activeElement 是宿主，要往里再找一层
    while (node?.shadowRoot?.activeElement) node = node.shadowRoot.activeElement;
    return isTextControl(node) ? node : null;
  }

  // 量输入框选区时从输入框复制的排版属性；少一条，换行位置就和真实排版对不上
  const MIRROR_STYLES = [
    'direction',
    'font-family',
    'font-size',
    'font-style',
    'font-variant-caps',
    'font-weight',
    'letter-spacing',
    'line-height',
    'tab-size',
    'text-align',
    'text-indent',
    'text-transform',
    'white-space',
    'word-break',
    'word-spacing',
    'overflow-wrap',
  ];

  function styleNumber(value) {
    const number = parseFloat(value);
    return Number.isFinite(number) ? number : 0;
  }

  function setMirrorStyle(style, name, value) {
    style.setProperty(name, value, 'important');
  }

  /**
   * 输入框里选区的矩形。输入框不会把选区暴露成 Range，只能用镜像量：
   * 把同样的文字按同样的字体换行铺进一个隐藏 div，量出选区每行的矩形，
   * 再按输入框的滚动位置平移、按可视区域裁剪。
   */
  function textControlRects(control, start, end) {
    const doc = control.ownerDocument;
    const view = doc?.defaultView;
    if (!doc?.body || !view) return [];

    let computed = null;
    try {
      computed = view.getComputedStyle(control);
    } catch {
      return [];
    }
    if (!computed) return [];

    const box = control.getBoundingClientRect();
    const paddingLeft = styleNumber(computed.paddingLeft);
    const paddingRight = styleNumber(computed.paddingRight);
    const paddingTop = styleNumber(computed.paddingTop);
    const paddingBottom = styleNumber(computed.paddingBottom);
    const borderLeft = styleNumber(computed.borderLeftWidth);
    const borderTop = styleNumber(computed.borderTopWidth);
    const width = control.clientWidth - paddingLeft - paddingRight;
    const height = control.clientHeight - paddingTop - paddingBottom;
    if (!(width > 0) || !(height > 0) || !(box.width > 0) || !(box.height > 0)) return [];

    const value = String(control.value ?? '');
    const mirror = doc.createElement('div');
    mirror.setAttribute('aria-hidden', 'true');
    mirror.dataset.aihMirror = '1';
    const style = mirror.style;
    setMirrorStyle(style, 'all', 'initial');
    setMirrorStyle(style, 'display', 'block');
    setMirrorStyle(style, 'position', 'fixed');
    // 输入框里的文字会随滚动上移，镜像直接摆在滚动后的位置，量出来的坐标就能直接用
    setMirrorStyle(style, 'left', `${box.left + borderLeft + paddingLeft - control.scrollLeft}px`);
    setMirrorStyle(style, 'top', `${box.top + borderTop + paddingTop - control.scrollTop}px`);
    setMirrorStyle(style, 'width', `${width}px`);
    setMirrorStyle(style, 'height', `${height}px`);
    setMirrorStyle(style, 'box-sizing', 'content-box');
    setMirrorStyle(style, 'margin', '0');
    setMirrorStyle(style, 'padding', '0');
    setMirrorStyle(style, 'border', '0');
    setMirrorStyle(style, 'overflow', 'hidden');
    setMirrorStyle(style, 'visibility', 'hidden');
    setMirrorStyle(style, 'pointer-events', 'none');
    setMirrorStyle(style, 'contain', 'layout style paint');
    setMirrorStyle(style, 'z-index', '-2147483647');
    for (const name of MIRROR_STYLES) {
      const item = computed.getPropertyValue(name);
      if (item) setMirrorStyle(style, name, item);
    }

    mirror.appendChild(doc.createTextNode(value.slice(0, start)));
    const marker = doc.createElement('span');
    marker.textContent = value.slice(start, end) || '\u200b';
    mirror.appendChild(marker);
    (doc.body || doc.documentElement).appendChild(mirror);

    let fragments = [];
    try {
      fragments = Array.from(marker.getClientRects?.() ?? []);
    } finally {
      mirror.remove();
    }

    // 选区可能有一部分滚出了输入框，只留看得见的那几行
    const clipLeft = box.left + borderLeft + paddingLeft;
    const clipTop = box.top + borderTop + paddingTop;
    const clipRight = clipLeft + width;
    const clipBottom = clipTop + height;
    const rects = [];
    for (const rect of fragments) {
      const left = Math.max(rect.left, clipLeft);
      const top = Math.max(rect.top, clipTop);
      const right = Math.min(rect.right, clipRight);
      const bottom = Math.min(rect.bottom, clipBottom);
      if (!(right > left) || !(bottom > top)) continue;
      rects.push({ left, top, right, bottom, width: right - left, height: bottom - top });
    }
    return rects;
  }

  /** 若干行矩形 → 和 Range 一样的 geometry：第一行当锚点，整体当包围盒 */
  function geometryFromRects(rects) {
    if (!rects.length) return null;
    const bounds = { ...rects[0] };
    for (const rect of rects) {
      bounds.left = Math.min(bounds.left, rect.left);
      bounds.top = Math.min(bounds.top, rect.top);
      bounds.right = Math.max(bounds.right, rect.right);
      bounds.bottom = Math.max(bounds.bottom, rect.bottom);
    }
    bounds.width = bounds.right - bounds.left;
    bounds.height = bounds.bottom - bounds.top;
    return { anchor: rects[0], bounds };
  }

  /** 聚焦的输入框里选中的内容和位置；没有选区返回 null */
  function textControlSelection(control) {
    let start = 0;
    let end = 0;
    try {
      start = control.selectionStart ?? 0;
      end = control.selectionEnd ?? 0;
    } catch {
      return null;
    }
    if (!(end > start)) return null;
    const value = String(control.value ?? '');
    const text = value.slice(start, end).trim();
    if (!text) return null;
    const geometry = geometryFromRects(textControlRects(control, start, end));
    if (!geometry) return null;
    return { text, geometry };
  }

  function showSelectionBar(text, geometry) {
    if (!text || !geometry) return;
    const ui = selBar || buildSelectionBar();
    const { anchor, bounds } = geometry;

    ui.text = text;
    ui.rect = geometry;
    clearTimeout(ui.toastTimer);
    ui.toast.hidden = true;

    const host = ui.host;
    host.style.visibility = 'hidden';
    host.style.setProperty('display', 'block', 'important');

    const width = ui.bar.offsetWidth;
    const height = ui.bar.offsetHeight;
    const maxLeft = window.innerWidth - width - SEL_MARGIN;
    const left = Math.max(SEL_MARGIN, Math.min(anchor.left + anchor.width / 2 - width / 2, maxLeft));
    let top = anchor.top - height - SEL_GAP;
    if (top < SEL_MARGIN) top = bounds.bottom + SEL_GAP;
    top = Math.max(SEL_MARGIN, Math.min(top, window.innerHeight - height - SEL_MARGIN));

    host.style.left = `${Math.round(left)}px`;
    host.style.top = `${Math.round(top)}px`;
    host.style.visibility = '';
  }

  function hideSelectionBar() {
    clearTimeout(selBarCheckTimer);
    if (!selBar) return;
    if (selBar.speaking) stopSelectionSpeech();
    selBar.host.style.setProperty('display', 'none', 'important');
    selBar.toast.hidden = true;
    clearTimeout(selBar.toastTimer);
    selBar.text = '';
  }

  function showSelectionToast(message) {
    if (!selBar) return;
    selBar.toast.textContent = message;
    selBar.toast.hidden = false;
    clearTimeout(selBar.toastTimer);
    selBar.toastTimer = setTimeout(() => {
      selBar.toast.hidden = true;
      hideSelectionBar();
    }, 3200);
  }

  function checkSelection() {
    if (!selBarOn) return;

    // 输入框里的选区 window.getSelection() 看不到，先按当前聚焦的输入框量
    const control = focusedTextControl();
    if (control) {
      const picked = textControlSelection(control);
      if (!picked) {
        hideSelectionBar();
        return;
      }
      showSelectionBar(picked.text.slice(0, SEL_MAX_TEXT), picked.geometry);
      return;
    }

    const selection = window.getSelection?.();
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
      hideSelectionBar();
      return;
    }
    const text = String(selection).trim();
    if (!text) {
      hideSelectionBar();
      return;
    }
    const range = selection.getRangeAt(0);
    if (insideExtensionUi(range.commonAncestorContainer)) {
      hideSelectionBar();
      return;
    }
    const geometry = selectionGeometry(range);
    if (!geometry) {
      hideSelectionBar();
      return;
    }
    showSelectionBar(text.slice(0, SEL_MAX_TEXT), geometry);
  }

  function scheduleSelectionCheck(delay = 16) {
    clearTimeout(selBarCheckTimer);
    selBarCheckTimer = setTimeout(checkSelection, delay);
  }

  /* 朗读：直接借用页面里的 speechSynthesis，不额外要权限 */
  function setSelectionSpeaking(on) {
    if (!selBar) return;
    selBar.speaking = on;
    const button = selBar.root.querySelector('[data-act="speak"]');
    if (!button) return;
    button.dataset.state = on ? 'on' : 'off';
    button.setAttribute('aria-pressed', String(on));
    button.innerHTML = `${on ? SEL_ICONS.stop : SEL_ICONS.speak}<span>${on ? '停止' : '朗读'}</span>`;
    button.title = on ? '停止朗读' : '朗读选中的文字';
  }

  function stopSelectionSpeech() {
    try {
      window.speechSynthesis?.cancel();
    } catch {
      /* 个别页面会改写 speechSynthesis */
    }
    if (selBar) setSelectionSpeaking(false);
  }

  function toggleSelectionSpeech(text) {
    try {
      if (!window.speechSynthesis || typeof SpeechSynthesisUtterance !== 'function') {
        showSelectionToast('当前浏览器不支持朗读');
        return;
      }
    } catch {
      showSelectionToast('当前浏览器不支持朗读');
      return;
    }

    if (selBar?.speaking) {
      stopSelectionSpeech();
      return;
    }

    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = /[\u3400-\u9fff]/.test(text) ? 'zh-CN' : 'en-US';
    utterance.rate = SEL_RATE;
    utterance.onend = () => setSelectionSpeaking(false);
    utterance.onerror = () => setSelectionSpeaking(false);
    window.speechSynthesis.speak(utterance);
    setSelectionSpeaking(true);
  }

  function dismissSelectionBar() {
    selBarOn = false;
    hideSelectionBar();
    // 写回设置，设置页里的开关也跟着变；下次打开网页就不再出现
    try {
      chrome.storage.local
        .get(SETTINGS_KEY)
        .then((stored) => {
          const current = stored?.[SETTINGS_KEY] ?? {};
          return chrome.storage.local.set({
            [SETTINGS_KEY]: {
              ...current,
              behavior: { ...(current.behavior ?? {}), selectionBar: false },
            },
          });
        })
        .catch(() => {});
    } catch {
      /* 扩展重新加载后旧页面里 chrome.* 会失效，工具栏本次仍保持关闭 */
    }
  }

  function runSelectionAction(action) {
    if (!selBar) return;
    const text = selBar.text;
    if (!text) return;

    if (action === 'close') {
      dismissSelectionBar();
      return;
    }
    if (action === 'speak') {
      toggleSelectionSpeech(text);
      return;
    }
    if (action !== 'explain' && action !== 'translate' && action !== 'read' && action !== 'search' && action !== 'ask') {
      return;
    }

    const geometry = selBar.rect;
    hideSelectionBar();

    try {
      chrome.runtime
        .sendMessage({ type: 'assistant.selectionAction', action, text })
        .then((result) => {
          if (result?.ok) return;
          showSelectionBar(text, geometry);
          showSelectionToast(result?.error || '侧边栏没能打开，按 Ctrl+M 试试');
        })
        .catch(() => {});
    } catch {
      /* 扩展上下文失效，忽略这次点击 */
    }
  }

  function applySelectionBarPref(value) {
    selBarOn = value !== false;
    if (!selBarOn) hideSelectionBar();
  }

  document.addEventListener(
    'mouseup',
    (event) => {
      if (!selBarOn || event.button !== 0 || selectionBarEvent(event)) return;
      scheduleSelectionCheck(10);
    },
    true,
  );

  document.addEventListener(
    'mousedown',
    (event) => {
      if (!selBar || selectionBarEvent(event)) return;
      hideSelectionBar();
    },
    true,
  );

  document.addEventListener(
    'keydown',
    (event) => {
      if (!selBar || selBar.host.style.display === 'none') return;
      if (event.key === 'Escape') {
        hideSelectionBar();
        return;
      }
      if (event.shiftKey) return;
      if (SEL_NAV_KEYS.has(event.key) || (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey)) {
        hideSelectionBar();
      }
    },
    true,
  );

  // 键盘扩选（Shift + 方向键）和 Ctrl/Cmd + A 全选都没有 mouseup，用 keyup 补上
  document.addEventListener(
    'keyup',
    (event) => {
      if (!selBarOn) return;
      if (event.key === 'Shift' || event.shiftKey) {
        scheduleSelectionCheck(10);
        return;
      }
      if ((event.ctrlKey || event.metaKey) && (event.key === 'a' || event.key === 'A')) scheduleSelectionCheck(10);
    },
    true,
  );

  window.addEventListener(
    'scroll',
    () => {
      if (selBar) hideSelectionBar();
    },
    true,
  );

  window.addEventListener('resize', () => {
    if (selBar) hideSelectionBar();
  });

  /* ---------------- 读取 ---------------- */

  function readSelection() {
    const text = String(window.getSelection?.() ?? '').trim();
    if (text) return text.slice(0, 4000);
    // 输入框里的选区读不到 window.getSelection() 里；别的 frame 的旧选区不算
    if (document.hasFocus?.()) {
      const control = focusedTextControl();
      const picked = control ? textControlSelection(control) : null;
      if (picked) return picked.text.slice(0, 4000);
    }
    return '';
  }

  /** 当前 frame 的正文纯文本 */
  function readFrameText() {
    const root = contentRoot();
    const text = textOf(root);
    // 有的页面正文整体在 iframe 里，顶层的 <article>/<main> 只是个空壳
    if (text || root === document.body || !document.body) return text;
    return textOf(document.body);
  }

  function textOf(root) {
    if (!root) return '';
    let text = '';
    /*
     * 没参与布局的框架（display:none 的预加载 iframe 很常见）里 innerText 会退化成
     * textContent，把 <script>/<style> 源码一起算进来；这种框架直接走 TreeWalker。
     */
    if (isRendered(root)) {
      try {
        text = String(root.innerText ?? '');
      } catch {
        text = '';
      }
    }
    if (!text.trim()) text = textFromTree(root);
    return normalizeText(text);
  }

  function isRendered(node) {
    try {
      return node.getClientRects().length > 0;
    } catch {
      return false;
    }
  }

  /**
   * 正文根节点。文章页上 <article>/<main> 能帮着甩掉导航，但有的站点把 <main> 做成了
   * 工具栏、正文放在兄弟节点里——只读子树就会丢掉大半内容，所以子树要占住 body 的六成才用它。
   */
  function contentRoot() {
    const body = document.body;
    if (!body) return null;
    const bodySize = (body.textContent || '').length;
    const candidates = [
      document.querySelector('article'),
      document.querySelector('main'),
      document.querySelector('[role="main"]'),
    ];
    for (const node of candidates) {
      if (!node) continue;
      const size = (node.textContent || '').length;
      if (size >= Math.max(600, bodySize * 0.6)) return node;
    }
    return body;
  }

  const BLOCK_TAGS = new Set([
    'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'DD', 'DIV', 'DL', 'DT', 'FIGCAPTION', 'FIGURE', 'FOOTER',
    'FORM', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HEADER', 'HR', 'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE',
    'SECTION', 'TABLE', 'TBODY', 'TD', 'TH', 'TR', 'UL',
  ]);
  const SKIP_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'TEXTAREA', 'SELECT', 'OPTION', 'CANVAS', 'SVG', 'IFRAME',
    'OBJECT', 'EMBED',
  ]);

  /**
   * textContent 会把 <p>a</p><p>b</p> 拼成 "ab"，这里按块级元素补换行。
   * 只在 innerText 拿不到时用，所以不用太在意开销。
   */
  function textFromTree(root) {
    if (!root) return '';
    const parts = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (node.nodeType !== Node.ELEMENT_NODE) return NodeFilter.FILTER_ACCEPT;
        if (SKIP_TAGS.has(node.tagName)) return NodeFilter.FILTER_REJECT;
        return BLOCK_TAGS.has(node.tagName) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
      },
    });
    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (node.nodeType === Node.ELEMENT_NODE) {
        parts.push('\n');
      } else if (node.nodeValue) {
        parts.push(node.nodeValue);
      }
    }
    return parts.join('');
  }

  function normalizeText(value) {
    return String(value ?? '')
      .replace(/\u00a0/g, ' ')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  /* ---- 深读：长文档 / 虚拟滚动 ---- */

  function nextPaint(timeout = 120) {
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      // 隐藏 / 后台的框架里 rAF 不会来，用定时器兜底，别把整次读取拖死
      requestAnimationFrame(() => requestAnimationFrame(finish));
      setTimeout(finish, timeout);
    });
  }

  /** 真正在滚的元素：window 不滚时找「能滚且装了最多字」的容器 */
  function findScroller() {
    const doc = document.scrollingElement || document.documentElement;
    if (doc && doc.scrollHeight - doc.clientHeight > 200) return doc;

    const candidates = [];
    const nodes = document.querySelectorAll('div, section, main, article');
    const max = Math.min(nodes.length, 4000);
    for (let i = 0; i < max; i += 1) {
      const node = nodes[i];
      if (node.clientHeight < 200) continue;
      const room = node.scrollHeight - node.clientHeight;
      if (room > 200) candidates.push({ node, room });
    }
    if (!candidates.length) return null;
    candidates.sort((left, right) => right.room - left.room);

    // 页面里常有比正文还能滚的侧栏 / 列表，取前几个里文字最多的那个
    let best = candidates[0];
    let bestChars = (best.node.textContent || '').length;
    for (const item of candidates.slice(0, 6)) {
      const chars = (item.node.textContent || '').length;
      if (chars > bestChars) {
        best = item;
        bestChars = chars;
      }
    }
    return best.node;
  }

  /**
   * 把两屏结果接起来。上一屏的尾部会以「某一行开始的一串行」的形式出现在下一屏里
   * （框架顶部常有每屏都重复的标题），这里找到那段重叠，只把新增的部分接上去。
   */
  function mergeOverlap(base, addition) {
    if (!base) return addition;
    if (!addition) return base;
    if (base === addition) return base;
    if (base.endsWith(addition)) return base;

    // 极短片段按字符串找重叠就够了
    if (addition.length < 80) {
      const pos = base.lastIndexOf(addition.slice(0, 40));
      if (pos !== -1 && pos + addition.length >= base.length) return base + addition.slice(base.length - pos);
      return `${base}\n\n${addition}`;
    }

    const baseLines = base.split('\n');
    const addLines = addition.split('\n');
    const head = Math.min(addLines.length, 8);

    for (let s = 0; s < head; s += 1) {
      const line = addLines[s].trim();
      if (!line) continue;
      // 从 base 的末尾往前找这一行：滚动重叠总是接在尾部
      for (let b = baseLines.length - 1; b >= 0; b -= 1) {
        if (baseLines[b].trim() !== line) continue;
        let len = 0;
        while (
          b + len < baseLines.length &&
          s + len < addLines.length &&
          baseLines[b + len].trim() === addLines[s + len].trim()
        ) {
          len += 1;
        }
        // 重叠要一直盖到 base 的最后一行，才算同一段内容被滚过去了
        if (b + len < baseLines.length) continue;
        return [base, ...addLines.slice(s + len)].join('\n');
      }
    }

    return `${base}\n\n${addition}`;
  }

  /**
   * 有的文档是虚拟滚动的（飞书这类）：DOM 里只留屏幕附近的几块，不滚就只有开头。
   * 这里滚一遍、每屏读一次再拼起来，滚动位置最后还原。
   * 普通页面滚两屏内容不变，会立刻退出，几乎不花时间。
   */
  async function deepReadText(fallback) {
    const scroller = findScroller();
    if (!scroller) return fallback;
    const room = scroller.scrollHeight - scroller.clientHeight;
    if (room < window.innerHeight * DEEP_MIN_ROOM) return fallback;
    if (fallback.length >= DEEP_TEXT_LIMIT) return fallback;
    // 文字量和页面高度相称，说明内容都在 DOM 里，不是「只渲染一屏」的虚拟滚动
    if (fallback.length * 6 >= room + scroller.clientHeight) return fallback;

    const start = scroller.scrollTop;
    const startedAt = performance.now();
    let text = fallback;
    let step = 0;
    let y = 0;
    let still = 0;
    try {
      while (step < DEEP_MAX_STEPS && performance.now() - startedAt < DEEP_TIME_BUDGET) {
        if (Math.abs(scroller.scrollTop - y) > 1) scroller.scrollTop = y;
        await nextPaint();
        const piece = readFrameText();
        if (piece === text) still += 1;
        else still = 0;
        text = mergeOverlap(text, piece);
        step += 1;
        // 连续几屏都没有新内容：不是虚拟滚动，接着滚也不会多出来
        if (still >= 3) break;
        const max = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
        if (y >= max - 2) break;
        y = Math.min(max, y + Math.max(240, Math.round(scroller.clientHeight * 0.85)));
      }
    } finally {
      scroller.scrollTop = start;
    }
    return text;
  }

  /** 本 frame 的快照（正文 + 选区），顶层汇总时用；deep 会先滚动一遍把没渲染的内容读出来 */
  async function frameSnapshot(depth, order = '0', { deep = false } = {}) {
    let text = readFrameText();
    if (deep) text = await deepReadText(text);
    return {
      url: location.href,
      title: document.title || '',
      text: text.slice(0, FRAME_MAX_TEXT),
      selection: readSelection(),
      focused: (() => {
        try {
          return document.hasFocus();
        } catch {
          return false;
        }
      })(),
      depth,
      order,
    };
  }

  /** 别的 frame 推上来的数据不可信：只认字符串和数字，长度也压回去 */
  function sanitizeFrame(raw) {
    if (!raw || typeof raw !== 'object') return null;
    return {
      url: typeof raw.url === 'string' ? raw.url.slice(0, 400) : '',
      title: typeof raw.title === 'string' ? raw.title.slice(0, 200) : '',
      text: typeof raw.text === 'string' ? raw.text.slice(0, FRAME_MAX_TEXT) : '',
      selection: typeof raw.selection === 'string' ? raw.selection.slice(0, 4000) : '',
      focused: raw.focused === true,
      depth: Math.min(Math.max(Number(raw.depth) || 1, 1), FRAME_MAX_DEPTH),
      order: typeof raw.order === 'string' ? raw.order.slice(0, 40) : '',
    };
  }

  function newFrameId() {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }

  /** 把「报正文」的请求发给所有直接子框架；order 记的是 DOM 里的位置，汇总时按它排序 */
  function askChildFrames(id, depth, prefix, deep) {
    if (depth > FRAME_MAX_DEPTH) return;
    let count = 0;
    try {
      count = window.length;
    } catch {
      count = 0;
    }
    for (let index = 0; index < count; index += 1) {
      let child = null;
      try {
        child = window.frames[index];
      } catch {
        child = null;
      }
      if (!child) continue;
      const order = prefix ? `${prefix}.${index}` : String(index);
      try {
        child.postMessage({ [FRAME_TAG]: 1, kind: 'ask', id, depth, order, deep }, '*');
      } catch {
        /* 框架已经卸载 */
      }
    }
  }

  /**
   * 让所有子框架把正文推上来。各层只负责「转发请求 + 上报自己」，不在中间层攒数据，
   * 所以嵌套再深也只是一跳。
   * 每个框架先发一个很便宜的 hello：顶层按报到数等正文，读得慢的框架（深读要滚动）
   * 不会被提前收工；没有 content script 的框架不会报到，也就拖不住整次读取。
   */
  function waitForFrameText({ deep = false } = {}) {
    if (!IS_TOP_FRAME) return Promise.resolve([]);
    if (frameCollect && frameCollect.deep === deep) return frameCollect.promise;

    const id = newFrameId();
    const entries = [];
    const hellos = new Set();
    let settled = false;
    let quietTimer = 0;
    let hardTimer = 0;

    const collection = { id, entries, deep, promise: null };

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(quietTimer);
      clearTimeout(hardTimer);
      if (frameCollect === collection) frameCollect = null;
      collection.done(entries);
    };

    // 还有人没交正文就继续等；都交齐了再安静一小会儿，防止更深一层的框架还没报到
    const maybeFinish = () => {
      clearTimeout(quietTimer);
      if (hellos.size && entries.length < hellos.size) return;
      quietTimer = setTimeout(finish, FRAME_QUIET);
    };

    collection.hello = (order) => {
      hellos.add(order);
      maybeFinish();
    };
    collection.text = (frame) => {
      entries.push(frame);
      maybeFinish();
    };

    frameCollect = collection;
    collection.promise = new Promise((resolve) => {
      collection.done = resolve;
    });
    hardTimer = setTimeout(finish, deep ? FRAME_DEEP_BUDGET : FRAME_BUDGET);
    askChildFrames(id, 1, '', deep);
    maybeFinish();
    return collection.promise;
  }

  /** 按 DOM 顺序排：'0' < '0.1' < '1' */
  function compareFrameOrder(left, right) {
    const a = String(left.order || '').split('.').map(Number);
    const b = String(right.order || '').split('.').map(Number);
    for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
      const diff = (a[i] || 0) - (b[i] || 0);
      if (diff) return diff;
    }
    return 0;
  }

  /** 丢掉空的、太短的（导航 / 广告）和一字不差的重复（多层包装的同一份文档） */
  function pickFrames(frames) {
    const seen = new Set();
    const picked = [];
    for (const frame of frames.slice().sort(compareFrameOrder)) {
      const text = frame.text.trim();
      if (text.length < FRAME_MIN_TEXT) continue;
      // 只去掉完全相同的：开头一样不代表是同一份，分屏文档经常每屏都有同样的页眉
      if (seen.has(text)) continue;
      seen.add(text);
      picked.push({ ...frame, text });
    }
    return picked;
  }

  function composePageText(frames) {
    const parts = [];
    for (const frame of frames) {
      if (frame.depth === 0) {
        parts.push(frame.text);
        continue;
      }
      const source = frame.title && frame.title !== document.title ? `${frame.title}（${frame.url}）` : frame.url;
      parts.push(`—— 内嵌框架 ${source || '地址未知'} ——\n${frame.text}`);
    }
    return parts.join('\n\n').trim();
  }

  /** 顶层文档的正文：自己的 + 所有子框架的；子框架只报自己那一份 */
  async function readPage({ deep = false } = {}) {
    // 自己的深读和子框架的深读并行跑，别串成两倍时间
    const ownTask = frameSnapshot(0, '0', { deep });
    const childrenTask = IS_TOP_FRAME ? waitForFrameText({ deep }).then(pickFrames) : Promise.resolve([]);
    const [own, children] = await Promise.all([ownTask, childrenTask]);

    const frames = [...(own.text ? [own] : []), ...children];
    const text = composePageText(frames);

    return {
      title: document.title || '',
      url: location.href,
      text: text.slice(0, MAX_TEXT),
      truncated: text.length > MAX_TEXT,
      frameCount: frames.length,
      frames: frames.map((frame) => ({ url: frame.url, title: frame.title, chars: frame.text.length })),
    };
  }

  /** 选区：顶层有就直接用，没有再问子框架（焦点所在的框架优先） */
  async function readPageSelection() {
    const own = readSelection();
    if (own || !IS_TOP_FRAME) return { text: own };

    const frames = (await waitForFrameText()).slice().sort(compareFrameOrder);
    const focused = frames.find((frame) => frame.selection.trim() && frame.focused);
    if (focused) return { text: focused.selection };
    const first = frames.find((frame) => frame.selection.trim());
    return { text: first ? first.selection : '' };
  }

  function postToTop(payload) {
    try {
      window.top.postMessage({ [FRAME_TAG]: 1, ...payload }, '*');
    } catch {
      /* 顶层可能已经不在了 */
    }
  }

  /** 父框架在要正文：先报到（顶层才知道要等几个框架），再读、再回正文 */
  async function answerAsk(data) {
    const depth = Math.min(Math.max(Number(data.depth) || 1, 1), FRAME_MAX_DEPTH);
    const order = String(data.order ?? '');
    const deep = data.deep === true;
    postToTop({ kind: 'hello', id: data.id, order });
    askChildFrames(data.id, depth + 1, order, deep);
    try {
      const frame = await frameSnapshot(depth, order, { deep });
      postToTop({ kind: 'text', id: data.id, frame });
    } catch {
      /* 读不出来就当这个框架没有内容 */
    }
  }

  window.addEventListener('message', (event) => {
    const data = event.data;
    if (!data || typeof data !== 'object' || data[FRAME_TAG] !== 1) return;

    if (data.kind === 'ask') {
      if (!IS_TOP_FRAME) answerAsk(data);
      return;
    }

    if (!IS_TOP_FRAME || !frameCollect || frameCollect.id !== data.id) return;
    if (data.kind === 'hello') {
      frameCollect.hello(String(data.order ?? ''));
      return;
    }
    if (data.kind === 'text') {
      const frame = sanitizeFrame(data.frame);
      if (frame) frameCollect.text(frame);
    }
  });

  /* ---------------- 页面内查找 ---------------- */

  function findText(rawKeyword) {
    const keyword = String(rawKeyword ?? '').trim();
    clearMarks();
    hitMarks = [];
    if (!keyword) return { count: 0, hits: [] };

    ensureStyle();
    const matcher = new RegExp(escapeRegExp(keyword), 'gi');
    const nodes = collectTextNodes();
    const hits = [];

    for (const node of nodes) {
      const value = node.nodeValue;
      matcher.lastIndex = 0;
      if (!matcher.test(value)) continue;

      const fragment = document.createDocumentFragment();
      let cursor = 0;
      let match = null;
      matcher.lastIndex = 0;

      while ((match = matcher.exec(value)) !== null) {
        if (match.index > cursor) {
          fragment.append(document.createTextNode(value.slice(cursor, match.index)));
        }

        const mark = document.createElement('mark');
        mark.className = HIT_CLASS;
        mark.dataset.index = String(hitMarks.length);
        mark.textContent = match[0];
        fragment.append(mark);

        hitMarks.push(mark);
        if (hits.length < MAX_HITS) {
          hits.push({
            index: hitMarks.length - 1,
            snippet: value.slice(Math.max(0, match.index - 36), match.index + match[0].length + 36).trim(),
            offset: match.index,
          });
        }

        cursor = match.index + match[0].length;
        if (match[0].length === 0) matcher.lastIndex += 1;
      }

      if (cursor < value.length) fragment.append(document.createTextNode(value.slice(cursor)));
      node.replaceWith(fragment);
    }

    return { count: hitMarks.length, hits };
  }

  function focusMatch(rawIndex) {
    const mark = hitMarks[Number(rawIndex)];
    if (!mark) return { ok: false, error: '找不到这个命中' };

    mark.scrollIntoView({ block: 'center', behavior: 'smooth' });
    clearTimeout(flashTimer);
    for (const item of hitMarks) item.classList.remove(FLASH_CLASS);
    mark.classList.add(FLASH_CLASS);
    flashTimer = setTimeout(() => mark.classList.remove(FLASH_CLASS), 1600);
    return { ok: true };
  }

  function clearMarks() {
    const removed = hitMarks.length;
    const parents = new Set();
    for (const mark of hitMarks) {
      const parent = mark.parentNode;
      if (!parent) continue;
      parents.add(parent);
      mark.replaceWith(document.createTextNode(mark.textContent ?? ''));
    }
    for (const parent of parents) parent.normalize?.();
    hitMarks = [];
    return removed;
  }

  /* ---------------- 工具 ---------------- */

  function collectTextNodes() {
    const blocked = `script, style, noscript, textarea, select, option, mark.${HIT_CLASS}, [contenteditable="true"], [contenteditable=""]`;
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
        const host = node.parentElement;
        if (!host || host.closest(blocked)) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });

    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    return nodes;
  }

  function escapeRegExp(text) {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  /* ---------------- Markdown 页面识别与整页预览 ---------------- */

  function detectMarkdown({ fresh = false } = {}) {
    // 正在整页预览时，页面原文被藏起来了，直接沿用渲染时的源码
    if (previewState?.active && previewState.source) {
      return {
        isMarkdown: true,
        reason: 'preview',
        signals: 0,
        title: document.title || '',
        url: location.href,
        source: previewState.source.slice(0, MAX_MARKDOWN),
      };
    }

    // 面板挂载和首次 show 会连着问两次，同一页面短时间内复用结果；手动「读取页面」传 fresh 跳过缓存
    const cacheKey = location.href;
    if (!fresh && markdownCache && markdownCache.key === cacheKey && Date.now() - markdownCache.at < MARKDOWN_CACHE_TTL) {
      return markdownCache.info;
    }

    const url = location.href.split(/[?#]/)[0];
    const byUrl = /\.(md|markdown|mdown|mkd|mdx)$/i.test(url);
    const byType = /markdown/i.test(document.contentType || '');
    const pre = document.querySelector('pre');
    // 普通文章页会有大量 <p>/<article>，Markdown 原文页基本只有一坨文本
    const plainPage = document.querySelectorAll('p, article, section, blockquote').length <= 2;

    /*
     * innerText 会强制整页布局，大页面上动辄几百毫秒；只在这两种情况下取：
     *   - 有 <pre>：直接 textContent，换行天然保留
     *   - 没有段落结构的纯文本页：内容本来就很少，innerText 很便宜，且能保留换行
     * 普通文章页不可能是 Markdown 原文，不用再费劲取全文。
     */
    let source = '';
    if (pre) source = String(pre.textContent || '').trim();
    else if (plainPage) source = String(document.body?.innerText || document.body?.textContent || '').trim();
    else if (byUrl || byType) source = String(document.body?.textContent || '').trim();

    const signals = markdownScore(source);
    const heuristic = plainPage && signals >= 3 && source.length > 40;

    const isMarkdown = byUrl || byType || heuristic;
    const info = {
      isMarkdown,
      reason: byUrl ? 'url' : byType ? 'content-type' : heuristic ? 'heuristic' : '',
      signals,
      title: document.title || '',
      url: location.href,
      source: isMarkdown ? source.slice(0, MAX_MARKDOWN) : '',
    };
    markdownCache = { key: cacheKey, at: Date.now(), info };
    return info;
  }

  function markdownScore(text) {
    const signals = new Set();
    // 只看开头一段：识别信号不需要扫全文，超大页面也不至于卡住
    for (const line of String(text).slice(0, 20_000).split('\n').slice(0, 400)) {
      if (/^ {0,3}#{1,6}[ \t]+\S/.test(line)) signals.add('heading');
      else if (/^ {0,3}(`{3,}|~{3,})/.test(line)) signals.add('fence');
      else if (/^ {0,3}[-*+][ \t]+\S/.test(line)) signals.add('bullet');
      else if (/^ {0,3}\d+[.)][ \t]+\S/.test(line)) signals.add('ordered');
      else if (/^ {0,3}>[ \t]?/.test(line)) signals.add('quote');
      else if (/^[ \t]*\|.*\|[ \t]*$/.test(line)) signals.add('table');
      else if (/\[[^\]\n]+\]\([^)\n]+\)/.test(line)) signals.add('link');
      else if (/\*\*[^*\n]+\*\*/.test(line)) signals.add('strong');
    }
    return signals.size;
  }

  /** 把渲染好的 HTML 覆盖到页面上；原文只是隐藏，随时可以切回去 */
  function renderPagePreview({ html, source, title } = {}) {
    const markup = String(html ?? '');
    if (!markup) return { rendered: false, active: false, error: '没有可预览的内容' };

    ensurePreviewStyle();
    ensurePreviewBar();
    // 重新渲染时先卸掉旧的一份，避免页面上叠出两个预览 host
    if (previewState?.host) hidePreviewHost();
    previewState = {
      html: markup,
      source: String(source ?? ''),
      title: title || document.title || '',
      host: null,
      hidden: [],
      active: false,
    };

    showPreviewHost();
    setBarMode(true);
    notifyPanel();
    return { rendered: true, active: true, title: previewState.title };
  }

  function showPreviewHost() {
    if (!previewState || previewState.host) return;

    const host = document.createElement('div');
    host.id = PREVIEW_HOST_ID;
    host.innerHTML = `<article class="aih-md-article">${previewState.html}</article>`;

    const hidden = [];
    for (const child of Array.from(document.body.children)) {
      if (child === host || child.id === PREVIEW_BAR_ID || child.id === OUTLINE_ID) continue;
      if (/^(SCRIPT|STYLE|LINK|META|TEMPLATE|NOSCRIPT)$/.test(child.tagName)) continue;
      hidden.push([child, child.style.display]);
      child.style.display = 'none';
    }

    document.body.append(host);
    previewState.host = host;
    previewState.hidden = hidden;
    previewState.active = true;
    syncPageOutline();
    window.scrollTo({ top: 0, behavior: 'auto' });
  }

  function hidePreviewHost() {
    if (!previewState?.host) return false;
    previewState.host.remove();
    for (const [el, display] of previewState.hidden) el.style.display = display;
    previewState.host = null;
    previewState.hidden = [];
    previewState.active = false;
    hidePageOutline();
    return true;
  }

  /** 切回原文，但保留浮动条，方便再切回来 */
  function restorePagePreview() {
    const restored = hidePreviewHost();
    setBarMode(false);
    notifyPanel();
    return { restored, active: false };
  }

  /** 浮动条上的开关：预览 ⇄ 原文 */
  function togglePagePreview() {
    if (!previewState?.html) return { rendered: false, active: false, error: '没有可预览的内容' };

    if (previewState.active) {
      hidePreviewHost();
      setBarMode(false);
    } else {
      showPreviewHost();
      setBarMode(true);
    }

    notifyPanel();
    return { rendered: Boolean(previewState.active), active: Boolean(previewState.active) };
  }

  function ensurePreviewBar() {
    const existing = document.getElementById(PREVIEW_BAR_ID);
    if (existing) return existing;

    const bar = document.createElement('div');
    bar.id = PREVIEW_BAR_ID;
    bar.dataset.mode = 'idle';
    bar.innerHTML = `
      <span class="aih-md-label">MD 预览</span>
      <button type="button" class="aih-md-btn" data-aih-toggle>预览</button>
      <button type="button" class="aih-md-close" data-aih-close title="关闭">✕</button>
    `;
    bar.querySelector('[data-aih-toggle]').addEventListener('click', () => togglePagePreview());
    bar.querySelector('[data-aih-close]').addEventListener('click', () => closePreviewBar());
    document.body.append(bar);
    return bar;
  }

  function setBarMode(active) {
    const bar = document.getElementById(PREVIEW_BAR_ID);
    if (!bar) return;
    bar.dataset.mode = active ? 'preview' : 'idle';
    const button = bar.querySelector('[data-aih-toggle]');
    if (button) button.textContent = active ? '还原原文' : '预览';
  }

  function closePreviewBar() {
    hidePreviewHost();
    hidePageOutline();
    document.getElementById(PREVIEW_BAR_ID)?.remove();
    if (previewState) previewState.active = false;
    notifyPanel();
    return { closed: true, active: false };
  }

  function previewStatus() {
    return {
      active: Boolean(previewState?.active),
      hasSource: Boolean(previewState?.html),
    };
  }

  /* ---------------- 整页预览的悬浮大纲 ---------------- */

  function loadOutlinePrefs() {
    try {
      chrome.storage.local.get(OUTLINE_STORAGE_KEY, (result) => {
        const saved = result?.[OUTLINE_STORAGE_KEY];
        if (saved && typeof saved === 'object') {
          if (Number.isFinite(Number(saved.right))) outlinePrefs.right = Number(saved.right);
          if (Number.isFinite(Number(saved.top))) outlinePrefs.top = Number(saved.top);
          outlinePrefs.collapsed = Boolean(saved.collapsed);
        }
        outlinePrefsLoaded = true;
        if (pageOutline) applyOutlineState();
      });
    } catch {
      outlinePrefsLoaded = true;
    }
  }

  function saveOutlinePrefs() {
    if (!outlinePrefsLoaded) return;
    clearTimeout(outlineSaveTimer);
    outlineSaveTimer = setTimeout(() => {
      try {
        const pending = chrome.storage.local.set({
          [OUTLINE_STORAGE_KEY]: {
            right: outlinePrefs.right,
            top: outlinePrefs.top,
            collapsed: outlinePrefs.collapsed,
          },
        });
        if (pending && typeof pending.catch === 'function') pending.catch(() => {});
      } catch {
        /* 存储不可用时只丢失位置记忆，不影响大纲本身 */
      }
    }, 250);
  }

  function ensurePageOutline() {
    if (pageOutline) return pageOutline;

    const root = document.createElement('div');
    root.id = OUTLINE_ID;
    root.hidden = true;
    root.dataset.collapsed = String(Boolean(outlinePrefs.collapsed));
    root.innerHTML = `
      <div class="aih-ol-panel">
        <div class="aih-ol-head">
          <svg class="aih-ol-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 6h13M8 12h13M8 18h9M3 6h.01M3 12h.01M3 18h.01"/></svg>
          <span class="aih-ol-label">大纲</span>
          <span class="aih-ol-count"></span>
          <button type="button" class="aih-ol-collapse" title="收起大纲" aria-label="收起大纲">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 18l-6-6 6-6"/></svg>
          </button>
        </div>
        <div class="aih-ol-body"></div>
      </div>
      <button type="button" class="aih-ol-toggle" title="展开大纲" aria-label="展开大纲">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 6h13M8 12h13M8 18h9M3 6h.01M3 12h.01M3 18h.01"/></svg>
      </button>
    `;
    document.body.append(root);

    const api = {
      root,
      panel: root.querySelector('.aih-ol-panel'),
      head: root.querySelector('.aih-ol-head'),
      body: root.querySelector('.aih-ol-body'),
      count: root.querySelector('.aih-ol-count'),
      toggle: root.querySelector('.aih-ol-toggle'),
      items: [],
      active: null,
      collapsed: Boolean(outlinePrefs.collapsed),
      drag: null,
    };
    pageOutline = api;

    api.toggle.setAttribute('aria-expanded', String(!api.collapsed));
    root.querySelector('.aih-ol-collapse').addEventListener('click', () => setOutlineCollapsed(true));
    api.toggle.addEventListener('click', () => setOutlineCollapsed(false));
    api.head.addEventListener('pointerdown', (event) => startOutlineDrag(event, api));
    api.head.addEventListener('dblclick', (event) => {
      if (!event.target.closest('button')) setOutlineCollapsed(true);
    });

    window.addEventListener(
      'scroll',
      () => {
        if (isOutlineVisible()) scheduleOutlineSpy();
      },
      { passive: true },
    );
    window.addEventListener('resize', () => {
      if (!isOutlineVisible()) return;
      applyOutlineSize();
      placeOutline();
      spyOutline();
    });

    return api;
  }

  function isOutlineVisible() {
    return Boolean(pageOutline && pageOutline.root.isConnected && !pageOutline.root.hidden);
  }

  function applyOutlineState() {
    const api = pageOutline;
    if (!api) return;
    api.collapsed = Boolean(outlinePrefs.collapsed);
    api.root.dataset.collapsed = String(api.collapsed);
    api.toggle.setAttribute('aria-expanded', String(!api.collapsed));
    applyOutlineSize();
    placeOutline();
    spyOutline();
  }

  function applyOutlineSize() {
    const api = pageOutline;
    if (!api || api.root.hidden) return;
    if (api.collapsed) {
      api.panel.style.maxHeight = '';
      return;
    }
    const room = Math.max(180, Math.min(window.innerHeight - 96, 560));
    api.panel.style.maxHeight = `${room}px`;
  }

  function placeOutline() {
    const api = pageOutline;
    if (!api || api.root.hidden) return;
    const width = api.root.offsetWidth;
    const height = api.root.offsetHeight;
    const maxRight = Math.max(OUTLINE_MARGIN, window.innerWidth - width - OUTLINE_MARGIN);
    const maxTop = Math.max(OUTLINE_MARGIN, window.innerHeight - height - OUTLINE_MARGIN);
    const right = clampNumber(outlinePrefs.right ?? OUTLINE_DEFAULT_RIGHT, OUTLINE_MARGIN, maxRight);
    const top = clampNumber(outlinePrefs.top ?? OUTLINE_DEFAULT_TOP, OUTLINE_MARGIN, maxTop);
    api.root.style.right = `${Math.round(right)}px`;
    api.root.style.top = `${Math.round(top)}px`;
  }

  /** 把当前实际显示的位置记为新的期望位置（拖动结束时调用） */
  function commitOutlinePosition() {
    const api = pageOutline;
    if (!api || api.root.hidden) return;
    const rect = api.root.getBoundingClientRect();
    outlinePrefs.right = window.innerWidth - rect.right;
    outlinePrefs.top = rect.top;
  }

  function setOutlineCollapsed(next) {
    const api = pageOutline;
    if (!api) return;
    api.collapsed = Boolean(next);
    api.root.dataset.collapsed = String(api.collapsed);
    api.toggle.setAttribute('aria-expanded', String(!api.collapsed));
    outlinePrefs.collapsed = api.collapsed;
    applyOutlineSize();
    placeOutline();
    if (!api.collapsed) spyOutline();
    saveOutlinePrefs();
  }

  function syncPageOutline() {
    const headings = collectOutlineHeadings();
    const api = ensurePageOutline();
    if (!headings.length) {
      api.root.hidden = true;
      api.items = [];
      api.body.replaceChildren();
      api.count.textContent = '';
      return;
    }

    const unchanged =
      headings.length === api.items.length && headings.every((heading, index) => heading === api.items[index].heading);
    if (!unchanged) {
      const levels = headings.map((heading) => Number(heading.tagName.slice(1)));
      const minLevel = Math.min(...levels);
      api.body.replaceChildren();
      api.items = headings.map((heading, index) => {
        const node = document.createElement('button');
        node.type = 'button';
        node.className = 'aih-ol-item';
        node.dataset.level = String(levels[index]);
        node.style.paddingLeft = `${10 + Math.min(4, levels[index] - minLevel) * 12}px`;
        node.title = heading.textContent.trim();
        const text = document.createElement('span');
        text.className = 'aih-ol-text';
        text.textContent = heading.textContent.trim();
        node.append(text);
        node.addEventListener('click', () => jumpToHeading(heading));
        api.body.append(node);
        return { node, heading };
      });
      api.count.textContent = String(api.items.length);
      api.active = null;
      api.body.scrollTop = 0;
    }

    api.root.hidden = false;
    api.collapsed = Boolean(outlinePrefs.collapsed);
    api.root.dataset.collapsed = String(api.collapsed);
    api.toggle.setAttribute('aria-expanded', String(!api.collapsed));
    applyOutlineSize();
    placeOutline();
    spyOutline();
  }

  function hidePageOutline() {
    if (!pageOutline) return;
    endOutlineDrag();
    pageOutline.root.hidden = true;
    pageOutline.root.classList.remove('is-dragging');
  }

  function collectOutlineHeadings() {
    const host = document.getElementById(PREVIEW_HOST_ID);
    const scope = host?.querySelector('.aih-md-article');
    if (!scope) return [];
    return Array.from(scope.querySelectorAll('h1, h2, h3, h4, h5, h6')).filter((heading) => heading.textContent.trim());
  }

  function jumpToHeading(heading) {
    outlineJumpLock = performance.now() + 700;
    setActiveOutline(heading);
    const rect = heading.getBoundingClientRect();
    const top = window.scrollY + rect.top - 28;
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    window.scrollTo({ top: Math.max(0, top), behavior: reduce ? 'auto' : 'smooth' });
  }

  function scheduleOutlineSpy() {
    if (outlineSpyFrame) return;
    outlineSpyFrame = requestAnimationFrame(() => {
      outlineSpyFrame = 0;
      spyOutline();
    });
  }

  function spyOutline() {
    const api = pageOutline;
    if (!api || !isOutlineVisible() || !api.items.length) return;
    // 刚点了目录：等平滑滚动结束再交回给滚动监听
    if (performance.now() < outlineJumpLock) return;

    let index = 0;
    const doc = document.documentElement;
    if (window.scrollY + window.innerHeight >= doc.scrollHeight - 2) {
      index = api.items.length - 1;
    } else {
      const line = 28;
      for (let i = 0; i < api.items.length; i += 1) {
        if (api.items[i].heading.getBoundingClientRect().top <= line) index = i;
        else break;
      }
    }

    setActiveOutline(api.items[index].heading);
  }

  function setActiveOutline(heading) {
    const api = pageOutline;
    if (!api || !heading || heading === api.active) return;
    api.active = heading;
    for (const item of api.items) {
      const on = item.heading === api.active;
      item.node.classList.toggle('is-active', on);
      if (on) item.node.setAttribute('aria-current', 'true');
      else item.node.removeAttribute('aria-current');
    }

    if (api.collapsed) return;
    const current = api.items.find((item) => item.heading === heading);
    if (!current) return;
    const bodyRect = api.body.getBoundingClientRect();
    const nodeRect = current.node.getBoundingClientRect();
    if (nodeRect.top < bodyRect.top) api.body.scrollTop -= bodyRect.top - nodeRect.top;
    else if (nodeRect.bottom > bodyRect.bottom) api.body.scrollTop += nodeRect.bottom - bodyRect.bottom;
  }

  function startOutlineDrag(event, api) {
    if (event.target.closest('button')) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    if (api.root.hidden) return;

    event.preventDefault();
    // 从当前实际显示的位置开始拖，避免窄窗口下被临时夹取后出现死区
    const rect = api.root.getBoundingClientRect();
    api.drag = {
      pointerId: event.pointerId,
      clientX: event.clientX,
      clientY: event.clientY,
      right: window.innerWidth - rect.right,
      top: rect.top,
      moved: false,
    };
    api.root.classList.add('is-dragging');
    try {
      api.head.setPointerCapture(event.pointerId);
    } catch {
      /* 指针已失效时仍能拖，只是移出窗口会断 */
    }
    window.addEventListener('pointermove', onOutlineDragMove);
    window.addEventListener('pointerup', onOutlineDragEnd);
    window.addEventListener('pointercancel', onOutlineDragEnd);
  }

  function onOutlineDragMove(event) {
    const api = pageOutline;
    if (!api?.drag || event.pointerId !== api.drag.pointerId) return;
    const dx = event.clientX - api.drag.clientX;
    const dy = event.clientY - api.drag.clientY;
    if (!api.drag.moved && Math.abs(dx) < 3 && Math.abs(dy) < 3) return;
    api.drag.moved = true;
    // 往右拖 → 离右边缘更近；placeOutline() 会夹回视口内
    outlinePrefs.right = api.drag.right - dx;
    outlinePrefs.top = api.drag.top + dy;
    placeOutline();
  }

  function onOutlineDragEnd(event) {
    const api = pageOutline;
    if (!api?.drag || event.pointerId !== api.drag.pointerId) return;
    const moved = api.drag.moved;
    endOutlineDrag();
    if (moved) {
      commitOutlinePosition();
      saveOutlinePrefs();
    }
  }

  function endOutlineDrag() {
    const api = pageOutline;
    if (!api?.drag) return;
    const pointerId = api.drag.pointerId;
    api.drag = null;
    api.root.classList.remove('is-dragging');
    window.removeEventListener('pointermove', onOutlineDragMove);
    window.removeEventListener('pointerup', onOutlineDragEnd);
    window.removeEventListener('pointercancel', onOutlineDragEnd);
    try {
      api.head.releasePointerCapture(pointerId);
    } catch {
      /* ignore */
    }
  }

  function clampNumber(value, min, max) {
    const number = Number.isFinite(Number(value)) ? Number(value) : min;
    return Math.min(Math.max(number, min), Math.max(min, max));
  }

  /** 面板如果开着，把状态同步过去，按钮文案才能跟着变 */
  function notifyPanel() {
    try {
      const result = chrome.runtime.sendMessage({ type: 'page.preview-changed', active: Boolean(previewState?.active) });
      if (result && typeof result.catch === 'function') result.catch(() => {});
    } catch {
      /* 没有接收方时忽略 */
    }
  }

  function ensurePreviewStyle() {
    if (document.getElementById(PREVIEW_STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = PREVIEW_STYLE_ID;
    style.textContent = `
      #${PREVIEW_HOST_ID} {
        position: relative;
        box-sizing: border-box;
        min-height: 100vh;
        margin: 0;
        padding: 64px 24px 96px;
        background: #ffffff;
        color: #1b1f2a;
        font: 16px/1.8 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
        -webkit-font-smoothing: antialiased;
      }
      #${PREVIEW_HOST_ID} .aih-md-article { max-width: 780px; margin: 0 auto; }
      #${PREVIEW_HOST_ID} h1 { margin: 30px 0 14px; font-size: 30px; line-height: 1.35; }
      #${PREVIEW_HOST_ID} h2 { margin: 26px 0 12px; font-size: 23px; line-height: 1.4; }
      #${PREVIEW_HOST_ID} h3 { margin: 22px 0 10px; font-size: 18px; }
      #${PREVIEW_HOST_ID} h4 { margin: 18px 0 8px; font-size: 16px; }
      #${PREVIEW_HOST_ID} p { margin: 0 0 14px; }
      #${PREVIEW_HOST_ID} a { color: #3d5afe; text-decoration: none; }
      #${PREVIEW_HOST_ID} a:hover { text-decoration: underline; }
      #${PREVIEW_HOST_ID} ul,
      #${PREVIEW_HOST_ID} ol { margin: 10px 0; padding-left: 26px; }
      #${PREVIEW_HOST_ID} li { margin: 5px 0; }
      #${PREVIEW_HOST_ID} li.task-item { list-style: none; margin-left: -20px; }
      #${PREVIEW_HOST_ID} .task-box { color: #4d6bfe; }
      #${PREVIEW_HOST_ID} blockquote {
        margin: 14px 0;
        padding: 8px 16px;
        border-left: 3px solid #4d6bfe;
        background: #f4f6ff;
        color: #4b5262;
      }
      #${PREVIEW_HOST_ID} blockquote p:last-child { margin-bottom: 0; }
      #${PREVIEW_HOST_ID} code.inline {
        padding: 2px 6px;
        border-radius: 5px;
        background: #f1f3f8;
        font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
        font-size: 0.9em;
      }
      #${PREVIEW_HOST_ID} pre.code {
        margin: 14px 0;
        padding: 14px 16px;
        overflow-x: auto;
        border: 1px solid #e6e8f0;
        border-radius: 10px;
        background: #f6f7fb;
      }
      #${PREVIEW_HOST_ID} pre.code code {
        font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
        font-size: 13px;
        line-height: 1.65;
        white-space: pre;
      }
      #${PREVIEW_HOST_ID} pre.code[data-lang] { padding-top: 26px; position: relative; }
      #${PREVIEW_HOST_ID} pre.code[data-lang]::before {
        content: attr(data-lang);
        position: absolute;
        top: 6px;
        left: 16px;
        color: #98a0b0;
        font-size: 11px;
        letter-spacing: 0.04em;
        text-transform: uppercase;
      }
      #${PREVIEW_HOST_ID} .table-wrap { margin: 14px 0; overflow-x: auto; }
      #${PREVIEW_HOST_ID} table { width: 100%; border-collapse: collapse; font-size: 14px; }
      #${PREVIEW_HOST_ID} th,
      #${PREVIEW_HOST_ID} td { padding: 7px 10px; border: 1px solid #e2e5ee; text-align: left; vertical-align: top; }
      #${PREVIEW_HOST_ID} th { background: #f6f7fb; }
      #${PREVIEW_HOST_ID} img { max-width: 100%; border-radius: 8px; }
      #${PREVIEW_HOST_ID} hr { margin: 24px 0; border: 0; border-top: 1px solid #e6e8f0; }
      #${PREVIEW_BAR_ID} {
        position: fixed;
        top: 16px;
        right: 16px;
        z-index: 2147483646;
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 6px 8px 6px 12px;
        border-radius: 999px;
        background: rgba(25, 28, 36, 0.92);
        color: #fff;
        box-shadow: 0 6px 20px rgba(0, 0, 0, 0.28);
        font: 12px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      }
      #${PREVIEW_BAR_ID} .aih-md-label { opacity: 0.75; letter-spacing: 0.04em; }
      #${PREVIEW_BAR_ID} .aih-md-btn {
        padding: 5px 12px;
        border: 0;
        border-radius: 999px;
        background: #4d6bfe;
        color: #fff;
        font: inherit;
        cursor: pointer;
      }
      #${PREVIEW_BAR_ID} .aih-md-btn:hover { background: #3a56e0; }
      #${PREVIEW_BAR_ID}[data-mode="idle"] .aih-md-btn { background: #4b5563; }
      #${PREVIEW_BAR_ID}[data-mode="idle"] .aih-md-btn:hover { background: #374151; }
      #${PREVIEW_BAR_ID} .aih-md-close {
        display: grid;
        place-items: center;
        width: 22px;
        height: 22px;
        padding: 0;
        border: 0;
        border-radius: 50%;
        background: rgba(255, 255, 255, 0.12);
        color: #fff;
        font-size: 11px;
        line-height: 1;
        cursor: pointer;
      }
      #${PREVIEW_BAR_ID} .aih-md-close:hover { background: rgba(255, 255, 255, 0.24); }

      /* 整页预览时浮在页面右侧的大纲 */
      #${OUTLINE_ID} {
        position: fixed;
        top: ${OUTLINE_DEFAULT_TOP}px;
        right: ${OUTLINE_DEFAULT_RIGHT}px;
        z-index: 2147483645;
        box-sizing: border-box;
        width: min(248px, calc(100vw - 24px));
        color: #3b4252;
        font: 12px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
        user-select: none;
        -webkit-user-select: none;
      }
      #${OUTLINE_ID} * { box-sizing: border-box; }
      #${OUTLINE_ID}[hidden] { display: none; }
      #${OUTLINE_ID}[data-collapsed="true"] { width: auto; }
      #${OUTLINE_ID} .aih-ol-panel {
        display: flex;
        flex-direction: column;
        width: 100%;
        overflow: hidden;
        border: 1px solid #e2e6ef;
        border-radius: 12px;
        background: rgba(255, 255, 255, 0.96);
        box-shadow: 0 12px 36px rgba(15, 23, 42, 0.16);
        backdrop-filter: blur(10px);
        animation: aih-ol-in 0.14s ease-out;
      }
      #${OUTLINE_ID}.is-dragging .aih-ol-panel { box-shadow: 0 18px 44px rgba(15, 23, 42, 0.24); }
      #${OUTLINE_ID} .aih-ol-head {
        display: flex;
        flex: none;
        align-items: center;
        gap: 6px;
        padding: 6px 6px 6px 10px;
        border-bottom: 1px solid #edf0f6;
        color: #5b6272;
        font-weight: 600;
        letter-spacing: 0.02em;
        cursor: grab;
        touch-action: none;
      }
      #${OUTLINE_ID}.is-dragging .aih-ol-head { cursor: grabbing; }
      #${OUTLINE_ID} .aih-ol-icon { flex: none; width: 13px; height: 13px; opacity: 0.8; }
      #${OUTLINE_ID} .aih-ol-label { flex: 1; min-width: 0; white-space: nowrap; }
      #${OUTLINE_ID} .aih-ol-count {
        padding: 0 5px;
        border-radius: 999px;
        background: #eef1f8;
        color: #8b92a1;
        font-size: 10px;
        font-weight: 500;
        font-variant-numeric: tabular-nums;
      }
      #${OUTLINE_ID} .aih-ol-collapse {
        display: grid;
        place-items: center;
        width: 20px;
        height: 20px;
        margin: 0;
        padding: 0;
        border: 0;
        border-radius: 5px;
        background: transparent;
        color: #98a0af;
        font: inherit;
        cursor: pointer;
        -webkit-appearance: none;
        appearance: none;
      }
      #${OUTLINE_ID} .aih-ol-collapse:hover { background: #f0f2f8; color: #3b4252; }
      #${OUTLINE_ID} .aih-ol-collapse svg { width: 13px; height: 13px; }
      #${OUTLINE_ID} .aih-ol-body {
        flex: 0 1 auto;
        min-height: 0;
        overflow-y: auto;
        overscroll-behavior: contain;
        padding: 4px 0 6px;
        scrollbar-width: thin;
      }
      #${OUTLINE_ID} .aih-ol-item {
        display: block;
        width: 100%;
        margin: 0;
        padding: 4px 10px 4px 10px;
        border: 0;
        border-left: 2px solid transparent;
        background: transparent;
        color: #5a6272;
        font: inherit;
        text-align: left;
        cursor: pointer;
        -webkit-appearance: none;
        appearance: none;
        transition: background 0.12s, color 0.12s;
      }
      #${OUTLINE_ID} .aih-ol-item:hover { background: #f3f5fb; color: #222735; }
      #${OUTLINE_ID} .aih-ol-item.is-active {
        border-left-color: #4d6bfe;
        background: #eef1ff;
        color: #3d5afe;
        font-weight: 600;
      }
      #${OUTLINE_ID} .aih-ol-text {
        display: block;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      #${OUTLINE_ID} .aih-ol-toggle {
        display: grid;
        place-items: center;
        width: 36px;
        height: 36px;
        margin: 0;
        padding: 0;
        border: 1px solid #e2e6ef;
        border-radius: 50%;
        background: rgba(255, 255, 255, 0.96);
        box-shadow: 0 4px 14px rgba(15, 23, 42, 0.14);
        color: #5b6272;
        font: inherit;
        cursor: pointer;
        -webkit-appearance: none;
        appearance: none;
        transition: background 0.15s, color 0.15s, transform 0.15s;
      }
      #${OUTLINE_ID} .aih-ol-toggle:hover { background: #fff; color: #3d5afe; transform: scale(1.06); }
      #${OUTLINE_ID} .aih-ol-toggle svg { width: 16px; height: 16px; }
      #${OUTLINE_ID}[data-collapsed="false"] .aih-ol-toggle,
      #${OUTLINE_ID}[data-collapsed="true"] .aih-ol-panel { display: none; }
      @keyframes aih-ol-in {
        from { opacity: 0; transform: translateY(-3px) scale(0.98); }
      }
      @media (prefers-reduced-motion: reduce) {
        #${OUTLINE_ID} .aih-ol-panel { animation: none; }
        #${OUTLINE_ID} .aih-ol-toggle { transition: none; }
      }

      @media (prefers-color-scheme: dark) {
        #${PREVIEW_HOST_ID} { background: #14161b; color: #e8eaf1; }
        #${PREVIEW_HOST_ID} a { color: #8ba3ff; }
        #${PREVIEW_HOST_ID} blockquote { background: #1d2130; color: #a9b0c0; }
        #${PREVIEW_HOST_ID} code.inline { background: #232732; }
        #${PREVIEW_HOST_ID} pre.code { background: #1b1f27; border-color: #2b303c; }
        #${PREVIEW_HOST_ID} th { background: #1b1f27; }
        #${PREVIEW_HOST_ID} th,
        #${PREVIEW_HOST_ID} td { border-color: #2b303c; }
        #${OUTLINE_ID} .aih-ol-panel { background: rgba(24, 27, 35, 0.96); border-color: #343a49; box-shadow: 0 14px 38px rgba(0, 0, 0, 0.5); }
        #${OUTLINE_ID} .aih-ol-head { border-color: #2b3140; color: #aeb5c4; }
        #${OUTLINE_ID} .aih-ol-count { background: #2a3040; color: #8b92a2; }
        #${OUTLINE_ID} .aih-ol-collapse { color: #8b92a2; }
        #${OUTLINE_ID} .aih-ol-collapse:hover { background: #2a3040; color: #e8eaf1; }
        #${OUTLINE_ID} .aih-ol-item { color: #aeb5c4; }
        #${OUTLINE_ID} .aih-ol-item:hover { background: #242a38; color: #eef1f7; }
        #${OUTLINE_ID} .aih-ol-item.is-active { border-left-color: #7d95ff; background: #202844; color: #8fa4ff; }
        #${OUTLINE_ID} .aih-ol-toggle { background: rgba(24, 27, 35, 0.96); border-color: #343a49; color: #cfd5e2; box-shadow: 0 4px 14px rgba(0, 0, 0, 0.5); }
        #${OUTLINE_ID} .aih-ol-toggle:hover { background: #242a38; color: #8fa4ff; }
      }
    `;
    (document.head || document.documentElement).append(style);
  }

  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
      mark.${HIT_CLASS} {
        background: #ffe066;
        color: inherit;
        border-radius: 2px;
        padding: 0 1px;
        transition: outline-color 0.2s;
        outline: 2px solid transparent;
      }
      mark.${HIT_CLASS}.${FLASH_CLASS} {
        outline-color: #4d6bfe;
        background: #c8d6ff;
      }
      @media (prefers-color-scheme: dark) {
        mark.${HIT_CLASS} { background: #b8a02e; color: #111; }
        mark.${HIT_CLASS}.${FLASH_CLASS} { background: #7c92ff; color: #fff; }
      }
    `;
    (document.head || document.documentElement).append(style);
  }
})();

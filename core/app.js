/**
 * app.js —— 外壳与路由
 *
 * 顶部的功能按钮就是 modules/ 下的模块，一一对应 modules/<id>/module.js。
 * 每个模块只暴露 mount(root, ctx)，返回 { show, hide }。
 * 新增一个 Tab 只需要：加目录 + 在 MODULES 里加一行。
 */

import { h, clear, toast } from './dom.js';
import * as store from './store.js';
import * as hub from './hub.js';
import * as page from './page.js';
import { parseShortcut, shortcutMatches } from './shortcut.js';

/* ---------------- 侧边栏开关 ---------------- */

let panelShortcut = parseShortcut(store.effectiveShortcut(undefined));

function closePanelPage() {
  try {
    window.close();
  } catch {
    /* 交给下面的兜底 */
  }
  // window.close() 被浏览器拦下时，退回到禁用当前标签页的面板
  setTimeout(async () => {
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tab?.id) await chrome.sidePanel.setOptions({ tabId: tab.id, enabled: false });
    } catch {
      /* 标签页已经关掉 */
    }
  }, 150);
}

/*
 * sidePanel 没有 close() API：后台确认面板已打开后发消息过来，
 * 由面板页自己关闭。带 windowId 时只关当前窗口的面板。
 */
chrome.runtime.onMessage.addListener((message) => {
  if (message?.type !== 'assistant.closePanel') return;
  if (!message.windowId) {
    closePanelPage();
    return;
  }
  try {
    chrome.windows.getCurrent((win) => {
      if (win?.id === message.windowId) closePanelPage();
    });
  } catch {
    /* 拿不到窗口信息时交给后台的兜底逻辑 */
  }
});

/*
 * 焦点在侧边栏里时 content script 收不到按键，这里自己匹配一次；
 * 否则 Ctrl+P 会落到浏览器的打印命令上。
 */
window.addEventListener(
  'keydown',
  (event) => {
    if (!event.isTrusted || event.defaultPrevented || event.isComposing || event.repeat) return;
    if (!shortcutMatches(panelShortcut, event)) return;
    event.preventDefault();
    event.stopPropagation();
    closePanelPage();
  },
  true,
);

const MODULES = [
  { id: 'chat', label: '会话', title: '和 AI 对话', load: () => import('../modules/chat/module.js') },
  { id: 'search', label: '搜索', title: '网页搜索 / 页面内查找', load: () => import('../modules/search/module.js') },
  { id: 'en', label: 'EN', title: '中英互译 / 英文精读', load: () => import('../modules/en/module.js') },
  { id: 'markdown', label: 'MD 预览', title: 'Markdown 预览', load: () => import('../modules/markdown/module.js') },
];

// 「翻译」和「English」已经合并成 EN：旧存档里的 lastTab / 预热提示直接映射过去
const LEGACY_TABS = { translate: 'en', english: 'en' };

function normalizeTabId(id) {
  return LEGACY_TABS[id] ?? id;
}

/*
 * core/preload.js 在解析 HTML 时同步读这个 key，提前把首屏模块的 js/css 拉起来。
 * localStorage 是唯一能同步读到「上次用哪个 Tab」的地方，所以只放这一个提示；
 * Tab 归属仍然以 chrome.storage 里的设置 / 交接数据为准。
 */
const BOOT_HINT_KEY = 'assistant.bootHint';

function readBootHint() {
  try {
    const raw = localStorage.getItem(BOOT_HINT_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function writeBootHint(tabId) {
  try {
    if (readBootHint()?.tab === tabId) return;
    localStorage.setItem(BOOT_HINT_KEY, JSON.stringify({ tab: tabId }));
  } catch {
    /* 存储被禁用时只是少了预热 */
  }
}

const els = {
  tabs: document.getElementById('tabs'),
  view: document.getElementById('view'),
  healthDot: document.getElementById('hub-status'),
  healthText: document.getElementById('hub-status-text'),
  refresh: document.getElementById('btn-refresh'),
  settings: document.getElementById('btn-settings'),
};

const instances = new Map();
let currentId = '';

/* ---------------- 启动计时（诊断用） ---------------- */

/*
 * 打点都用 performance.now()：page = 从导航开始到本脚本执行（HTML/CSS/脚本的下载解析），
 * 其余 = 从本脚本执行起算。控制台里是一行可复制的字符串，详情留在 window.__bootTimings。
 */
const bootStartedAt = performance.now();
const bootTimings = (window.__bootTimings = { page: Math.round(bootStartedAt) });
const startVisibility = document.visibilityState;

function markBoot(name) {
  bootTimings[name] = Math.round(performance.now() - bootStartedAt);
}

/*
 * 卡顿探针：每 200ms 心跳一次，记下最大的间隔。
 * 主线程被占满 / 页面被 Chrome 冻结时会出现秒级间隔；单纯「文件读得慢」心跳照常，
 * 只是 await 迟迟不回来——这两种情况改法完全不同，先分清楚。
 */
const stallProbe = { maxGap: 0, at: 0 };
let stallLast = bootStartedAt;
const stallTimer = setInterval(() => {
  const now = performance.now();
  const gap = now - stallLast;
  if (gap > stallProbe.maxGap) {
    stallProbe.maxGap = Math.round(gap);
    stallProbe.at = Math.round(now);
  }
  stallLast = now;
}, 200);

const navEntry = performance.getEntriesByType('navigation')[0];
if (navEntry?.domContentLoadedEventEnd) bootTimings.dcl = Math.round(navEntry.domContentLoadedEventEnd);

try {
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) bootTimings.lcp = Math.round(entry.startTime);
  }).observe({ type: 'largest-contentful-paint', buffered: true });
} catch {
  /* 老版本没有 LCP */
}

/*
 * 注意：chrome-extension:// 的子资源不进 Resource Timing（面板里 files 永远是 0），
 * 所以这里不再统计 js/css 明细；page 已经涵盖「页面到脚本执行」的全部等待。
 */
function bootSummary() {
  const order = ['page', 'state', 'loaded', 'import', 'module', 'activated', 'lcp'];
  const parts = order
    .filter((key) => bootTimings[key] !== undefined)
    .map((key) => `${key}=${bootTimings[key]}`);
  // page 和 activated 不是同一段时间：前者到脚本开始执行，后者从那里算起
  if (bootTimings.activated !== undefined) parts.push(`total=${bootTimings.page + bootTimings.activated}`);
  if (stallProbe.maxGap >= 1000) parts.push(`stall=${stallProbe.maxGap}@${stallProbe.at}`);
  if (startVisibility !== 'visible') parts.push(`vis=${startVisibility}`);
  return parts.join(' ');
}

/* ---------------- 顶栏状态 ---------------- */

const HUB_STATUS_KEY = 'assistant.hubStatus';

/** 上次探活结论放 session：浏览器关掉就清空，不会拿隔夜的「已连接」骗人 */
function readCachedHubStatus() {
  try {
    return chrome.storage.session
      .get(HUB_STATUS_KEY)
      .then((stored) => stored?.[HUB_STATUS_KEY] ?? null)
      .catch(() => null);
  } catch {
    return Promise.resolve(null);
  }
}

function setHubState(state, label, title = label) {
  els.healthDot.dataset.state = state;
  els.healthText.textContent = label;
  els.healthDot.title = title;
}

function paintCachedHubStatus(status) {
  if (!status) return false;
  if (status.ok) setHubState('online', '已连接', `AI Hub 已连接 · 端口 ${status.port || 3010}`);
  else setHubState('offline', '未连接', '未连接 AI Hub（默认 127.0.0.1:3010）');
  return true;
}

/**
 * 探活。启动时不要 await 它：网络慢不能让整个面板白屏。
 * showLoading=false 用于后台轮询，避免每 45 秒闪一下「检测中」。
 */
async function refreshHub({ showLoading = true } = {}) {
  if (showLoading) setHubState('loading', '检测中', '正在检测本地 AI Hub');
  let status;
  try {
    const info = await hub.health();
    status = { ok: true, port: info.port || 3010, at: Date.now() };
    setHubState('online', '已连接', `AI Hub 已连接 · 端口 ${status.port}`);
  } catch {
    status = { ok: false, at: Date.now() };
    setHubState('offline', '未连接', '未连接 AI Hub（默认 127.0.0.1:3010）');
  }
  try {
    chrome.storage.session.set({ [HUB_STATUS_KEY]: status }).catch(() => {});
  } catch {
    /* 没有 session storage 时只是少了缓存，不影响探活结果 */
  }
  return status.ok;
}

/* ---------------- 模块挂载 ---------------- */

/** 模块自己声明要加载的样式，加模块时不用改 sidepanel.html */
function injectStyles(urls) {
  for (const href of urls ?? []) {
    if (document.querySelector(`link[data-module-css="${href}"]`)) continue;
    document.head.append(h('link', { rel: 'stylesheet', href, dataset: { moduleCss: href } }));
  }
}

const ctx = {
  hub,
  store,
  page,
  toast,
  navigate: (id, payload) => activate(id, payload),
  openSettings: () => chrome.runtime.openOptionsPage(),
  refreshHub,
};

/*
 * 模块的 js 只下载一次：boot 一进来就按「上次的 Tab」预取，和 chrome.storage 的读取并行，
 * 省掉「读完设置才开始 import 模块」那一轮串行。预取只加载不挂载，猜错了只是多用一点带宽。
 */
const moduleTasks = new Map();

function loadModule(meta) {
  if (!moduleTasks.has(meta.id)) {
    const task = meta.load().then(
      (module) => {
        if (bootTimings.loaded === undefined) markBoot('loaded');
        return module.default;
      },
      (error) => {
        moduleTasks.delete(meta.id);
        throw error;
      },
    );
    moduleTasks.set(meta.id, task);
  }
  return moduleTasks.get(meta.id);
}

async function activate(id, payload) {
  const meta = MODULES.find((item) => item.id === normalizeTabId(id)) ?? MODULES[0];

  if (!instances.has(meta.id)) {
    let instance;
    const root = h('div', { class: 'module', dataset: { module: meta.id } });
    const importStartedAt = performance.now();
    try {
      const definition = await loadModule(meta);
      bootTimings.import = Math.round(performance.now() - importStartedAt);
      injectStyles(definition.styles);
      instance = definition.mount(root, ctx) ?? {};
    } catch (error) {
      console.error(`[assistant] 模块 ${meta.id} 加载失败`, error);
      clear(root);
      root.append(
        h('div', { class: 'empty' }, h('strong', {}, '模块加载失败'), h('span', {}, String(error?.message || error))),
      );
      instance = {};
    }
    els.view.querySelector('.boot-placeholder')?.remove();
    els.view.append(root);
    markBoot('module');
    instances.set(meta.id, { root, instance });
  }

  for (const [key, entry] of instances) {
    const active = key === meta.id;
    entry.root.style.display = active ? '' : 'none';
    if (!active) entry.instance.hide?.();
  }

  currentId = meta.id;
  for (const tab of els.tabs.children) {
    tab.setAttribute('aria-selected', String(tab.dataset.id === meta.id));
  }

  writeBootHint(meta.id);
  instances.get(meta.id).instance.show?.(payload);
  store.saveSettings({ ui: { lastTab: meta.id } }).catch(() => {});
}

/* ---------------- 顶栏按钮 ---------------- */

function renderTabs() {
  clear(els.tabs);
  for (const item of MODULES) {
    els.tabs.append(
      h(
        'button',
        {
          class: 'tab',
          type: 'button',
          role: 'tab',
          'aria-selected': 'false',
          dataset: { id: item.id },
          title: item.title,
          onclick: () => activate(item.id),
        },
        item.label,
      ),
    );
  }
}

els.refresh.addEventListener('click', async () => {
  const ok = await refreshHub();
  toast(ok ? 'AI Hub 连接正常' : '连不上 AI Hub，检查服务是否启动', ok ? '' : 'error');
});

els.settings.addEventListener('click', () => chrome.runtime.openOptionsPage());

/* ---------------- 启动 ---------------- */

/** 侧边栏地址不能带 ?debug，所以在控制台跑 localStorage.setItem('assistant.debug','1') 再重开面板 */
function debugEnabled() {
  if (location.search.includes('debug')) return true;
  try {
    return localStorage.getItem('assistant.debug') === '1';
  } catch {
    return false;
  }
}

async function boot() {
  markBoot('boot');
  // 先按上次的 Tab 把模块 js 拉起来：和下面的 storage 读取并行，不等设置回来才下载
  const hinted = MODULES.find((item) => item.id === normalizeTabId(readBootHint()?.tab)) ?? MODULES[0];
  void loadModule(hinted).catch(() => {});
  renderTabs();
  markBoot('tabs');

  // 设置、交接数据、上次的 Hub 状态互不依赖，并行读，少一轮 IPC 等待
  const [settings, pending, cachedStatus] = await Promise.all([
    store.getSettings(),
    store.takePendingAction(),
    readCachedHubStatus(),
  ]);
  markBoot('state');
  panelShortcut = parseShortcut(store.effectiveShortcut(settings.shortcut));
  store.onSettingsChange((next) => {
    panelShortcut = parseShortcut(store.effectiveShortcut(next.shortcut));
  });

  // 顶栏先用上次的结论（一次本地读，不走网络），探活留到首屏之后
  paintCachedHubStatus(cachedStatus);

  const tabId = pending?.moduleId || settings.ui?.lastTab || 'chat';
  await activate(tabId, pending?.payload);
  markBoot('activated');

  // 页面内容已经出来了，再去连 AI Hub：Hub 慢、或者系统网络栈本身卡的时候，
  // 探活请求会和模块的 js/css 抢同一条通路，白白拖慢面板。
  void startHub(cachedStatus);

  clearInterval(stallTimer); // 之后的心跳不再算进启动耗时
  // 一行字符串，方便直接复制；细节仍在 window.__bootTimings
  const summary = `[assistant] 启动耗时(ms) ${bootSummary()}`;
  // 只打一次。activated 是我们这侧的工作量，total 里还含着 Chrome 载入面板页的时间，
  // 后者本来就要一两百毫秒，只有真的到秒级才值得提示。
  if (bootTimings.activated > 500 || bootTimings.page + bootTimings.activated > 3000) {
    console.warn(`${summary} ← 慢在这一行里`);
  } else if (debugEnabled()) {
    console.info(summary);
  }

  store.onPendingAction((action) => {
    if (!action?.moduleId) return;
    activate(action.moduleId, action.payload);
  });
}

/**
 * AI Hub 的连接与检测（首屏之后再跑）。
 * 只在这里注册轮询和可见性监听，保证它们不会在页面出来之前触发探活。
 */
async function startHub(cachedStatus) {
  // 轮询和可见性监听先挂上（它们本身不发请求），保证不会漏掉「切回来」的时机
  setInterval(() => {
    if (document.visibilityState === 'visible') refreshHub({ showLoading: false });
  }, 45_000);

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') refreshHub({ showLoading: false });
  });

  // 让出一帧：让首屏先真正画出去，再发第一个网络请求
  await new Promise((resolve) => setTimeout(resolve, 0));

  await refreshHub({ showLoading: !cachedStatus });
  markBoot('hub');
  if (debugEnabled() || bootTimings.hub > 1500) {
    console.info(`[assistant] AI Hub 检测耗时(ms) hub=${bootTimings.hub}`);
  }
}

boot().catch((error) => {
  console.error('[assistant] 启动失败', error);
  clear(els.view);
  els.view.append(h('div', { class: 'empty' }, h('strong', {}, '启动失败'), h('span', {}, String(error?.message || error))));
});

export { ctx, currentId };

/**
 * page.js —— 和当前网页里的 content script 对话
 * 侧边栏不直接碰 DOM，所有页面操作都收敛到下面这几个函数。
 */

export class PageError extends Error {
  constructor(message, { code = '' } = {}) {
    super(message);
    this.name = 'PageError';
    this.code = code;
  }
}

export async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) throw new PageError('找不到当前标签页');
  return tab;
}

const NO_RECEIVER = /Receiving end does not exist|Could not establish connection/i;
const NO_RECEIVER_MESSAGE = '这个页面不支持读取内容（chrome:// 页面、应用商店等），换个普通网页试试';

function isNoReceiver(error) {
  return NO_RECEIVER.test(String(error?.message || error));
}

/*
 * 只和顶层文档（frameId 0）说话：content script 现在注入到每个 frame，不带 frameId 时
 * Chrome 会把消息发给所有 frame、只取其中一个的回复，正文就随机丢了。
 * 跨 frame 的正文由顶层文档自己用 postMessage 汇总，面板这边只认一个回答。
 */
function send(tabId, type, payload) {
  return chrome.tabs.sendMessage(tabId, { type, ...payload }, { frameId: 0 });
}

/*
 * 扩展重载 / 更新之前就开着的标签页里没有 content script，消息会失败。
 * 用 activeTab 的临时权限补注入一次，省得用户去刷新页面。
 * 同一标签页的并发补注入合并成一个，避免注入两遍。
 */
const injecting = new Map();

function ensureContentScript(tabId) {
  if (injecting.has(tabId)) return injecting.get(tabId);
  const run = (target) =>
    Promise.resolve().then(() => chrome.scripting.executeScript({ target, files: ['content/content.js'] }));
  let injectingTask;
  try {
    // 先试所有 frame（旧标签页里的 iframe 也没有脚本）；某一层没权限时退回只注顶层
    injectingTask = run({ tabId, allFrames: true }).catch(() => run({ tabId }));
  } catch {
    return Promise.resolve(false);
  }
  const task = injectingTask
    .then(() => true)
    .catch(() => false)
    .finally(() => injecting.delete(tabId));
  injecting.set(tabId, task);
  return task;
}

async function call(type, payload = {}) {
  const tab = await activeTab();
  try {
    return await send(tab.id, type, payload);
  } catch (error) {
    if (!isNoReceiver(error)) throw error;

    if (await ensureContentScript(tab.id)) {
      try {
        return await send(tab.id, type, payload);
      } catch (retryError) {
        if (!isNoReceiver(retryError)) throw retryError;
      }
    }
    throw new PageError(NO_RECEIVER_MESSAGE, { code: 'no_receiver' });
  }
}

/** 当前选中的文字（空字符串表示没选） */
export async function selection() {
  const result = await call('page.selection');
  return result?.text ?? '';
}

/**
 * 页面标题、网址与正文纯文本。
 * deep：先滚一遍再读，长文档 / 虚拟滚动（只渲染屏幕附近几块）的页面能读全。
 */
export async function content({ deep = false } = {}) {
  const result = await call('page.content', deep ? { deep: true } : {});
  if (result?.ok === false) throw new PageError(result.error || '读取页面失败');

  // 扩展重载后已打开的标签页里可能还是旧脚本：它不汇报 frameCount，也没有跨 frame 汇总，
  // 拿到的常常只有顶层文档的外壳。与其把半截正文喂给模型，不如让用户刷新一次。
  if (result && result.frameCount === undefined) {
    throw new PageError('页面里还是旧版读取脚本：按 F5 刷新一下这个网页再试', { code: 'stale_page_script' });
  }
  return result;
}

/** 页面内查找：返回命中数与上下文片段 */
export async function find(keyword) {
  return call('page.find', { keyword });
}

/** 跳到第 index 个命中并闪烁提示 */
export async function focusMatch(index) {
  return call('page.focusMatch', { index });
}

export async function clearMarks() {
  return call('page.clearMarks');
}

/** 判定当前页是不是 Markdown 原文（.md 链接 / text/markdown / 内容特征）；fresh 跳过页面侧缓存 */
export async function markdownInfo({ fresh = false } = {}) {
  return call('page.markdown', fresh ? { fresh: true } : {});
}

/** 把渲染好的 HTML 覆盖到页面上（原内容可还原） */
export async function renderOnPage({ html, source, title }) {
  return call('page.renderPreview', { html, source, title });
}

export async function restorePage() {
  return call('page.restorePreview');
}

/** 页面现在是不是处于预览状态（按钮要跟着变成「还原」） */
export async function previewState() {
  return call('page.previewState');
}

export async function pageInfo() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return { title: tab?.title ?? '', url: tab?.url ?? '' };
}

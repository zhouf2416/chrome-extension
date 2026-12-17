/**
 * background.js —— Service Worker
 *
 * 侧边栏动作和独立 Markdown 标签页分别路由，不共享 pendingAction。
 */

const MENUS = [
  { id: 'assistant.explain', title: '让 AI 解释“%s”', moduleId: 'chat', intent: 'explain' },
  { id: 'assistant.translate', title: '翻译“%s”（中 ⇄ 英）', moduleId: 'en', intent: 'translate' },
  { id: 'assistant.search', title: '搜索“%s”', moduleId: 'search', intent: 'search' },
  { id: 'assistant.english', title: 'EN 精读“%s”', moduleId: 'en', intent: 'read' },
];

chrome.runtime.onInstalled.addListener(() => {
  // 点扩展图标直接开侧边栏（而不是弹 popup）
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: 'md.open', title: '打开 Markdown 编辑器', contexts: ['action', 'page'] });
    chrome.contextMenus.create({
      id: 'md.preview', title: '切换 Markdown 预览 / 原文', contexts: ['page'],
      documentUrlPatterns: ['http://*/*', 'https://*/*', 'file:///*'],
    });
    chrome.contextMenus.create({ id: 'md.append', title: '使用 Markdown 编辑器打开', contexts: ['selection'] });
    for (const menu of MENUS) {
      chrome.contextMenus.create({
        id: menu.id,
        title: menu.title,
        contexts: ['selection'],
      });
    }
  });
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === 'md.open' || info.menuItemId === 'md.append') {
    const text = info.menuItemId === 'md.append' ? info.selectionText : '';
    // 复用编辑页，连续操作按点击顺序交接。
    draftTask = draftTask.then(() => openDraft(text)).catch(error => console.warn('[MD] 打开编辑器失败', error));
    return draftTask;
  }
  if (info.menuItemId === 'md.preview' && tab?.id) {
    const toggle = () => chrome.tabs.sendMessage(tab.id, { type: 'page.toggleMarkdown' }, { frameId: 0 });
    try {
      await toggle();
    } catch (error) {
      if (!/Receiving end does not exist|Could not establish connection/i.test(error.message)) throw error;
      // 扩展重载前已打开的网页可能没有接收端，只补注入顶层。
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['core/shortcut.js', 'content/content.js'] });
      await toggle();
    }
    return;
  }
  const menu = MENUS.find((item) => item.id === info.menuItemId);
  if (!menu || !tab?.id) return;

  await handoff(menu.moduleId, {
    intent: menu.intent,
    text: info.selectionText ?? '',
    page: { url: tab.url ?? '', title: tab.title ?? '' },
  });

  await openSidePanel(tab.windowId, tab.id);
});

let draftTask = Promise.resolve();

async function openDraft(text) {
  const url = chrome.runtime.getURL('markdown.html');
  // 只查扩展自己的标签页，不依赖读取浏览历史的 tabs 权限。
  const [existing] = await chrome.runtime.getContexts({ contextTypes: ['TAB'], documentUrls: [url] });
  const tab = existing ? await chrome.tabs.update(existing.tabId, { active: true }) : await chrome.tabs.create({ url });
  if (existing) await chrome.windows.update(tab.windowId, { focused: true });
  if (existing && !text) return;

  // 扩展页不属于 content script。等待模块脚本就绪，通过 runtime 定向给该标签页。
  await new Promise((resolve, reject) => {
    const finish = error => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(check);
      if (error) reject(error);
      else resolve();
    };
    const check = (id, change, current) => {
      if (id === tab.id && current.status === 'complete' && (!current.url || current.url === url)) finish();
    };
    const timer = setTimeout(() => finish(new Error('编辑器加载超时')), 10000);
    chrome.tabs.onUpdated.addListener(check);
    chrome.tabs.get(tab.id).then(current => check(tab.id, {}, current), finish);
  });
  if (!text) return;
  const result = await chrome.runtime.sendMessage({ type: 'markdown.append', tabId: tab.id, text });
  if (!result?.ok) throw new Error('未能追加选区');
}

// 网页里浮动工具栏的按钮 → 侧边栏的模块
const SELECTION_ROUTES = {
  explain: { moduleId: 'chat', intent: 'explain' },
  translate: { moduleId: 'en', intent: 'translate' },
  read: { moduleId: 'en', intent: 'read' },
  search: { moduleId: 'search', intent: 'search' },
  ask: { moduleId: 'chat', intent: '' },
};

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === 'markdown.editLocal') {
    if (!sender.tab?.id || sender.frameId !== 0 || !sender.documentId || !sender.url?.startsWith('file:')) return;
    // 只传来源标识，不把文件正文或本地路径写进地址栏、浏览记录或共享存储。
    const target = new URL(chrome.runtime.getURL('markdown.html'));
    target.searchParams.set('source', sender.tab.id);
    target.searchParams.set('document', sender.documentId);
    chrome.tabs.create({ url: target.href, windowId: sender.tab.windowId })
      .then(() => sendResponse({ ok: true }), () => sendResponse({ ok: false }));
    return true;
  }
  if (message?.type === 'assistant.togglePanel') {
    const windowId = sender.tab?.windowId ?? chrome.windows.WINDOW_ID_CURRENT;
    toggleSidePanel(windowId, sender.tab?.id).then(sendResponse);
    return true;
  }

  if (message?.type === 'assistant.selectionAction') {
    const route = SELECTION_ROUTES[message.action];
    const tab = sender.tab;
    if (!route) return;
    if (!tab?.id) {
      sendResponse({ ok: false, error: '找不到当前标签页' });
      return;
    }

    handoff(route.moduleId, {
      intent: route.intent,
      text: String(message.text ?? ''),
      page: { url: tab.url ?? '', title: tab.title ?? '' },
    })
      .then(() => openSidePanel(tab.windowId, tab.id))
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, error: error?.message || String(error) }));
    return true;
  }
});

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'open-assistant') return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  await toggleSidePanel(tab?.windowId ?? chrome.windows.WINDOW_ID_CURRENT, tab?.id);
});

async function toggleSidePanel(windowId, tabId) {
  if (await isSidePanelOpen(windowId)) {
    return closeSidePanel(windowId, tabId);
  }
  return openSidePanel(windowId, tabId);
}

async function isSidePanelOpen(windowId) {
  try {
    const contexts = await chrome.runtime.getContexts({ contextTypes: ['SIDE_PANEL'] });
    if (windowId > 0) return contexts.some((context) => context.windowId === windowId);
    return contexts.length > 0;
  } catch {
    /* 老版本没有 getContexts 时按未打开处理 */
    return false;
  }
}

async function closeSidePanel(windowId, tabId) {
  try {
    await chrome.runtime.sendMessage({ type: 'assistant.closePanel', windowId });
  } catch {
    /* 面板可能刚被用户关掉，消息发不出去不算失败 */
  }

  if (await waitForPanelClosed(windowId)) return { ok: true, action: 'close' };

  // window.close() 没生效时兜底：禁用当前标签页的面板，下次打开时再恢复
  if (tabId) {
    try {
      await chrome.sidePanel.setOptions({ tabId, enabled: false });
      return { ok: true, action: 'close' };
    } catch (error) {
      const reason = error?.message || String(error);
      console.warn('[assistant] 关闭侧边栏失败：', reason);
      return { ok: false, error: reason };
    }
  }
  return { ok: false, error: '侧边栏没有响应关闭指令' };
}

async function waitForPanelClosed(windowId) {
  for (let i = 0; i < 8; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    if (!(await isSidePanelOpen(windowId))) return true;
  }
  return false;
}

async function openSidePanel(windowId, tabId) {
  await ensurePanelEnabled(tabId);
  try {
    await chrome.sidePanel.open({ windowId });
    return { ok: true, action: 'open' };
  } catch (error) {
    const reason = error?.message || String(error);
    console.warn('[assistant] 打开侧边栏失败：', reason);
    return { ok: false, error: reason };
  }
}

async function ensurePanelEnabled(tabId) {
  if (!tabId) return;
  try {
    const options = await chrome.sidePanel.getOptions({ tabId });
    if (options?.enabled === false) {
      await chrome.sidePanel.setOptions({ tabId, enabled: true, path: 'sidepanel.html' });
    }
  } catch {
    // 没有 getOptions 或读取失败时，直接启用一次最稳
    try {
      await chrome.sidePanel.setOptions({ tabId, enabled: true, path: 'sidepanel.html' });
    } catch {
      /* 标签页可能已经关掉了 */
    }
  }
}

/**
 * 把「要做什么」放进 session storage，侧边栏启动或已打开时都会消费它。
 * 用 storage 而不是消息，是因为侧边栏可能还没创建，消息会丢。
 */
async function handoff(moduleId, payload) {
  await chrome.storage.session.set({
    pendingAction: { moduleId, payload, at: Date.now() },
  });
}

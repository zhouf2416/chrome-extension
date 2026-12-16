/**
 * background.js —— Service Worker
 *
 * 职责只有一个：把「用户从浏览器任何地方发起的动作」变成「侧边栏里的某个模块 + 一段待处理数据」。
 * 具体业务全在 core/ 与 modules/ 里，这里不做业务。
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
  const menu = MENUS.find((item) => item.id === info.menuItemId);
  if (!menu || !tab?.id) return;

  await handoff(menu.moduleId, {
    intent: menu.intent,
    text: info.selectionText ?? '',
    page: { url: tab.url ?? '', title: tab.title ?? '' },
  });

  await openSidePanel(tab.windowId, tab.id);
});

// 网页里浮动工具栏的按钮 → 侧边栏的模块
const SELECTION_ROUTES = {
  explain: { moduleId: 'chat', intent: 'explain' },
  translate: { moduleId: 'en', intent: 'translate' },
  read: { moduleId: 'en', intent: 'read' },
  search: { moduleId: 'search', intent: 'search' },
  ask: { moduleId: 'chat', intent: '' },
};

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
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

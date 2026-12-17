import { toast } from '../../core/dom.js';
import markdown from './module.js';

const store = {
  readStates: (keys) => chrome.storage.local.get(keys),
  writeState: (key, value) => chrome.storage.local.set({ [key]: value }),
};

const params = new URLSearchParams(location.search);
async function readOriginal() {
  const tabId = Number(params.get('source'));
  const documentId = params.get('document');
  if (!tabId || !documentId) throw new Error('请点击「打开」重新选择本地文件');
  const result = await chrome.tabs.sendMessage(tabId, { type: 'page.editSource' }, { documentId });
  if (typeof result?.source !== 'string' || !result.url?.startsWith('file:')) throw new Error(result?.error || '原文不可用');
  const url = new URL(result.url);
  return { name: decodeURIComponent(url.pathname.split('/').pop()), text: result.source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n'), url: url.href };
}

const draft = markdown.mount(document.getElementById('markdown-editor'), {
  store,
  readOriginal: params.has('source') ? readOriginal : null,
  // 转为文件编辑会话后，不再接收网页摘录，也不在刷新后错误关联旧阅读页。
  detach: () => history.replaceState(null, '', 'markdown.html?file'),
  detached: params.has('file'),
});
draft.show();

// runtime 消息会广播到所有扩展页。只处理发往当前标签页的选区，且先恢复上次编辑内容。
let tabId;
const currentTab = chrome.tabs.getCurrent().then((tab) => { tabId = tab?.id; });
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (location.search || message?.type !== 'markdown.append' || sender.id !== chrome.runtime.id || !Number.isInteger(message.tabId)) return;
  if (tabId != null && tabId !== message.tabId) return;
  currentTab.then(async () => {
    if (tabId !== message.tabId) return;
    await draft.appendText(message.text);
    respond({ ok: true });
  }).catch((error) => {
    const reason = error?.message || '无法追加选区，请重试';
    toast(reason, 'error');
    respond({ ok: false, error: reason });
  });
  return true;
});

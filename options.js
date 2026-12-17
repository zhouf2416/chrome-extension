/** options.js —— 设置页：连接参数 + 默认服务 + 快捷键 */

import { getSettings, onSettingsChange, saveSettings } from './core/store.js';
import './core/shortcut.js';
import * as hub from './core/hub.js';

const els = {
  baseUrl: document.getElementById('base-url'),
  token: document.getElementById('token'),
  save: document.getElementById('save'),
  openHub: document.getElementById('open-hub'),
  status: document.getElementById('status'),
  chat: document.getElementById('service-chat'),
  translate: document.getElementById('service-translate'),
  search: document.getElementById('service-search'),
  refresh: document.getElementById('refresh'),
  serviceHint: document.getElementById('service-hint'),
  shortcut: document.getElementById('shortcut'),
  shortcutReset: document.getElementById('shortcut-reset'),
  shortcutClear: document.getElementById('shortcut-clear'),
  shortcutHint: document.getElementById('shortcut-hint'),
  selectionBar: document.getElementById('selection-bar'),
  fileAccessStatus: document.getElementById('file-access-status'),
  checkFileAccess: document.getElementById('check-file-access'),
  openExtensionDetails: document.getElementById('open-extension-details'),
};

const { defaultKey: SHORTCUT_DEFAULT, isMac: IS_MAC, effectiveShortcut } = globalThis.assistantShortcut;
const MODIFIER_KEYS = new Set(['Control', 'Shift', 'Alt', 'Meta', 'OS']);
// 这些组合被浏览器或系统占用，拦下来会影响关标签页、开新窗口等基本操作
const RESERVED_SHORTCUTS = new Set([
  'Mod+W',
  'Mod+Shift+W',
  'Mod+T',
  'Mod+Shift+T',
  'Mod+N',
  'Mod+Shift+N',
  'Mod+L',
  'Mod+R',
  'Mod+Shift+R',
  'Mod+Q',
  'Mod+Shift+Q',
  'Alt+F4',
]);

let shortcutValue = SHORTCUT_DEFAULT;
let recording = false;

function formatShortcut(value) {
  if (!value) return '未启用';
  const labels = value.split('+').map((part) => {
    if (part === 'Mod') return IS_MAC ? '⌘' : 'Ctrl';
    if (part === 'Ctrl') return IS_MAC ? '⌃' : 'Ctrl';
    if (part === 'Alt') return IS_MAC ? '⌥' : 'Alt';
    if (part === 'Shift') return IS_MAC ? '⇧' : 'Shift';
    if (part === 'Meta') return IS_MAC ? '⌘' : 'Win';
    return part;
  });
  return IS_MAC ? labels.join('') : labels.join(' + ');
}

const FALLBACK_LABEL = formatShortcut('Mod+Shift+Y');

function setShortcutHint(text) {
  els.shortcutHint.textContent = text;
}

function renderShortcut() {
  const label = formatShortcut(shortcutValue);
  els.shortcut.textContent = recording ? '请按下快捷键…' : label;
  els.shortcut.dataset.recording = String(recording);
  els.shortcut.setAttribute(
    'aria-label',
    recording ? '正在录制快捷键，按 Esc 取消' : `打开 / 关闭侧边栏快捷键：${label}，点击修改`,
  );
  els.shortcutReset.disabled = recording;
  els.shortcutClear.disabled = recording || !shortcutValue;

  if (recording) {
    setShortcutHint('按下新的组合键（至少包含 Ctrl / Alt / ⌘ 之一），Esc 取消。');
  } else if (!shortcutValue) {
    setShortcutHint(`快捷键已停用，网页里不会再拦截按键。在 chrome:// 等内置页面仍可用 ${FALLBACK_LABEL} 或点工具栏图标。`);
  } else {
    setShortcutHint(`在网页或侧边栏里按 ${label} 即可打开 / 关闭侧边栏（会覆盖网页里的同名快捷键）；${FALLBACK_LABEL} 可在 chrome:// 等内置页面使用。`);
  }
}

function keyFromEvent(event) {
  if (!event.shiftKey) {
    if (/^Key[A-Z]$/.test(event.code)) return event.code.slice(3);
    if (/^Digit[0-9]$/.test(event.code)) return event.code.slice(5);
  }
  if (/^F([1-9]|1[0-2])$/.test(event.key)) return event.key.toUpperCase();
  // 符号键用 event.key：Ctrl+/ 存 "/"，Shift+/ 存 "?"
  if (event.key.length === 1 && event.key !== '+' && event.key !== ' ') {
    return event.key.toUpperCase();
  }
  return '';
}

async function saveShortcut(value, custom = true) {
  recording = false;
  const previous = shortcutValue;
  shortcutValue = value;
  renderShortcut();
  try {
    await saveSettings({ shortcut: { openPanel: value, custom } });
    setShortcutHint(
      value
        ? `已保存，在网页里按 ${formatShortcut(value)} 就能打开 / 关闭侧边栏。`
        : '快捷键已停用，网页里不会再拦截按键。',
    );
  } catch (error) {
    shortcutValue = previous;
    renderShortcut();
    setShortcutHint(error?.message || '保存失败');
  }
}

function onShortcutKeyDown(event) {
  if (!recording) return;

  if (event.key === 'Escape') {
    event.preventDefault();
    recording = false;
    renderShortcut();
    return;
  }

  if (MODIFIER_KEYS.has(event.key)) {
    event.preventDefault();
    return;
  }

  const key = keyFromEvent(event);
  if (!key) {
    event.preventDefault();
    setShortcutHint('这个键不能用作快捷键，换一个字母、数字、F1–F12 或符号（如 /）。');
    return;
  }

  const parts = [];
  if (IS_MAC ? event.metaKey : event.ctrlKey) parts.push('Mod');
  if (IS_MAC && event.ctrlKey) parts.push('Ctrl');
  if (!IS_MAC && event.metaKey) parts.push('Meta');
  if (event.altKey) parts.push('Alt');
  if (event.shiftKey) parts.push('Shift');
  if (!parts.some((part) => part !== 'Shift')) {
    event.preventDefault();
    setShortcutHint('快捷键至少要有 Ctrl / Alt / ⌘ 中的一个，不能只有 Shift。');
    return;
  }

  const value = [...parts, key].join('+');
  if (RESERVED_SHORTCUTS.has(value)) {
    event.preventDefault();
    setShortcutHint(`${formatShortcut(value)} 被浏览器占用了，换一个组合吧。`);
    return;
  }

  event.preventDefault();
  event.stopPropagation();
  void saveShortcut(value);
}

function setStatus(message, tone = '') {
  els.status.textContent = message;
  els.status.dataset.tone = tone;
}

function fillSelect(select, items, current, emptyLabel) {
  select.replaceChildren();
  if (!items.length) {
    select.append(new Option(emptyLabel, ''));
    return;
  }
  for (const item of items) {
    const label = `${item.name || item.id}${item.hasKey ? '' : ' · 未配置密钥'}`;
    select.append(new Option(label, item.id, false, item.id === current));
  }
}

async function loadServices() {
  let services = [];
  try {
    services = await hub.listServices();
  } catch (error) {
    setStatus(
      error?.code === 'hub_auth'
        ? 'AI Hub 需要访问令牌：填入令牌后点「保存并检测」'
        : error?.message || '读取服务列表失败',
      'error',
    );
  }

  const chatItems = services.filter((item) => item.type === 'chat' && item.enabled !== false);
  const searchItems = services.filter((item) => item.type === 'search' && item.enabled !== false);

  fillSelect(els.chat, chatItems, els.chat.value, '没有可用的对话服务');
  fillSelect(els.translate, chatItems, els.translate.value, '没有可用的对话服务');
  fillSelect(els.search, searchItems, els.search.value, '没有可用的搜索服务');

  els.serviceHint.textContent = `共 ${services.length} 个服务 · 对话 ${chatItems.length} · 搜索 ${searchItems.length}`;
}

async function loadSettings() {
  const settings = await getSettings();
  els.baseUrl.value = settings.hub.baseUrl;
  els.token.value = settings.hub.token;
  els.chat.value = settings.services.chat;
  els.translate.value = settings.services.translate;
  els.search.value = settings.services.search;
  els.openHub.dataset.url = settings.hub.baseUrl;
  els.selectionBar.checked = settings.behavior?.selectionBar !== false;
  shortcutValue = effectiveShortcut(settings.shortcut);
  renderShortcut();
}

function collect() {
  return {
    hub: {
      baseUrl: els.baseUrl.value.trim() || 'http://127.0.0.1:3010',
      token: els.token.value.trim(),
    },
    services: {
      chat: els.chat.value,
      translate: els.translate.value,
      search: els.search.value,
    },
  };
}

els.save.addEventListener('click', async () => {
  setStatus('保存中…');
  try {
    await saveSettings(collect());
    const info = await hub.health();
    setStatus(`已连接 AI Hub ${info.version ?? ''}（端口 ${info.port ?? 3010}）`, 'ok');
    await loadServices();
  } catch (error) {
    setStatus(
      error?.code === 'hub_auth'
        ? '令牌无效：请复制 AI Hub 设置页里的完整令牌'
        : error?.message || '保存失败',
      'error',
    );
  }
});

els.refresh.addEventListener('click', async () => {
  await loadServices();
  setStatus('服务列表已刷新', 'ok');
});

els.openHub.addEventListener('click', () => {
  chrome.tabs.create({ url: els.openHub.dataset.url || els.baseUrl.value || 'http://127.0.0.1:3010' });
});

els.shortcut.addEventListener('click', () => {
  if (recording) {
    recording = false;
    renderShortcut();
    return;
  }
  recording = true;
  renderShortcut();
  els.shortcut.focus();
});

els.shortcut.addEventListener('blur', () => {
  if (!recording) return;
  recording = false;
  renderShortcut();
});

els.shortcutReset.addEventListener('click', () => {
  if (!recording) void saveShortcut(SHORTCUT_DEFAULT, false);
});

els.shortcutClear.addEventListener('click', () => {
  if (!recording) void saveShortcut('');
});

els.selectionBar.addEventListener('change', async () => {
  try {
    await saveSettings({ behavior: { selectionBar: els.selectionBar.checked } });
  } catch (error) {
    setStatus(error?.message || '保存失败', 'error');
  }
});

// 文件网址权限由 Chrome 管理，返回设置页时重新读取，不写入助手配置。
function showFileAccessStatus(text, tone = '') {
  els.fileAccessStatus.textContent = text;
  els.fileAccessStatus.dataset.tone = tone;
}

function checkFileAccess() {
  const failed = () => showFileAccessStatus('无法检测，请到扩展详情确认权限。', 'error');
  try {
    chrome.extension.isAllowedFileSchemeAccess((allowed) => {
      if (chrome.runtime.lastError || typeof allowed !== 'boolean') return failed();
      showFileAccessStatus(allowed ? '已允许访问文件网址' : '尚未允许访问文件网址', allowed ? 'ok' : '');
    });
  } catch {
    failed();
  }
}

els.openExtensionDetails.addEventListener('click', async () => {
  try {
    await chrome.tabs.create({ url: `chrome://extensions/?id=${chrome.runtime.id}` });
  } catch {
    showFileAccessStatus('请在地址栏打开 chrome://extensions，找到本扩展并点击「详情」。', 'error');
  }
});
els.checkFileAccess.addEventListener('click', checkFileAccess);
window.addEventListener('focus', checkFileAccess);
checkFileAccess();

// 网页上点工具栏的 ✕ 也会写同一个开关，设置页跟着同步
onSettingsChange((settings) => {
  els.selectionBar.checked = settings.behavior?.selectionBar !== false;
});

document.addEventListener('keydown', onShortcutKeyDown, true);
renderShortcut();

(async () => {
  await loadSettings();
  await loadServices();
})();

/**
 * store.js —— 所有持久化都走 chrome.storage.local
 * 侧边栏会被随时销毁，模块里不要留「唯一副本」的状态。
 */

const SETTINGS_KEY = 'assistant.settings';

export const DEFAULT_OPEN_SHORTCUT = 'Ctrl+M';

// 历次默认值：没有 custom 标记的旧存档里出现这些值，就跟随当前默认值
const LEGACY_DEFAULT_SHORTCUTS = new Set(['Mod+K', 'Mod+Z', 'Mod+Shift+Z', 'Mod+Shift+K', 'Mod+/', 'Mod+0', 'Mod+P']);

export const DEFAULT_SETTINGS = {
  hub: {
    baseUrl: 'http://127.0.0.1:3010',
    token: '',
  },
  services: {
    chat: 'deepseek-chat',
    translate: 'deepseek-chat',
    search: 'deepseek-search',
  },
  behavior: {
    pageContextLimit: 12000,
    // 选中网页文字后是否在选区上方显示浮动工具栏（阅读、翻译、解释、搜索、问助手）
    selectionBar: true,
  },
  shortcut: {
    // Mod = Windows/Linux 的 Ctrl、macOS 的 Command；
    // 只有用户改过键才会写入 custom，缺省表示跟随这里
    openPanel: DEFAULT_OPEN_SHORTCUT,
  },
};

/**
 * 实际生效的快捷键。
 * 没有 custom 标记的旧存档：历次默认值自动跟随当前默认，
 * 用户改过的其他值（包括空字符串停用）继续保留。
 */
export function effectiveShortcut(shortcut) {
  if (!shortcut || typeof shortcut.openPanel !== 'string') return DEFAULT_OPEN_SHORTCUT;
  if (shortcut.custom === true) return shortcut.openPanel;
  if (shortcut.custom === false) return DEFAULT_OPEN_SHORTCUT;
  return LEGACY_DEFAULT_SHORTCUTS.has(shortcut.openPanel) ? DEFAULT_OPEN_SHORTCUT : shortcut.openPanel;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function merge(base, patch) {
  if (!isPlainObject(base) || !isPlainObject(patch)) return patch ?? base;
  const out = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    out[key] = isPlainObject(value) && isPlainObject(base[key]) ? merge(base[key], value) : value;
  }
  return out;
}

/*
 * chrome.storage 的每次读都是一次 IPC。启动时外壳、模块、Hub 客户端都会要设置，
 * 这里缓存一份，并用 onChanged 保持和设置页同步。
 */
let settingsCache = null;
let settingsLoading = null;
const settingsListeners = new Set();

function loadSettings() {
  if (!settingsLoading) {
    settingsLoading = chrome.storage.local
      .get(SETTINGS_KEY)
      .then((stored) => merge(DEFAULT_SETTINGS, stored?.[SETTINGS_KEY] ?? {}))
      .then((value) => {
        settingsCache = value;
        return value;
      })
      .finally(() => {
        settingsLoading = null;
      });
  }
  return settingsLoading;
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes[SETTINGS_KEY]) return;
  settingsCache = merge(DEFAULT_SETTINGS, changes[SETTINGS_KEY].newValue ?? {});
  for (const callback of settingsListeners) callback(settingsCache);
});

export async function getSettings() {
  return settingsCache ?? loadSettings();
}

export async function saveSettings(patch) {
  const current = settingsCache ?? (await getSettings());
  const next = merge(current, patch);
  await chrome.storage.local.set({ [SETTINGS_KEY]: next });
  settingsCache = next;
  return next;
}

/**
 * 一次 IPC 读多个 key。模块启动时通常要读好几份本地状态，
 * 合成一次省掉几轮串行等待。
 */
export async function readStates(keys) {
  const stored = await chrome.storage.local.get(keys);
  return stored ?? {};
}

export async function readState(key, fallback) {
  const value = (await readStates(key))[key];
  return value === undefined ? fallback : value;
}

export async function writeState(key, value) {
  await chrome.storage.local.set({ [key]: value });
  return value;
}

export async function removeState(key) {
  await chrome.storage.local.remove(key);
}

/** 设置变化时回调（另一个窗口 / 设置页改了配置） */
export function onSettingsChange(callback) {
  settingsListeners.add(callback);
  return () => settingsListeners.delete(callback);
}

/** 模块间跳转的交接数据（background 写、侧边栏读） */
export async function takePendingAction() {
  const stored = await chrome.storage.session.get('pendingAction');
  const action = stored?.pendingAction;
  if (!action) return null;
  await chrome.storage.session.remove('pendingAction');
  // 交接数据超过 30 秒就当作过期，避免上次的残留突然弹出来
  if (Date.now() - Number(action.at || 0) > 30_000) return null;
  return action;
}

export function onPendingAction(callback) {
  const listener = (changes, area) => {
    if (area !== 'session' || !changes.pendingAction?.newValue) return;
    callback(changes.pendingAction.newValue);
  };
  chrome.storage.onChanged.addListener(listener);
  return () => chrome.storage.onChanged.removeListener(listener);
}

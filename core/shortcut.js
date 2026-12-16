/**
 * shortcut.js —— 侧边栏页里的快捷键解析/匹配。
 *
 * content script 不能用 import，content/content.js 里有一份等价实现；
 * 改这里的匹配规则时记得同步那边。
 */

const IS_MAC = /Mac|iPhone|iPad|iPod/.test(
  navigator.userAgentData?.platform || navigator.platform || navigator.userAgent,
);

export function parseShortcut(text) {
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

export function shortcutMatches(combo, event) {
  if (!combo) return false;
  const needCtrl = combo.ctrl || (combo.mod && !IS_MAC);
  const needMeta = combo.meta || (combo.mod && IS_MAC);
  if (event.ctrlKey !== needCtrl) return false;
  if (event.metaKey !== needMeta) return false;
  if (event.altKey !== combo.alt) return false;

  const key = combo.key;
  const isLetter = /^[A-Z]$/.test(key);
  const isDigit = /^[0-9]$/.test(key);
  const isFunction = /^F([1-9]|1[0-2])$/.test(key);
  // 符号键的 Shift 由键盘布局决定（某些布局的 / 要按 Shift），不强制匹配
  if ((isLetter || isDigit || isFunction) && event.shiftKey !== combo.shift) return false;

  if (isLetter) return event.code === `Key${key}` || event.key.toUpperCase() === key;
  if (isDigit) return event.code === `Digit${key}` || event.key === key;
  return event.key.toUpperCase() === key;
}

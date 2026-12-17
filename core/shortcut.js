/**
 * 清单按普通脚本注入到隔离世界；扩展页用 ES 模块副作用导入同一份规则。
 */
globalThis.assistantShortcut = (() => {
  const defaultKey = 'Ctrl+M';
  const legacy = new Set(['Mod+K', 'Mod+Z', 'Mod+Shift+Z', 'Mod+Shift+K', 'Mod+/', 'Mod+0', 'Mod+P']);
  const isMac = /Mac|iPhone|iPad|iPod/.test(navigator.userAgentData?.platform || navigator.platform || navigator.userAgent);

  function effectiveShortcut(shortcut) {
    const { openPanel, custom } = shortcut ?? {};
    if (typeof openPanel !== 'string' || custom === false) return defaultKey;
    return custom !== true && legacy.has(openPanel) ? defaultKey : openPanel;
  }

  function parseShortcut(text) {
    const combo = { ctrl: false, alt: false, shift: false, meta: false, key: '' };
    for (const raw of String(text || '').split('+')) {
      const token = raw.trim().toLowerCase();
      if (token === 'mod') combo[isMac ? 'meta' : 'ctrl'] = true;
      else if (token === 'ctrl' || token === 'control') combo.ctrl = true;
      else if (token === 'alt' || token === 'option') combo.alt = true;
      else if (token === 'shift') combo.shift = true;
      else if (token === 'meta' || token === 'cmd' || token === 'command') combo.meta = true;
      else if (!combo.key) combo.key = raw.trim().toUpperCase();
    }
    return combo.key ? combo : null;
  }

  function shortcutMatches(combo, event) {
    if (!combo || event.ctrlKey !== combo.ctrl || event.metaKey !== combo.meta || event.altKey !== combo.alt) return false;
    const key = combo.key;
    // 符号键的 Shift 由键盘布局决定，不强制匹配。
    if (/^(?:[A-Z0-9]|F(?:[1-9]|1[0-2]))$/.test(key) && event.shiftKey !== combo.shift) return false;
    if (/^[A-Z]$/.test(key) && event.code === `Key${key}`) return true;
    if (/^[0-9]$/.test(key) && event.code === `Digit${key}`) return true;
    return event.key.toUpperCase() === key;
  }

  return { defaultKey, isMac, effectiveShortcut, parseShortcut, shortcutMatches };
})();

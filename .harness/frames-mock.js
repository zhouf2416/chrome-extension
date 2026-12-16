/**
 * frames-*.html 共用的 chrome 桩：让 content/content.js 以为自己在扩展里。
 * 每个 frame 各有一份（各自独立的 window.chrome / 消息监听）。
 */
window.__errors = [];
window.addEventListener('error', (event) => window.__errors.push(String(event.message)));
window.addEventListener('unhandledrejection', (event) => window.__errors.push(String(event.reason?.message || event.reason)));

let messageListener = null;

window.chrome = {
  runtime: {
    onMessage: {
      addListener(listener) {
        messageListener = listener;
      },
    },
    sendMessage() {
      return Promise.resolve();
    },
  },
  storage: {
    local: {
      get(key, callback) {
        const value = {};
        if (typeof callback === 'function') {
          setTimeout(() => callback(value), 0);
          return Promise.resolve(value);
        }
        return Promise.resolve(value);
      },
      set(value, callback) {
        setTimeout(() => callback?.(), 0);
        return Promise.resolve();
      },
    },
    onChanged: {
      addListener() {},
    },
  },
};

/** 模拟 chrome.tabs.sendMessage(id, message) → content script 的回复 */
window.__send = (message) => new Promise((resolve) => messageListener(message, {}, resolve));

/** 选中某个元素里的文字，验证跨 frame 的 page.selection */
window.__select = (selector = '#body-text') => {
  const target = document.querySelector(selector);
  if (!target) return '';
  const range = document.createRange();
  range.selectNodeContents(target);
  const selection = window.getSelection();
  selection.removeAllRanges();
  selection.addRange(range);
  return String(selection);
};

window.__clearSelection = () => window.getSelection()?.removeAllRanges();

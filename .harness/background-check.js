/**
 * background.js 的轻量验收：不启动浏览器，用 mock chrome 跑一遍
 * 「网页浮动工具栏 → 写 pendingAction → 打开侧边栏」这条链路。
 *
 *   node .harness/background-check.js
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const source = fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8');

const state = { pending: null, opened: 0, lastOpen: null };
let messageListener = null;

const chrome = {
  runtime: {
    onInstalled: { addListener() {} },
    onMessage: {
      addListener(listener) {
        messageListener = listener;
      },
    },
    getContexts: async () => [],
    sendMessage: async () => {},
  },
  contextMenus: {
    removeAll(callback) {
      callback?.();
    },
    create() {},
    onClicked: { addListener() {} },
  },
  commands: { onCommand: { addListener() {} } },
  sidePanel: {
    setPanelBehavior: async () => {},
    getOptions: async () => ({ enabled: true }),
    setOptions: async () => {},
    open: async (options) => {
      state.opened += 1;
      state.lastOpen = options;
    },
  },
  storage: {
    session: {
      set: async (value) => {
        state.pending = value.pendingAction;
      },
    },
  },
  windows: { WINDOW_ID_CURRENT: -2 },
  tabs: { query: async () => [] },
};

vm.runInNewContext(source, { chrome, console, setTimeout, Promise });

function send(message, sender) {
  return new Promise((resolve) => {
    let settled = false;
    const respond = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const result = messageListener(message, sender, respond);
    if (result !== true && !settled) resolve(undefined);
  });
}

(async () => {
  const tab = { id: 7, windowId: 3, url: 'https://example.com/post', title: '示例页面' };
  const sender = { tab };

  const translate = await send({ type: 'assistant.selectionAction', action: 'translate', text: 'hello world' }, sender);
  assert.strictEqual(translate?.ok, true, '翻译没有打开侧边栏');
  assert.strictEqual(translate?.action, 'open');
  assert.strictEqual(state.pending.moduleId, 'en', '翻译没有送到 EN 模块');
  assert.strictEqual(state.pending.payload.intent, 'translate');
  assert.strictEqual(state.pending.payload.text, 'hello world');
  assert.strictEqual(state.pending.payload.page.url, tab.url);
  assert.strictEqual(state.pending.payload.page.title, tab.title);
  assert.ok(Number.isFinite(state.pending.at), 'pendingAction 没有 at');
  assert.strictEqual(state.opened, 1);

  await send({ type: 'assistant.selectionAction', action: 'explain', text: 'x' }, sender);
  assert.strictEqual(state.pending.moduleId, 'chat');
  assert.strictEqual(state.pending.payload.intent, 'explain');

  await send({ type: 'assistant.selectionAction', action: 'read', text: 'x' }, sender);
  assert.strictEqual(state.pending.moduleId, 'en');
  assert.strictEqual(state.pending.payload.intent, 'read');

  await send({ type: 'assistant.selectionAction', action: 'search', text: 'x' }, sender);
  assert.strictEqual(state.pending.moduleId, 'search');
  assert.strictEqual(state.pending.payload.intent, 'search');

  await send({ type: 'assistant.selectionAction', action: 'ask', text: '问一下' }, sender);
  assert.strictEqual(state.pending.moduleId, 'chat');
  assert.strictEqual(state.pending.payload.intent, '', '问助手不应带 intent');
  assert.strictEqual(state.pending.payload.text, '问一下');
  assert.strictEqual(state.opened, 5);

  // 未知动作：不写交接数据、不开面板
  const before = state.pending;
  const unknown = await send({ type: 'assistant.selectionAction', action: 'nope', text: 'x' }, sender);
  assert.strictEqual(unknown, undefined);
  assert.strictEqual(state.pending, before);
  assert.strictEqual(state.opened, 5);

  // 没有 tab 时回错误，不写数据
  const noTab = await send({ type: 'assistant.selectionAction', action: 'explain', text: 'x' }, {});
  assert.strictEqual(noTab?.ok, false);
  assert.strictEqual(noTab?.error, '找不到当前标签页');
  assert.strictEqual(state.pending, before);

  // 原来的快捷键开关还在
  const toggle = await send({ type: 'assistant.togglePanel' }, sender);
  assert.strictEqual(toggle.action, 'open');
  assert.strictEqual(state.opened, 6);

  console.log('background 选中动作链路全部通过 ✔');
})().catch((error) => {
  console.error('background 验收失败：', error.message);
  process.exitCode = 1;
});

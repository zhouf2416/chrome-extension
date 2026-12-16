/**
 * 真页面检查：把 content/content.js 用 mock chrome 注入 AI Hub 的「个人知识库 → 输入/输出」页面，
 * 在真实编辑器（textarea）里拖选文字，确认浮动工具栏会贴着选中那一行弹出来。
 *
 *   node .harness/inout-page-check.js        # 需要本地 AI Hub 跑在 127.0.0.1:3010
 *
 * 和 selection-drive.js 的区别：这里不是测试页，而是真的知识库页面；
 * 用 Page.addScriptToEvaluateOnNewDocument 在 document_start 把脚本塞进主世界，
 * 时机和真实 content script 一样（扩展本身在无头 Chrome 里不注入，只能这么验）。
 */
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const CONTENT = path.join(ROOT, 'content', 'content.js');
const PROFILE = path.join(__dirname, '.chrome-profile-inout-page');
const CDP_PORT = 9337;
const PAGE_URL = process.env.INOUT_URL || 'http://127.0.0.1:3010/modules/knowledge-base/#/inout';
const FILE_NAME = process.env.INOUT_FILE || 'ai-hub.md';
const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
];
const HOST = 'aih-selection-bar';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function assert(condition, message) {
  if (!condition) throw new Error(`断言失败：${message}`);
}

function getJson(url) {
  return new Promise((resolve, reject) => {
    http
      .get(url, (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          try {
            resolve(JSON.parse(data));
          } catch (error) {
            reject(error);
          }
        });
      })
      .on('error', reject);
  });
}

const MOCK_CHROME = `
window.chrome = {
  runtime: {
    onMessage: { addListener() {} },
    sendMessage(message) { window.__selectionMessages.push(message); return Promise.resolve({ ok: true }); },
  },
  storage: {
    local: {
      get() { return Promise.resolve({}); },
      set() { return Promise.resolve(); },
    },
    onChanged: { addListener() {} },
  },
};
window.__selectionMessages = [];
`;

class Cdp {
  constructor(socket) {
    this.socket = socket;
    this.nextId = 0;
    this.pending = new Map();
    this.errors = [];
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (message.id) {
        const entry = this.pending.get(message.id);
        if (!entry) return;
        this.pending.delete(message.id);
        if (message.error) entry.reject(new Error(message.error.message));
        else entry.resolve(message.result);
        return;
      }
      if (message.method === 'Runtime.exceptionThrown') {
        const details = message.params?.exceptionDetails;
        this.errors.push(details?.exception?.description || details?.text || '未知异常');
      }
    });
  }

  send(method, params = {}) {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text || '运行时异常');
    }
    return result.result?.value;
  }

  async waitFor(expression, timeout = 15000, interval = 120) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (await this.evaluate(expression)) return true;
      await sleep(interval);
    }
    throw new Error(`等待超时：${expression}`);
  }
}

async function connect() {
  let targets = null;
  for (let i = 0; i < 100; i += 1) {
    try {
      targets = await getJson(`http://127.0.0.1:${CDP_PORT}/json/list`);
      if (targets?.some((target) => target.type === 'page')) break;
    } catch {
      /* Chrome 还没起来 */
    }
    await sleep(250);
  }
  const page = targets?.find((target) => target.type === 'page');
  if (!page) throw new Error('连不上无头 Chrome 的调试端口');
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  return new Cdp(socket);
}

async function click(cdp, x, y) {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  await sleep(200);
}

async function dragAcross(cdp, x1, y, x2) {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x1, y });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: x1, y, button: 'left', clickCount: 1 });
  const steps = 12;
  for (let i = 1; i <= steps; i += 1) {
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: x1 + ((x2 - x1) * i) / steps,
      y,
      button: 'left',
      buttons: 1,
    });
    await sleep(12);
  }
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x2, y, button: 'left', clickCount: 1 });
  await sleep(250);
}

async function run(cdp) {
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 860,
    deviceScaleFactor: 1,
    mobile: false,
  });

  // 页面导航前注入：mock chrome + 真实 content.js，相当于 document_start 的 content script
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: MOCK_CHROME + fs.readFileSync(CONTENT, 'utf8') });
  await cdp.send('Page.navigate', { url: PAGE_URL });
  await sleep(1500);
  await cdp.waitFor('Boolean(document.querySelector(".inout-editor, #view"))', 20000);
  await sleep(600);

  const fileItem = await cdp.evaluate(`(() => {
    const nodes = [...document.querySelectorAll('li, a, button, [role="treeitem"]')];
    const target = nodes.find((el) => (el.textContent || '').trim() === ${JSON.stringify(FILE_NAME)});
    if (!target) return null;
    const rect = target.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`);
  if (!fileItem) throw new Error(`页面里没找到 ${FILE_NAME}，知识库可能还没加载完`);
  await click(cdp, fileItem.x, fileItem.y);
  await cdp.waitFor('Boolean(document.querySelector(".inout-editor"))', 8000);
  await sleep(500);

  const editor = await cdp.evaluate(`(() => {
    const ta = document.querySelector('.inout-editor');
    ta.scrollIntoView({ block: 'center' });
    ta.focus();
    ta.setSelectionRange(0, 0);
    const box = ta.getBoundingClientRect();
    const cs = getComputedStyle(ta);
    return {
      value: ta.value,
      box: { left: box.left, top: box.top, right: box.right, bottom: box.bottom },
      lineHeight: parseFloat(cs.lineHeight) || 0,
      paddingLeft: parseFloat(cs.paddingLeft) || 0,
      paddingRight: parseFloat(cs.paddingRight) || 0,
      paddingTop: parseFloat(cs.paddingTop) || 0,
      borderTop: parseFloat(cs.borderTopWidth) || 0,
    };
  })()`);
  assert(editor.value.length > 0, '编辑器里没有内容');

  const lines = editor.value.split('\n');
  const targetLine = Math.max(0, lines.findIndex((line) => line.trim().length > 6));
  const contentTop = editor.box.top + editor.borderTop + editor.paddingTop;
  const lineTop = contentTop + targetLine * editor.lineHeight;
  await dragAcross(
    cdp,
    editor.box.left + editor.paddingLeft + 2,
    lineTop + editor.lineHeight / 2,
    editor.box.right - editor.paddingRight - 40,
  );

  const info = await cdp.evaluate(`(() => {
    const ta = document.querySelector('.inout-editor');
    const host = document.getElementById(${JSON.stringify(HOST)});
    const bar = host && host.shadowRoot ? host.shadowRoot.querySelector('.bar') : null;
    const rect = bar ? bar.getBoundingClientRect() : null;
    return {
      selected: ta.value.slice(ta.selectionStart, ta.selectionEnd),
      display: host ? getComputedStyle(host).display : 'no-host',
      buttons: bar ? [...bar.querySelectorAll('button')].map((b) => b.textContent.trim()) : [],
      bar: rect ? { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom } : null,
      mirrors: document.querySelectorAll('[data-aih-mirror]').length,
      messages: window.__selectionMessages.slice(),
    };
  })()`);
  console.log('选中后：', JSON.stringify({ ...info, bar: info.bar }, null, 2));

  assert(info.selected.trim().length > 0, '编辑器里没有选中文字');
  assert(info.display === 'block', `真页面里拖选后工具栏没出现（display=${info.display}）`);
  assert(info.bar, '拿不到工具栏矩形');
  assert(
    Math.abs(info.bar.bottom - (lineTop - 8)) <= Math.max(8, editor.lineHeight / 2),
    `工具栏没有贴着选中的那一行：bar.bottom=${info.bar.bottom}，行顶≈${lineTop}`,
  );
  assert(info.mirrors === 0, '量选区用的镜像 div 没有清掉');

  const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(__dirname, 'screenshot-inout-selection.png'), Buffer.from(shot.data, 'base64'));
  console.log('截图：.harness/screenshot-inout-selection.png');

  if (cdp.errors.length) throw new Error(`页面有未捕获异常：${cdp.errors.join(' | ')}`);
  console.log('\n真页面检查通过 ✔');
}

(async () => {
  let chrome = null;
  let cdp = null;
  try {
    const executable = CHROME_CANDIDATES.find((candidate) => candidate && fs.existsSync(candidate));
    if (!executable) throw new Error('找不到 Chrome，可改 CHROME_CANDIDATES');

    fs.rmSync(PROFILE, { recursive: true, force: true });
    chrome = spawn(
      executable,
      [
        '--headless=new',
        `--remote-debugging-port=${CDP_PORT}`,
        `--user-data-dir=${PROFILE}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-gpu',
        '--hide-scrollbars',
        '--window-size=1440,860',
        'about:blank',
      ],
      { stdio: 'ignore' },
    );

    cdp = await connect();
    await run(cdp);
  } catch (error) {
    console.error('\n真页面检查失败：', error.message);
    if (cdp) {
      console.error('页面异常：', JSON.stringify(cdp.errors));
      try {
        const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(path.join(__dirname, 'screenshot-inout-failure.png'), Buffer.from(shot.data, 'base64'));
        console.error('失败截图：.harness/screenshot-inout-failure.png');
      } catch {
        /* ignore */
      }
    }
    process.exitCode = 1;
  } finally {
    try {
      cdp?.socket?.close();
    } catch {
      /* ignore */
    }
    chrome?.kill();
    await sleep(400);
    try {
      fs.rmSync(PROFILE, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
})();

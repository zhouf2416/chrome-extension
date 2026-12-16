/**
 * 整页预览大纲的浏览器验收脚本：
 *   node .harness/page-drive.js
 *
 * 用 mock chrome 加载 content/content.js，模拟「页面预览」消息，检查：
 * 页面侧大纲生成、默认贴右上角、点击跳转、滚动高亮、拖动夹取、
 * 收起 / 展开、还原原文时隐藏、再次预览恢复位置、刷新后持久化。
 */
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const PROFILE = path.join(__dirname, '.chrome-profile-page');
const SHOT = path.join(__dirname, 'screenshot-page-outline.png');
const SERVER_PORT = 9311;
const CDP_PORT = 9333;
const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
];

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

function serve() {
  const types = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.png': 'image/png',
  };
  const server = http.createServer((req, res) => {
    const pathname = decodeURIComponent((req.url || '/').split('?')[0]);
    if (pathname === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }
    const file = path.resolve(ROOT, `.${pathname}`);
    if (!file.startsWith(ROOT)) {
      res.writeHead(403);
      res.end('forbidden');
      return;
    }
    fs.readFile(file, (error, data) => {
      if (error) {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream' });
      res.end(data);
    });
  });
  return new Promise((resolve) => server.listen(SERVER_PORT, '127.0.0.1', () => resolve(server)));
}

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
      if (message.method === 'Log.entryAdded' && message.params?.entry?.level === 'error') {
        this.errors.push(message.params.entry.text);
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
      const text =
        result.exceptionDetails.exception?.description ||
        result.exceptionDetails.text ||
        '运行时异常';
      throw new Error(`页面执行失败：${text}\n${expression.slice(0, 200)}`);
    }
    return result.result?.value;
  }

  async waitFor(expression, timeout = 8000, interval = 60) {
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
  for (let i = 0; i < 80; i += 1) {
    try {
      targets = await getJson(`http://127.0.0.1:${CDP_PORT}/json/list`);
      if (targets.some((target) => target.type === 'page')) break;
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
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
}

async function drag(cdp, from, dx, dy, steps = 8) {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x, y: from.y });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: from.x, y: from.y, button: 'left', clickCount: 1 });
  for (let i = 1; i <= steps; i += 1) {
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: from.x + (dx * i) / steps,
      y: from.y + (dy * i) / steps,
      button: 'left',
      buttons: 1,
    });
    await sleep(20);
  }
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x: from.x + dx,
    y: from.y + dy,
    button: 'left',
    clickCount: 1,
  });
  await sleep(400);
}

async function run(cdp) {
  await cdp.send('Runtime.enable');
  await cdp.send('Log.enable');
  await cdp.send('Page.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1000,
    height: 800,
    deviceScaleFactor: 1,
    mobile: false,
  });

  await cdp.waitFor('window.__ready === true', 12000);
  await sleep(250);

  const boot = await cdp.evaluate('window.__errors.slice()');
  assert(boot.length === 0, `加载 content.js 报错：${boot.join(' | ')}`);

  await cdp.evaluate('window.__renderPage()');
  await cdp.waitFor(`!document.getElementById('aih-md-outline')?.hidden`, 4000);
  await sleep(400);

  const info = await cdp.evaluate(`(() => {
    const root = document.getElementById('aih-md-outline');
    const panel = root.querySelector('.aih-ol-panel');
    const bar = document.getElementById('aih-md-bar');
    const rr = root.getBoundingClientRect();
    const pr = panel.getBoundingClientRect();
    return {
      exists: Boolean(root),
      items: root.querySelectorAll('.aih-ol-item').length,
      count: root.querySelector('.aih-ol-count').textContent,
      collapsed: root.dataset.collapsed,
      root: { left: rr.left, top: rr.top, right: rr.right, bottom: rr.bottom, width: rr.width, height: rr.height },
      panel: { left: pr.left, top: pr.top, right: pr.right, bottom: pr.bottom, width: pr.width, height: pr.height },
      viewport: { width: innerWidth, height: innerHeight },
      outlineZ: Number(getComputedStyle(root).zIndex),
      barZ: Number(getComputedStyle(bar).zIndex),
      originalHidden: getComputedStyle(document.getElementById('original')).display === 'none',
      previewVisible: Boolean(document.querySelector('#aih-md-host .aih-md-article')),
      errors: window.__errors.slice(),
    };
  })()`);
  console.log('页面大纲初始状态：', JSON.stringify(info, null, 2));
  assert(info.items === 18, `页面大纲项 ${info.items} 个，应为 18 个`);
  assert(info.count === '18', `计数显示 ${info.count}`);
  assert(info.collapsed === 'false', '默认应为展开状态');
  assert(info.panel.right <= info.viewport.width - 15, '默认没有贴右侧');
  assert(Math.abs(info.panel.top - 64) <= 1, `默认顶部应贴 64px，实际 ${info.panel.top}`);
  assert(info.panel.height > 200, '面板没有展开');
  assert(info.outlineZ < info.barZ, '大纲的层级压过了页面预览浮动条');
  assert(info.originalHidden, '页面原文没有被藏起来');
  assert(info.previewVisible, '页面预览正文没有出现');
  assert(info.errors.length === 0, `渲染后报错：${info.errors.join(' | ')}`);

  // 点一个中间标题：正文滚动，当前项高亮
  const item = await cdp.evaluate(`(() => {
    const node = [...document.querySelectorAll('.aih-ol-item')].find((item) => item.textContent.includes('2.1 编辑'));
    const rect = node.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`);
  await click(cdp, item.x, item.y);
  await sleep(1000);
  const jumped = await cdp.evaluate(`(() => {
    const active = document.querySelector('.aih-ol-item.is-active');
    return { scrollY, active: active?.textContent || '', errors: window.__errors.slice() };
  })()`);
  console.log('页面点击标题后：', JSON.stringify(jumped));
  assert(jumped.scrollY > 100, `点击目录没有滚动页面（scrollY=${jumped.scrollY}）`);
  assert(jumped.active.includes('2.1 编辑'), `高亮没有跟到 2.1 编辑，而是 ${jumped.active || '无'}`);
  assert(jumped.errors.length === 0, `点击后报错：${jumped.errors.join(' | ')}`);

  // 拖动：往左下拖，right 应该变大、top 变大
  const handle = await cdp.evaluate(`(() => {
    const rect = document.querySelector('.aih-ol-head').getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`);
  const beforeDrag = await cdp.evaluate(`(() => {
    const rect = document.getElementById('aih-md-outline').getBoundingClientRect();
    return { left: rect.left, top: rect.top };
  })()`);
  await drag(cdp, handle, -160, 80);

  const afterDrag = await cdp.evaluate(`(() => {
    const root = document.getElementById('aih-md-outline');
    const rect = root.getBoundingClientRect();
    const stored = JSON.parse(localStorage.getItem('harness.pageStorage') || '{}')['markdown.pageOutline'];
    return { left: rect.left, top: rect.top, dragging: root.classList.contains('is-dragging'), stored };
  })()`);
  console.log('页面拖动后：', JSON.stringify({ beforeDrag, afterDrag }));
  assert(Math.abs(afterDrag.left - (beforeDrag.left - 160)) <= 3, `水平拖动无效果：${beforeDrag.left} → ${afterDrag.left}`);
  assert(Math.abs(afterDrag.top - (beforeDrag.top + 80)) <= 3, `垂直拖动无效果：${beforeDrag.top} → ${afterDrag.top}`);
  assert(!afterDrag.dragging, '拖动结束后还留着 is-dragging');
  assert(Number.isFinite(afterDrag.stored?.right), '拖动后没有写入页面存储');

  // 拖出左上角：应该被夹回视口内
  const handle2 = await cdp.evaluate(`(() => {
    const rect = document.querySelector('.aih-ol-head').getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`);
  await drag(cdp, handle2, -2000, -2000, 6);
  const clamped = await cdp.evaluate(`(() => {
    const root = document.getElementById('aih-md-outline').getBoundingClientRect();
    return { left: root.left, top: root.top, right: root.right, bottom: root.bottom, width: innerWidth, height: innerHeight };
  })()`);
  console.log('页面越界夹取：', JSON.stringify(clamped));
  assert(clamped.left >= 11, '左上越界没有被夹回左侧');
  assert(clamped.top >= 11, '左上越界没有被夹回顶部');

  // 收起 / 展开
  const collapse = await cdp.evaluate(`(() => {
    const rect = document.querySelector('.aih-ol-collapse').getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`);
  await click(cdp, collapse.x, collapse.y);
  await sleep(400);
  const collapsed = await cdp.evaluate(`(() => {
    const root = document.getElementById('aih-md-outline');
    return {
      collapsed: root.dataset.collapsed,
      panelVisible: Boolean(root.querySelector('.aih-ol-panel').getClientRects().length),
      toggleVisible: Boolean(root.querySelector('.aih-ol-toggle').getClientRects().length),
      stored: JSON.parse(localStorage.getItem('harness.pageStorage') || '{}')['markdown.pageOutline'],
    };
  })()`);
  console.log('页面收起后：', JSON.stringify(collapsed));
  assert(collapsed.collapsed === 'true', '页面大纲收起没有生效');
  assert(!collapsed.panelVisible, '收起后面板还在');
  assert(collapsed.toggleVisible, '收起后小按钮没有出现');
  assert(collapsed.stored?.collapsed === true, '收起状态没有写入页面存储');

  const toggle = await cdp.evaluate(`(() => {
    const rect = document.querySelector('.aih-ol-toggle').getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`);
  await click(cdp, toggle.x, toggle.y);
  await sleep(400);
  const expanded = await cdp.evaluate(`(() => {
    const root = document.getElementById('aih-md-outline');
    const rect = root.getBoundingClientRect();
    return { collapsed: root.dataset.collapsed, left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: innerWidth, height: innerHeight };
  })()`);
  assert(expanded.collapsed === 'false', '页面大纲展开没有生效');
  assert(expanded.left >= 11 && expanded.top >= 11 && expanded.right <= expanded.width - 11 && expanded.bottom <= expanded.height - 11, '展开后跑出视口');

  // 还原原文：大纲跟着隐藏，原内容回来
  await cdp.evaluate('window.__restorePage()');
  await sleep(400);
  const restored = await cdp.evaluate(`(() => {
    const root = document.getElementById('aih-md-outline');
    return {
      outlineHidden: !root || root.hidden,
      originalVisible: getComputedStyle(document.getElementById('original')).display !== 'none',
      previewGone: !document.getElementById('aih-md-host'),
      errors: window.__errors.slice(),
    };
  })()`);
  console.log('还原原文后：', JSON.stringify(restored));
  assert(restored.outlineHidden, '还原原文后大纲还浮着');
  assert(restored.originalVisible, '还原原文后页面原内容没有回来');
  assert(restored.previewGone, '还原原文后预览 host 还在');
  assert(restored.errors.length === 0, `还原后报错：${restored.errors.join(' | ')}`);

  // 再预览：位置和展开状态应该保留
  const savedPos = expanded;
  await cdp.evaluate('window.__renderPage()');
  await cdp.waitFor(`!document.getElementById('aih-md-outline')?.hidden`, 4000);
  await sleep(400);
  const again = await cdp.evaluate(`(() => {
    const root = document.getElementById('aih-md-outline');
    const rect = root.getBoundingClientRect();
    return { left: rect.left, top: rect.top, collapsed: root.dataset.collapsed, items: root.querySelectorAll('.aih-ol-item').length };
  })()`);
  console.log('再次预览：', JSON.stringify(again));
  assert(again.collapsed === 'false', '再次预览后展开状态没有保留');
  assert(again.items === 18, '再次预览后目录项丢失');
  assert(Math.abs(again.left - savedPos.left) <= 3 && Math.abs(again.top - savedPos.top) <= 3, '再次预览后位置没有保留');

  // 刷新页面，再从存储恢复位置和收起状态
  await cdp.send('Page.reload', { ignoreCache: true });
  await cdp.waitFor('window.__ready === true', 12000);
  await sleep(300);
  await cdp.evaluate('window.__renderPage()');
  await cdp.waitFor(`!document.getElementById('aih-md-outline')?.hidden`, 4000);
  await sleep(400);
  const reloaded = await cdp.evaluate(`(() => {
    const root = document.getElementById('aih-md-outline');
    const rect = root.getBoundingClientRect();
    return {
      left: rect.left,
      top: rect.top,
      collapsed: root.dataset.collapsed,
      items: root.querySelectorAll('.aih-ol-item').length,
      stored: JSON.parse(localStorage.getItem('harness.pageStorage') || '{}')['markdown.pageOutline'],
      errors: window.__errors.slice(),
    };
  })()`);
  console.log('刷新后：', JSON.stringify(reloaded));
  assert(reloaded.items === 18, '刷新后页面大纲没有重建');
  assert(reloaded.errors.length === 0, `刷新后报错：${reloaded.errors.join(' | ')}`);
  assert(Number.isFinite(reloaded.stored?.right) && Number.isFinite(reloaded.stored?.top), '刷新后没有从存储读到位置');

  // 收起后刷新：收起状态也应该记住
  await cdp.evaluate(`document.querySelector('.aih-ol-collapse').click()`);
  await sleep(400);
  const collapsedStored = await cdp.evaluate(
    `JSON.parse(localStorage.getItem('harness.pageStorage') || '{}')['markdown.pageOutline']`,
  );
  assert(collapsedStored?.collapsed === true, '页面侧收起状态没有写入存储');

  await cdp.send('Page.reload', { ignoreCache: true });
  await cdp.waitFor('window.__ready === true', 12000);
  await sleep(300);
  await cdp.evaluate('window.__renderPage()');
  await cdp.waitFor(`!document.getElementById('aih-md-outline')?.hidden`, 4000);
  await sleep(400);
  const reloadedCollapsed = await cdp.evaluate(`(() => {
    const root = document.getElementById('aih-md-outline');
    return {
      collapsed: root.dataset.collapsed,
      panelVisible: Boolean(root.querySelector('.aih-ol-panel').getClientRects().length),
      toggleVisible: Boolean(root.querySelector('.aih-ol-toggle').getClientRects().length),
    };
  })()`);
  console.log('页面刷新后（收起）：', JSON.stringify(reloadedCollapsed));
  assert(
    reloadedCollapsed.collapsed === 'true' && !reloadedCollapsed.panelVisible && reloadedCollapsed.toggleVisible,
    '页面刷新后没有恢复收起状态',
  );
  await cdp.evaluate(`document.querySelector('.aih-ol-toggle').click()`);
  await sleep(400);

  // 窄窗口：重新夹进视口
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 520,
    height: 700,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await sleep(500);
  const narrow = await cdp.evaluate(`(() => {
    const root = document.getElementById('aih-md-outline').getBoundingClientRect();
    return { left: root.left, top: root.top, right: root.right, bottom: root.bottom, width: innerWidth, height: innerHeight };
  })()`);
  console.log('页面窄窗口：', JSON.stringify(narrow));
  assert(narrow.left >= 11 && narrow.top >= 11 && narrow.right <= narrow.width - 11 && narrow.bottom <= narrow.height - 11, '窄窗口下大纲超出视口');

  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1000,
    height: 800,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await sleep(300);

  // 清掉测试期间拖到的位置，用默认右上角截一张干净的图
  await cdp.evaluate(`localStorage.removeItem('harness.pageStorage')`);
  await cdp.send('Page.reload', { ignoreCache: true });
  await cdp.waitFor('window.__ready === true', 12000);
  await sleep(300);
  await cdp.evaluate('window.__renderPage()');
  await cdp.waitFor(`!document.getElementById('aih-md-outline')?.hidden`, 4000);
  await sleep(400);
  await cdp.evaluate('window.scrollTo(0, 0)');
  await sleep(200);

  const screenshot = await cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(SHOT, Buffer.from(screenshot.data, 'base64'));
  console.log('截图：', SHOT);

  const runtimeErrors = await cdp.evaluate('window.__errors.slice()');
  assert(runtimeErrors.length === 0, `页面运行期有未捕获异常：${runtimeErrors.join(' | ')}`);
  assert(cdp.errors.length === 0, `CDP 捕获到错误：${cdp.errors.join(' | ')}`);

  console.log('\n页面侧大纲全部通过 ✔');
}

(async () => {
  let server = null;
  let chrome = null;
  let cdp = null;
  try {
    const executable = CHROME_CANDIDATES.find((candidate) => candidate && fs.existsSync(candidate));
    if (!executable) throw new Error('找不到 Chrome，可改 CHROME_CANDIDATES');

    fs.rmSync(PROFILE, { recursive: true, force: true });
    server = await serve();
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
        '--window-size=1000,800',
        `http://127.0.0.1:${SERVER_PORT}/.harness/page-test.html`,
      ],
      { stdio: 'ignore' },
    );

    cdp = await connect();
    await run(cdp);
  } catch (error) {
    console.error('\n页面侧验收失败：', error.message);
    if (cdp?.errors?.length) console.error('CDP 错误：', cdp.errors.join('\n'));
    if (cdp) {
      try {
        const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(path.join(__dirname, 'screenshot-page-failure.png'), Buffer.from(shot.data, 'base64'));
        console.error('失败截图：', path.join(__dirname, 'screenshot-page-failure.png'));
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
    server?.close();
    await sleep(300);
    fs.rmSync(PROFILE, { recursive: true, force: true });
  }
})();

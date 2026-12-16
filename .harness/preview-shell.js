/**
 * 临时预览脚本：无头 Chrome 打开 sidepanel.html，注入 chrome / fetch 桩，
 * 截图并输出顶栏与输入区的布局数据。只用于本地验收，不属于扩展。
 */
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const PROFILE = path.join(__dirname, '.preview-profile');
const SHOT = path.join(__dirname, 'preview-shell-online.png');
const SHOT_NARROW = path.join(__dirname, 'preview-shell-narrow.png');
const SERVER_PORT = 9321;
const CDP_PORT = 9341;
const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const STUB = `
(function () {
  const state = {
    local: {
      'assistant.settings': {
        hub: { baseUrl: 'http://127.0.0.1:3010', token: '' },
        services: { chat: 'deepseek-chat', translate: 'deepseek-chat', search: 'deepseek-search' },
        behavior: { pageContextLimit: 12000 },
        shortcut: { openPanel: 'Mod+K' }
      }
    },
    session: { 'assistant.hubStatus': { ok: true, port: 3010, at: Date.now() } }
  };
  const area = (bucket) => ({
    get(keys) {
      if (keys == null) return Promise.resolve(Object.assign({}, bucket));
      if (typeof keys === 'string') {
        return Promise.resolve(bucket[keys] === undefined ? {} : { [keys]: bucket[keys] });
      }
      const out = {};
      if (Array.isArray(keys)) for (const key of keys) if (bucket[key] !== undefined) out[key] = bucket[key];
      return Promise.resolve(out);
    },
    set(items) { Object.assign(bucket, items); return Promise.resolve(); },
    remove(keys) { for (const key of [].concat(keys)) delete bucket[key]; return Promise.resolve(); }
  });
  window.chrome = {
    storage: {
      local: area(state.local),
      session: area(state.session),
      onChanged: { addListener() {}, removeListener() {} }
    },
    runtime: { openOptionsPage() {}, getURL: (p) => p, onMessage: { addListener() {} } },
    tabs: { query: async () => [], sendMessage: async () => ({}) },
    scripting: { executeScript: async () => [] }
  };
  const json = (data) => new Response(JSON.stringify(data), {
    status: 200,
    headers: { 'content-type': 'application/json' }
  });
  window.fetch = async (input) => {
    const url = String(input);
    if (url.includes('/api/health')) return json({ ok: true, port: 3010 });
    if (url.includes('/api/services')) {
      return json({
        services: [
          { id: 'deepseek-chat', name: 'deepseek-flash', type: 'chat', hasKey: true, enabled: true }
        ]
      });
    }
    throw new Error('preview stub has no route: ' + url);
  };
})();
`;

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
      let body = data;
      if (pathname === '/sidepanel.html') {
        body = Buffer.from(
          data.toString('utf8').replace('<head>', `<head>\n<script>${STUB}</script>`),
          'utf8',
        );
      }
      res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream' });
      res.end(body);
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
    socket.addEventListener('close', () => {
      for (const entry of this.pending.values()) entry.reject(new Error('CDP 连接已关闭'));
      this.pending.clear();
    });
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (message.id) {
        const entry = this.pending.get(message.id);
        if (!entry) return;
        this.pending.delete(message.id);
        if (message.error) entry.reject(new Error(`${message.method || 'CDP'}: ${message.error.message}`));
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
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        reject(new Error(`CDP 超时：${method}`));
      }, 15000);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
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
      const text = result.exceptionDetails.exception?.description || result.exceptionDetails.text || '运行时异常';
      throw new Error(`页面执行失败：${text}\n${expression.slice(0, 200)}`);
    }
    return result.result?.value;
  }

  async waitFor(expression, timeout = 8000, interval = 60) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const value = await this.evaluate(expression);
      if (value) return value;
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

const MEASURE = `(() => {
  const box = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
  };
  return {
    viewport: { w: innerWidth, h: innerHeight },
    doc: {
      scrollX,
      scrollY,
      scrollWidth: document.documentElement.scrollWidth,
      bodyScrollWidth: document.body.scrollWidth,
    },
    tabsScroll: {
      scrollLeft: document.querySelector('#tabs')?.scrollLeft,
      scrollWidth: document.querySelector('#tabs')?.scrollWidth,
      clientWidth: document.querySelector('#tabs')?.clientWidth,
    },
    topbar: box(document.querySelector('.topbar')),
    tabs: box(document.querySelector('#tabs')),
    status: box(document.querySelector('#hub-status')),
    statusText: document.querySelector('#hub-status-text')?.textContent,
    statusVisible: Boolean(document.querySelector('#hub-status-text')?.offsetParent),
    refresh: box(document.querySelector('#btn-refresh')),
    settings: box(document.querySelector('#btn-settings')),
    tabItems: [...document.querySelectorAll('.tab')].map((tab) => ({
      label: tab.textContent,
      selected: tab.getAttribute('aria-selected') === 'true',
      clipped: tab.scrollWidth > tab.clientWidth + 1,
      scrollWidth: tab.scrollWidth,
      clientWidth: tab.clientWidth,
      ...box(tab),
    })),
    toolbar: box(document.querySelector('.chat-toolbar')),
    body: box(document.querySelector('.chat-body')),
    footer: box(document.querySelector('.module-foot')),
    input: box(document.querySelector('.chat-input')),
    send: box(document.querySelector('.chat-send')),
    sendText: document.querySelector('.chat-send')?.textContent,
    sendRightGap: (() => {
      const foot = document.querySelector('.module-foot')?.getBoundingClientRect();
      const send = document.querySelector('.chat-send')?.getBoundingClientRect();
      return foot && send ? Math.round(foot.right - send.right) : null;
    })(),
    sendBottomGap: (() => {
      const foot = document.querySelector('.module-foot')?.getBoundingClientRect();
      const send = document.querySelector('.chat-send')?.getBoundingClientRect();
      return foot && send ? Math.round(foot.bottom - send.bottom) : null;
    })(),
    errors: window.__errors || [],
  };
})()`;

async function run(cdp) {
  await cdp.send('Runtime.enable');
  await cdp.send('Log.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 452,
    height: 760,
    deviceScaleFactor: 2,
    mobile: false,
  });
  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${SERVER_PORT}/sidepanel.html` });
  await cdp.waitFor(
    `document.querySelectorAll('.tab').length === 4 && Boolean(document.querySelector('.chat-send'))`,
    12000,
  );
  await sleep(700);

  const wide = await cdp.evaluate(MEASURE);
  console.log('宽 452：', JSON.stringify(wide, null, 2));

  const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(SHOT, Buffer.from(shot.data, 'base64'));

  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 360,
    height: 720,
    deviceScaleFactor: 2,
    mobile: false,
  });
  await sleep(400);
  const narrow = await cdp.evaluate(MEASURE);
  console.log('窄 360：', JSON.stringify(narrow, null, 2));
  const shotNarrow = await cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(SHOT_NARROW, Buffer.from(shotNarrow.data, 'base64'));

  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 320,
    height: 680,
    deviceScaleFactor: 2,
    mobile: false,
  });
  await sleep(400);
  const narrowest = await cdp.evaluate(MEASURE);
  console.log('窄 320：', JSON.stringify(narrowest.tabItems, null, 2));

  const clippings = [...wide.tabItems, ...narrow.tabItems, ...narrowest.tabItems]
    .filter((tab) => tab.clipped)
    .map((tab) => `${tab.label}@${tab.w}`);
  if (clippings.length) console.log('被截断的标签：', clippings.join('、'));
  if (wide.statusText !== '已连接') throw new Error(`状态文案不对：${wide.statusText}`);
  const center = (box) => box.y + box.h / 2;
  if (Math.abs(center(wide.refresh) - center(wide.status)) < 4 && Math.abs(center(wide.refresh) - center(wide.tabs)) < 4) {
    console.log('状态、刷新按钮、标签在同一行 ✔');
  } else {
    throw new Error('状态/刷新按钮/标签不在同一行');
  }
  if (!(wide.send.y >= wide.input.y && wide.send.y < wide.input.y + wide.input.h)) {
    throw new Error('发送按钮没有和输入框并排');
  }
  if (cdp.errors.length) throw new Error(`CDP 捕获到错误：${cdp.errors.join(' | ')}`);

  console.log('截图：', SHOT, SHOT_NARROW);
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
        '--window-size=452,760',
        'about:blank',
      ],
      { stdio: 'ignore' },
    );

    cdp = await connect();
    await run(cdp);
    console.log('\n预览通过 ✔');
  } catch (error) {
    console.error('\n预览失败：', error.message);
    if (cdp?.errors?.length) console.error('CDP 错误：', cdp.errors.join('\n'));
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

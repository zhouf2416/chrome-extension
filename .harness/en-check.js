/**
 * EN 模块验收脚本（无第三方依赖）：
 *   node .harness/en-check.js
 *
 * 起静态服务器 + 无头 Chrome，注入 chrome / fetch 桩，检查合并后的 EN 模块：
 * 顶栏只有四个按钮、三个子页签切换、中英方向自动判断、精读分词与查词、生词本收藏。
 * 截图写在 .harness/en-*.png。
 */
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const PROFILE = path.join(__dirname, '.en-profile');
const SERVER_PORT = 9337;
const CDP_PORT = 9347;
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

const STUB = `
(function () {
  const stored = {
    local: {
      'assistant.settings': {
        hub: { baseUrl: 'http://127.0.0.1:3010', token: '' },
        services: { chat: 'deepseek-chat', translate: 'deepseek-chat', search: 'deepseek-search' },
        behavior: { pageContextLimit: 12000 },
        ui: { lastTab: 'en' },
        shortcut: { openPanel: 'Ctrl+M' }
      }
    },
    session: { 'assistant.hubStatus': { ok: true, port: 3010, at: Date.now() } }
  };
  const area = (bucket) => ({
    get(keys) {
      if (keys == null) return Promise.resolve(Object.assign({}, bucket));
      if (typeof keys === 'string') return Promise.resolve(bucket[keys] === undefined ? {} : { [keys]: bucket[keys] });
      const out = {};
      if (Array.isArray(keys)) for (const key of keys) if (bucket[key] !== undefined) out[key] = bucket[key];
      return Promise.resolve(out);
    },
    set(items) { Object.assign(bucket, items); return Promise.resolve(); },
    remove(keys) { for (const key of [].concat(keys)) delete bucket[key]; return Promise.resolve(); }
  });
  // ?pending=1 模拟右键菜单：交接数据在页面启动前就写好了
  if (location.search.includes('pending=1')) {
    stored.session.pendingAction = {
      moduleId: 'en',
      payload: { intent: 'translate', text: 'Hello from menu', page: { url: '', title: '' } },
      at: Date.now()
    };
  }
  window.chrome = {
    storage: { local: area(stored.local), session: area(stored.session), onChanged: { addListener() {}, removeListener() {} } },
    runtime: { openOptionsPage() {}, getURL: (p) => p, onMessage: { addListener() {} }, sendMessage: async () => ({}) },
    sidePanel: { setOptions: async () => {}, getOptions: async () => ({ enabled: true }), open: async () => {} },
    windows: { getCurrent: (cb) => cb({ id: 1 }), WINDOW_ID_CURRENT: -2 },
    tabs: { query: async () => [], sendMessage: async () => ({}) },
    scripting: { executeScript: async () => [] }
  };

  const json = (data) => new Response(JSON.stringify(data), {
    status: 200,
    headers: { 'content-type': 'application/json' }
  });
  const realFetch = window.fetch;
  window.fetch = async (input, init) => {
    const url = String(input);
    if (url.includes('/api/health')) return json({ ok: true, port: 3010 });
    if (url.includes('/api/services')) {
      return json({ services: [{ id: 'deepseek-chat', name: 'deepseek-flash', type: 'chat', hasKey: true, enabled: true }] });
    }
    if (url.includes('/gateway/')) {
      const body = init && init.body ? String(init.body) : '';
      const content = body.includes('单词')
        ? '音标：/həˈləʊ/\\n释义：int. 你好；喂\\n例句：Hello, how are you? —— 你好，你好吗？'
        : body.includes('Hello from menu')
          ? '来自菜单的问候。'
          : 'Hello again.';
      return json({ choices: [{ message: { content } }] });
    }
    if (url.startsWith('http://127.0.0.1:3010')) return json({ ok: true });
    return realFetch(input, init);
  };
})();
`;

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
    socket.addEventListener('close', () => {
      for (const entry of this.pending.values()) entry.reject(new Error('CDP 已关闭'));
      this.pending.clear();
    });
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (!message.id) return;
      const entry = this.pending.get(message.id);
      if (!entry) return;
      this.pending.delete(message.id);
      if (message.error) entry.reject(new Error(`CDP: ${message.error.message}`));
      else entry.resolve(message.result);
    });
  }

  send(method, params = {}) {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        reject(new Error(`CDP 超时：${method}`));
      }, 20000);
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
      const text = result.exceptionDetails.exception?.description || result.exceptionDetails.text;
      throw new Error(`页面执行失败：${text}`);
    }
    return result.result?.value;
  }

  async waitFor(expression, timeout = 8000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      try {
        if (await this.evaluate(expression)) return true;
      } catch {
        /* 页面正在导航 */
      }
      await sleep(50);
    }
    return false;
  }

  async shot(name) {
    const shot = await this.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(__dirname, name), Buffer.from(shot.data, 'base64'));
  }
}

async function connect() {
  for (let i = 0; i < 100; i += 1) {
    try {
      const targets = await getJson(`http://127.0.0.1:${CDP_PORT}/json/list`);
      const page = targets.find((target) => target.type === 'page');
      if (page) {
        const socket = new WebSocket(page.webSocketDebuggerUrl);
        await new Promise((resolve, reject) => {
          socket.addEventListener('open', resolve, { once: true });
          socket.addEventListener('error', reject, { once: true });
        });
        return new Cdp(socket);
      }
    } catch {
      /* Chrome 还没起来 */
    }
    await sleep(200);
  }
  throw new Error('连不上无头 Chrome');
}

/* ---------------- 验收步骤 ---------------- */

async function check(cdp) {
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 452,
    height: 760,
    deviceScaleFactor: 2,
    mobile: false,
  });
  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${SERVER_PORT}/sidepanel.html?debug=1` });

  assert(await cdp.waitFor("Boolean(document.querySelector('.en-head'))"), 'EN 模块没有挂载');
  await sleep(200);

  const topTabs = JSON.parse(await cdp.evaluate("JSON.stringify([...document.querySelectorAll('#tabs .tab')].map((n) => n.textContent))"));
  assert(topTabs.join('/') === '会话/搜索/EN/MD 预览', `顶栏按钮不对：${topTabs.join('/')}`);

  const subTabs = await cdp.evaluate("JSON.stringify([...document.querySelectorAll('.en-head .segmented button')].map((n) => n.textContent))");
  assert(JSON.parse(subTabs).join('/') === '翻译/精读/生词本', `EN 子页签不对：${subTabs}`);

  const targets = await cdp.evaluate("JSON.stringify([...document.querySelector('[data-pane=translate] select').options].map((n) => n.textContent))");
  assert(JSON.parse(targets).join('/') === '中文/英文', `翻译目标语言不是只有中英：${targets}`);

  /* ----- 翻译：方向自动判断 ----- */
  const setSource = (value) => `(() => {
    const ta = document.querySelector('[data-pane=translate] textarea');
    ta.value = ${JSON.stringify(value)};
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`;

  await cdp.evaluate(setSource('你好，世界'));
  await sleep(150);
  assert((await cdp.evaluate("document.querySelector('[data-pane=translate] select').value")) === 'en', '中文原文没有自动切到译成英文');

  await cdp.evaluate(setSource('Hello world'));
  await sleep(150);
  assert((await cdp.evaluate("document.querySelector('[data-pane=translate] select').value")) === 'zh', '英文原文没有自动切到译成中文');

  // 手动改方向后，打字不再被自动翻转
  await cdp.evaluate("(() => { const s = document.querySelector('[data-pane=translate] select'); s.value = 'en'; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()");
  await sleep(50);
  await cdp.evaluate(setSource('你好，再次见面'));
  await sleep(150);
  assert((await cdp.evaluate("document.querySelector('[data-pane=translate] select').value")) === 'en', '手动选的方向被打字覆盖了');

  await cdp.evaluate("document.querySelector('.en-run').click()");
  assert(await cdp.waitFor("Boolean(document.querySelector('.en-result .result-card .md')) && document.querySelector('.en-result .result-card .md').textContent.trim().length > 0"), '翻译没有输出');
  assert((await cdp.evaluate("document.querySelector('.en-result .result-card .md').textContent.trim()")) === 'Hello again.', '译文内容不对');
  await cdp.shot('en-translate.png');

  /* ----- 精读：分词 + 查词 + 收藏 ----- */
  await cdp.evaluate("document.querySelectorAll('.en-head .segmented button')[1].click()");
  await sleep(80);
  assert(
    await cdp.evaluate("!document.querySelector('[data-pane=read]').hidden && document.querySelector('[data-pane=translate]').hidden"),
    '切到精读后页面没有切换',
  );

  await cdp.evaluate(`(() => {
    const ta = document.querySelector('[data-pane=read] textarea');
    ta.value = 'Hello world, this is a test.';
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  assert(await cdp.waitFor("document.querySelectorAll('.reader .word').length > 0"), '精读没有把英文拆成可点的单词');

  await cdp.evaluate("document.querySelector('.reader .word').click()");
  assert(await cdp.waitFor("Boolean(document.querySelector('.word-card .word-def')) && document.querySelector('.word-card .word-def').textContent.includes('释义')"), '查词没有返回释义');
  await cdp.shot('en-read.png');

  const saveBtn = "(() => { const b = [...document.querySelectorAll('.word-card button')].find((n) => n.textContent === '加入生词本'); if (!b) return false; b.click(); return true; })()";
  assert(await cdp.evaluate(saveBtn), '找不到「加入生词本」按钮');
  await sleep(200);
  assert((await cdp.evaluate("document.querySelectorAll('.en-head .segmented button')[2].textContent")).includes('1'), '生词本页签没有更新数量');

  /* ----- 生词本 ----- */
  await cdp.evaluate("document.querySelectorAll('.en-head .segmented button')[2].click()");
  await sleep(100);
  assert(await cdp.evaluate("document.querySelectorAll('.word-row').length === 1"), '生词本没有出现刚收藏的词');
  await cdp.shot('en-words.png');

  /* ----- 右键「翻译」：模块首次挂载就带 payload，必须等设置到了再跑 ----- */
  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${SERVER_PORT}/sidepanel.html?debug=1&pending=1` });
  assert(
    await cdp.waitFor(
      "Boolean(document.querySelector('.en-result .result-card .md')) && document.querySelector('.en-result .result-card .md').textContent.includes('来自菜单的问候')",
    ),
    '右键「翻译」首次挂载时没有自动跑',
  );
  assert((await cdp.evaluate("document.querySelector('[data-pane=translate] select').value")) === 'zh', '右键翻译的英文原文没有自动切到译成中文');

  console.log('通过：四个顶栏按钮 / 三个子页签 / 只保留中英 / 方向自动判断 / 手动方向优先 / 流式译文 / 精读分词 / 查词 / 生词本收藏 / 右键首次挂载自动翻译');
}

(async () => {
  let chrome = null;
  let cdp = null;
  let server = null;
  try {
    const executable = CHROME_CANDIDATES.find((candidate) => candidate && fs.existsSync(candidate));
    if (!executable) throw new Error('找不到 Chrome');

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
    await check(cdp);
  } catch (error) {
    console.error('\n验收失败：', error.message);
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
    try {
      fs.rmSync(PROFILE, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
})();

/**
 * 侧边栏启动耗时基准（无头 Chrome + 本地静态服务 + chrome API 桩）。
 *
 *   node .harness/panel-bench.js --runs=5
 *   node .harness/panel-bench.js --runs=3 --storage-delay=8 --services-delay=600
 *   node .harness/panel-bench.js --runs=3 --last-tab=markdown
 *
 * 测的是「面板页面自己的启动路径」：解析 → 模块图 → 挂载 → 首屏内容。
 * chrome.storage 用桩替代（--storage-delay 模拟 IPC 延迟），Hub 用桩 fetch
 * （--services-delay 模拟慢接口）。布局/截图默认 452×760。
 */
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const PROFILE = path.join(__dirname, '.bench-profile');
const SHOT = path.join(__dirname, 'bench-shot.png');
const SERVER_PORT = 9331;
const CDP_PORT = 9341;

const args = Object.fromEntries(
  process.argv.slice(2).map((item) => {
    const [key, value = 'true'] = item.replace(/^--/, '').split('=');
    return [key, value];
  }),
);

const RUNS = Number(args.runs || 5);
const STORAGE_DELAY = Number(args['storage-delay'] || 0);
const SERVICES_DELAY = Number(args['services-delay'] || 0);
const LAST_TAB = args['last-tab'] || '';
const HINT = args.hint || '';
const SEED_CACHE = args['seed-cache'] === 'true';
const NO_PRELOAD = args['no-preload'] === 'true';
const ASSET_DELAY = Number(args['asset-delay'] || 0);
const STALL = Number(args.stall || 0);
const COLD = args.cold === 'true';
const NO_SHOT = args.shot === 'false';

const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

/* ---------------- chrome API 桩 ---------------- */

const STUB = `
(function () {
  const delay = ${STORAGE_DELAY};
  const stall = ${STALL};
  // 模拟主线程被占满：整段忙等，用来看 app.js 里的 stall 探针报不报得出来
  const spin = () => {
    if (!stall) return;
    const end = performance.now() + stall;
    while (performance.now() < end) { /* busy */ }
  };
  const wait = (value) =>
    delay ? new Promise((resolve) => setTimeout(() => resolve(value), delay)) : Promise.resolve(value);

  const stored = {
    local: {
      'assistant.settings': {
        hub: { baseUrl: 'http://127.0.0.1:3010', token: '' },
        services: { chat: 'deepseek-chat', translate: 'deepseek-chat', search: 'deepseek-search' },
        behavior: { pageContextLimit: 12000 },
        ui: { lastTab: ${JSON.stringify(LAST_TAB || 'chat')} },
        shortcut: { openPanel: 'Ctrl+M' }
      }
    },
    session: {
      'assistant.hubStatus': { ok: true, port: 3010, at: Date.now() }
      ${SEED_CACHE ? `,
      'assistant.servicesCache': {
        key: 'http://127.0.0.1:3010\\n',
        at: Date.now(),
        services: [
          { id: 'deepseek-chat', name: 'deepseek-flash', type: 'chat', hasKey: true, enabled: true },
          { id: 'deepseek-search', name: 'deepseek-search', type: 'search', hasKey: true, enabled: true }
        ]
      }` : ''}
    }
  };
  const area = (bucket) => ({
    get(keys) {
      spin();
      if (keys == null) return wait(Object.assign({}, bucket));
      if (typeof keys === 'string') {
        return wait(bucket[keys] === undefined ? {} : { [keys]: bucket[keys] });
      }
      const out = {};
      if (Array.isArray(keys)) for (const key of keys) if (bucket[key] !== undefined) out[key] = bucket[key];
      return wait(out);
    },
    set(items) { Object.assign(bucket, items); return wait(); },
    remove(keys) { for (const key of [].concat(keys)) delete bucket[key]; return wait(); }
  });
  window.chrome = {
    storage: { local: area(stored.local), session: area(stored.session), onChanged: { addListener() {}, removeListener() {} } },
    runtime: {
      openOptionsPage() {},
      getURL: (p) => p,
      onMessage: { addListener() {} },
      sendMessage: async () => ({})
    },
    sidePanel: { setOptions: async () => {}, getOptions: async () => ({ enabled: true }), open: async () => {} },
    windows: { getCurrent: (cb) => cb({ id: 1 }), WINDOW_ID_CURRENT: -2 },
    tabs: { query: async () => [], sendMessage: async () => ({}) },
    scripting: { executeScript: async () => [] }
  };

  const json = (data) => new Response(JSON.stringify(data), {
    status: 200,
    headers: { 'content-type': 'application/json' }
  });
  ${HINT ? `try { localStorage.setItem('assistant.bootHint', JSON.stringify({ tab: ${JSON.stringify(HINT)} })); } catch (e) {}` : ''}
  const realFetch = window.fetch;
  window.fetch = async (input, init) => {
    const url = String(input);
    const slow = ${SERVICES_DELAY};
    if (slow && url.includes('/api/')) await new Promise((resolve) => setTimeout(resolve, slow));
    if (url.includes('/api/health')) return json({ ok: true, port: 3010 });
    if (url.includes('/api/services')) {
      return json({
        services: [
          { id: 'deepseek-chat', name: 'deepseek-flash', type: 'chat', hasKey: true, enabled: true },
          { id: 'deepseek-search', name: 'deepseek-search', type: 'search', hasKey: true, enabled: true }
        ]
      });
    }
    if (url.startsWith('http://127.0.0.1:3010')) return json({ ok: true });
    return realFetch(input, init);
  };
})();
`;

/* ---------------- 页面侧打点 ---------------- */

const INSTRUMENT = `
(function () {
  const t = (window.__bench = { startAt: Math.round(performance.now()) });
  const now = () => Math.round(performance.now());
  const mark = (name) => { if (t[name] === undefined) t[name] = now(); };
  mark('script');
  document.addEventListener('DOMContentLoaded', () => mark('dom'));
  window.addEventListener('load', () => mark('load'));
  const observer = new MutationObserver(() => {
    if (document.querySelector('#tabs .tab')) mark('tabs');
    if (document.querySelector('#view .module')) mark('module');
    if (document.querySelector('.chat-send')) mark('composer');
    if (document.querySelector('.chat-welcome')) mark('welcome');
    if (!document.querySelector('#view .boot-placeholder')) mark('placeholderGone');
  });
  observer.observe(document, { childList: true, subtree: true });
  if (window.PerformanceObserver) {
    try {
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) { t.lcp = Math.round(entry.startTime); t.lcpSize = Math.round(entry.size || 0); }
      }).observe({ type: 'largest-contentful-paint', buffered: true });
    } catch {}
    try {
      t.longTaskTotal = 0;
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) t.longTaskTotal += Math.round(entry.duration);
      }).observe({ type: 'longtask', buffered: true });
    } catch {}
  }
  window.__errors = [];
  window.addEventListener('error', (event) => window.__errors.push(String(event.message)));
  window.addEventListener('unhandledrejection', (event) => window.__errors.push(String(event.reason)));
})();
`;

/* ---------------- 静态服务 ---------------- */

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
      const respond = () => {
        let body = data;
        if (pathname === '/sidepanel.html') {
          let html = data.toString('utf8');
          if (NO_PRELOAD) {
            html = html
              .replace(/\s*<link rel="modulepreload"[^>]*>/g, '')
              .replace(/\s*<script src="core\/preload\.js"><\/script>/g, '');
          }
          body = Buffer.from(
            html.replace('<head>', `<head>\n<script>${STUB}</script>\n<script>${INSTRUMENT}</script>`),
            'utf8',
          );
        }
        res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream' });
        res.end(body);
      };
      // 模拟冷启动时每个文件都要等一会儿：用来看提前预热有没有把串行变成并行
      if (ASSET_DELAY && pathname !== '/sidepanel.html') setTimeout(respond, ASSET_DELAY);
      else respond();
    });
  });
  return new Promise((resolve) => server.listen(SERVER_PORT, '127.0.0.1', () => resolve(server)));
}

/* ---------------- CDP ---------------- */

class Cdp {
  constructor(socket) {
    this.socket = socket;
    this.nextId = 0;
    this.pending = new Map();
    this.console = [];
    this.errors = [];
    socket.addEventListener('close', () => {
      for (const entry of this.pending.values()) entry.reject(new Error('CDP 已关闭'));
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
      if (message.method === 'Runtime.consoleAPICalled') {
        this.console.push(
          (message.params.args || [])
            .map((arg) => (typeof arg.value === 'object' ? JSON.stringify(arg.value) : arg.value ?? arg.description ?? ''))
            .join(' '),
        );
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

  async waitFor(expression, timeout = 15000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      try {
        if (await this.evaluate(expression)) return true;
      } catch {
        /* 正在导航 */
      }
      await sleep(40);
    }
    return false;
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

const SNAPSHOT = `(() => {
  const res = performance.getEntriesByType('resource')
    .filter((entry) => /\\.(js|css)$/.test(entry.name))
    .map((entry) => ({
      file: entry.name.split('/').slice(-2).join('/'),
      start: Math.round(entry.startTime),
      duration: Math.round(entry.duration),
      size: entry.encodedBodySize || 0
    }));
  return {
    bench: window.__bench,
    boot: window.__bootTimings,
    paint: performance.getEntriesByType('paint').map((entry) => ({ name: entry.name, at: Math.round(entry.startTime) })),
    res,
    viewText: (document.querySelector('#view')?.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 50),
    welcomeText: (document.querySelector('.chat-welcome')?.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 50),
    serviceOptions: [...document.querySelectorAll('.chat-service option')].map((node) => node.textContent),
    hubText: document.querySelector('#hub-status-text')?.textContent,
    errors: window.__errors || []
  };
})()`;

async function run(cdp) {
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');
  await cdp.send('Log.enable');
  await cdp.send('Network.enable');
  if (COLD) await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 452,
    height: 760,
    deviceScaleFactor: 2,
    mobile: false,
  });

  const rows = [];
  for (let i = 1; i <= RUNS; i += 1) {
    cdp.console = [];
    cdp.errors = [];
    const started = Date.now();
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${SERVER_PORT}/sidepanel.html?debug=1&run=${i}` });
    await cdp.waitFor('Boolean(window.__bench && window.__bench.module)', 15000);
    await cdp.waitFor('Boolean(window.__bench.welcome) || performance.now() > 4000', 6000);
    await sleep(250);
    const snapshot = await cdp.evaluate(SNAPSHOT);
    snapshot.wallMs = Date.now() - started;
    snapshot.console = cdp.console.slice();
    snapshot.errors = (snapshot.errors || []).concat(cdp.errors);
    rows.push(snapshot);

    const b = snapshot.bench || {};
    console.log(
      `#${i} script=${b.script} dom=${b.dom} tabs=${b.tabs} mount=${b.module} composer=${b.composer} welcome=${b.welcome}` +
        `  LCP=${b.lcp ?? '-'} 长任务=${b.longTaskTotal ?? '-'}ms 总=${snapshot.wallMs}ms`,
    );
    if (snapshot.boot) {
      console.log(
        `     app: boot=${snapshot.boot.boot} tabs=${snapshot.boot.tabs} state=${snapshot.boot.state} activated=${snapshot.boot.activated}` +
          ` hub=${snapshot.boot.hub ?? '-'} 状态="${snapshot.hubText ?? '-'}"  视图="${snapshot.viewText}"`,
      );
    }
    const slow = (snapshot.res || []).filter((entry) => entry.duration > 30);
    if (slow.length) console.log('     慢资源：', slow.map((e) => `${e.file} ${e.duration}ms`).join('、'));
    if (snapshot.serviceOptions?.length) console.log('     服务下拉：', snapshot.serviceOptions.join(' / '));
    const timings = (snapshot.console || []).filter((text) => text.includes('启动耗时'));
    if (timings.length) console.log('     console：', timings.join(' | '));
    if (snapshot.errors?.length) console.log('     错误：', snapshot.errors.join(' | '));
  }

  if (!NO_SHOT) {
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(SHOT, Buffer.from(shot.data, 'base64'));
    console.log('截图：', SHOT);
  }

  const finished = rows.filter((row) => row.bench?.welcome !== undefined);
  if (finished.length) {
    const pick = (key) => finished.map((row) => row.bench[key]).filter((value) => value !== undefined);
    const median = (values) => {
      const sorted = [...values].sort((a, b) => a - b);
      return sorted[Math.floor(sorted.length / 2)];
    };
    const stats = ['dom', 'tabs', 'module', 'composer', 'welcome'].map((key) => {
      const values = pick(key);
      return `${key}=${values.length ? median(values) : '-'}`;
    });
    console.log(`\n中位数（${finished.length} 次）：${stats.join('  ')}  LCP=${median(pick('lcp'))}`);
  }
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
    console.log(
      `storage 延迟=${STORAGE_DELAY}ms  services 延迟=${SERVICES_DELAY}ms  资产延迟=${ASSET_DELAY}ms  起始标签=${LAST_TAB || 'chat'}` +
        `  预热提示=${HINT || '(无)'}  预热=${NO_PRELOAD ? '关' : '开'}  冷缓存=${COLD}`,
    );
    await run(cdp);
  } catch (error) {
    console.error('\n基准失败：', error.message);
    if (cdp?.errors?.length) console.error('页面错误：', cdp.errors.join('\n'));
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

/**
 * 跨 frame 读正文的浏览器验收脚本：
 *   node .harness/frames-drive.js
 *
 * 用 mock chrome 在每个 frame 里加载 content/content.js，模拟侧边栏的
 * `page.content` / `page.selection`，检查：
 * 顶层文档能不能把同源、跨域、嵌套两层、display:none 的 iframe 正文汇总回来，
 * 会不会把太短的广告框架丢掉、把重复的嵌套包装去重，sandbox 里没有 content script
 * 时会不会卡住，以及子框架里的选区能不能读到。
 */
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const PROFILE = path.join(__dirname, '.chrome-profile-frames');
const SHOT = path.join(__dirname, 'screenshot-frames.png');
const SERVER_PORT = 9321;
const CROSS_PORT = 9322;
const CDP_PORT = 9341;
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

function serve(port) {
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
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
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

async function run(cdp) {
  await cdp.send('Runtime.enable');
  await cdp.send('Log.enable');
  await cdp.send('Page.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1180,
    height: 1000,
    deviceScaleFactor: 1,
    mobile: false,
  });

  await cdp.waitFor('window.__ready === true', 12000);
  // 等所有 iframe（含 JS 里再嵌一层、跨域那一份）把脚本跑起来
  await sleep(1200);

  const result = await cdp.evaluate('window.__readPage()');
  console.log('读到的正文：\n' + String(result.text ?? '').slice(0, 1600));
  console.log('\n统计：', JSON.stringify({ frameCount: result.frameCount, frames: result.frames, elapsed: result.elapsed }, null, 2));

  assert(result.ok === true, `page.content 没有成功：${result.error || '未知错误'}`);
  assert(result.elapsed < 700, `读一次正文用了 ${result.elapsed}ms，太慢`);
  assert(
    result.frameCount === 8,
    `汇总到 ${result.frameCount} 个 frame 的正文，应为 8 个（顶层 + doc + nested + cross + dup + hidden + long + virtual）`,
  );
  assert(typeof result.title === 'string' && result.title.includes('frames harness'), `标题不对：${result.title}`);

  const text = String(result.text ?? '');
  assert(text.includes('导航：首页'), '顶层文档自己的正文丢了');
  assert(text.includes('DOC-FRAME'), '同源子框架的正文没进来');
  assert(text.includes('NESTED-FRAME'), '嵌套两层的孙子框架正文没进来');
  assert(text.includes('CROSS-FRAME'), '跨域子框架的正文没进来');
  assert(text.includes('HIDDEN-FRAME'), 'display:none 的预加载框架正文没进来（innerText 兜底失效）');
  assert(text.includes('LONGDOC-END'), '两万多字的长文档被截断了，读到最后一段才算读全');
  assert(!text.includes('广告位招租'), '太短的广告框架没有被过滤');
  assert(
    text.split('DUP-FRAME').length - 1 === 1,
    `重复的嵌套包装没有去重（DUP-FRAME 出现 ${text.split('DUP-FRAME').length - 1} 次）`,
  );
  assert(
    text.indexOf('DOC-FRAME') < text.indexOf('NESTED-FRAME') &&
      text.indexOf('NESTED-FRAME') < text.indexOf('CROSS-FRAME'),
    '内嵌框架没有按页面里的顺序拼接',
  );
  assert(text.includes('—— 内嵌框架 '), '内嵌框架缺少来源标记，模型分不清哪段来自哪里');

  const cross = (result.frames || []).find((frame) => String(frame.url).includes(`:${CROSS_PORT}/`));
  assert(cross, 'frames 里没有跨域框架的地址');
  assert(cross.chars >= 40, `跨域框架只读到 ${cross.chars} 个字`);
  assert(result.truncated === false, '这个页面不该触发截断');

  /* ---- 普通读取：只有当前渲染出来的部分 ---- */

  const virtualBefore = (result.frames || []).find((frame) => String(frame.url).includes('frames-virtual'));
  assert(virtualBefore, 'frames 里没有虚拟滚动框架');
  assert(
    virtualBefore.chars < 2000,
    `普通读取不该把虚拟滚动的内容读全（读到 ${virtualBefore.chars} 字），否则这个测试没有意义`,
  );

  /* ---- 深读：滚动一遍，把虚拟滚动里的内容也读全 ---- */

  const deep = await cdp.evaluate('window.__readPage({ deep: true })');
  console.log('\n深读统计：', JSON.stringify({ frameCount: deep.frameCount, elapsed: deep.elapsed }, null, 2));
  console.log('深读到的正文尾部：\n' + String(deep.text ?? '').slice(-600));

  assert(deep.ok === true, `深读没有成功：${deep.error || '未知错误'}`);
  assert(deep.elapsed < 8000, `深读用了 ${deep.elapsed}ms，超出预算`);

  const deepText = String(deep.text ?? '');
  for (let i = 1; i <= 20; i += 1) {
    const label = `VBLOCK-${String(i).padStart(2, '0')}`;
    const count = deepText.split(label).length - 1;
    assert(count === 1, `虚拟滚动里的 ${label} 出现了 ${count} 次，深读拼接去重不对`);
  }
  assert(deepText.includes('LONGDOC-END'), '深读时两万多字的长文档被截断了');

  const virtualAfter = (deep.frames || []).find((frame) => String(frame.url).includes('frames-virtual'));
  assert(virtualAfter && virtualAfter.chars > virtualBefore.chars * 2, '深读没有让虚拟滚动框架多读到内容');

  const scrollRestored = await cdp.evaluate('window.scrollY');
  assert(scrollRestored === 0, `深读没有把页面滚动位置还原（scrollY=${scrollRestored}）`);

  /* ---- 选区：顶层没有选区时，子框架里的选区要能读到 ---- */

  const empty = await cdp.evaluate('window.__readSelection()');
  assert(empty.ok === true && empty.text === '', `没选东西时应该返回空，实际：${empty.text}`);

  const docSelection = await cdp.evaluate(`(() => {
    window.__clearSelection();
    const child = document.getElementById('doc-frame').contentWindow;
    return child.__select();
  })()`);
  console.log('同源子框架里的选区：', docSelection);

  const fromChild = await cdp.evaluate('window.__readSelection()');
  console.log('读到的选区：', JSON.stringify({ text: fromChild.text, elapsed: fromChild.elapsed }));
  assert(fromChild.text.includes('DOC-FRAME'), `没读到子框架里的选区：${fromChild.text}`);
  assert(fromChild.elapsed < 500, `读选区用了 ${fromChild.elapsed}ms`);

  const nestedSelection = await cdp.evaluate(`(() => {
    document.getElementById('doc-frame').contentWindow.__clearSelection();
    window.__clearSelection();
    const doc = document.getElementById('doc-frame').contentWindow;
    const nested = doc.document.getElementById('nested-frame').contentWindow;
    return nested.__select();
  })()`);
  console.log('孙子框架里的选区：', nestedSelection);

  const fromNested = await cdp.evaluate('window.__readSelection()');
  console.log('读到的选区：', JSON.stringify({ text: fromNested.text, elapsed: fromNested.elapsed }));
  assert(fromNested.text.includes('NESTED-FRAME'), `没读到孙子框架里的选区：${fromNested.text}`);

  /* ---- 页面上留一张结果图 ---- */

  await cdp.evaluate(`(() => {
    window.__fillResult(${JSON.stringify(deepText)});
    document.getElementById('result-title').scrollIntoView({ block: 'start' });
  })()`);
  await sleep(300);

  const errors = await cdp.evaluate(`(() => {
    const sameOrigin = ['doc-frame', 'dup-frame-1', 'banner-frame', 'hidden-frame', 'long-frame', 'virtual-frame'];
    const all = sameOrigin.flatMap((id) => {
      try {
        return document.getElementById(id).contentWindow.__errors || [];
      } catch {
        return [];
      }
    });
    return [...window.__errors, ...all];
  })()`);
  const frameReady = await cdp.evaluate(`(() => {
    const doc = document.getElementById('doc-frame').contentWindow;
    return Boolean(doc.document.getElementById('nested-frame'));
  })()`);
  assert(frameReady, '嵌套 iframe 没有建出来，测试环境有问题');
  assert(errors.length === 0, `页面里报错：${errors.join(' | ')}`);

  const screenshot = await cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(SHOT, Buffer.from(screenshot.data, 'base64'));
  console.log('\n截图：', SHOT);

  assert(cdp.errors.length === 0, `CDP 捕获到错误：${cdp.errors.join(' | ')}`);
  console.log('\n跨 frame 读正文全部通过 ✔');
}

(async () => {
  const servers = [];
  let chrome = null;
  let cdp = null;
  try {
    const executable = CHROME_CANDIDATES.find((candidate) => candidate && fs.existsSync(candidate));
    if (!executable) throw new Error('找不到 Chrome，可改 CHROME_CANDIDATES');

    fs.rmSync(PROFILE, { recursive: true, force: true });
    servers.push(await serve(SERVER_PORT));
    servers.push(await serve(CROSS_PORT));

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
        '--window-size=1180,1000',
        `http://127.0.0.1:${SERVER_PORT}/.harness/frames-test.html`,
      ],
      { stdio: 'ignore' },
    );

    cdp = await connect();
    await run(cdp);
  } catch (error) {
    console.error('\n跨 frame 读正文验收失败：', error.message);
    if (cdp?.errors?.length) console.error('CDP 错误：', cdp.errors.join('\n'));
    if (cdp) {
      try {
        const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(path.join(__dirname, 'screenshot-frames-failure.png'), Buffer.from(shot.data, 'base64'));
        console.error('失败截图：', path.join(__dirname, 'screenshot-frames-failure.png'));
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
    for (const server of servers) server.close();
    await sleep(300);
    fs.rmSync(PROFILE, { recursive: true, force: true });
  }
})();

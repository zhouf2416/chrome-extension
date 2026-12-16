/**
 * 长网页总结的浏览器验收脚本：
 *   node .harness/summarize-drive.js
 *
 * 用 mock 的 store / hub / page 挂载 modules/chat，点「总结当前网页」，检查：
 * 会带 deep 去读页面；三万字正文被切成多块分别提炼；最后合成时带上所有分段笔记；
 * 全程没有卡住的进度提示，也没有 JS 报错。
 */
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const PROFILE = path.join(__dirname, '.chrome-profile-summarize');
const SHOT = path.join(__dirname, 'screenshot-summarize.png');
const SERVER_PORT = 9323;
const CDP_PORT = 9342;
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

  async waitFor(expression, timeout = 10000, interval = 80) {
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
    width: 460,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });

  await cdp.waitFor('window.__ready === true', 12000);
  await sleep(200);

  const before = await cdp.evaluate(`({
    chips: [...document.querySelectorAll('.chat-welcome .chip')].map((node) => node.textContent),
    textLength: window.__harness.longText.length,
  })`);
  console.log('空状态按钮：', JSON.stringify(before.chips));
  assert(before.chips.includes('总结当前网页'), '空状态里没有「总结当前网页」按钮');

  await cdp.evaluate(`window.__harness.clickChip('总结当前网页')`);
  await cdp.waitFor(`window.__harness.calls.streams.length === 1`, 12000);
  await cdp.waitFor(`window.__harness.replyText().includes('分段总结流程')`, 8000);
  await sleep(300);

  const after = await cdp.evaluate(`(() => {
    const calls = window.__harness.calls;
    return {
      content: calls.content,
      once: calls.once.map((messages) => String(messages[messages.length - 1]?.content || '')),
      stream: calls.streams[0].map((message) => ({ role: message.role, content: String(message.content || '') })),
      reply: window.__harness.replyText(),
      toast: window.__harness.toastText(),
      textLength: window.__harness.longText.length,
      errors: window.__errors.slice(),
    };
  })()`);

  console.log('调用统计：', JSON.stringify({ content: after.content, once: after.once.length }, null, 2));

  assert(after.content.length === 1, `page.content 被调用了 ${after.content.length} 次`);
  assert(after.content[0].deep === true, '总结长网页时没有带 deep 参数，虚拟滚动的内容读不全');
  assert(after.textLength > 24000, `测试正文只有 ${after.textLength} 字，不够跨多块`);
  assert(after.once.length === 3, `三万字正文应分 3 段提炼，实际 ${after.once.length} 段`);

  after.once.forEach((prompt, index) => {
    assert(prompt.includes(`第 ${index + 1}/3 段`), `第 ${index + 1} 段的分段提示不对：${prompt.slice(0, 80)}`);
    assert(prompt.includes('SECTION-'), `第 ${index + 1} 段没有带上正文`);
  });
  assert(after.once[0].includes('SECTION-01'), '第一段没有从正文开头开始');
  assert(after.once[2].includes('SECTION-360'), '最后一段没有覆盖正文结尾');

  const finalUser = after.stream.filter((message) => message.role === 'user').at(-1)?.content || '';
  assert(finalUser.includes('【第 1 段】'), '最终合成时没有带上第 1 段的笔记');
  assert(finalUser.includes('【第 2 段】'), '最终合成时没有带上第 2 段的笔记');
  assert(finalUser.includes('【第 3 段】'), '最终合成时没有带上第 3 段的笔记');
  assert(finalUser.includes('覆盖全文'), '最终合成时没有要求覆盖全文');
  assert(finalUser.includes(`约 ${after.textLength} 字`), `最终提示里没有说明正文长度：${finalUser.slice(0, 160)}`);

  assert(after.reply.includes('分段总结流程'), '最终回复没有渲染出来');
  assert(after.toast === '', `结束后还留着提示：${after.toast}`);
  assert(after.errors.length === 0, `页面里报错：${after.errors.join(' | ')}`);

  const screenshot = await cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(SHOT, Buffer.from(screenshot.data, 'base64'));
  console.log('截图：', SHOT);

  assert(cdp.errors.length === 0, `CDP 捕获到错误：${cdp.errors.join(' | ')}`);
  console.log('\n长网页分段总结全部通过 ✔');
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
        '--window-size=460,900',
        `http://127.0.0.1:${SERVER_PORT}/.harness/summarize-test.html`,
      ],
      { stdio: 'ignore' },
    );

    cdp = await connect();
    await run(cdp);
  } catch (error) {
    console.error('\n长网页分段总结验收失败：', error.message);
    if (cdp?.errors?.length) console.error('CDP 错误：', cdp.errors.join('\n'));
    if (cdp) {
      try {
        const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(path.join(__dirname, 'screenshot-summarize-failure.png'), Buffer.from(shot.data, 'base64'));
        console.error('失败截图：', path.join(__dirname, 'screenshot-summarize-failure.png'));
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

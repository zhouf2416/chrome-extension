/**
 * 会话模块的浏览器验收脚本（无第三方依赖）：
 *   node .harness/chat-drive.js
 *
 * 起静态服务器 + 无头 Chrome，用 CDP 点来点去，检查：
 * 会话列表排序 / 新建 / 切换 / 删除确认 / 空会话回收 / 标题自动生成 /
 * 刷新后恢复 / 流式回复落盘 / 键盘与外部点击关闭弹层 / 没有 JS 报错。
 */
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const PROFILE = path.join(__dirname, '.chrome-profile-chat');
const SHOT = path.join(__dirname, 'screenshot-chat-sessions.png');
const SHOT_MAIN = path.join(__dirname, 'screenshot-chat.png');
const SERVER_PORT = 9312;
const CDP_PORT = 9334;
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

const state = `(() => {
  const popover = document.querySelector('.chat-sessions');
  const rows = [...document.querySelectorAll('.session-item')];
  return {
    title: document.querySelector('.chat-current-title')?.textContent || '',
    titleAttr: document.querySelector('.chat-current')?.title || '',
    expanded: document.querySelector('.chat-current')?.getAttribute('aria-expanded'),
    popoverHidden: popover?.hidden ?? null,
    popoverRows: rows.map((row) => ({
      id: row.dataset.id || '',
      text: row.textContent,
      active: row.classList.contains('is-active'),
    })),
    sessionsCount: document.querySelector('.sessions-count')?.textContent || '',
    bubbles: document.querySelectorAll('.bubble').length,
    userBubbles: document.querySelectorAll('.bubble-user').length,
    aiBubbles: document.querySelectorAll('.bubble-ai').length,
    welcome: Boolean(document.querySelector('.chat-welcome')),
    chips: [...document.querySelectorAll('.welcome-chips .chip')].map((chip) => chip.textContent),
    sendLabel: document.querySelector('.chat-send')?.textContent || '',
    service: document.querySelector('.chat-service')?.value || '',
    services: document.querySelectorAll('.chat-service option').length,
    lastAi: document.querySelector('.bubble-ai .md')?.textContent || '',
    stored: (() => {
      try {
        const kb = new Map(JSON.parse(localStorage.getItem('harness.chat') || '[]'));
        const ws = kb.get('chat.workspace');
        return ws ? { activeId: ws.activeId, sessions: ws.sessions.map((s) => ({ id: s.id, title: s.title, n: s.messages.length })) } : null;
      } catch (error) {
        return { error: String(error) };
      }
    })(),
    toolbar: (() => {
      const bar = document.querySelector('.chat-toolbar');
      const pop = document.querySelector('.chat-sessions');
      const br = bar.getBoundingClientRect();
      const pr = pop?.hidden ? null : pop.getBoundingClientRect();
      return {
        width: br.width,
        scrollWidth: bar.scrollWidth,
        popover: pr && { left: pr.left, right: pr.right, top: pr.top, bottom: pr.bottom, width: pr.width },
      };
    })(),
    viewport: { w: innerWidth, h: innerHeight },
    errors: window.__errors.slice(),
  };
})()`;

async function shot(cdp, file) {
  const screenshot = await cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(file, Buffer.from(screenshot.data, 'base64'));
  console.log('截图：', file);
}

async function run(cdp) {
  await cdp.send('Runtime.enable');
  await cdp.send('Log.enable');
  await cdp.send('Page.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 420,
    height: 860,
    deviceScaleFactor: 1,
    mobile: false,
  });

  await cdp.waitFor('window.__ready === true', 12000);
  await sleep(300);

  let s = await cdp.evaluate(state);
  console.log('初始：', JSON.stringify({ title: s.title, bubbles: s.bubbles, service: s.service, errors: s.errors }));
  assert(s.errors.length === 0, `挂载阶段有报错：${s.errors.join(' | ')}`);
  assert(s.title.startsWith('帮我把这段 README'), `当前会话标题不对：${s.title}`);
  assert(s.bubbles === 4, `初始应有 4 条消息，实际 ${s.bubbles}`);
  assert(s.welcome === false, '有历史的会话不应显示欢迎页');
  assert(s.service === 'deepseek-flash', `服务选择不对：${s.service}`);
  assert(s.services === 2, '服务下拉应有 2 项');
  assert(s.popoverHidden === true, '弹层默认应为隐藏');
  assert(s.toolbar.scrollWidth <= s.toolbar.width + 1, '工具栏横向溢出');

  const icons = await cdp.evaluate(`(() => {
    const svg = document.querySelector('.chat-new svg');
    const rect = svg?.getBoundingClientRect();
    const bar = document.querySelector('.chat-toolbar').getBoundingClientRect();
    const add = document.querySelector('.chat-new').getBoundingClientRect();
    const current = document.querySelector('.chat-current').getBoundingClientRect();
    return {
      isSvg: svg instanceof SVGSVGElement,
      size: rect && { w: rect.width, h: rect.height },
      add: { left: add.left, right: add.right, width: add.width },
      current: { left: current.left },
      toolbarLeft: bar.left,
    };
  })()`);
  console.log('工具栏图标：', JSON.stringify(icons));
  assert(icons.isSvg, '新建按钮里的图标不是 SVG 元素（createElement 建不出来）');
  assert(icons.size && icons.size.w > 10 && icons.size.h > 10, `新建图标没有尺寸：${JSON.stringify(icons.size)}`);
  assert(icons.add.width === 32, `新建按钮宽度不对：${icons.add.width}`);
  assert(icons.add.left >= icons.toolbarLeft, '新建按钮跑出工具栏');
  assert(icons.add.right <= icons.current.left + 0.5, '新建按钮和会话标题重叠');
  await shot(cdp, SHOT_MAIN);

  // 打开会话列表
  await cdp.evaluate(`document.querySelector('.chat-current').click()`);
  await cdp.waitFor(`document.querySelector('.chat-sessions').hidden === false`, 3000);
  await sleep(220);
  s = await cdp.evaluate(state);
  console.log('列表：', JSON.stringify(s.popoverRows.map((row) => row.id)));
  assert(s.popoverRows.length === 3, `列表应有 3 个会话，实际 ${s.popoverRows.length}`);
  assert(s.expanded === 'true', 'aria-expanded 没同步');
  assert(s.popoverRows[0].id === 's_demo' && s.popoverRows[0].active, '最近使用的会话应在最前并高亮');
  assert(s.sessionsCount === '3 个', `会话计数不对：${s.sessionsCount}`);
  const pop = s.toolbar.popover;
  assert(pop, '弹层没有定位信息');
  assert(pop.left >= 0 && pop.right <= s.viewport.w + 0.5, `弹层超出面板宽度：${JSON.stringify(pop)}`);
  assert(pop.width > 300, `弹层宽度异常：${pop.width}`);

  await shot(cdp, SHOT);

  // 外部点击关闭（真实点击会先派发 pointerdown，这里手动补上）
  await cdp.evaluate(`(() => {
    const target = document.querySelector('.chat-body');
    target.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    target.click();
    return true;
  })()`);
  await sleep(150);
  assert((await cdp.evaluate(`document.querySelector('.chat-sessions').hidden`)) === true, '点面板正文没有关闭弹层');

  // 键盘 Escape 关闭
  await cdp.evaluate(`document.querySelector('.chat-current').click()`);
  await cdp.waitFor(`document.querySelector('.chat-sessions').hidden === false`, 3000);
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await sleep(200);
  assert((await cdp.evaluate(`document.querySelector('.chat-sessions').hidden`)) === true, 'Escape 没有关闭弹层');

  // 新建会话
  await cdp.evaluate(`document.querySelector('.chat-new').click()`);
  await sleep(250);
  s = await cdp.evaluate(state);
  assert(s.title === '新会话', `新会话标题应为「新会话」，实际 ${s.title}`);
  assert(s.welcome === true && s.bubbles === 0, '新会话应显示欢迎页');
  assert(s.chips.some((chip) => chip.includes('历史会话（3）')), `欢迎页缺少历史入口：${s.chips.join(' / ')}`);
  assert(
    await cdp.evaluate(`document.querySelector('.welcome-mark svg') instanceof SVGSVGElement`),
    '欢迎页的星形图标不是 SVG 元素',
  );
  assert(s.stored.activeId !== 's_demo', '当前会话 id 没有切换');
  assert(s.stored.sessions.length === 4, `新建后应有 4 个会话，实际 ${s.stored.sessions.length}`);
  await shot(cdp, path.join(__dirname, 'screenshot-chat-new.png'));

  // 发一条消息，等流式结束
  const question = '新的会话是怎么隔离历史的？';
  await cdp.evaluate(`(() => {
    const input = document.querySelector('.chat-input');
    input.value = ${JSON.stringify(question)};
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('.chat-send').click();
    return true;
  })()`);
  await sleep(250);
  const mid = await cdp.evaluate(state);
  assert(mid.sendLabel === '停止', `生成中按钮应为「停止」，实际 ${mid.sendLabel}`);
  assert(mid.aiBubbles === 1, '生成中应有一条 AI 气泡');

  await cdp.waitFor(`document.querySelector('.chat-send').textContent === '发送'`, 12000);
  await sleep(250);
  s = await cdp.evaluate(state);
  console.log('流式后：', JSON.stringify({ title: s.title, bubbles: s.bubbles, reply: s.lastAi.slice(0, 30) }));
  assert(s.bubbles === 2, `一轮对话应有 2 条消息，实际 ${s.bubbles}`);
  assert(s.title === question, `标题应取自第一条用户消息：${s.title}`);
  assert(s.lastAi.includes('每个会话互相独立'), `AI 回复没渲染出来：${s.lastAi.slice(0, 60)}`);
  assert(s.lastAi.includes('新建'), 'Markdown 内容不完整');
  const saved = s.stored.sessions.find((item) => item.id === s.stored.activeId);
  assert(saved && saved.n === 2, `落盘的当前会话应有 2 条消息：${JSON.stringify(saved)}`);

  // 切回旧会话
  await cdp.evaluate(`document.querySelector('.chat-current').click()`);
  await cdp.waitFor(`document.querySelector('.chat-sessions').hidden === false`, 3000);
  await cdp.evaluate(`document.querySelector('.session-item[data-id="s_md"] .session-pick').click()`);
  await sleep(250);
  s = await cdp.evaluate(state);
  assert(s.title === '页面预览的悬浮大纲怎么拖？', `切换后标题不对：${s.title}`);
  assert(s.bubbles === 2 && s.userBubbles === 1, `切换后消息数不对：${s.bubbles}`);
  assert(s.popoverHidden === true, '选择会话后弹层应关闭');

  // 删除：两步确认
  await cdp.evaluate(`document.querySelector('.chat-current').click()`);
  await cdp.waitFor(`document.querySelector('.chat-sessions').hidden === false`, 3000);
  await cdp.evaluate(`document.querySelector('.session-item[data-id="s_old"] .session-del').click()`);
  await sleep(150);
  const confirm = await cdp.evaluate(`(() => ({
    visible: Boolean(document.querySelector('.session-item.session-confirm')),
    text: document.querySelector('.session-confirm-text')?.textContent || '',
    rows: document.querySelectorAll('.session-item').length,
  }))()`);
  console.log('删除确认：', JSON.stringify(confirm));
  assert(confirm.visible && confirm.text.includes('翻译'), '没有出现删除确认');
  assert(confirm.rows === 4, '确认状态下行数不应变化');
  await shot(cdp, path.join(__dirname, 'screenshot-chat-delete.png'));

  // 取消不应删除
  await cdp.evaluate(`document.querySelector('.session-confirm .btn-ghost').click()`);
  await sleep(150);
  assert((await cdp.evaluate(`document.querySelectorAll('.session-item').length`)) === 4, '取消后行数不应变化');

  await cdp.evaluate(`document.querySelector('.session-item[data-id="s_old"] .session-del').click()`);
  await sleep(120);
  await cdp.evaluate(`document.querySelector('.session-confirm .btn-danger').click()`);
  await sleep(220);
  s = await cdp.evaluate(state);
  assert(s.stored.sessions.length === 3, `删除后应有 3 个会话，实际 ${s.stored.sessions.length}`);
  assert(!s.stored.sessions.some((item) => item.id === 's_old'), '被删的会话还在');
  assert(s.popoverRows.length === 3, '删除后列表行数不对');

  // 空会话在切走时回收
  await cdp.evaluate(`document.querySelector('.sessions-new').click()`);
  await sleep(200);
  s = await cdp.evaluate(state);
  assert(s.stored.sessions.length === 4, '新建空会话应写进工作区');
  await cdp.evaluate(`document.querySelector('.chat-current').click()`);
  await cdp.waitFor(`document.querySelector('.chat-sessions').hidden === false`, 3000);
  await cdp.evaluate(`document.querySelector('.session-item[data-id="s_demo"] .session-pick').click()`);
  await sleep(250);
  s = await cdp.evaluate(state);
  assert(s.stored.sessions.length === 3, `空会话应被回收，实际 ${s.stored.sessions.length} 个`);
  assert(s.title.startsWith('帮我把这段 README'), '切换回 s_demo 失败');
  assert(s.bubbles === 4, '切换回 s_demo 后消息数不对');

  // 刷新恢复
  await cdp.send('Page.reload', { ignoreCache: true });
  await cdp.waitFor('window.__ready === true', 12000);
  await sleep(300);
  s = await cdp.evaluate(state);
  console.log('刷新后：', JSON.stringify({ title: s.title, bubbles: s.bubbles }));
  assert(s.errors.length === 0, `刷新后有报错：${s.errors.join(' | ')}`);
  assert(s.title.startsWith('帮我把这段 README'), `刷新后当前会话没恢复：${s.title}`);
  assert(s.bubbles === 4, `刷新后消息数不对：${s.bubbles}`);
  assert(s.welcome === false, '刷新后不应是欢迎页');

  // 最后截图：打开列表，留档
  await cdp.evaluate(`document.querySelector('.chat-current').click()`);
  await cdp.waitFor(`document.querySelector('.chat-sessions').hidden === false`, 3000);
  await sleep(220);
  await shot(cdp, SHOT);

  const runtimeErrors = await cdp.evaluate('window.__errors.slice()');
  assert(runtimeErrors.length === 0, `运行期有未捕获异常：${runtimeErrors.join(' | ')}`);
  assert(cdp.errors.length === 0, `CDP 捕获到错误：${cdp.errors.join(' | ')}`);

  console.log('\n全部通过 ✔');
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
        '--window-size=420,860',
        `http://127.0.0.1:${SERVER_PORT}/.harness/chat-test.html?reset`,
      ],
      { stdio: 'ignore' },
    );

    cdp = await connect();
    await run(cdp);
  } catch (error) {
    console.error('\n验收失败：', error.message);
    if (cdp?.errors?.length) console.error('CDP 错误：', cdp.errors.join('\n'));
    if (cdp) {
      try {
        const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(path.join(__dirname, 'screenshot-chat-failure.png'), Buffer.from(shot.data, 'base64'));
        console.error('失败截图：', path.join(__dirname, 'screenshot-chat-failure.png'));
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

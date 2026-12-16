/**
 * 选中文字浮动工具栏的浏览器验收脚本：
 *   node .harness/selection-drive.js
 *
 * 用 mock chrome 加载 content/content.js，在真实 Chrome 里：
 * 拖选文字 → 工具栏出现且贴着选区、在视口内、按钮齐全；
 * 点「翻译」→ 发 assistant.selectionAction、工具栏收起；
 * Esc / 点空白 / 滚动 → 工具栏收起；
 * 点 ✕ → 记住 behavior.selectionBar=false，再选不再出现；
 * 设置页（storage）重新打开 → 又出现；
 * 选区贴近顶部 → 工具栏翻到选区下方；窄窗口 → 收起文字只留图标；
 * 编辑器（textarea）/ 单行输入框里选中文字 → 同样弹工具栏，且贴着选中那一行；
 * textarea 滚动后工具栏跟着行走；Ctrl+A 全选也会弹。
 */

const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const PROFILE = path.join(__dirname, '.chrome-profile-selection');
const SHOT = path.join(__dirname, 'screenshot-selection-bar.png');
const SERVER_PORT = 9313;
const CDP_PORT = 9335;
const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
];
const HOST = 'aih-selection-bar';
const VIEW = { width: 1274, height: 692 };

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
        result.exceptionDetails.exception?.description || result.exceptionDetails.text || '运行时异常';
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
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
}

/** 在段落第一行从左到右拖一遍，产生真实选区 */
async function dragSelect(cdp, selector) {
  const line = await cdp.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    const rect = el.getBoundingClientRect();
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const textNode = walker.nextNode();
    const range = document.createRange();
    range.selectNodeContents(textNode || el);
    const lineRect = range.getClientRects()[0] || rect;
    return { left: lineRect.left, top: lineRect.top, right: lineRect.right, height: lineRect.height };
  })()`);
  const y = line.top + line.height / 2;
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: line.left + 2, y });
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x: line.left + 2,
    y,
    button: 'left',
    clickCount: 1,
  });
  const steps = 10;
  for (let i = 1; i <= steps; i += 1) {
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: line.left + 2 + ((line.right - line.left - 4) * i) / steps,
      y,
      button: 'left',
      buttons: 1,
    });
    await sleep(12);
  }
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x: line.right - 2,
    y,
    button: 'left',
    clickCount: 1,
  });
  await sleep(220);
}

function barInfoExpression() {
  return `(() => {
    const host = document.getElementById(${JSON.stringify(HOST)});
    const root = host && host.shadowRoot;
    const bar = root && root.querySelector('.bar');
    const toast = root && root.querySelector('.toast');
    const rect = bar ? bar.getBoundingClientRect() : null;
    const selection = getSelection();
    const selRect = selection && selection.rangeCount ? selection.getRangeAt(0).getBoundingClientRect() : null;
    return {
      exists: Boolean(host),
      display: host ? getComputedStyle(host).display : '',
      zIndex: host ? getComputedStyle(host).zIndex : '',
      text: selection ? selection.toString() : '',
      buttons: bar ? [...bar.querySelectorAll('button')].map((b) => b.dataset.act) : [],
      bar: rect ? { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height } : null,
      sel: selRect ? { left: selRect.left, top: selRect.top, right: selRect.right, bottom: selRect.bottom, width: selRect.width, height: selRect.height } : null,
      viewport: { width: innerWidth, height: innerHeight },
      toast: toast ? { hidden: toast.hidden, text: toast.textContent } : null,
      barBg: bar ? getComputedStyle(bar).backgroundColor : '',
      labelDisplay: bar ? getComputedStyle(bar.querySelector('[data-act="explain"] span')).display : '',
      speak: bar ? bar.querySelector('[data-act="speak"] span').textContent : '',
      messages: window.__messages.slice(),
      errors: window.__errors.slice(),
    };
  })()`;
}

async function buttonPoint(cdp, action) {
  return cdp.evaluate(`(() => {
    const host = document.getElementById(${JSON.stringify(HOST)});
    const button = host.shadowRoot.querySelector('[data-act=${JSON.stringify(action)}]');
    const rect = button.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`);
}

/** 在一条水平线上从左拖到右，用来在输入框里产生真实选区 */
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
  await sleep(220);
}

/** 输入框（textarea / input）里的选区状态，外加工具栏矩形 */
function controlInfoExpression(selector) {
  return `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    const host = document.getElementById(${JSON.stringify(HOST)});
    const bar = host && host.shadowRoot ? host.shadowRoot.querySelector('.bar') : null;
    const barRect = bar ? bar.getBoundingClientRect() : null;
    const box = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return {
      tag: el.tagName,
      value: el.value,
      start: el.selectionStart,
      end: el.selectionEnd,
      selected: String(el.value).slice(el.selectionStart, el.selectionEnd),
      display: host ? getComputedStyle(host).display : 'no-host',
      scrollTop: el.scrollTop,
      lineHeight: parseFloat(cs.lineHeight) || 0,
      paddingLeft: parseFloat(cs.paddingLeft) || 0,
      paddingRight: parseFloat(cs.paddingRight) || 0,
      paddingTop: parseFloat(cs.paddingTop) || 0,
      borderLeft: parseFloat(cs.borderLeftWidth) || 0,
      borderTop: parseFloat(cs.borderTopWidth) || 0,
      box: { left: box.left, top: box.top, right: box.right, bottom: box.bottom, width: box.width, height: box.height },
      bar: barRect
        ? { left: barRect.left, top: barRect.top, right: barRect.right, bottom: barRect.bottom, width: barRect.width, height: barRect.height }
        : null,
      mirrors: document.querySelectorAll('[data-aih-mirror]').length,
      messages: window.__messages.slice(),
      errors: window.__errors.slice(),
    };
  })()`;
}

/** 工具栏底边应该落在这一行上方 8px 左右（字框比行框小，留半个行高的余量） */
function assertBarAboveLine(info, lineTop, label) {
  const tolerance = Math.max(8, (info.lineHeight || 0) / 2);
  const expected = lineTop - 8;
  assert(
    info.bar && Math.abs(info.bar.bottom - expected) <= tolerance,
    `${label}：工具栏没有贴着选中行上方，bar.bottom=${info.bar?.bottom}，期望≈${expected}`,
  );
}

async function pressEscape(cdp) {
  for (const type of ['keyDown', 'keyUp']) {
    await cdp.send('Input.dispatchKeyEvent', {
      type,
      key: 'Escape',
      code: 'Escape',
      windowsVirtualKeyCode: 27,
      nativeVirtualKeyCode: 27,
    });
  }
  await sleep(150);
}

async function run(cdp) {
  await cdp.send('Runtime.enable');
  await cdp.send('Log.enable');
  await cdp.send('Page.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: VIEW.width,
    height: VIEW.height,
    deviceScaleFactor: 1,
    mobile: false,
  });

  await cdp.waitFor('window.__ready === true', 12000);
  await sleep(300);
  assert((await cdp.evaluate('window.__errors.length')) === 0, `加载 content.js 报错：${await cdp.evaluate('window.__errors.join(" | ")')}`);

  /* 1. 拖选英文段落：工具栏出现在选区上方 */
  await dragSelect(cdp, '#en');
  let info = await cdp.evaluate(barInfoExpression());
  console.log('拖选后：', JSON.stringify(info, null, 2));
  assert(info.exists, '没有创建工具栏 host');
  assert(info.display === 'block', `工具栏没显示（display=${info.display}）`);
  assert(info.text.length > 0, '拖选没有产生选区');
  assert(
    info.buttons.join(',') === 'speak,explain,translate,read,search,ask,close',
    `按钮不对：${info.buttons.join(',')}`,
  );
  assert(info.bar, '拿不到工具栏矩形');
  assert(Math.abs(info.bar.bottom - (info.sel.top - 8)) <= 1, `工具栏没有贴在选区上方：bar.bottom=${info.bar.bottom}, sel.top=${info.sel.top}`);
  assert(
    Math.abs((info.bar.left + info.bar.width / 2) - (info.sel.left + info.sel.width / 2)) <= 2,
    '工具栏没有和选区水平居中',
  );
  assert(info.bar.left >= 8 && info.bar.right <= info.viewport.width - 8, '工具栏超出视口左右边界');
  assert(info.bar.top >= 8, '工具栏超出视口顶部');
  assert(info.zIndex === '2147483647', `z-index=${info.zIndex}`);
  assert(info.errors.length === 0, `出现运行时错误：${info.errors.join(' | ')}`);

  const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(SHOT, Buffer.from(shot.data, 'base64'));
  console.log('截图：', SHOT);

  /* 2. 点「翻译」：发出动作、工具栏收起 */
  let point = await buttonPoint(cdp, 'translate');
  await click(cdp, point.x, point.y);
  await sleep(250);
  info = await cdp.evaluate(barInfoExpression());
  console.log('点翻译后：', JSON.stringify({ display: info.display, messages: info.messages, errors: info.errors }));
  assert(info.display === 'none', '点完翻译工具栏没有收起');
  assert(info.messages.length === 1, `应只发一条消息，实际 ${info.messages.length}`);
  assert(info.messages[0].type === 'assistant.selectionAction', '消息类型不对');
  assert(info.messages[0].action === 'translate', `动作不对：${info.messages[0].action}`);
  assert(String(info.messages[0].text).includes('LLM'), '发出去的文字不对');
  assert(info.errors.length === 0, `点翻译后报错：${info.errors.join(' | ')}`);

  /* 3. Esc 收起 */
  await cdp.evaluate(`window.__select('#zh')`);
  await sleep(220);
  info = await cdp.evaluate(barInfoExpression());
  assert(info.display === 'block', '重新选择后工具栏没有出现');
  await pressEscape(cdp);
  info = await cdp.evaluate(barInfoExpression());
  console.log('按 Esc 后：', info.display);
  assert(info.display === 'none', 'Esc 没有收起工具栏');

  /* 4. 点页面空白处收起 */
  await cdp.evaluate(`window.__select('#zh')`);
  await sleep(220);
  await click(cdp, 40, 16);
  await sleep(200);
  info = await cdp.evaluate(barInfoExpression());
  assert(info.display === 'none', '点页面空白处没有收起工具栏');

  /* 5. 滚动收起 */
  await cdp.evaluate(`window.__select('#zh')`);
  await sleep(220);
  await cdp.evaluate('window.scrollTo(0, 120)');
  await sleep(200);
  info = await cdp.evaluate(barInfoExpression());
  assert(info.display === 'none', '滚动页面没有收起工具栏');
  await cdp.evaluate('window.scrollTo(0, 0)');
  await sleep(150);

  /* 6. 点 ✕：记住关闭，再选不出现 */
  await cdp.evaluate(`window.__select('#zh')`);
  await sleep(220);
  point = await buttonPoint(cdp, 'close');
  await click(cdp, point.x, point.y);
  await sleep(300);
  info = await cdp.evaluate(barInfoExpression());
  const stored = await cdp.evaluate('window.__readSettings()');
  console.log('点 ✕ 后：', JSON.stringify({ display: info.display, stored }));
  assert(info.display === 'none', '点 ✕ 后工具栏还在');
  assert(stored.behavior?.selectionBar === false, '没有把 behavior.selectionBar=false 写回设置');
  await cdp.evaluate(`window.__select('#zh')`);
  await sleep(250);
  info = await cdp.evaluate(barInfoExpression());
  assert(info.display === 'none', '关掉之后重新选择又出现了');

  /* 7. 从设置重新打开（模拟设置页写 storage） */
  await cdp.evaluate(`(() => {
    const current = window.__readSettings();
    return chrome.storage.local.set({
      'assistant.settings': { ...current, behavior: { ...(current.behavior || {}), selectionBar: true } },
    });
  })()`);
  await sleep(200);
  await cdp.evaluate(`window.__select('#zh')`);
  await sleep(250);
  info = await cdp.evaluate(barInfoExpression());
  console.log('重新打开后：', info.display);
  assert(info.display === 'block', '设置里重新打开后工具栏没有恢复');

  /* 8. 选区贴近顶部：翻到选区下方 */
  await cdp.evaluate('window.scrollTo(0, 0)');
  await sleep(200);
  await cdp.evaluate(`(() => {
    const el = document.getElementById('zh');
    window.scrollTo(0, el.getBoundingClientRect().top + window.scrollY - 30);
  })()`);
  await sleep(200);
  await cdp.evaluate(`window.__select('#zh')`);
  await sleep(250);
  info = await cdp.evaluate(barInfoExpression());
  console.log('贴顶翻转：', JSON.stringify({ bar: info.bar, sel: info.sel }));
  assert(info.bar.top >= info.sel.bottom, '贴顶时工具栏没有翻到选区下方');
  assert(info.bar.bottom <= info.viewport.height - 8, '翻到下方后超出视口');

  /* 9. 深色模式 */
  await cdp.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-color-scheme', value: 'dark' }],
  });
  await cdp.evaluate('window.scrollTo(0, 0)');
  await sleep(150);
  await cdp.evaluate(`window.__select('#en')`);
  await sleep(250);
  info = await cdp.evaluate(barInfoExpression());
  console.log('深色模式：', info.barBg);
  assert(info.barBg === 'rgb(35, 38, 47)', `深色模式背景不对：${info.barBg}`);
  await cdp.send('Emulation.setEmulatedMedia', { features: [] });

  /* 10. 失败提示：留在工具栏上并给出文字 */
  await cdp.evaluate('window.__failNext = true');
  point = await buttonPoint(cdp, 'explain');
  await click(cdp, point.x, point.y);
  await sleep(300);
  info = await cdp.evaluate(barInfoExpression());
  console.log('打开失败时：', JSON.stringify({ display: info.display, toast: info.toast }));
  assert(info.display === 'block', '打开失败后没有把工具栏留下');
  assert(info.toast && !info.toast.hidden && info.toast.text.includes('测试失败'), '没有显示失败提示');
  await sleep(3400);
  info = await cdp.evaluate(barInfoExpression());
  assert(info.display === 'none', '失败提示结束后工具栏没有自动收起');

  /* 11. 窄窗口：只留图标，仍然不出界 */
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 420,
    height: 720,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await cdp.evaluate('window.scrollTo(0, 0)');
  await sleep(250);
  await cdp.evaluate(`window.__select('#long')`);
  await sleep(300);
  info = await cdp.evaluate(barInfoExpression());
  console.log('窄窗口：', JSON.stringify({ bar: info.bar, viewport: info.viewport, labelDisplay: info.labelDisplay }));
  assert(info.display === 'block', '窄窗口下工具栏没有出现');
  assert(info.bar.left >= 8 && info.bar.right <= info.viewport.width - 8, '窄窗口下工具栏超出视口');
  assert(info.labelDisplay === 'none', '窄窗口下文字标签没有收起');

  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: VIEW.width,
    height: VIEW.height,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await sleep(250);

  /* 12. 编辑器（textarea）里拖选：工具栏要出来，并且贴着选中文字的第一行 */
  await cdp.evaluate('window.scrollTo(0, 0)');
  await sleep(120);
  await cdp.evaluate(`(() => {
    document.getElementById('ta').scrollIntoView({ block: 'center' });
    return true;
  })()`);
  // 让 scrollIntoView 的 scroll 事件先跑完（滚动会收工具栏）
  await sleep(300);

  let taInfo = await cdp.evaluate(controlInfoExpression('#ta'));
  const contentLeft = taInfo.box.left + taInfo.borderLeft + taInfo.paddingLeft;
  const contentTop = taInfo.box.top + taInfo.borderTop + taInfo.paddingTop;
  const lineHeight = taInfo.lineHeight;
  assert(lineHeight > 8, `textarea 行高读不到：${lineHeight}`);
  const firstLineY = contentTop + lineHeight / 2;
  await dragAcross(cdp, contentLeft + 2, firstLineY, taInfo.box.right - taInfo.paddingRight - 30);
  taInfo = await cdp.evaluate(controlInfoExpression('#ta'));
  console.log('textarea 拖选后：', JSON.stringify({ display: taInfo.display, selected: taInfo.selected, bar: taInfo.bar }, null, 2));
  assert(taInfo.selected.trim().length > 3, 'textarea 里没有拖出选区');
  assert(taInfo.display === 'block', `textarea 里选中文字后工具栏没出现（display=${taInfo.display}）`);
  assert(taInfo.bar, 'textarea 选区拿不到工具栏矩形');
  assertBarAboveLine(taInfo, contentTop, 'textarea 拖选');
  assert(
    taInfo.bar.left + taInfo.bar.width / 2 > taInfo.box.left && taInfo.bar.left + taInfo.bar.width / 2 < taInfo.box.right,
    '工具栏没有落在 textarea 上方',
  );
  assert(taInfo.mirrors === 0, '量选区用的镜像 div 没有从页面里清掉');
  assert(taInfo.errors.length === 0, `textarea 选区报错：${taInfo.errors.join(' | ')}`);
  const firstBarBottom = taInfo.bar.bottom;

  const shotTa = await cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(__dirname, 'screenshot-selection-textarea.png'), Buffer.from(shotTa.data, 'base64'));

  /* 13. 点「翻译」：发出去的就是 textarea 里选中的那段 */
  const pointTa = await buttonPoint(cdp, 'translate');
  await click(cdp, pointTa.x, pointTa.y);
  await sleep(250);
  taInfo = await cdp.evaluate(controlInfoExpression('#ta'));
  const taMessage = taInfo.messages[taInfo.messages.length - 1];
  assert(taInfo.display === 'none', '点完翻译工具栏没有收起');
  assert(taMessage?.type === 'assistant.selectionAction', 'textarea 选区没有发出 selectionAction');
  assert(taMessage.action === 'translate', `动作不对：${taMessage.action}`);
  assert(taMessage.text === taInfo.selected.trim(), `发出去的文字不对：${JSON.stringify(taMessage.text)}`);

  /* 14. textarea 里滚动：工具栏先收起；滚动后选中下面几行，工具栏跟着那一行走 */
  await cdp.evaluate(`(() => {
    const ta = document.getElementById('ta');
    ta.scrollTop = 0;
    ta.focus();
    ta.setSelectionRange(0, 6);
    document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
    return true;
  })()`);
  await sleep(300);
  let scrollInfo = await cdp.evaluate(controlInfoExpression('#ta'));
  assert(scrollInfo.display === 'block', '滚动前 textarea 选区的工具栏没出现');
  await cdp.evaluate(`(() => {
    document.getElementById('ta').scrollTop = 40;
    return true;
  })()`);
  await sleep(300);
  scrollInfo = await cdp.evaluate(controlInfoExpression('#ta'));
  assert(scrollInfo.scrollTop === 40, `textarea 没能滚动（scrollTop=${scrollInfo.scrollTop}），测试内容太少`);
  assert(scrollInfo.display === 'none', 'textarea 里滚动后工具栏没有收起');

  await cdp.evaluate(`(() => {
    const ta = document.getElementById('ta');
    const value = ta.value;
    let start = 0;
    for (let i = 0; i < 5; i += 1) start = value.indexOf('\\n', start) + 1;
    ta.focus();
    ta.setSelectionRange(start, start + 5);
    document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
    return true;
  })()`);
  await sleep(250);
  const lineInfo = await cdp.evaluate(controlInfoExpression('#ta'));
  const lineTop = contentTop + 5 * lineHeight - lineInfo.scrollTop;
  console.log(
    'textarea 滚动后选区：',
    JSON.stringify({ selected: lineInfo.selected, scrollTop: lineInfo.scrollTop, lineTop, bar: lineInfo.bar }),
  );
  assert(lineInfo.selected.length === 5, `滚动后选中的文字不对：${JSON.stringify(lineInfo.selected)}`);
  assert(lineInfo.display === 'block', 'textarea 滚动后选中文字没有弹工具栏');
  assertBarAboveLine(lineInfo, lineTop, 'textarea 滚动后');
  assert(
    Math.abs(lineInfo.bar.bottom - firstBarBottom - (5 * lineHeight - lineInfo.scrollTop)) <= 2.5,
    `滚动后工具栏没有跟着行走：Δbar=${lineInfo.bar.bottom - firstBarBottom}`,
  );
  assert(
    Math.abs(lineInfo.bar.left + lineInfo.bar.width / 2 - (contentLeft + 32)) <= 40,
    `滚动后工具栏没有对准选区：centerX=${lineInfo.bar.left + lineInfo.bar.width / 2}，期望≈${contentLeft + 32}`,
  );

  /* 15. Ctrl/Cmd + A 全选（键盘选区没有 mouseup） */
  await cdp.evaluate(`(() => {
    const ta = document.getElementById('ta');
    ta.scrollTop = 0;
    ta.focus();
    ta.setSelectionRange(0, 0);
    return true;
  })()`);
  await sleep(300);
  for (const type of ['keyDown', 'keyUp']) {
    await cdp.send('Input.dispatchKeyEvent', {
      type,
      modifiers: 2,
      key: 'a',
      code: 'KeyA',
      windowsVirtualKeyCode: 65,
      nativeVirtualKeyCode: 65,
    });
  }
  await sleep(300);
  const allInfo = await cdp.evaluate(controlInfoExpression('#ta'));
  console.log('Ctrl+A 后：', JSON.stringify({ start: allInfo.start, end: allInfo.end, length: allInfo.value.length, display: allInfo.display }));
  assert(allInfo.start === 0 && allInfo.end === allInfo.value.length, 'Ctrl+A 没有全选 textarea');
  assert(allInfo.display === 'block', 'Ctrl+A 全选后工具栏没有出现');
  assertBarAboveLine(allInfo, contentTop, 'Ctrl+A 全选后');

  /* 16. 单行输入框里选中文字 */
  await cdp.evaluate(`(() => {
    document.getElementById('query').scrollIntoView({ block: 'center' });
    return true;
  })()`);
  await sleep(300);
  const inputBox = await cdp.evaluate(`(() => {
    const input = document.getElementById('query');
    const box = input.getBoundingClientRect();
    const cs = getComputedStyle(input);
    return {
      top: box.top + (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.paddingTop) || 0),
      value: input.value,
    };
  })()`);
  await cdp.evaluate(`(() => {
    const input = document.getElementById('query');
    input.focus();
    input.setSelectionRange(6, Math.min(13, input.value.length));
    document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
    return true;
  })()`);
  await sleep(250);
  const inputInfo = await cdp.evaluate(controlInfoExpression('#query'));
  console.log('input 选区：', JSON.stringify({ display: inputInfo.display, selected: inputInfo.selected, bar: inputInfo.bar }));
  assert(inputInfo.selected.length === 7, `input 里选中的文字不对：${JSON.stringify(inputInfo.selected)}`);
  assert(inputInfo.display === 'block', 'input 里选中文字后工具栏没出现');
  assertBarAboveLine(inputInfo, inputBox.top, 'input 选区');
  assert(inputInfo.mirrors === 0, '量 input 选区用的镜像 div 没有清掉');

  const runtimeErrors = await cdp.evaluate('window.__errors.slice()');
  assert(runtimeErrors.length === 0, `页面运行期有未捕获异常：${runtimeErrors.join(' | ')}`);
  assert(cdp.errors.length === 0, `CDP 捕获到错误：${cdp.errors.join(' | ')}`);

  console.log('\n选中工具栏全部通过 ✔');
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
        `--window-size=${VIEW.width},${VIEW.height}`,
        `http://127.0.0.1:${SERVER_PORT}/.harness/selection-test.html`,
      ],
      { stdio: 'ignore' },
    );

    cdp = await connect();
    await run(cdp);
  } catch (error) {
    console.error('\n选中工具栏验收失败：', error.message);
    if (cdp?.errors?.length) console.error('CDP 错误：', cdp.errors.join('\n'));
    if (cdp) {
      try {
        const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(path.join(__dirname, 'screenshot-selection-failure.png'), Buffer.from(shot.data, 'base64'));
        console.error('失败截图：', path.join(__dirname, 'screenshot-selection-failure.png'));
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

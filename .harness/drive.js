/**
 * 大纲目录的浏览器验收脚本（无第三方依赖）：
 *   node .harness/drive.js
 *
 * 起一个静态服务器 + 无头 Chrome，用 CDP 模拟点击 / 拖动，检查：
 * 目录生成、默认贴右上角、拖动与越界夹取、点击跳转、滚动高亮、
 * 收起 / 展开、位置持久化、切视图、窄窗口重新夹取、无标题时隐藏。
 */
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const PROFILE = path.join(__dirname, '.chrome-profile');
const SHOT = path.join(__dirname, 'screenshot-outline.png');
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

function parseColor(value) {
  const match = String(value).match(/rgba?\(([^)]+)\)/);
  if (!match) return { r: 0, g: 0, b: 0, a: 1 };
  const parts = match[1].split(',').map((part) => Number(part.trim()));
  return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 };
}

function alpha(value) {
  const text = String(value);
  if (text.startsWith('color(')) {
    const match = text.match(/\/\s*([\d.]+)\s*\)/);
    return match ? Number(match[1]) : 1;
  }
  const color = parseColor(text);
  return color.a * (color.r + color.g + color.b > 0 ? 1 : 0);
}

const DOC = `# 第一章 总览

这一章介绍这个 Markdown 草稿本的基本用法。左边写，右边看。

## 1.1 安装

打开扩展页面，确认已经加载本目录。

### 1.1.1 从源码安装（这一段标题故意写得很长，用来看省略号）

从源码安装不需要构建步骤，直接加载已解压的扩展程序即可。

## 1.2 配置

设置面板里可以调整主题和字号。

### 1.2.1 访问令牌

访问令牌保存在本地，不写进扩展。

#### 1.2.1.1 更细的层级

层级最多缩进四级，再深也不会无限往右跑。

# 第二章 使用

## 2.1 编辑

编辑区支持 Tab 缩进和自动保存。

## 2.2 分屏

分屏模式上下各占一半，适合边写边看。

## 2.3 预览

预览模式把编辑区收起来，给正文留出完整高度。

# 第三章 页面识别

## 3.1 .md 链接

以 .md 结尾的链接会被当成 Markdown 原文。

## 3.2 text/markdown

响应类型是 text/markdown 时同样会识别。

## 3.3 内容特征

整页只有一坨带标题、列表、代码块的文本时，也会被识别出来。

# 第四章 常见问题

## 4.1 为什么没有目录

没有标题就不会显示目录，目录会自己躲起来。

# 第五章 版本

当前版本把大纲做成了悬浮、可拖动的小面板。
`;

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

  const initialErrors = await cdp.evaluate('window.__errors.slice()');
  assert(initialErrors.length === 0, `挂载阶段有报错：${initialErrors.join(' | ')}`);

  const initial = await cdp.evaluate(`(() => {
    const outline = document.querySelector('.md-outline');
    return { exists: Boolean(outline), hidden: outline?.hidden ?? null, errors: window.__errors.slice() };
  })()`);
  assert(initial.exists, '大纲节点没有创建');
  assert(initial.errors.length === 0, `挂载时抛异常：${initial.errors.join(' | ')}`);
  assert(initial.hidden === true, '空文档时大纲应该隐藏');

  await cdp.evaluate(`(() => {
    const editor = document.querySelector('.md-editor');
    editor.value = ${JSON.stringify(DOC)};
    editor.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  await cdp.waitFor(`document.querySelectorAll('.md-outline-item').length > 0`, 3000);
  await sleep(350);

  const expected = (DOC.match(/^#{1,6} /gm) || []).length;
  const info = await cdp.evaluate(`(() => {
    const root = document.querySelector('.md-outline');
    const panel = document.querySelector('.md-outline-panel');
    const wrap = document.querySelector('.md-preview-wrap');
    const rr = root.getBoundingClientRect();
    const pr = panel.getBoundingClientRect();
    const wr = wrap.getBoundingClientRect();
    const count = document.querySelector('.md-outline-count').textContent;
    return {
      items: document.querySelectorAll('.md-outline-item').length,
      count,
      hidden: root.hidden,
      collapsed: root.dataset.collapsed,
      root: { left: rr.left, top: rr.top, right: rr.right, bottom: rr.bottom, width: rr.width, height: rr.height },
      panel: { left: pr.left, top: pr.top, right: pr.right, bottom: pr.bottom, width: pr.width, height: pr.height },
      wrap: { left: wr.left, top: wr.top, right: wr.right, bottom: wr.bottom, width: wr.width, height: wr.height },
      panelBg: getComputedStyle(panel).backgroundColor,
    };
  })()`);

  console.log('初始大纲：', JSON.stringify(info, null, 2));
  assert(info.items === expected, `目录项 ${info.items} 个，应为 ${expected} 个`);
  assert(info.count === String(expected), `计数显示 ${info.count}`);
  assert(info.hidden === false, '有标题时大纲应该显示');
  assert(info.collapsed === 'false', '默认应为展开状态');
  assert(info.panel.height > 40, '面板高度异常');
  assert(info.panel.top >= info.wrap.top, '面板没有落在预览区内');
  assert(info.panel.bottom <= info.wrap.bottom + 1, '面板超出预览区底部');
  assert(info.panel.right <= info.wrap.right + 1, '面板超出预览区右侧');
  assert(Math.abs(info.panel.right - (info.wrap.right - 8)) <= 2, '默认没有贴右上角');
  assert(alpha(info.panelBg) > 0.5, '面板背景是透明的');

  // 切到「预览」让预览区占满整个面板，后面的拖动测试才有足够的纵向空间
  await cdp.evaluate(`[...document.querySelectorAll('.segmented button')].find((button) => button.textContent === '预览').click()`);
  await sleep(400);
  const afterSwitch = await cdp.evaluate(`(() => {
    const preview = document.querySelector('.md-preview');
    const active = document.querySelector('.md-outline-item.is-active');
    return {
      clientHeight: preview.clientHeight,
      active: active?.textContent || '',
    };
  })()`);
  assert(afterSwitch.clientHeight > 500, '切到预览后预览区没有占满高度');
  assert(afterSwitch.active.includes('第一章'), `切换视图后高亮跑偏：${afterSwitch.active || '无'}`);

  // 点击一个中间标题：应该滚动正文并高亮
  const itemRect = await cdp.evaluate(`(() => {
    const item = [...document.querySelectorAll('.md-outline-item')].find((node) => node.textContent.includes('2.1 编辑'));
    const rect = item.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`);
  const hit = await cdp.evaluate(`(() => {
    const el = document.elementFromPoint(${itemRect.x}, ${itemRect.y});
    return el?.closest('.md-outline-item')?.textContent || '';
  })()`);
  assert(hit.includes('2.1 编辑'), `点击坐标没有落在目标目录项上：${hit || '无'}`);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: itemRect.x, y: itemRect.y, button: 'left', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: itemRect.x, y: itemRect.y, button: 'left', clickCount: 1 });
  await sleep(900);

  const jumped = await cdp.evaluate(`(() => {
    const preview = document.querySelector('.md-preview');
    const active = document.querySelector('.md-outline-item.is-active');
    return { scrollTop: preview.scrollTop, active: active?.textContent || '', collapsed: document.querySelector('.md-outline').dataset.collapsed };
  })()`);
  console.log('点击标题后：', JSON.stringify(jumped));
  assert(jumped.scrollTop > 100, `点击目录没有滚动正文（scrollTop=${jumped.scrollTop}）`);
  assert(jumped.active.includes('2.1 编辑'), `高亮没有跟到 2.1 编辑，而是 ${jumped.active || '无'}`);
  assert(jumped.collapsed === 'false', '点击目录项不应该把大纲收起来');

  // 拖动：先往左下拖
  const title = await cdp.evaluate(`(() => {
    const rect = document.querySelector('.md-outline-title').getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`);
  const beforeDrag = await cdp.evaluate(`(() => {
    const root = document.querySelector('.md-outline').getBoundingClientRect();
    return { left: root.left, top: root.top };
  })()`);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: title.x, y: title.y });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: title.x, y: title.y, button: 'left', clickCount: 1 });
  for (let i = 1; i <= 6; i += 1) {
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: title.x - (150 * i) / 6,
      y: title.y + (70 * i) / 6,
      button: 'left',
      buttons: 1,
    });
    await sleep(20);
  }
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: title.x - 150, y: title.y + 70, button: 'left', clickCount: 1 });
  await sleep(400);

  const afterDrag = await cdp.evaluate(`(() => {
    const root = document.querySelector('.md-outline');
    const rect = root.getBoundingClientRect();
    return { left: rect.left, top: rect.top, dragging: root.classList.contains('is-dragging'), stored: window.__md.KB.get('markdown.outline') };
  })()`);
  console.log('拖动后：', JSON.stringify({ beforeDrag, afterDrag }));
  assert(Math.abs(afterDrag.left - (beforeDrag.left - 150)) <= 3, `水平拖动无效果：${beforeDrag.left} → ${afterDrag.left}`);
  assert(Math.abs(afterDrag.top - (beforeDrag.top + 70)) <= 3, `垂直拖动无效果：${beforeDrag.top} → ${afterDrag.top}`);
  assert(!afterDrag.dragging, '拖动结束后还留着 is-dragging');
  assert(afterDrag.stored && Number.isFinite(afterDrag.stored.x), '拖动后没有写入存储');

  // 拖出右下角：应该被夹回预览区内
  const handle = await cdp.evaluate(`(() => {
    const rect = document.querySelector('.md-outline-title').getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: handle.x, y: handle.y, button: 'left', clickCount: 1 });
  for (let i = 1; i <= 5; i += 1) {
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: handle.x + 900 * (i / 5),
      y: handle.y + 900 * (i / 5),
      button: 'left',
      buttons: 1,
    });
    await sleep(20);
  }
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: handle.x + 900, y: handle.y + 900, button: 'left', clickCount: 1 });
  await sleep(350);

  const clamped = await cdp.evaluate(`(() => {
    const root = document.querySelector('.md-outline').getBoundingClientRect();
    const wrap = document.querySelector('.md-preview-wrap').getBoundingClientRect();
    return { root: { left: root.left, top: root.top, right: root.right, bottom: root.bottom }, wrap: { right: wrap.right, bottom: wrap.bottom } };
  })()`);
  console.log('越界夹取：', JSON.stringify(clamped));
  assert(Math.abs(clamped.root.right - (clamped.wrap.right - 8)) <= 2, '右下越界没有被夹回右侧');
  assert(Math.abs(clamped.root.bottom - (clamped.wrap.bottom - 8)) <= 2, '右下越界没有被夹回底部');

  // 点上滑：大纲列表内部滚动时，正文高亮仍跟随
  await cdp.evaluate(`(() => {
    const preview = document.querySelector('.md-preview');
    preview.scrollTop = preview.scrollHeight;
    preview.dispatchEvent(new Event('scroll'));
    return true;
  })()`);
  await sleep(300);
  const bottomActive = await cdp.evaluate(`(() => {
    const body = document.querySelector('.md-outline-body');
    const active = document.querySelector('.md-outline-item.is-active');
    return { active: active?.textContent || '', bodyScroll: body.scrollTop, bodyMax: body.scrollHeight - body.clientHeight };
  })()`);
  console.log('滚到底部：', JSON.stringify(bottomActive));
  assert(bottomActive.active.includes('第五章'), `底部高亮不对：${bottomActive.active || '无'}`);
  assert(
    bottomActive.bodyMax <= 4 || bottomActive.bodyScroll >= bottomActive.bodyMax - 2,
    '当前项在列表里滚动时没有把列表带过去',
  );

  // 收起 / 展开
  const collapseRect = await cdp.evaluate(`(() => {
    const rect = document.querySelector('.md-outline-collapse').getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: collapseRect.x, y: collapseRect.y, button: 'left', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: collapseRect.x, y: collapseRect.y, button: 'left', clickCount: 1 });
  await sleep(400);

  const collapsedState = await cdp.evaluate(`(() => {
    const root = document.querySelector('.md-outline');
    const panel = document.querySelector('.md-outline-panel');
    const toggle = document.querySelector('.md-outline-toggle');
    return {
      collapsed: root.dataset.collapsed,
      panelVisible: Boolean(panel.offsetParent),
      toggleVisible: Boolean(toggle.offsetParent),
      stored: window.__md.KB.get('markdown.outline'),
    };
  })()`);
  console.log('收起后：', JSON.stringify(collapsedState));
  assert(collapsedState.collapsed === 'true', '收起状态没有生效');
  assert(!collapsedState.panelVisible, '收起后面板还在');
  assert(collapsedState.toggleVisible, '收起后小按钮没有出现');
  assert(collapsedState.stored?.collapsed === true, '收起状态没有写入存储');

  const toggleRect = await cdp.evaluate(`(() => {
    const rect = document.querySelector('.md-outline-toggle').getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: toggleRect.x, y: toggleRect.y, button: 'left', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: toggleRect.x, y: toggleRect.y, button: 'left', clickCount: 1 });
  await sleep(350);
  const expanded = await cdp.evaluate(`(() => {
    const root = document.querySelector('.md-outline');
    const panel = document.querySelector('.md-outline-panel');
    const wrap = document.querySelector('.md-preview-wrap').getBoundingClientRect();
    const rect = root.getBoundingClientRect();
    return { collapsed: root.dataset.collapsed, visible: Boolean(panel.offsetParent), right: rect.right, wrapRight: wrap.right, bottom: rect.bottom, wrapBottom: wrap.bottom };
  })()`);
  assert(expanded.collapsed === 'false' && expanded.visible, '展开没有生效');
  assert(expanded.right <= expanded.wrapRight + 1 && expanded.bottom <= expanded.wrapBottom + 1, '展开后跑出预览区');

  // 切到编辑视图 → 目录跟着预览一起隐藏；切回分屏再出现
  await cdp.evaluate(`[...document.querySelectorAll('.segmented button')].find((button) => button.textContent === '编辑').click()`);
  await sleep(250);
  const editState = await cdp.evaluate(`(() => {
    const wrap = document.querySelector('.md-preview-wrap');
    return { wrapVisible: Boolean(wrap.offsetParent), rootVisible: Boolean(document.querySelector('.md-outline').offsetParent) };
  })()`);
  assert(!editState.wrapVisible && !editState.rootVisible, '编辑视图里目录还露着');

  await cdp.evaluate(`[...document.querySelectorAll('.segmented button')].find((button) => button.textContent === '分屏').click()`);
  await sleep(350);
  const splitState = await cdp.evaluate(`Boolean(document.querySelector('.md-outline').offsetParent)`);
  assert(splitState, '切回分屏后目录没有出现');

  // 窄窗口：宽度变化后应该重新夹进预览区
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 320, height: 700, deviceScaleFactor: 1, mobile: false });
  await sleep(500);
  const narrow = await cdp.evaluate(`(() => {
    const root = document.querySelector('.md-outline').getBoundingClientRect();
    const wrap = document.querySelector('.md-preview-wrap').getBoundingClientRect();
    return { left: root.left, right: root.right, top: root.top, bottom: root.bottom, wrapLeft: wrap.left, wrapRight: wrap.right, wrapTop: wrap.top, wrapBottom: wrap.bottom };
  })()`);
  console.log('窄窗口：', JSON.stringify(narrow));
  assert(narrow.left >= narrow.wrapLeft + 7, '窄窗口下左边超出');
  assert(narrow.right <= narrow.wrapRight - 7, '窄窗口下右边超出');
  assert(narrow.top >= narrow.wrapTop + 7, '窄窗口下顶部超出');
  assert(narrow.bottom <= narrow.wrapBottom - 7, '窄窗口下底部超出');
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 420, height: 860, deviceScaleFactor: 1, mobile: false });
  await sleep(300);

  // 刷新页面：草稿、位置、收起状态都应该恢复
  await cdp.evaluate(`window.__md.KB.get('markdown.outline')`);
  const saved = await cdp.evaluate(`window.__md.KB.get('markdown.outline')`);
  await cdp.send('Page.reload', { ignoreCache: true });
  await cdp.waitFor('window.__ready === true', 12000);
  await sleep(400);

  const restored = await cdp.evaluate(`(() => {
    const root = document.querySelector('.md-outline');
    const rect = root?.getBoundingClientRect();
    return {
      items: document.querySelectorAll('.md-outline-item').length,
      collapsed: root?.dataset.collapsed,
      left: rect?.left,
      top: rect?.top,
      scrollTop: document.querySelector('.md-preview').scrollTop,
      active: document.querySelector('.md-outline-item.is-active')?.textContent || '',
      errors: window.__errors.slice(),
    };
  })()`);
  console.log('刷新后：', JSON.stringify({ saved, restored }));
  assert(restored.items > 0, '刷新后草稿没有恢复');
  assert(restored.errors.length === 0, `刷新后报错：${restored.errors.join(' | ')}`);
  assert(Number.isFinite(saved?.x) && Number.isFinite(saved?.y), '存储里没有位置数据');

  // 再收起一次，刷新后应该保持收起
  await cdp.evaluate(`document.querySelector('.md-outline-collapse').click()`);
  await sleep(400);
  const beforeReload = await cdp.evaluate(`(() => ({
    collapsed: document.querySelector('.md-outline').dataset.collapsed,
    stored: window.__md.KB.get('markdown.outline'),
  }))()`);
  assert(beforeReload.collapsed === 'true' && beforeReload.stored?.collapsed === true, '刷新前收起状态没有保存');
  await cdp.send('Page.reload', { ignoreCache: true });
  await cdp.waitFor('window.__ready === true', 12000);
  await sleep(400);
  const restoredCollapsed = await cdp.evaluate(`(() => {
    const root = document.querySelector('.md-outline');
    const panel = document.querySelector('.md-outline-panel');
    const toggle = document.querySelector('.md-outline-toggle');
    return {
      collapsed: root?.dataset.collapsed,
      panelVisible: Boolean(panel?.offsetParent),
      toggleVisible: Boolean(toggle?.offsetParent),
      errors: window.__errors.slice(),
    };
  })()`);
  console.log('刷新后（收起）：', JSON.stringify(restoredCollapsed));
  assert(restoredCollapsed.collapsed === 'true', '刷新后没有恢复收起状态');
  assert(!restoredCollapsed.panelVisible && restoredCollapsed.toggleVisible, '刷新后收起 UI 不对');
  assert(restoredCollapsed.errors.length === 0, `刷新后收起状态报错：${restoredCollapsed.errors.join(' | ')}`);

  // 展开，截图留档
  await cdp.evaluate(`document.querySelector('.md-outline-toggle').click()`);
  await sleep(500);
  const postExpand = await cdp.evaluate(`(() => ({
    scrollTop: document.querySelector('.md-preview').scrollTop,
    active: document.querySelector('.md-outline-item.is-active')?.textContent || '',
    editorScroll: document.querySelector('.md-editor').scrollTop,
  }))()`);
  console.log('展开后：', JSON.stringify(postExpand));
  const screenshot = await cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(SHOT, Buffer.from(screenshot.data, 'base64'));
  console.log('截图：', SHOT);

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
        `http://127.0.0.1:${SERVER_PORT}/.harness/outline-test.html`,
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
        fs.writeFileSync(path.join(__dirname, 'screenshot-failure.png'), Buffer.from(shot.data, 'base64'));
        console.error('失败截图：', path.join(__dirname, 'screenshot-failure.png'));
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

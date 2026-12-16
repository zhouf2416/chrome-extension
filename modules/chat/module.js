/**
 * modules/chat/module.js ——「会话」
 *
 * 多轮对话 + 网页上下文。所有请求都走本地 AI Hub 网关，扩展本身不存任何模型密钥。
 *
 * 支持多个会话：顶部「＋」新建，点会话标题打开历史列表，可切换、可删除。
 * 整个工作区（会话列表 + 当前会话）只占一个 storage key，写入是一次 IPC。
 */

import { h, clear, renderMarkdown, toast, timeAgo, svgEl } from '../../core/dom.js';

const WORKSPACE_KEY = 'chat.workspace';
const LEGACY_MESSAGES_KEY = 'chat.messages';
const MAX_SESSIONS = 30;
const MAX_HISTORY = 40;
const MAX_TITLE = 26;
const SYSTEM_PROMPT =
  '你是运行在浏览器侧边栏里的中文 AI 助手。回答简洁、直接、有条理；引用网页内容时只依据给定文本，不要编造。';
const MAX_SUMMARY_CHUNKS = 8;

/** 按段落把长正文切块，尽量在换行 / 句号处断开；单块不超过 size */
function splitChunks(text, size) {
  const chunks = [];
  let rest = String(text ?? '');
  while (rest.length > size) {
    let cut = rest.lastIndexOf('\n', size);
    if (cut < size * 0.5) cut = rest.lastIndexOf('。', size) + 1;
    if (cut < size * 0.5) cut = size;
    chunks.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

/* ---------------- 会话数据 ---------------- */

function createId() {
  return `s_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

function emptySession() {
  const now = Date.now();
  return { id: createId(), title: '', createdAt: now, updatedAt: now, messages: [] };
}

/** 从第一条用户消息里取标题：压成一行，超长截断 */
function deriveTitle(messages) {
  const first = (messages ?? []).find((item) => item.role === 'user' && String(item.content || '').trim());
  if (!first) return '';
  const line = String(first.content).replace(/\s+/g, ' ').trim();
  return line.length > MAX_TITLE ? `${line.slice(0, MAX_TITLE)}…` : line;
}

function sessionTitle(session) {
  return session?.title?.trim() || deriveTitle(session?.messages) || '新会话';
}

function countMessages(session) {
  return (session?.messages ?? []).filter((item) => item.content || item.error).length;
}

function byRecent(a, b) {
  return b.updatedAt - a.updatedAt;
}

function normalizeMessage(raw) {
  const role = raw?.role === 'assistant' ? 'assistant' : 'user';
  const content = typeof raw?.content === 'string' ? raw.content : '';
  const error = typeof raw?.error === 'string' ? raw.error : '';
  const ts = Number(raw?.ts) || Date.now();
  return error ? { role, content, error, ts } : { role, content, ts };
}

function normalizeSessions(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const id = typeof item.id === 'string' && item.id ? item.id : createId();
    if (seen.has(id)) continue;
    seen.add(id);
    const messages = Array.isArray(item.messages) ? item.messages.map(normalizeMessage) : [];
    out.push({
      id,
      title: typeof item.title === 'string' ? item.title : '',
      createdAt: Number(item.createdAt) || Date.now(),
      updatedAt: Number(item.updatedAt) || Number(messages.at(-1)?.ts) || Date.now(),
      messages,
    });
  }
  return out;
}

export default {
  styles: [new URL('./chat.css', import.meta.url).href],

  mount(root, ctx) {
    const state = {
      sessions: [],
      activeId: '',
      services: [],
      serviceId: '',
      controller: null,
      live: null,
      busy: false,
      pendingDelete: '',
      persistTimer: 0,
      loaded: false,
      pendingPayload: null,
    };

    const active = () => state.sessions.find((item) => item.id === state.activeId) ?? null;

    /* ---------------- 结构 ---------------- */

    const serviceSelect = h('select', {
      class: 'select chat-service',
      title: '对话服务',
      onchange: onServiceChange,
    });

    const newBtn = h(
      'button',
      {
        class: 'icon-btn chat-new',
        type: 'button',
        title: '新建会话',
        'aria-label': '新建会话',
        onclick: () => startNew(),
      },
      svgEl(
        'svg',
        { viewBox: '0 0 24 24', width: '17', height: '17', fill: 'none', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round' },
        svgEl('path', { d: 'M12 5v14M5 12h14' }),
      ),
    );

    const currentTitle = h('span', { class: 'chat-current-title' }, '新会话');

    const sessionBtn = h(
      'button',
      {
        class: 'chat-current',
        type: 'button',
        title: '切换会话',
        'aria-haspopup': 'true',
        'aria-expanded': 'false',
        onclick: toggleSessions,
      },
      currentTitle,
      h('span', { class: 'chat-current-caret' }, '▾'),
    );

    const popover = h('div', { class: 'chat-sessions', hidden: true });

    const toolbar = h('div', { class: 'chat-toolbar' }, newBtn, sessionBtn, serviceSelect, popover);

    const list = h('div', { class: 'chat-list' });
    const body = h('div', { class: 'module-body chat-body' }, list);

    const input = h('textarea', {
      class: 'textarea chat-input',
      rows: '1',
      placeholder: '给 AI 发消息…',
      title: 'Enter 发送，Shift+Enter 换行',
      'aria-label': '给 AI 发消息（Enter 发送，Shift+Enter 换行）',
      onkeydown: (event) => {
        if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
          event.preventDefault();
          submit();
        }
      },
      oninput: autoGrow,
    });

    const sendBtn = h('button', { class: 'btn btn-primary chat-send', type: 'button', onclick: submit }, '发送');

    const foot = h('div', { class: 'module-foot chat-composer' }, input, sendBtn);

    root.append(toolbar, body, foot);

    /* ---------------- 数据加载 ---------------- */

    async function load() {
      // 第一段只碰本地：历史、旧版记录、设置。先画出来，网络一律不等。
      const [stored, settings] = await Promise.all([
        ctx.store.readStates([WORKSPACE_KEY, LEGACY_MESSAGES_KEY]),
        ctx.store.getSettings(),
      ]);
      const workspace = stored?.[WORKSPACE_KEY] ?? null;
      const legacy = stored?.[LEGACY_MESSAGES_KEY] ?? [];

      state.sessions = normalizeSessions(workspace?.sessions);
      state.serviceId = settings.services?.chat ?? '';

      // 老版本只有一个 chat.messages 数组：搬成第一个会话
      let migrated = false;
      if (!state.sessions.length && Array.isArray(legacy) && legacy.length) {
        state.sessions = normalizeSessions([{ messages: legacy }]);
        migrated = true;
      }
      if (!state.sessions.length) state.sessions = [emptySession()];
      if (state.sessions.length > MAX_SESSIONS) state.sessions = [...state.sessions].sort(byRecent).slice(0, MAX_SESSIONS);

      const wanted = workspace?.activeId;
      state.activeId = state.sessions.some((item) => item.id === wanted)
        ? wanted
        : [...state.sessions].sort(byRecent)[0].id;

      state.loaded = true;
      renderServices();
      renderSessions();
      render();
      updateCurrent();

      if (state.pendingPayload) {
        const payload = state.pendingPayload;
        state.pendingPayload = null;
        applyPayload(payload);
      }

      if (migrated) {
        await persist();
        if (typeof ctx.store.removeState === 'function') {
          ctx.store.removeState(LEGACY_MESSAGES_KEY).catch(() => {});
        }
      }

      // 第二段才过网络：服务列表到了只更新下拉框，会话界面不重画。
      // Hub 慢 / 没启动时首屏已经就绪，最多是下拉框晚一点变成真实服务名。
      const services = await ctx.hub.chatServices().catch(() => []);
      if (!services.length) return;
      state.services = services;
      if (!services.some((item) => item.id === state.serviceId)) {
        state.serviceId = services[0]?.id ?? state.serviceId;
      }
      renderServices();
    }

    function renderServices() {
      clear(serviceSelect);
      const list = state.services.length
        ? state.services
        : state.serviceId
          ? [{ id: state.serviceId, name: state.serviceId }]
          : [];
      if (!list.length) {
        serviceSelect.append(h('option', { value: '' }, '未配置对话服务'));
        return;
      }
      for (const service of list) {
        const label = `${service.name || service.id}${service.hasKey === false ? ' · 未配密钥' : ''}`;
        serviceSelect.append(h('option', { value: service.id, selected: service.id === state.serviceId }, label));
      }
    }

    function onServiceChange(event) {
      state.serviceId = event.target.value;
      ctx.store.saveSettings({ services: { chat: state.serviceId } }).catch(() => {});
    }

    /* ---------------- 会话列表 ---------------- */

    function toggleSessions() {
      if (!state.loaded) return;
      if (popover.hidden) openSessions();
      else closeSessions();
    }

    function openSessions() {
      state.pendingDelete = '';
      renderSessions();
      popover.hidden = false;
      sessionBtn.setAttribute('aria-expanded', 'true');
      popover.querySelector('.session-item.is-active .session-pick')?.focus();
    }

    function closeSessions({ focus = false } = {}) {
      if (popover.hidden) return;
      popover.hidden = true;
      state.pendingDelete = '';
      sessionBtn.setAttribute('aria-expanded', 'false');
      if (focus) sessionBtn.focus();
    }

    function renderSessions() {
      if (!state.loaded) return;
      clear(popover);

      const head = h(
        'div',
        { class: 'sessions-head' },
        h('span', { class: 'sessions-title' }, '会话历史'),
        h('span', { class: 'sessions-count' }, `${state.sessions.length} 个`),
        h(
          'button',
          {
            class: 'sessions-new',
            type: 'button',
            onclick: (event) => {
              event.stopPropagation();
              startNew();
            },
          },
          '＋ 新建',
        ),
      );

      const rows = h('div', { class: 'sessions-list' });
      for (const session of [...state.sessions].sort(byRecent)) rows.append(renderSessionRow(session));

      popover.append(head, rows);
    }

    function renderSessionRow(session) {
      const title = sessionTitle(session);

      if (state.pendingDelete === session.id) {
        return h(
          'div',
          { class: 'session-item session-confirm' },
          h('span', { class: 'session-confirm-text' }, `删除「${title}」？`),
          h(
            'div',
            { class: 'session-confirm-actions' },
            h(
              'button',
              {
                class: 'btn btn-sm btn-ghost',
                type: 'button',
                onclick: (event) => {
                  event.stopPropagation();
                  state.pendingDelete = '';
                  renderSessions();
                },
              },
              '取消',
            ),
            h(
              'button',
              {
                class: 'btn btn-sm btn-danger',
                type: 'button',
                onclick: (event) => {
                  event.stopPropagation();
                  deleteSession(session.id);
                },
              },
              '删除',
            ),
          ),
        );
      }

      const pick = h(
        'button',
        { class: 'session-pick', type: 'button', onclick: () => activateSession(session.id) },
        h('span', { class: 'session-title' }, title),
        h('span', { class: 'session-meta' }, `${timeAgo(session.updatedAt) || '刚刚'} · ${countMessages(session)} 条`),
      );

      const remove = h(
        'button',
        {
          class: 'session-del',
          type: 'button',
          title: '删除会话',
          'aria-label': `删除会话 ${title}`,
          onclick: (event) => {
            event.stopPropagation();
            state.pendingDelete = session.id;
            renderSessions();
          },
        },
        '✕',
      );

      return h(
        'div',
        { class: `session-item${session.id === state.activeId ? ' is-active' : ''}`, dataset: { id: session.id } },
        pick,
        remove,
      );
    }

    function activateSession(id) {
      if (id === state.activeId) {
        closeSessions();
        input.focus();
        return;
      }
      // 正在生成时切走就停掉，别让新会话顶着一个「停止」按钮
      stopStream();
      dropEmptySession(state.activeId);
      state.activeId = id;
      state.pendingDelete = '';
      closeSessions();
      updateCurrent();
      render();
      renderSessions();
      persist();
      input.focus();
    }

    /** 切走时把没说过话的空会话收掉，列表里不留一堆「新会话」 */
    function dropEmptySession(id) {
      if (state.sessions.length <= 1) return;
      const session = state.sessions.find((item) => item.id === id);
      if (!session || session.messages.length) return;
      state.sessions = state.sessions.filter((item) => item.id !== id);
    }

    function startNew({ focus = true } = {}) {
      if (!state.loaded) return null;
      const current = active();
      if (current && !current.messages.length) {
        closeSessions();
        if (focus) input.focus();
        return current;
      }
      stopStream();
      const session = emptySession();
      state.sessions.unshift(session);
      if (state.sessions.length > MAX_SESSIONS) state.sessions = [...state.sessions].sort(byRecent).slice(0, MAX_SESSIONS);
      state.activeId = session.id;
      state.pendingDelete = '';
      closeSessions();
      updateCurrent();
      render();
      renderSessions();
      persist();
      if (focus) input.focus();
      return session;
    }

    function deleteSession(id) {
      if (id === state.activeId) stopStream();
      const before = state.sessions.length;
      state.sessions = state.sessions.filter((item) => item.id !== id);
      if (state.sessions.length === before) return;

      state.pendingDelete = '';
      if (!state.sessions.length) state.sessions = [emptySession()];
      if (id === state.activeId) {
        state.activeId = [...state.sessions].sort(byRecent)[0].id;
        updateCurrent();
        render();
      }
      renderSessions();
      persist();
      toast('已删除会话');
    }

    function updateCurrent() {
      const session = active();
      const title = sessionTitle(session);
      currentTitle.textContent = title;
      sessionBtn.title = `当前会话：${title}（点击切换）`;
    }

    /* ---------------- 渲染 ---------------- */

    function render() {
      state.live = null;
      clear(list);
      const session = active();
      if (!session || !session.messages.length) {
        list.append(emptyState());
        return;
      }
      for (const message of session.messages) list.append(renderMessage(message));
      scrollToBottom();
    }

    function emptyState() {
      const chips = [
        { label: '总结当前网页', run: () => summarizePage() },
        { label: '解释选中内容', run: () => explainSelection() },
        { label: '翻译选中内容', run: () => ctx.navigate('en', { mode: 'translate' }) },
      ];
      const historyCount = Math.max(0, state.sessions.length - 1);
      if (historyCount) chips.push({ label: `历史会话（${historyCount}）`, run: () => openSessions() });

      return h(
        'div',
        { class: 'chat-welcome' },
        h(
          'div',
          { class: 'welcome-mark' },
          svgEl(
            'svg',
            { viewBox: '0 0 24 24', width: '22', height: '22', fill: 'currentColor' },
            svgEl('path', { d: 'M12 2.6l1.9 5.3 5.3 1.9-5.3 1.9L12 17l-1.9-5.3L4.8 9.8l5.3-1.9L12 2.6z' }),
          ),
        ),
        h('strong', {}, '有什么可以帮你？'),
        h('p', {}, '可以直接聊天，也可以让我读当前页面。'),
        h(
          'div',
          { class: 'welcome-chips' },
          ...chips.map((chip) => h('button', { class: 'chip', type: 'button', onclick: chip.run }, chip.label)),
        ),
      );
    }

    function renderMessage(message) {
      const isUser = message.role === 'user';
      const bubble = h('div', { class: `bubble ${isUser ? 'bubble-user' : 'bubble-ai'}` });

      if (!isUser) bubble.append(h('div', { class: 'bubble-avatar' }, '✦'));

      const content = h('div', { class: 'bubble-content' });
      if (message.error) {
        content.append(h('div', { class: 'banner', dataset: { tone: 'error' } }, message.error));
      } else if (isUser) {
        content.append(h('div', { class: 'user-text' }, message.content));
      } else {
        const md = h('div', { class: 'md' });
        md.innerHTML = renderMarkdown(message.content || '');
        content.append(md);
        if (message.streaming) content.append(h('span', { class: 'dot-typing' }));
      }

      bubble.append(content);
      if (message.streaming) state.live = { message, node: content.querySelector('.md') };
      return bubble;
    }

    function scrollToBottom() {
      requestAnimationFrame(() => {
        body.scrollTop = body.scrollHeight;
      });
    }

    /* ---------------- 发送 ---------------- */

    function setBusy(busy) {
      state.busy = busy;
      sendBtn.textContent = busy ? '停止' : '发送';
      sendBtn.classList.toggle('btn-primary', !busy);
      sendBtn.classList.toggle('btn-ghost', busy);
    }

    function stopStream() {
      const controller = state.controller;
      if (!controller) return;
      state.controller = null;
      controller.abort();
      setBusy(false);
    }

    function submit() {
      if (state.busy) {
        stopStream();
        return;
      }
      const text = input.value.trim();
      if (!text) return;
      input.value = '';
      autoGrow();
      void send(text);
    }

    async function send(text) {
      const session = active();
      if (!session) return;
      if (!state.serviceId) {
        toast('先在设置里配置一个对话服务', 'error');
        return;
      }

      session.messages.push({ role: 'user', content: text, ts: Date.now() });
      const reply = { role: 'assistant', content: '', ts: Date.now(), streaming: true };
      session.messages.push(reply);
      session.updatedAt = Date.now();
      session.title = deriveTitle(session.messages);

      updateCurrent();
      render();
      scrollToBottom();

      const controller = new AbortController();
      state.controller = controller;
      setBusy(true);

      try {
        const full = await ctx.hub.chatStream({
          serviceId: state.serviceId,
          messages: buildRequest(session),
          signal: controller.signal,
          onDelta: (chunk) => {
            reply.content += chunk;
            if (state.activeId === session.id) paintLive(reply);
            persistSoon();
          },
        });
        if (full) reply.content = full;
      } catch (error) {
        if (error?.name === 'AbortError') {
          if (!reply.content) reply.error = '已停止生成';
          else reply.content += '\n\n（已停止）';
        } else {
          reply.error = describe(error);
        }
      } finally {
        reply.streaming = false;
        if (state.live?.message === reply) state.live = null;
        if (state.controller === controller) {
          state.controller = null;
          setBusy(false);
        }
        persist();
        if (state.activeId === session.id) {
          render();
          scrollToBottom();
        }
      }
    }

    function paintLive(reply) {
      if (!state.live || state.live.message !== reply) return;
      const node = state.live.node;
      if (!node || !node.isConnected) return;
      node.textContent = reply.content;
      scrollToBottom();
    }

    function buildRequest(session) {
      const recent = session.messages
        .filter((item) => !item.error && !item.streaming && item.content)
        .slice(-20)
        .map(({ role, content }) => ({ role, content }));
      return [{ role: 'system', content: SYSTEM_PROMPT }, ...recent];
    }

    function describe(error) {
      if (error?.code === 'hub_auth') return 'AI Hub 开启了访问令牌：请到设置里填写网关令牌';
      if (error?.code === 'network') return '连不上 AI Hub，确认它已启动（默认 127.0.0.1:3010）';
      return error?.message || '请求失败';
    }

    /* ---------------- 快捷动作 ---------------- */

    async function summarizePage() {
      if (!state.serviceId) {
        toast('先在设置里配置一个对话服务', 'error');
        return;
      }

      let status = null;
      try {
        status = toast('正在读取当前页面…', '', { duration: 0 });
        const info = await ctx.page.content({ deep: true });
        const settings = await ctx.store.getSettings();
        const full = String(info.text || '');
        if (!full) throw new Error('这个页面没有可读正文');

        const chunkSize = Math.max(4000, Number(settings.behavior?.pageContextLimit) || 12000);
        const header = `标题：${info.title}\n网址：${info.url}`;
        const ask = '请用中文要点式总结这个网页（3~6 条），并标注它主要在讲什么。';

        let chunks = splitChunks(full, chunkSize);
        let clipped = '';
        if (chunks.length > MAX_SUMMARY_CHUNKS) {
          chunks = chunks.slice(0, MAX_SUMMARY_CHUNKS);
          clipped = `\n（正文共约 ${full.length} 字，这里只读了前 ${chunks.length} 段，请以这些内容为准）`;
        }

        // 短页面：一次就够，和以前一样
        if (chunks.length <= 1) {
          status.remove();
          status = null;
          await send(`${ask}\n\n${header}\n\n正文：\n${full}`);
          return;
        }

        /*
         * 长页面：先分段提炼，再合成。只把前 N 字塞给模型的话，长文档永远只总结到开头，
         * 后面的章节等于没读。
         */
        const notes = [];
        const controller = new AbortController();
        state.controller = controller;
        setBusy(true);
        try {
          for (let index = 0; index < chunks.length; index += 1) {
            status.update(`长文档约 ${full.length} 字，正在分段阅读 ${index + 1}/${chunks.length}…`);
            const note = await ctx.hub.chatOnce({
              serviceId: state.serviceId,
              signal: controller.signal,
              messages: [
                { role: 'system', content: SYSTEM_PROMPT },
                {
                  role: 'user',
                  content:
                    `这是同一篇网页正文的第 ${index + 1}/${chunks.length} 段。请用 3~6 条要点提炼这一段的全部关键信息` +
                    `（结论、数字、做法、限制条件都要保留），不要评价，不要漏掉段内的小节。\n\n${chunks[index]}`,
                },
              ],
            });
            if (!String(note || '').trim()) throw new Error('分段总结没有返回内容');
            notes.push(String(note).trim());
          }
        } finally {
          if (state.controller === controller) {
            state.controller = null;
            setBusy(false);
          }
        }

        const digest = notes.map((note, index) => `【第 ${index + 1} 段】\n${note}`).join('\n\n');
        status.remove();
        status = null;
        await send(
          `${ask}\n\n${header}\n\n这篇正文比较长（约 ${full.length} 字），已经分 ${chunks.length} 段读完，` +
            `下面是每段的要点笔记。请合并成一份覆盖全文的总结，不要只讲开头。${clipped}\n\n${digest}`,
        );
      } catch (error) {
        if (error?.name === 'AbortError') {
          toast('已停止');
          return;
        }
        toast(error?.message || '读取页面失败', 'error');
      } finally {
        status?.remove();
      }
    }

    async function explainSelection() {
      try {
        const text = await ctx.page.selection();
        if (!text) {
          toast('先在页面上选中一段文字');
          return;
        }
        await send(`请解释这段内容，必要时补充背景：\n\n“${text}”`);
      } catch (error) {
        toast(error?.message || '读取选区失败', 'error');
      }
    }

    /* ---------------- 持久化 ---------------- */

    function snapshot() {
      return {
        activeId: state.activeId,
        sessions: state.sessions.map((session) => ({
          id: session.id,
          title: session.title,
          createdAt: session.createdAt,
          updatedAt: session.updatedAt,
          messages: session.messages
            .filter((item) => item.content || item.error)
            .slice(-MAX_HISTORY)
            .map(({ role, content, error, ts }) => (error ? { role, content, error, ts } : { role, content, ts })),
        })),
      };
    }

    function persist() {
      if (state.persistTimer) {
        clearTimeout(state.persistTimer);
        state.persistTimer = 0;
      }
      return ctx.store.writeState(WORKSPACE_KEY, snapshot()).catch(() => {});
    }

    /** 流式期间每 700ms 存一次，面板被关掉也不至于丢半截回复 */
    function persistSoon() {
      if (state.persistTimer) return;
      state.persistTimer = setTimeout(() => {
        state.persistTimer = 0;
        persist();
      }, 700);
    }

    function autoGrow() {
      input.style.height = 'auto';
      input.style.height = `${Math.min(input.scrollHeight, 120)}px`;
    }

    /* ---------------- 弹层交互 ---------------- */

    function onDocPointerDown(event) {
      if (popover.hidden) return;
      if (popover.contains(event.target) || sessionBtn.contains(event.target)) return;
      closeSessions();
    }

    function onDocKeyDown(event) {
      if (event.key !== 'Escape' || popover.hidden) return;
      event.stopPropagation();
      closeSessions({ focus: true });
    }

    document.addEventListener('pointerdown', onDocPointerDown);
    document.addEventListener('keydown', onDocKeyDown);

    /* ---------------- 生命周期 ---------------- */

    /** 来自右键菜单等外部动作：解释选中内容 / 预填输入框 */
    function applyPayload(payload) {
      if (!payload) return;
      if (payload.intent === 'explain' && payload.text) {
        // 右键「解释」当成一次新对话，别把旧会话的话题搅进来
        if (active()?.messages.length) startNew({ focus: false });
        void send(`请解释这段内容，必要时补充背景：\n\n“${payload.text}”`);
      } else if (payload.text) {
        input.value = payload.text;
        autoGrow();
      }
    }

    load().catch((error) => {
      state.loaded = false;
      clear(list);
      list.append(h('div', { class: 'empty' }, h('strong', {}, '加载失败'), h('span', {}, String(error?.message || error))));
    });

    return {
      show(payload) {
        if (payload && !state.loaded) state.pendingPayload = payload;
        else applyPayload(payload);
        closeSessions();
        input.focus();
      },
      hide() {
        stopStream();
        closeSessions();
      },
    };
  },
};

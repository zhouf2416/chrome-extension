/**
 * modules/search/module.js ——「搜索」
 *
 * 两种模式：
 *   网页  —— 走 AI Hub 的搜索服务（/api/tools/search，密钥由 Hub 托管）
 *   页内  —— 走 content script 的查找，命中后可以跳到页面对应位置
 */

import { h, clear, toast, copyText } from '../../core/dom.js';

const HISTORY_KEY = 'search.history';
const MAX_HISTORY = 6;

export default {
  styles: [new URL('./search.css', import.meta.url).href],

  mount(root, ctx) {
    const state = {
      mode: 'web',
      services: [],
      serviceId: '',
      history: [],
      busy: false,
    };

    /* ---------------- 结构 ---------------- */

    const webTab = h('button', { type: 'button', role: 'tab', 'aria-selected': 'true', onclick: () => setMode('web') }, '网页搜索');
    const pageTab = h('button', { type: 'button', role: 'tab', 'aria-selected': 'false', onclick: () => setMode('page') }, '页面内查找');
    const segmented = h('div', { class: 'segmented', role: 'tablist' }, webTab, pageTab);

    const serviceSelect = h('select', {
      class: 'select search-service',
      title: '搜索服务',
      onchange: (event) => {
        state.serviceId = event.target.value;
        ctx.store.saveSettings({ services: { search: state.serviceId } }).catch(() => {});
      },
    });
    // 服务列表要过网络：拿到之前不摆一个空下拉框
    serviceSelect.style.display = 'none';

    const input = h('input', {
      class: 'input',
      type: 'search',
      placeholder: '输入关键词，回车搜索',
      onkeydown: (event) => {
        if (event.key === 'Enter') run();
      },
    });

    const submitBtn = h('button', { class: 'btn btn-primary btn-sm search-submit', type: 'button', onclick: () => run() }, '搜索');

    const historyRow = h('div', { class: 'history-row' });

    const head = h(
      'div',
      { class: 'search-head' },
      h('div', { class: 'search-head-row' }, segmented, serviceSelect),
      h('div', { class: 'search-bar' }, input, submitBtn),
      historyRow,
    );

    const body = h('div', { class: 'module-body search-body' });
    root.append(head, body);

    /* ---------------- 初始化 ---------------- */

    async function load() {
      // 本地历史 / 设置先渲染，服务列表随后补：Hub 慢不该挡住首屏
      const [stored, settings] = await Promise.all([
        ctx.store.readStates([HISTORY_KEY]),
        ctx.store.getSettings(),
      ]);
      state.history = Array.isArray(stored?.[HISTORY_KEY]) ? stored[HISTORY_KEY] : [];
      state.serviceId = settings.services?.search ?? '';

      renderHistory();
      renderIdle();

      const services = await ctx.hub.searchServices().catch(() => []);
      if (!services.length) return;
      state.services = services;
      if (!services.some((item) => item.id === state.serviceId)) {
        state.serviceId = services[0]?.id ?? state.serviceId;
      }
      renderServices();
    }

    function renderServices() {
      clear(serviceSelect);
      for (const service of state.services) {
        serviceSelect.append(
          h('option', { value: service.id, selected: service.id === state.serviceId }, service.name || service.id),
        );
      }
      serviceSelect.style.display = state.mode === 'web' && state.services.length ? '' : 'none';
    }

    /* ---------------- 模式 ---------------- */

    function setMode(mode, preset) {
      state.mode = mode;
      webTab.setAttribute('aria-selected', String(mode === 'web'));
      pageTab.setAttribute('aria-selected', String(mode === 'page'));
      serviceSelect.style.display = mode === 'web' && state.services.length ? '' : 'none';
      input.placeholder = mode === 'web' ? '输入关键词，回车搜索' : '在当前页面里查找';
      renderIdle();
      if (preset) run(preset);
      input.focus();
    }

    /* ---------------- 执行 ---------------- */

    async function run(preset) {
      if (state.busy) return;
      const query = String(preset ?? input.value).trim();
      if (!query) {
        input.focus();
        return;
      }
      input.value = query;

      state.busy = true;
      submitBtn.disabled = true;
      clear(body);
      body.append(h('div', { class: 'search-loading' }, h('span', { class: 'spinner' }), h('span', {}, '处理中…')));

      try {
        if (state.mode === 'web') await runWeb(query);
        else await runPage(query);
      } catch (error) {
        clear(body);
        body.append(h('div', { class: 'banner', dataset: { tone: 'error' } }, error?.message || '搜索失败'));
      } finally {
        state.busy = false;
        submitBtn.disabled = false;
      }
    }

    async function runWeb(query) {
      remember(query);
      const { results, serviceName } = await ctx.hub.search({
        query,
        serviceId: state.serviceId || undefined,
        count: 8,
      });

      clear(body);
      if (!results.length) {
        body.append(empty('没有找到结果', '换个关键词，或在设置里换一个搜索服务。'));
        return;
      }

      const list = h('div', { class: 'result-list' });
      for (const item of results) list.append(renderResult(item));
      body.append(
        h('div', { class: 'result-count' }, `${results.length} 条结果${serviceName ? ` · ${serviceName}` : ''}`),
        list,
      );
    }

    function renderResult(item) {
      const host = safeHost(item.url);
      return h(
        'article',
        { class: 'result' },
        h('a', { class: 'result-title', href: item.url, target: '_blank', rel: 'noreferrer', title: item.title }, item.title),
        h(
          'div',
          { class: 'result-meta' },
          item.siteIcon ? h('img', { class: 'favicon', src: item.siteIcon, alt: '', loading: 'lazy' }) : null,
          h('span', {}, item.siteName || host),
          item.date ? h('span', { class: 'dot-sep' }, '·') : null,
          item.date ? h('span', {}, String(item.date).slice(0, 10)) : null,
        ),
        h('p', { class: 'result-snippet' }, trim(item.snippet || item.summary || '', 220)),
        h(
          'div',
          { class: 'result-actions' },
          h('button', { class: 'link-btn', type: 'button', onclick: () => copy(item.url, '链接已复制') }, '复制链接'),
          h(
            'button',
            {
              class: 'link-btn',
              type: 'button',
              onclick: () => copy(`${item.title}\n${item.url}\n${item.snippet || ''}`, '摘要已复制'),
            },
            '复制摘要',
          ),
        ),
      );
    }

    async function runPage(query) {
      const result = await ctx.page.find(query);
      const hits = result?.hits ?? [];

      clear(body);
      if (!result?.count) {
        body.append(empty('页面里没有找到', `“${trim(query, 30)}” 在当前页面没有匹配。`));
        return;
      }

      const list = h('div', { class: 'hit-list' });
      for (const hit of hits) {
        list.append(
          h(
            'button',
            {
              class: 'hit',
              type: 'button',
              onclick: () => ctx.page.focusMatch(hit.index).catch((error) => toast(error.message, 'error')),
            },
            h('span', { class: 'hit-index' }, String(hit.index + 1)),
            h('span', { class: 'hit-text' }, trim(hit.snippet, 160)),
          ),
        );
      }

      body.append(
        h(
          'div',
          { class: 'page-hit-head' },
          h('span', {}, `共 ${result.count} 处匹配`),
          h(
            'button',
            {
              class: 'btn btn-ghost btn-sm',
              type: 'button',
              onclick: async () => {
                await ctx.page.clearMarks().catch(() => {});
                clear(body);
                renderIdle();
                toast('已清除页面标记');
              },
            },
            '清除标记',
          ),
        ),
        list,
      );
    }

    /* ---------------- 辅助 ---------------- */

    function empty(title, detail) {
      return h('div', { class: 'empty' }, h('strong', {}, title), h('span', {}, detail));
    }

    function renderIdle() {
      clear(body);
      if (state.mode === 'web' && state.history.length) {
        const wrap = h('div', { class: 'history-block' }, h('div', { class: 'section-title' }, '最近搜索'));
        const chips = h('div', { class: 'history-chips' });
        for (const item of state.history) {
          chips.append(h('button', { class: 'chip', type: 'button', onclick: () => run(item) }, item));
        }
        wrap.append(chips);
        body.append(wrap);
        return;
      }
      body.append(
        empty(
          state.mode === 'web' ? '搜索整个网络' : '在当前页面里查找',
          state.mode === 'web'
            ? '结果由 AI Hub 的搜索服务返回，密钥不需要放进扩展。'
            : '输入关键词，命中处会在页面上高亮，点条目可跳过去。',
        ),
      );
    }

    function renderHistory() {
      clear(historyRow);
      for (const item of state.history.slice(0, 4)) {
        historyRow.append(h('button', { class: 'chip chip-sm', type: 'button', onclick: () => run(item) }, item));
      }
    }

    async function remember(query) {
      state.history = [query, ...state.history.filter((item) => item !== query)].slice(0, MAX_HISTORY);
      renderHistory();
      await ctx.store.writeState(HISTORY_KEY, state.history).catch(() => {});
    }

    async function copy(value, message) {
      const ok = await copyText(value);
      toast(ok ? message : '复制失败', ok ? '' : 'error');
    }

    function safeHost(url) {
      try {
        return new URL(url).host.replace(/^www\./, '');
      } catch {
        return '';
      }
    }

    function trim(value, max) {
      const text = String(value ?? '');
      return text.length > max ? `${text.slice(0, max)}…` : text;
    }

    /* ---------------- 生命周期 ---------------- */

    load().catch((error) => {
      clear(body);
      body.append(h('div', { class: 'banner', dataset: { tone: 'error' } }, String(error?.message || error)));
    });

    return {
      show(payload) {
        if (payload?.text && payload.intent !== 'search') input.value = payload.text;
        if (payload?.intent === 'search' && payload.text) {
          setMode('web', payload.text);
        } else {
          input.focus();
        }
      },
    };
  },
};

/**
 * modules/en/module.js ——「EN」中英互译 + 英文精读
 *
 * 由原来的「翻译」和「English」两个 Tab 合并而来：
 *   - 翻译：只做中文 ⇄ 英文，目标语言按原文自动判断，也可以手动改；
 *   - 精读：点任意单词查音标、释义、例句，可朗读、可收藏进生词本；
 *   - 生词本：精读时收藏的单词，可朗读、删除、清空。
 *
 * 翻译和查词都走 AI Hub 的对话服务（比引入第三方词典 / 翻译 API 更可控）。
 */

import { h, clear, renderMarkdown, toast, copyText } from '../../core/dom.js';

// 沿用旧 key，升级后生词本不丢
const WORDS_KEY = 'english.words';
const MAX_WORDS = 300;

// 只保留中英互译
const TARGETS = [
  { value: 'zh', label: '中文', speak: 'zh-CN' },
  { value: 'en', label: '英文', speak: 'en-US' },
];

const MODES = [
  { id: 'translate', label: '翻译' },
  { id: 'read', label: '精读' },
  { id: 'words', label: '生词本' },
];

const TRANSLATE_PROMPT =
  '你是中英互译引擎。只输出译文，不要解释、不要加引号、不要重复原文；保持原有段落、列表和代码块结构；专有名词保留原文。';

const WORD_PROMPT = (word) =>
  `请解释英文单词「${word}」，面向中文母语学习者。严格按下面三行格式输出，不要任何额外说明：\n` +
  '音标：/.../（不确定就写 未知）\n' +
  '释义：词性 + 中文释义（最多 3 条，用「；」分隔）\n' +
  '例句：一句英文例句 —— 中文翻译';

export default {
  styles: [new URL('./en.css', import.meta.url).href],

  mount(root, ctx) {
    const state = {
      mode: 'translate',
      translateServiceId: '',
      lookupServiceId: '',
      services: [],
      target: 'zh',
      targetPinned: false, // 用户手动改过方向后，打字时不再自动翻转
      words: [],
      text: '',
      active: '',
      definition: '',
      translateResult: '',
      translateController: null,
      lookupController: null,
      translateBusy: false,
    };

    /* ---------------- 结构 ---------------- */

    const tabButtons = new Map();
    const tabs = h(
      'div',
      { class: 'segmented', role: 'tablist' },
      ...MODES.map((mode) => {
        const button = h(
          'button',
          {
            type: 'button',
            role: 'tab',
            'aria-selected': String(mode.id === state.mode),
            onclick: () => setMode(mode.id),
          },
          mode.label,
        );
        tabButtons.set(mode.id, button);
        return button;
      }),
    );

    const head = h('div', { class: 'en-head' }, tabs, h('span', { class: 'en-hint' }, '中 ⇄ 英'));

    /* ----- 翻译 ----- */

    const targetSelect = h(
      'select',
      {
        class: 'select compact',
        title: '目标语言（只有中英互译）',
        onchange: (event) => {
          state.targetPinned = true;
          setTarget(event.target.value);
        },
      },
      ...TARGETS.map((item) => h('option', { value: item.value }, item.label)),
    );

    const swapBtn = h(
      'button',
      { class: 'btn btn-ghost btn-sm en-swap', type: 'button', title: '交换互译方向', onclick: () => swapDirection() },
      '⇄',
    );

    const serviceSelect = h('select', {
      class: 'select compact',
      title: '翻译使用的对话服务',
      onchange: (event) => {
        state.translateServiceId = event.target.value;
        ctx.store.saveSettings({ services: { translate: state.translateServiceId } }).catch(() => {});
      },
    });
    // 服务列表要过网络，先不显示一个空下拉框，等真正拿到列表再决定显示与否
    serviceSelect.style.display = 'none';

    const translateSource = h('textarea', {
      class: 'textarea en-source',
      placeholder: '粘贴中文或英文，也可以点「取选中」',
      oninput: () => {
        updateCount();
        autoTarget();
      },
    });

    const counter = h('span', { class: 'en-count' }, '0 字');
    const grabTranslateBtn = h(
      'button',
      { class: 'btn btn-ghost btn-sm', type: 'button', onclick: () => grabSelection('translate') },
      '取选中',
    );
    const clearTranslateBtn = h(
      'button',
      { class: 'btn btn-ghost btn-sm', type: 'button', onclick: () => resetTranslate() },
      '清空',
    );
    const runBtn = h(
      'button',
      { class: 'btn btn-primary btn-sm en-run', type: 'button', onclick: () => runTranslate() },
      '翻译',
    );

    const translateConfig = h(
      'div',
      { class: 'en-config' },
      h('span', { class: 'config-label' }, '译为'),
      targetSelect,
      swapBtn,
      serviceSelect,
    );

    const translateActions = h(
      'div',
      { class: 'en-actions' },
      h('div', { class: 'left' }, grabTranslateBtn, clearTranslateBtn, counter),
      runBtn,
    );

    const resultBox = h('div', { class: 'en-result' });
    const translatePane = h(
      'div',
      { class: 'en-pane', dataset: { pane: 'translate' } },
      translateConfig,
      translateSource,
      translateActions,
      resultBox,
    );

    /* ----- 精读 ----- */

    const readSource = h('textarea', {
      class: 'textarea en-read-source',
      placeholder: '粘贴一段英文，点「取选中」也行',
      oninput: () => {
        state.text = readSource.value;
        scheduleRender();
      },
    });

    const grabReadBtn = h(
      'button',
      { class: 'btn btn-ghost btn-sm', type: 'button', onclick: () => grabSelection('read') },
      '取选中',
    );
    const readBtn = h(
      'button',
      { class: 'btn btn-primary btn-sm', type: 'button', onclick: () => renderReader() },
      '阅读',
    );
    const readSpeakBtn = h(
      'button',
      { class: 'btn btn-ghost btn-sm', type: 'button', onclick: () => speakText() },
      '朗读',
    );
    const translateAllBtn = h(
      'button',
      { class: 'btn btn-ghost btn-sm', type: 'button', onclick: () => translateText() },
      '整段翻译',
    );

    const reader = h('div', { class: 'reader' });
    const card = h('div', { class: 'word-card', hidden: true });

    const readPane = h(
      'div',
      { class: 'en-pane', dataset: { pane: 'read' }, hidden: true },
      h(
        'div',
        { class: 'en-input' },
        readSource,
        h('div', { class: 'en-actions' }, h('div', { class: 'left' }, grabReadBtn, readBtn, readSpeakBtn, translateAllBtn)),
      ),
      reader,
      card,
    );

    /* ----- 生词本 ----- */

    const wordsTab = tabButtons.get('words');
    const list = h('div', { class: 'word-list' });
    const wordsPane = h('div', { class: 'en-pane', dataset: { pane: 'words' }, hidden: true }, list);

    const body = h('div', { class: 'module-body en-body' }, translatePane, readPane, wordsPane);

    root.append(head, body);

    /* ---------------- 初始化 ---------------- */

    async function load() {
      const [settings, words] = await Promise.all([
        ctx.store.getSettings(),
        ctx.store.readState(WORDS_KEY, []),
      ]);

      state.translateServiceId = settings.services?.translate ?? settings.services?.chat ?? '';
      state.lookupServiceId = settings.services?.chat || settings.services?.translate || '';
      // 老版本可能存过 ja / ko，统一收回到中文
      state.target = settings.ui?.translateTarget === 'en' ? 'en' : 'zh';
      targetSelect.value = state.target;
      state.words = Array.isArray(words) ? words : [];

      updateWordsTab();
      renderWords();
      renderTranslateIdle();

      const services = await ctx.hub.chatServices().catch(() => []);
      if (!services.length) return;
      state.services = services;
      if (!services.some((item) => item.id === state.translateServiceId)) {
        state.translateServiceId = services[0]?.id ?? state.translateServiceId;
      }

      clear(serviceSelect);
      for (const service of services) {
        serviceSelect.append(
          h(
            'option',
            { value: service.id, selected: service.id === state.translateServiceId },
            service.name || service.id,
          ),
        );
      }
      serviceSelect.style.display = services.length > 1 ? '' : 'none';
    }

    /* ---------------- 模式 ---------------- */

    function setMode(mode) {
      if (!MODES.some((item) => item.id === mode)) mode = 'translate';
      state.mode = mode;
      for (const [id, button] of tabButtons) button.setAttribute('aria-selected', String(id === mode));
      translatePane.hidden = mode !== 'translate';
      readPane.hidden = mode !== 'read';
      wordsPane.hidden = mode !== 'words';
      if (mode === 'words') renderWords();
    }

    /* ---------------- 互译方向 ---------------- */

    function setTarget(value) {
      const next = value === 'en' ? 'en' : 'zh';
      if (next === state.target) return;
      state.target = next;
      targetSelect.value = next;
      ctx.store.saveSettings({ ui: { translateTarget: next } }).catch(() => {});
    }

    /** 中文占比够高就译成英文，否则译成中文（英文原文、英文里夹一句中文都走这条） */
    function applyDetectedTarget(text) {
      const cjk = (String(text).match(/[\u3400-\u9fff]/g) || []).length;
      const latin = (String(text).match(/[A-Za-z]/g) || []).length;
      if (!cjk && !latin) return;
      setTarget(cjk && cjk >= latin * 0.25 ? 'en' : 'zh');
    }

    /** 打字时自动判断方向；用户手动选过就不抢方向盘，清空后恢复自动 */
    function autoTarget() {
      if (!translateSource.value.trim()) {
        state.targetPinned = false;
        return;
      }
      if (state.targetPinned) return;
      applyDetectedTarget(translateSource.value);
    }

    function swapDirection() {
      state.targetPinned = true;
      setTarget(state.target === 'en' ? 'zh' : 'en');
      // 已经有译文时把它挪回原文，方便接着往回转
      if (state.translateResult.trim()) {
        translateSource.value = state.translateResult;
        state.translateResult = '';
        updateCount();
        renderTranslateIdle();
      }
    }

    /* ---------------- 翻译 ---------------- */

    async function runTranslate() {
      if (state.translateBusy) {
        state.translateController?.abort();
        return;
      }

      const text = translateSource.value.trim();
      if (!text) {
        toast('先输入要翻译的内容');
        translateSource.focus();
        return;
      }
      if (!state.translateServiceId) await ready;
      if (!state.translateServiceId) {
        toast('先在设置里配置一个对话服务', 'error');
        return;
      }

      const target = TARGETS.find((item) => item.value === state.target) ?? TARGETS[0];
      state.translateController = new AbortController();
      state.translateResult = '';
      setTranslateBusy(true);

      clear(resultBox);
      const markdown = h('div', { class: 'md' });
      const status = h('span', { class: 'en-status' }, h('span', { class: 'spinner' }), '翻译中…');
      const copyBtn = h('button', { class: 'link-btn', type: 'button', onclick: () => copyResult() }, '复制');
      const speakBtn = h(
        'button',
        { class: 'link-btn', type: 'button', onclick: () => speakResult(target.speak) },
        '朗读',
      );

      resultBox.append(
        h(
          'div',
          { class: 'result-card' },
          h(
            'div',
            { class: 'result-head' },
            h('span', { class: 'result-lang' }, `→ ${target.label}`),
            h('div', { class: 'result-tools' }, copyBtn, speakBtn),
          ),
          markdown,
          status,
        ),
      );

      let stopped = false;
      try {
        const full = await ctx.hub.chatStream({
          serviceId: state.translateServiceId,
          messages: [
            { role: 'system', content: TRANSLATE_PROMPT },
            { role: 'user', content: `请把下面内容翻译成${target.label}：\n\n${text}` },
          ],
          temperature: 0.2,
          signal: state.translateController.signal,
          onDelta: (chunk) => {
            state.translateResult += chunk;
            markdown.textContent = state.translateResult;
          },
        });
        if (full) {
          state.translateResult = full;
          markdown.innerHTML = renderMarkdown(full);
        }
      } catch (error) {
        if (error?.name === 'AbortError') {
          stopped = true;
          status.textContent = '已停止';
        } else {
          clear(resultBox);
          resultBox.append(h('div', { class: 'banner', dataset: { tone: 'error' } }, describe(error)));
        }
      } finally {
        setTranslateBusy(false);
        state.translateController = null;
        if (stopped) setTimeout(() => status.remove(), 1200);
        else status.remove();
      }
    }

    function setTranslateBusy(busy) {
      state.translateBusy = busy;
      runBtn.textContent = busy ? '停止' : '翻译';
      runBtn.classList.toggle('btn-ghost', busy);
      runBtn.classList.toggle('btn-primary', !busy);
    }

    function updateCount() {
      counter.textContent = `${translateSource.value.trim().length} 字`;
    }

    function renderTranslateIdle() {
      clear(resultBox);
      resultBox.append(
        h(
          'div',
          { class: 'empty' },
          h('strong', {}, '译文会出现在这里'),
          h('span', {}, '只做中文 ⇄ 英文：粘贴或取选中后会自动判断方向，也可以手动切换。'),
        ),
      );
    }

    async function grabSelection(kind) {
      try {
        const text = await ctx.page.selection();
        if (!text) {
          toast('页面上没有选中内容');
          return;
        }
        if (kind === 'read') {
          readSource.value = text;
          state.text = text;
          renderReader();
          readSource.focus();
          toast('已取到选中内容');
        } else {
          translateSource.value = text;
          updateCount();
          state.targetPinned = false;
          applyDetectedTarget(text);
          renderTranslateIdle();
          translateSource.focus();
        }
      } catch (error) {
        toast(error?.message || '读取选区失败', 'error');
      }
    }

    function resetTranslate() {
      translateSource.value = '';
      state.translateResult = '';
      state.targetPinned = false;
      updateCount();
      renderTranslateIdle();
      translateSource.focus();
    }

    async function copyResult() {
      const ok = await copyText(state.translateResult);
      toast(ok ? '译文已复制' : '复制失败', ok ? '' : 'error');
    }

    function speakResult(lang) {
      const text = state.translateResult.trim();
      if (!text || !('speechSynthesis' in window)) return;
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = lang;
      speechSynthesis.cancel();
      speechSynthesis.speak(utterance);
    }

    function describe(error) {
      if (error?.code === 'hub_auth') return 'AI Hub 开启了访问令牌：请到设置里填写网关令牌';
      if (error?.code === 'network') return '连不上 AI Hub，确认它已启动（默认 127.0.0.1:3010）';
      return error?.message || '翻译失败';
    }

    /** 精读里的「整段翻译」：搬到翻译页签，自动判断方向后直接开跑 */
    function translateText() {
      const text = String(state.text || readSource.value || '').trim();
      if (!text) {
        toast('先放一段文字进来');
        return;
      }
      setMode('translate');
      translateSource.value = text;
      updateCount();
      state.targetPinned = false;
      applyDetectedTarget(text);
      renderTranslateIdle();
      void runTranslate();
    }

    /* ---------------- 精读 ---------------- */

    let renderTimer = 0;
    function scheduleRender() {
      clearTimeout(renderTimer);
      renderTimer = setTimeout(renderReader, 220);
    }

    function renderReader() {
      clear(reader);
      const text = String(state.text || readSource.value || '').trim();
      state.text = text;

      if (!text) {
        reader.append(
          h(
            'div',
            { class: 'empty' },
            h('strong', {}, '点任意单词查释义'),
            h('span', {}, '粘贴一段英文，或先在网页里选中文字点「取选中」。'),
          ),
        );
        return;
      }

      const parts = text.split(/([A-Za-z][A-Za-z'’-]*)/g);
      parts.forEach((part, index) => {
        if (index % 2 === 1) {
          reader.append(
            h('span', { class: 'word', dataset: { word: part.toLowerCase() }, title: `查 ${part}` }, part),
          );
        } else {
          reader.append(document.createTextNode(part));
        }
      });
    }

    reader.addEventListener('click', (event) => {
      const node = event.target.closest('.word');
      if (node) lookup(node.textContent);
    });

    /* ---------------- 查词 ---------------- */

    async function lookup(rawWord) {
      const word = String(rawWord || '').replace(/[^A-Za-z'’-]/g, '').trim();
      if (!word) return;

      state.active = word;
      state.definition = '';
      markActiveWord(word);

      card.hidden = false;
      clear(card);

      const definitionBox = h('div', { class: 'md word-def' });
      const status = h('span', { class: 'en-status' }, h('span', { class: 'spinner' }), '查词中…');
      const saveBtn = h(
        'button',
        { class: 'btn btn-ghost btn-sm', type: 'button', onclick: () => saveWord(word) },
        '加入生词本',
      );
      const wordSpeakBtn = h(
        'button',
        { class: 'btn btn-ghost btn-sm', type: 'button', onclick: () => speakText(word) },
        '朗读',
      );

      card.append(
        h(
          'div',
          { class: 'word-head' },
          h('div', { class: 'word-title' }, word),
          h('div', { class: 'word-tools' }, wordSpeakBtn, saveBtn),
        ),
        definitionBox,
        status,
      );

      if (!state.lookupServiceId) {
        status.remove();
        definitionBox.append(h('div', { class: 'banner', dataset: { tone: 'warn' } }, '还没有配置对话服务，去设置里选一个。'));
        return;
      }

      state.lookupController?.abort();
      state.lookupController = new AbortController();

      try {
        const full = await ctx.hub.chatStream({
          serviceId: state.lookupServiceId,
          messages: [{ role: 'user', content: WORD_PROMPT(word) }],
          temperature: 0.2,
          signal: state.lookupController.signal,
          onDelta: (chunk) => {
            state.definition += chunk;
            definitionBox.textContent = state.definition;
          },
        });
        if (full) state.definition = full;
        definitionBox.innerHTML = renderMarkdown(state.definition || '没有查到释义');
        status.remove();
      } catch (error) {
        status.remove();
        if (error?.name === 'AbortError') return;
        definitionBox.append(h('div', { class: 'banner', dataset: { tone: 'error' } }, error?.message || '查词失败'));
      } finally {
        if (state.active === word) updateSaveButton(word, saveBtn);
      }
    }

    function updateSaveButton(word, button) {
      const exists = state.words.some((item) => item.word.toLowerCase() === word.toLowerCase());
      button.textContent = exists ? '已在生词本' : '加入生词本';
      button.disabled = exists;
    }

    function markActiveWord(word) {
      for (const node of reader.querySelectorAll('.word')) {
        node.classList.toggle('is-active', node.textContent.toLowerCase() === word.toLowerCase());
      }
    }

    /* ---------------- 生词本 ---------------- */

    async function saveWord(word) {
      if (state.words.some((item) => item.word.toLowerCase() === word.toLowerCase())) return;
      const meaning = extractMeaning(state.definition) || '（暂无释义）';
      state.words = [{ word, meaning, at: Date.now() }, ...state.words].slice(0, MAX_WORDS);
      await persistWords();
      updateWordsTab();
      renderWords();
      toast(`已加入「${word}」`);
      card.hidden = true;
    }

    function extractMeaning(definition) {
      const line = String(definition || '')
        .split('\n')
        .find((item) => item.includes('释义'));
      if (line) return line.replace(/^[^：:]*[：:]\s*/, '').trim().slice(0, 100);
      return String(definition || '').trim().slice(0, 100);
    }

    async function removeWord(word) {
      state.words = state.words.filter((item) => item.word !== word);
      await persistWords();
      updateWordsTab();
      renderWords();
    }

    async function clearWords() {
      state.words = [];
      await persistWords();
      updateWordsTab();
      renderWords();
      toast('生词本已清空');
    }

    async function persistWords() {
      await ctx.store.writeState(WORDS_KEY, state.words).catch(() => {});
    }

    function updateWordsTab() {
      wordsTab.textContent = state.words.length ? `生词本 ${state.words.length}` : '生词本';
    }

    function renderWords() {
      clear(list);
      if (!state.words.length) {
        list.append(
          h(
            'div',
            { class: 'empty' },
            h('strong', {}, '生词本还是空的'),
            h('span', {}, '在精读里点单词查释义，然后点「加入生词本」。'),
          ),
        );
        return;
      }

      list.append(
        h(
          'div',
          { class: 'word-list-head' },
          h('span', {}, `共 ${state.words.length} 个`),
          h('button', { class: 'link-btn', type: 'button', onclick: clearWords }, '清空'),
        ),
      );

      for (const item of state.words) {
        list.append(
          h(
            'div',
            { class: 'word-row' },
            h(
              'div',
              { class: 'word-row-main' },
              h('div', { class: 'word-row-title' }, item.word),
              h('div', { class: 'word-row-meaning' }, item.meaning),
            ),
            h('button', { class: 'icon-btn', type: 'button', title: '朗读', onclick: () => speakText(item.word) }, '🔊'),
            h('button', { class: 'icon-btn', type: 'button', title: '删除', onclick: () => removeWord(item.word) }, '✕'),
          ),
        );
      }
    }

    /* ---------------- 朗读 ---------------- */

    function speakText(value) {
      const text = String(value ?? state.text ?? '').trim();
      if (!text || !('speechSynthesis' in window)) {
        toast('当前环境不支持朗读');
        return;
      }
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = 'en-US';
      utterance.rate = 0.95;
      speechSynthesis.cancel();
      speechSynthesis.speak(utterance);
    }

    /* ---------------- 生命周期 ---------------- */

    const ready = load().catch((error) => {
      clear(body);
      body.append(h('div', { class: 'banner', dataset: { tone: 'error' } }, String(error?.message || error)));
    });

    return {
      show(payload) {
        if (payload?.mode) setMode(payload.mode);
        else if (payload?.intent === 'translate') setMode('translate');
        else if (payload?.intent === 'read') setMode('read');

        if (payload?.text) {
          const text = payload.text;
          if (state.mode === 'read') {
            readSource.value = text;
            state.text = text;
            renderReader();
            readSource.focus();
          } else if (state.mode === 'translate') {
            translateSource.value = text;
            updateCount();
            state.targetPinned = false;
            applyDetectedTarget(text);
            translateSource.focus();
            if (payload.intent === 'translate') {
              renderTranslateIdle();
              void runTranslate();
            }
          }
          return;
        }

        // 右键菜单没有选中文本等情况下，只是切到对应子页签
        if (state.mode === 'translate') translateSource.focus();
        else if (state.mode === 'read') readSource.focus();
      },
      hide() {
        state.translateController?.abort();
        state.lookupController?.abort();
      },
    };
  },
};

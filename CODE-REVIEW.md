# 代码审查报告 · chrome-extension (v2.10.0)

**审查范围**：本目录不是 git 仓库（`git status` 返回 128，父目录亦无 `.git`），因此无法产出 `git diff`。
改为对全部 30 个源文件（约 9.9k 行）做全量审查：`background.js`、`core/*.js`、`content/content.js`、
`modules/*/module.js`、`options.js` 及配套 HTML/CSS。

**验证方式**：`node --check` 全部通过；关键结论用隔离脚本实测（见各条「实测」标注）。
**测试现状**：无框架化单测。`.harness/` 下 12 个无头 Chrome 验收脚本（约 350 条 `assert`），
覆盖 EN / 选区栏 / 跨 frame / 长文总结 / 大纲 / 启动耗时，但 `core/` 纯函数与 `hub.js` 缓存层**没有覆盖**。

总评：架构分层清晰（外壳/模块/页面三层职责单一），安全性（XSS、URL 白名单）扎实，模块契约（`styles` + `mount`）确实做到了「接口比实现简单」。主要问题集中在**流式请求的生命周期**、**面板销毁时未落盘的写入**、以及**跨 frame 采集的并发复用**。

---

## 严重（应尽快修）

### S1. 关闭面板会丢失最后一次会话写入，且「每 700ms 存一次」实际不生效

`modules/chat/module.js:771-778` 的 `persistSoon()` 用 `setTimeout(700)` 延迟写盘；
侧边栏被用户关闭时整页销毁，待执行的定时器直接消失。

- 流式回复过程中 `onDelta` → `persistSoon()`，**最多可能丢 700ms 的增量**；
- 更严重的是 `app.js` 的 `closePanelPage()` 走 `window.close()`，**没有**通知模块触发落盘，
  `hide()`（`module.js:820`）只做 `stopStream()`，**没有 `persist()`**；
- 因此「面板中途关掉也能留下半截内容」这一 README 承诺，在最常见的「写完前关闭」路径上不成立。

**建议**：`hide()` 里追加 `persist()`；`abort` 后立即 `flush` 而非等待 debounce；
`closePanelPage()` 增加 `beforeunload` / 显式 `document.dispatchEvent(new Event('assistant:flush'))` 让模块同步落盘。

### S2. `stopStream()` 后仍有一次 `persist()` 竞争覆盖

`modules/chat/module.js:606-617`：`finally` 无条件 `persist()`。
配合 `activateSession()`（`module.js:389`）里的 `stopStream(); dropEmptySession(...); ...; persist();`
两条写盘顺序不保证（前者是异步 `await ctx.store.writeState`），**后写者胜**。
当用户在生成中切会话，可能出现「已删除的空会话被写回」或「新 activeId 被旧快照覆盖」。

**建议**：给 `snapshot()` 加单调递增版本号（或 `updatedAt` 比较），`writeState` 前比对版本，丢弃过期快照。

### S3. 跨 frame 正文采集会被「读选区」串用，且单例 `frameCollect` 无超时隔离

`content/content.js:1252-1300` 的 `waitForFrameText()` 用一个全局 `frameCollect` 单例，
仅按 `deep` 区分（`if (frameCollect && frameCollect.deep === deep) return frameCollect.promise`）。

- `readPageSelection()`（`content.js:1360`）调用 `waitForFrameText()`（默认 `deep: false`）；
  此时若用户点「总结当前网页」触发 `readPage()`（默认也是 `deep: false`），**两者拿到同一个 promise**，
  而双方的 `finish()` 回调各自 `collection.done(entries)` 只 resolve 一次——
  先到者拿到 `entries`，另一个拿到**同一个已 resolve 的数组引用**，语义虽未崩，但 `entries` 仍是 append 中的可变数组，
  存在读到一半数组的风险；
- 更实际的问题：`readPageSelection` 只想读 `selection`，却**必须等全部 frame 交完正文**
  （`FRAME_BUDGET=1200ms`，深读 `9000ms`）。用户在 iframe 密集的页面上点「翻译选中内容」会平白多等 1 秒以上。

**建议**：为选区单独开一条 `kind: 'selection'` 的轻量采集通道（子 frame 只回选区、不回正文）；
`frameCollect` 换成按 `id` 的 Map，避免 `deep` 相同即复用。

### S4. `renderMarkdown` 的链接不会转义引号，`href` 可被注入属性

`core/dom.js:inline()`：先 `escapeHtml(raw)`（会把 `"` 变成 `&quot;`），但随后
`html.replace(/\[([^\]\n]+)\]\(([^()\s]+)\)/g, ...)` 直接把**已转义的 URL** 塞进 `href="${url}"`。

实测：`[a](https://x.com/?a=1&lt;2)` → `href="https://x.com/?a=1&amp;lt;2"`（双重转义，链接失效，非安全问题）；
裸链接分支（`dom.js:362-364`）同样把 `&quot;` 放进 `href`，属性边界未被突破，**当前不可利用**。

结论：**不是可利用的 XSS**（`javascript:` / `data:` 均被 `safeLinkUrl` / `safeImageUrl` 拦下并降级为纯文本，已实测确认），
但属于**转义层次错误**——在已转义文本上再做 URL 匹配，会让含 `&` / `<` 的合法链接失效。
面板本身是 `chrome-extension://` 特权页，此处修复优先级低于前三项，但建议一并处理：
URL 解析应在转义**之前**做，或对 `href` 单独做一次 `encodeURI` 级别的转义。

---

## 建议（值得排期）

### A1. `hub.health()` 的并发合并实际失效

`core/hub.js:105-113`：
```js
healthTask = request(...).then(...).finally(() => { healthTask = null; });
```
`.finally()` 生成的**新 promise** 被返回，而 `healthTask` 被赋值为它之前，`.finally` 回调已同步排入微任务队列。
实测（桩 `chrome` + 桩 `fetch`，2 次并发调用）：`fetch` 调用 1 次 ✅，但第一次 `await` 结束后
`healthTask` 立刻置 `null`，**失败后再调用会重新发请求**（预期行为，可接受）。

真正的隐患是 `app.js:startHub()` 每 45s 轮询 + `visibilitychange` 触发，两者可能同时进入 `refreshHub()`
→ 两次 `hub.health()` → 若首个请求已 settle，并发合并失效，产生 N 个请求。建议改成显式过期时间戳（`healthTask.at`）而非置空。

### A2. `readPage()` 的 `MAX_TEXT=120000` 与 `chat` 的 `pageContextLimit=12000` 语义重叠

`content.js:22` 单页上限 12 万字，`store.js:24` 的 `pageContextLimit` 默认 12000 字。
`chat/module.js:660` 用后者切块（`Math.max(4000, ...)`），但 `MAX_SUMMARY_CHUNKS=8` → 最多 9.6 万字。
13 万字正文时：读满 12 万 → 分 10 块 → 只取前 8 块 → **尾部 3 万字被静默丢弃**（`clipped` 提示只说「只读了前 N 段」）。
建议把「读多少」和「喂多少」收敛成同一个可配置量，或在 UI 上明确告知被截断的字数。

### A3. `saveSettings` 存在读-改-写竞态

`core/store.js:96-102`：`const current = settingsCache ?? (await getSettings());`
`settingsCache` 为 `null` 时，两个并发 `saveSettings` 都基于**同一份旧快照**合并，
后者覆盖前者（例如同时改「快捷键」和「选中工具栏开关」会丢一个）。设置页一次只改一项，风险低但真实。
建议串行化（单例 promise 队列）。

### A4. `deepReadText()` 会真实滚动用户页面

`content.js:1145-1182`：`finally` 里恢复 `scrollTop`，但 `DEEP_TIME_BUDGET=2600ms` 期间页面肉眼可见地滚动，
且 `findScroller()` 可能选中**侧栏 / 列表**而非正文（`content.js:1067` 靠「文字最多」启发式）。
对虚拟滚动的飞书类页面有必要，但对普通长文就是副作用。建议：仅当 `room` 远大于可视区且 `fallback` 明显偏少时才滚
（已有启发式，可再收紧），或先 `requestIdleCallback` 让用户无感。

### A5. `modules/en/module.js` 的 `load()` 有未捕获的 `ready` 依赖

`module.js:456`：`const ready = load().catch(...)`，但 `runTranslate()`（`module.js:363`）里
`if (!state.translateServiceId) await ready;` —— `ready` 已 `.catch` 过，永远 resolve，
后续 `if (!state.translateServiceId)` 才报错，逻辑正确；但 `show()`（`module.js:730`）**没有** `await ready`，
若用户在 `load()` 完成前就点「翻译」，`state.words` / `state.target` 仍是初始值 → 方向判断可能用错误默认值。
建议 `show()` 里也 `void ready.then(...)`。

### A6. `modules/markdown/module.js` 的消息监听器永久驻留

`module.js:838-846`：模块级 `previewListenerBound` 保证只注册一次，但 `chrome.runtime.onMessage.addListener`
**没有对应的 remove**，且回调闭包持有 `state` / `syncPreviewUi`。面板生命周期内无害，
但在 `activate()` 反复调用、或未来支持多实例时会泄漏。建议在 `mount` 返回值里加 `dispose()`。

### A7. 输入框选区「镜像法」在每次 `mouseup` 后都会走一遍

`content.js:563-644`：`textControlRects()` 每次测量都创建/销毁一个隐藏 `div`（`all: initial` + 17 个样式拷贝）
并调用 `getClientRects()`（强制布局）。在输入框内 `Shift+方向键` 扩选时 `keyup` → `scheduleSelectionCheck(10)`，
连续按键会**每 10ms 触发一次强制布局**。建议对同一 `control` 做 50~80ms 节流，或只在选区端点变化时重算。

### A8. `options.js` 与 `content/content.js` 的快捷键逻辑重复三份

`core/shortcut.js`（面板）、`content/content.js:128-174`（网页）、`options.js:76-96`（录制器）各有一份
`parseShortcut` / `shortcutMatches` / `effectiveShortcut`。
`shortcut.js` 的注释已声明「记得同步那边」，属于**已知的复杂度泄漏**——修改匹配规则需要改 3 处，漏一处就出现
「网页里能用、面板里不能用」的诡异 bug。
建议：`content.js` 通过 `chrome.scripting.executeScript` 注入一个共享的 IIFE 文件，
或把 `parse`/`match` 抽成**不依赖 import** 的纯函数文件，由 `content.js` 手动内联（保留零构建约束）。

### A9. `page.js` 的 `ensureContentScript` 在 `allFrames` 失败后串行重试

`core/page.js:44-58`：`run({tabId, allFrames:true}).catch(() => run({tabId}))`
每次消息失败都会先试全 frame 再退顶层，**两次 `executeScript`**。在 `chrome://` 页面上这必然失败两次。
对「旧标签页补注入」这个低频路径可接受，但建议先查询 `chrome.tabs.get` 的 `url` 做个快速前置判断。

---

## 提示（可选 / 风格）

- **T1** `content/content.js:175` 的 `readOpenShortcut()` 里 `chrome.storage.local.get(...)` 前**没有**用
  `chrome.runtime?.id` 判断上下文有效性，扩展重载后旧页面里会抛同步错误（已被 `try/catch` 兜住）。
- **T2** `background.js:38` `chrome.contextMenus.onClicked` 的 `await openSidePanel(...)` 未 catch——
  `openSidePanel` 内部已 try/catch 并返回 `{ok:false}`，无风险，但返回值被丢弃。
- **T3** `modules/search/module.js:169` `renderResult` 直接 `href: item.url`，未做协议校验。
  结果来自本地 Hub（可信度较高），但 `item.url` 若是 `javascript:` 则点击即执行。
  建议复用 `dom.js` 的 `safeLinkUrl`。
- **T4** `core/app.js:78-95` 的 `closePanelPage()` 用 `setTimeout(150)` 兜底禁用面板，
  与后台 `waitForPanelClosed()`（8×50ms=400ms）时序耦合，两边都是魔法数字。建议共享常量或改走消息确认。
- **T5** `core/app.js:44` 的 `chrome.windows.getCurrent((win) => ...)` 在 MV3 里回调形式仍可用，
  但 `chrome.windows` 未在 `permissions` 声明；实测依赖 `sidePanel` 隐式授权，建议显式声明或改用 promise 形式。
- **T6** `content/content.js:1697` `closePreviewBar()` 里 `hidePreviewHost()` + `hidePageOutline()` 后
  又把 `previewState.active = false`，但 `previewState.html` 仍保留——`togglePagePreview` 因此可以在浮动条关闭后
  重新打开预览。行为可能不符合预期（建议明确：关闭是否等于丢弃源码）。
- **T7** `modules/chat/module.js:520` `buildRequest()` 固定 `slice(-20)`，未按 token 数裁剪长消息，
  超长单条消息会直接把请求撑爆（Hub 侧会报错，可解释性尚可）。
- **T8** 多处 `catch {}` 静默吞异常（如 `store.js:73`、`hub.js` 多处）。诊断期可 `console.debug`，
  已在 `debug.log` 里的场景建议保留。
- **T9** `debug.log` 被提交进工作区（非源码），建议加 `.gitignore`（若将来初始化仓库）。
- **T10** `styles/` 与各模块 CSS 共约 2.4k 行，存在 `md-outline` / `aih-ol-*` 两套几乎相同的大纲样式，
  可抽公共部分减少维护面。

---

## 测试完备度

| 模块 | 现状 | 缺口（按优先级） |
| --- | --- | --- |
| `core/dom.js` `renderMarkdown` | 无单测，仅被各验收脚本间接使用 | **高**：表格对齐、嵌套列表、任务项、围栏代码块（已实测确认 fence 正则正确）、`safeLinkUrl` 白名单 |
| `core/store.js` `merge` / `effectiveShortcut` | 无 | **高**：`LEGACY_DEFAULT_SHORTCUTS` 迁移矩阵、`custom:false` 语义、深层 merge |
| `core/hub.js` | 无 | **高**：SSE 分帧（`\n\n` 边界、`[DONE]`、`error` 事件、非 SSE 降级）、`listServices` 的 `maxAge:0` / session 缓存（已实测正确） |
| `core/shortcut.js` | 无 | **中**：`mod` 在 mac/win 的映射、符号键 Shift 豁免、`event.code` 回退 |
| `core/page.js` | 无 | **中**：`no_receiver` → 补注入 → 重试，`stale_page_script` 判定 |
| `content/content.js` | `.harness/` 有 frames/selection/page/drive 等 | **中**：`mergeOverlap` 长/短分支（短分支实测有重复行风险）、`pickFrames` 去重、`waitForFrameText` 的 hello 计数与超时 |
| `modules/chat` | `chat-drive.js` 55 断言 | **高**：S1/S2（关闭面板、生成中切会话）无覆盖 |
| `modules/en` | `en-check.js` 18 断言 | **中**：`applyDetectedTarget` 的 CJK/latin 比例边界 |
| `modules/markdown` | `page-drive.js` 42 断言 | **低**：`place()` 夹取、`persistSoon` 节流 |
| `background.js` | `background-check.js` | **低**：`toggleSidePanel` 关闭路径、`waitForPanelClosed` 超时 |

**关键缺口**：前三项「严重」问题全部落在**流式生命周期与面板销毁**上，而这恰好是现有验收脚本
（在无头 Chrome 里保持页面存活）**无法覆盖**的场景。建议引入一个最小的 `happy-dom` / `jsdom` 环境，
对 `chat` 的 `persist` 时序做纯逻辑单测。

---

## 架构与深模块评价（正面）

- **模块契约**（`README.md:120-140`）确实是「接口比实现简单」：模块只暴露 `styles` + `mount(root, ctx)`，
  内部 700~2000 行复杂度全部封在闭包里，外壳不需要知道任何模块细节。新增一个 Tab 只改 3 处，是很好的深模块设计。
- **`ctx` 是显式依赖注入**，模块不直接 `import` 全局能力，便于替换与测试。
- **`page.js` 收敛了 content script 全部通信**，并统一了 `frameId: 0` / 补注入 / 错误话术，
  把「Chrome 消息会随机丢 frame」这个非显然的坑封在了一个地方——典型的复杂度吸收。
- **`hub.js` 是唯一 SSE 解析点，也是唯一端口/令牌装配点**，职责单一。
- **启动路径的复杂度已被识别并分摊**（`preload.js` 预热、`Promise.all` 并行读、Hub 探活延后到首屏后），
  且用 `bootTimings` 做可观测性，属于超出一般水平的工程实践。

**复杂度泄漏点**（可改进）：快捷键三份实现（A8）、`renderMarkdown` 在 `dom.js` 里既是渲染器又是安全边界（S4）、
`content.js` 2381 行单文件同时承担选区栏/跨 frame 采集/查找/预览/大纲五件事（建议至少拆成 5 个 IIFE 文件，
由 `executeScript` 依次注入）。

---

## 建议修复顺序

1. **S1 + S2**（会话丢数据）——影响用户可见的数据正确性，改动小。
2. **S3**（选区被正文采集阻塞）——直接体现为 1s+ 的交互延迟。
3. **A1 + A3**（缓存与设置并发）——低改动量，消除偶发。
4. **S4 + T3**（URL 转义与协议校验）——预防性加固。
5. **A8**（快捷键去重）——防止未来改错的一处。
6. 其余按排期。

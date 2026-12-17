# AI 助手 · 浏览器侧边栏

侧边栏提供 **会话 / 搜索 / EN**，EN 分「翻译 / 精读 / 生词本」。Markdown 在主标签页阅读、在独立标签页编辑，不占用侧边栏。
模型能力全部来自本地的 **AI Hub** 网关（`http://127.0.0.1:3010`），扩展里不保存任何 API Key。

```
┌────────────────────────────────────┐
│ 会话 搜索 EN        ●已连接 ⟳ ⚙│  ← 一行顶栏：功能按钮 + Hub 状态 + 刷新/设置
├────────────────────────────────────┤
│                                    │
│            模块自己的界面            │
│                                    │
└────────────────────────────────────┘
```

Chrome 原生侧边栏标题栏已经显示扩展图标和名称，所以页面里不再单独放一行品牌；三个功能按钮、Hub 状态和刷新/设置共用一行。

## 界面预览

> 截图为旧版布局，Markdown 现已移出侧边栏。对话、翻译内容是 mock 数据；截图由本地无头 Chrome 验收脚本（未纳入仓库，见「调试」一节）生成。

| 侧边栏主界面 | 多会话历史 | MD 预览与悬浮大纲 |
| :---: | :---: | :---: |
| <img src="docs/screenshots/sidebar.png" width="230" alt="侧边栏主界面"> | <img src="docs/screenshots/chat-sessions.png" width="230" alt="多会话历史"> | <img src="docs/screenshots/md-outline.png" width="230" alt="Markdown 预览与悬浮大纲"> |
| 顶栏四个功能按钮 + AI Hub 连接状态 | 多会话按最近使用排序，可切换、两步确认删除 | 编辑 / 分屏 / 预览，悬浮大纲可拖动、可收起 |

| EN · 翻译 | EN · 精读 | EN · 生词本 |
| :---: | :---: | :---: |
| <img src="docs/screenshots/en-translate.png" width="230" alt="EN 翻译"> | <img src="docs/screenshots/en-read.png" width="230" alt="EN 精读"> | <img src="docs/screenshots/en-words.png" width="230" alt="EN 生词本"> |
| 中英互译，按原文自动判断方向 | 点任意单词查音标、释义和例句 | 收藏的生词可朗读、删除、清空 |

![网页选中文字后的浮动工具栏](docs/screenshots/selection-bar.png)

*在网页里选中文字后，工具栏会浮在选区上方：朗读 / 解释 / 翻译 / 精读 / 搜索 / 问助手。*

![Markdown 整页预览与悬浮大纲](docs/screenshots/md-page-outline.png)

*授权后，本地 Markdown 文件自动整页预览；在线原文可右键手动预览。右侧悬浮大纲随滚动高亮当前章节。*

## 跑起来

### 只用 Chrome 阅读本地 Markdown

不需要启动 AI Hub，也不需要打开侧边栏。

1. 打开 `chrome://extensions` → 开启「开发者模式」→「加载已解压的扩展程序」→ 选择本目录。已安装的用户更新代码后，点扩展卡片上的重新加载按钮。
2. 在本扩展的「详情」中开启 **允许访问文件网址**。这是 Chrome 对本地文件网址的授权，不限于 Markdown。也可从扩展设置 →「本地 Markdown 阅读」点「打开本扩展详情」，回到设置页后可查看权限状态或点「重新检测」。
3. 在 Chrome 按 `Ctrl+O` 打开本地 `README.md`。如果授权前就打开了文件，按 `F5` 刷新。可在页面上切回原文；在外部编辑器中保存修改后，刷新即可重新预览。阅读不会改写原文件。
4. **可选：Windows 双击打开**。右键 `.md` 文件 →「打开方式」→「选择其他应用」→ Google Chrome →「始终」（旧版 Windows 勾选「始终使用此应用打开 .md 文件」）。其他后缀分别设置；扩展不会修改系统默认应用。

自动预览只处理直接在标签页打开的 `file:` 文件，后缀限 `.md`、`.markdown`、`.mdown`、`.mkd`（不区分大小写）。嵌入页面的文件、`.mdx` 和在线原文不会自动整页渲染。在线原文可右键「切换 Markdown 预览 / 原文」。文档超过预览上限时保留原文，不会截断后只展示前半部分。

### 使用 AI 会话、翻译和联网搜索

1. **启动 AI Hub**（AI 服务的数据来源）
   ```bat
   cd ..\ai-hub
   npm start
   ```
2. 打开 `chrome://extensions` → 右上角开 **开发者模式** → **加载已解压的扩展程序** → 选本目录
3. 点工具栏上的图标，侧边栏会打开。若显示「未连接 AI Hub」，点右上角 ⚙ 进设置，填：
   - AI Hub 地址：`http://127.0.0.1:3010`
   - **访问令牌**：AI Hub 的「设置」页显示的访问令牌（形如 `AbCd••••WxYz`），把那串完整值粘进来（它保护 `/gateway`）
4. 回到侧边栏，直接对话；或在网页上选中文字，用弹出的浮动工具栏（朗读 / 解释 / 翻译 / 精读 / 搜索 / 问助手），也可以右键选「解释 / 翻译 / 搜索 / 精读」

在网页里按 `Ctrl+M`（macOS 为 `⌃M`）即可打开 / 关闭侧边栏；焦点在侧边栏里时也可以按。`chrome://` 等扩展脚本进不去的页面用 `Ctrl+Shift+Y`（macOS `⌘⇧Y`）或点工具栏图标。快捷键可以在设置页录制新的组合，也可以停用。

## 快捷键

- 默认 `Ctrl+M`（macOS 为 `⌃M`，避开 `⌘M` 最小化）在网页里打开侧边栏；已经打开时再按一次会关闭。焦点在侧边栏里时，面板页自己监听快捷键并关闭，不会再落到浏览器的命令上。
- `Ctrl+M` 可能和少数网页自己的快捷键重叠；默认会在网页里被扩展接管，在输入框里按也会打开 / 关闭侧边栏。介意的话在设置页改成别的组合或停用。
- 设置页「快捷键」里点按钮后直接按新组合即可替换；至少包含 Ctrl / Alt / ⌘ 之一，`Esc` 取消，「恢复默认」回到 `Ctrl+M`，「停用」关闭网页里的监听。
- 浏览器内置页面（`chrome://`、Chrome 应用商店等）content script 进不去，用 `Ctrl+Shift+Y`（macOS `⌘⇧Y`）或点工具栏图标。
- 自定义快捷键保存在 `assistant.settings.shortcut`；只有用户改过键才记为 `custom: true`，所以以后调整默认值不会被旧存档卡住。改完对已打开的网页立即生效（content script 监听 `chrome.storage.onChanged`）。

## 选中文字浮动工具栏

在网页里选中文字（或 Shift + 方向键扩选、Ctrl/⌘ + A 全选），选区上方会浮出一条工具栏：

| 按钮 | 行为 |
| --- | --- |
| 朗读 | 用页面自带的 `speechSynthesis` 读选中文字，再点一次变「停止」；含中文按 `zh-CN`，其余按 `en-US` |
| 解释 | 打开侧边栏，让会话模块解释这段文字（等同右键「解释」） |
| 翻译 | 打开 EN 的翻译页签，直接开始中 ⇄ 英翻译 |
| 精读 | 打开 EN 的精读页签，带着这段文字 |
| 搜索 | 打开搜索模块，直接搜这段文字 |
| 问助手 | 只把文字带进会话输入框，不自动发送 |
| ✕ | 关掉工具栏并写回 `behavior.selectionBar=false`，设置页里可以重新打开 |

几个实现上的要点：

- 工具栏在 Shadow DOM 里，页面 CSS 影响不到它；宿主 `position: fixed`、`z-index: 2147483647`，不占页面布局。
- 贴在选区第一行上方并水平居中；上方放不下时翻到整个选区的下方；窗口 ≤600px 时只留图标。
- `textarea` 和单行输入框（text / search / url / tel / email）里选中的文字也算：输入框不会把选区暴露给 `window.getSelection()`，这里用「镜像」量位置——把同样的文字按同样的字体换行铺进一个隐藏 div，量出选区每行的矩形，再按输入框的滚动位置平移、按可视区域裁剪。密码框不处理。
- 点页面空白、滚动（含输入框内部滚动）、按 `Esc`、重新选区都会收起；按工具栏按钮不会弄丢页面里的选区（`mousedown` 里 `preventDefault`）。
- 动作走和右键菜单同一条交接链路：`content.js → assistant.selectionAction → background.js → storage.session.pendingAction → 打开侧边栏`，所以侧边栏还没创建也不会丢动作。
- 默认开启；设置页「网页选中工具栏」可以关，开关存在 `assistant.settings` 的 `behavior.selectionBar`。设置页改动对已打开的网页立即生效（content script 监听 `storage.onChanged`）。
- 验收方式：本地无头 Chrome 验收脚本（未纳入仓库，自己按需编写或另存）。覆盖定位、翻转、深色、窄窗、开关、失败提示、输入框/编辑器选区，以及动作路由与交接数据；另可在真实的「知识库 → 输入/输出」编辑器上再验一遍（需要本地 AI Hub 跑在 `127.0.0.1:3010`）。

## 侧边栏模块和独立工具

| 按钮 | 目录 | 用到的接口 | 做什么 |
| --- | --- | --- | --- |
| 会话 | `modules/chat/` | `POST /gateway/ai-hub/chat/completions`（SSE） | 多轮对话、总结当前网页（跨 iframe、长文档分段）、解释选中内容；支持多会话新建 / 切换 / 删除，历史落 `chrome.storage` |
| 搜索 | `modules/search/` | `POST /api/tools/search` + content script | 网页搜索（结果卡片：标题/站点/摘要/复制）；页面内查找并跳转到命中 |
| EN | `modules/en/` | `POST /gateway/ai-hub/chat/completions` | 中英互译 + 英文精读，三个子页签：**翻译**（取选中或粘贴 → 流式译文，按原文自动判断中→英 / 英→中，也可手动切方向，可复制、朗读）、**精读**（点词查音标/释义/例句、朗读、整段翻译）、**生词本**（收藏、朗读、删除、清空） |
| Markdown | `markdown.html` + `modules/markdown/` | 无（本地解析） | 文件在原标签页阅读。独立编辑器提供编辑/分屏/预览、自动恢复、复制 HTML、导出 .md 和大纲 |

### 会话：多会话与历史

顶栏三个控件：`＋` 新建、会话标题（点开历史）、对话服务。

- **新建**：点 `＋`，或在历史列表里点「＋ 新建」。当前会话还没说过话时不会再建一个，直接复用。
- **历史**：点标题展开，按最近使用排序，标题取第一条用户消息（超过 26 字截断）；点一行切换，当前行高亮。点空白处或 `Esc` 收起。
- **删除**：行右侧 `✕`，再点一次「删除」确认；删掉的就是那个会话，当前会话被删时自动切到最近的一个。
- **空会话回收**：切走一个还没说过话的会话时，它会从列表里消失，不会攒一堆「新会话」。
- **生成中切换**：会先停掉当前回复（该会话里留下「已停止」），再切走，不会把回复串到别的会话。
- 数据存在 `chrome.storage.local` 的 `chat.workspace` 一个 key 里；老版本的 `chat.messages` 会在首次打开时自动迁移成一个会话，之后删掉旧 key。
- 每个会话保留最近 40 条消息、最多 30 个会话，超出按最近使用淘汰。

### 总结当前网页：跨 iframe + 长文档

很多页面（飞书文档、内嵌编辑器、在线看板）的正文整个躺在 iframe 里，顶层文档只有导航条。点「总结当前网页」时：

- **跨 frame 采集**：content script 注入到每个 frame，顶层文档用 `postMessage` 把「报一下正文」往下传，每层把自己的文本直接推回顶层；顶层按页面里的 DOM 顺序拼接，并给每段加上「—— 内嵌框架 来源地址 ——」，模型能分清哪段来自哪里。同源、跨域、嵌套两层、`about:blank` / `srcdoc` 的框架都能进来。
- **过滤**：少于 40 字的框架（导航、广告位）丢掉；一字不差的重复（同一份文档套了两层）只留一份；`sandbox` 里跑不了脚本的框架不会拖住整次读取（顶层按「报到」数等正文，最多等 1.2 秒）。
- **深读**：虚拟滚动的文档只在 DOM 里渲染屏幕附近的几块，所以长页面会先把页面滚一遍、每屏读一次再拼起来（重叠部分按行去重），读完把滚动位置还原；普通页面滚两屏发现内容没变就立刻停，几乎不额外花时间。整页最多滚 24 屏 / 2.6 秒。
- **长文档分段总结**：正文超过「设置 → 网页正文长度」（默认 12000 字）时，先按段落切块，每块让模型提炼一次要点（进度提示「长文档约 2.7 万字，正在分段阅读 2/3…」），最后再把这些要点合并成一份覆盖全文的总结。最多分 8 段，超出会在提示里注明只读了前几段。
- 如果标签页里的读取脚本还是旧版（重载扩展后没刷新页面），会直接提示「按 F5 刷新一下这个网页再试」，而不是把半截正文喂给模型。

### Markdown 阅读与编辑

- **编辑本地文件**：本地阅读页右上角点「编辑」，新标签页会显示完整原文。第一次按 `Ctrl+S` 请选回原文件并允许写入。浏览器不会提供原文件绝对路径用于校验，编辑器核对文件名和原文；若存在内容相同的同名副本，请自行确认目录。保存后在原阅读页按 `F5` 查看最新内容。
- **打开编辑器**：右键扩展图标或网页空白处 →「打开 Markdown 编辑器」。可直接点「打开」选择本地文件，也可以输入文字后点「保存」创建文件。`Ctrl+Shift+S` 或「另存为」可保存副本。仅临时内容在浏览器自动恢复；文件权限与句柄仅本次编辑有效，刷新或关闭后需重新打开文件。
- **写入保护**：仅支持 UTF-8（含可选 BOM）、统一 LF 或 CRLF 换行、最多 100 万字符的 Markdown 文件。磁盘内容发生变化时停止保存，请另存为新文件或重新打开。不要在多个程序中同时写入同一文件。「下载副本」只导出当前文本，不会绑定原文件。
- **摘录**：网页选中文字 → 右键「使用 Markdown 编辑器打开」。文字追加到已有内容末尾。导出时下载新文件，不写回原文件。
- **阅读**：在 Markdown 原文页右键「切换 Markdown 预览 / 原文」。阅读器要求页面主体是独立的纯文本原文，避免误取普通网页中的代码块。识别依据：

| 依据 | 例子 |
| --- | --- |
| URL 后缀 `.md` / `.markdown` / `.mdown` / `.mkd` / `.mdx` | `https://example.com/README.md` |
| 响应类型 `text/markdown` | 部分静态服务器 |
| 内容特征：标题 / 列表 / 代码块 / 表格 / 引用等信号 ≥ 3，且页面没有真实段落结构 | 纯文本面板里贴的 Markdown |

命中后：

- 阅读不会覆盖编辑器内容或修改原文件；
- 单份文档超过 100 万个 UTF-16 代码单元时不渲染，保留完整原文。相对图片和链接按源文档地址解析。含外部图片的文档可能向图片站点发起请求；
- 右上角浮动条可在「还原原文」和「预览」之间切换，✕ 关闭浮动条；
- 预览区和整页预览的网页右侧都有一个**悬浮大纲**：按标题层级缩进、滚动时高亮当前章节、点一下跳到对应位置；拖标题栏可以换位置，`‹` 收起成一个小圆按钮。位置和收起状态记在 `chrome.storage`，刷新后还在；

## 模块契约

每个模块只默认导出两样东西：要加载的样式、和一个 `mount`。

```js
// modules/<id>/module.js
export default {
  styles: [new URL('./<id>.css', import.meta.url).href], // 外壳自动注入 <link>
  mount(root, ctx) {
    // 在这里建 DOM，root 已是 .module（flex 纵向：head / .module-body / .module-foot）
    return {
      show(payload) {}, // 每次切到这个 Tab 时调用，payload 来自右键菜单等外部动作
      hide() {},        // 切走时调用，适合 abort 流式请求
    };
  },
};
```

`ctx` 是外壳注入的运行时：

| 成员 | 说明 |
| --- | --- |
| `ctx.hub` | AI Hub 客户端：`health` / `listServices` / `chatServices` / `searchServices` / `chatStream` / `chatOnce` / `search` |
| `ctx.store` | `getSettings` / `saveSettings` / `readStates` / `readState` / `writeState` / `takePendingAction` |
| `ctx.page` | 页面侧能力：`selection` / `content` / `find` / `focusMatch` / `clearMarks` / `activeTab` |
| `ctx.navigate(id, payload)` | 跳到别的模块（比如会话空状态里的「翻译选中内容」跳到 EN 的翻译页签） |
| `ctx.toast` / `ctx.openSettings` / `ctx.refreshHub` | 提示、打开设置页、重新探活 |

### 新增一个模块（3 步）

1. 建 `modules/<id>/module.js` + `modules/<id>/<id>.css`，按上面的契约导出。
2. 在 `core/app.js` 顶部的 `MODULES` 里加一行：`{ id, label, title, load: () => import('../modules/<id>/module.js') }`。
3. 完事。`sidepanel.html` 不用改，CSS 由外壳按 `styles` 自动挂载。`core/preload.js` 按 `<id>/module.js`、`<id>/<id>.css` 的约定推导预热路径，所以目录名和 Tab 的 `id` 保持一致即可。

## 数据流

```
侧边栏 (sidepanel.html)
   └─ core/app.js        顶栏、Tab 路由、模块生命周期
        ├─ core/hub.js       → AI Hub（/api/*、/gateway/*）
        ├─ core/page.js      → chrome.tabs.sendMessage（frameId 0）→ content/content.js（读选区/正文、页内查找；跨 frame 由顶层汇总）
        └─ modules/<id>/     各功能界面

background.js（Service Worker）
   ├─ Markdown 右键菜单 → 当前文档阅读器或独立 markdown.html 编辑页
   ├─ 其他右键菜单 / 选中工具栏 → 写 storage.session.pendingAction → 打开侧边栏
   └─ Ctrl+M（content script 转发）→ 打开或关闭侧边栏
```

侧边栏的右键动作和选中工具栏走同一条交接链路：侧边栏可能还没创建，直接发消息会丢，所以交接数据走
`chrome.storage.session`，侧边栏启动时 `takePendingAction()` 读一次，已经打开时则通过 `storage.onChanged` 收到。

## 和 AI Hub 的接口对应

| 调用 | 用途 | 是否要令牌 |
| --- | --- | --- |
| `GET /api/health` | 顶栏显示「已连接 / 未连接」 | 否 |
| `GET /api/services` | 拉服务列表，填充对话/翻译/搜索的下拉框 | 否 |
| `POST /gateway/ai-hub/chat/completions?service={id}` | 对话、翻译、查词；`service` 指定内部 ID，`model` 填服务名称，`stream: true` 走 SSE | 开启令牌时使用 `Authorization: Bearer <token>` |
| `POST /api/tools/search` | 网页搜索，密钥由 AI Hub 托管 | 否 |

`core/hub.js` 里 `chatStream()` 按空行切分 SSE 事件，只推送 `choices[0].delta.content` 正文。

## 关键实现

- **启动不等网络**（`core/app.js` + 各模块 `load()`）：本地状态先画界面；AI Hub 的连接与探活放在 `startHub()` 里，等 `activate()` 完成并让出一帧之后才发第一个请求，模块的服务列表也是首屏之后才补。Hub 慢或者没起来时，面板照样立刻可用，顶栏状态先用上次的结论，下拉框晚一点变成真实服务名。
- **首屏预热**（`core/preload.js`）：侧边栏每次打开都是新页面，`localStorage.assistant.bootHint` 记着上次的 Tab；解析 HTML 时就按它 `modulepreload` 模块 js、提前挂上模块样式，并与 `core/app.js` 的下载并行。猜错了只多下载一个文件，挡不住功能。
- **SSE 流式**（`core/hub.js`）：`fetch` + `body.getReader()`，边收边回调；非 `text/event-stream` 的响应自动退回一次性 JSON。
- **Markdown 渲染**：本地自动阅读、在线原文手动预览和独立编辑器共用 `core/document.js` 与随扩展打包的 Marked（`vendor/marked`），支持常用 GFM 语法，原始 HTML 按文本显示。聊天仍用 `core/dom.js` 的轻量 `renderMarkdown`，普通网页不加载文档解析器。
- **选区与正文**（`content/content.js`）：注入到每个 frame；读正文时顶层用 `postMessage` 收集各层文本，子框架先发一个便宜的 `hello` 再交正文，读得慢的框架不会被提前收工；深读会滚动页面把虚拟滚动的内容读出来、按行去重后还原滚动位置。单帧正文用 `innerText`（未参与布局的框架会退化成 `textContent`，这种情况改走 `TreeWalker` 以免把 `<script>` 源码算进来）。`<mark>` 页内查找并在清除时把文本节点还原。
- **页面识别**：本地自动预览仅匹配顶层 `file:` 文档和指定后缀，不等侧边栏启动；手动预览还根据 URL 后缀、`document.contentType`、内容特征识别原文。
- **状态不可靠**：侧边栏随时销毁、Service Worker 随时休眠，所有状态都放 `chrome.storage`，模块里不存唯一副本。
- **多会话**（`modules/chat/module.js`）：会话列表和当前会话合成一个 `chat.workspace` 对象写入，切换、新建、删除都只写一次 IPC；流式回复每 700ms 顺带存一次，面板中途关掉也能留下半截内容。
- **快捷键 / 侧边栏开关**（`content/content.js` + `background.js` + `core/app.js`）：网页里的组合键由 content script 的 keydown 拦截，再交给后台。后台用 `chrome.runtime.getContexts({ contextTypes: ['SIDE_PANEL'] })` 判断当前窗口的面板是否已经打开：已打开就发消息让面板页关闭（关不掉时退回禁用该标签页的面板），没打开才调用 `sidePanel.open()`；keydown 的用户手势会随消息传递，打开才能成功。焦点在侧边栏里时，`core/app.js` 自己监听同一个快捷键并关闭，避免按键落到浏览器的命令上。默认 `Ctrl+M`，可在设置页改键或停用。
- **SVG 图标**（`core/dom.js` 的 `svgEl`）：`document.createElement('svg')` 建出来的是 `HTMLUnknownElement`，不会渲染；必须走 `createElementNS`。
- **错误可解释**：401 提示去填令牌、连不上提示启动 AI Hub、`Receiving end does not exist` 提示换普通网页。

## 调试

验收和性能脚本（无头 Chrome 驱动、夹具页面、mock 数据、截图产物）都放在本地，**不纳入仓库**；下面几项给出脚本的用途和行为，需要时可自行重建。

| 对象 | 入口 |
| --- | --- |
| 侧边栏界面 | 在侧边栏里右键 → **检查** |
| Service Worker | `chrome://extensions` → 卡片上的 **Service Worker** |
| 注入脚本 | 页面 F12 → **Sources → Content scripts** |
| 设置页 | 扩展卡片 → **扩展程序选项** |
| 启动耗时 | 侧边栏里右键 → **检查** → Console，跑 `localStorage.setItem('assistant.debug','1')` 再重开面板；会打印一行 `[assistant] 启动耗时(ms) page=… state=… loaded=… import=… module=… activated=… lcp=… total=…`（`activated > 500ms` 或 `total > 3000ms` 时不用开调试也会打）。`page` 是 Chrome 载入面板页（HTML/CSS/脚本）到 `app.js` 开始执行的耗时，`total` 是打开到内容出现，`state` 是读设置/交接数据，`loaded`/`import` 是模块 js 就绪，`module` 是模块 DOM 挂上；出现 `stall=毫秒@时刻` 说明主线程被卡住/页面被冻结过。注意 `chrome-extension://` 的子资源不进 Resource Timing，所以没有逐文件耗时，只能看这些分段 |
| 启动耗时（可复现） | 用无头 Chrome 脚本连开多次面板取中位数，例如 `--runs=5`；加 `--services-delay=3000` / `--storage-delay=30` / `--asset-delay=40` 分别模拟慢 Hub、慢存储、冷磁盘 |
| EN 模块验收 | 无头 Chrome + chrome / fetch 桩，实际点三个子页签、切方向、查词、收藏，并覆盖右键「翻译」首次挂载 |
| 跨 frame 读正文 | 夹具覆盖同源 / 跨域 / 两层嵌套 / `display:none` / `sandbox` / 重复包装 / 两万字长文档 / 虚拟滚动深读 |
| 长文档总结 | 约 2.7 万字正文切成 3 段，检查分段提示、最终合并提示和进度提示 |

改 `content/content.js` 后必须**刷新目标网页**；改模块或外壳只要重新加载扩展并重开侧边栏。

## 权限说明

- `sidePanel`：侧边栏本体；`storage`：设置、对话历史、生词本；`contextMenus`：右键菜单；`activeTab`：点图标时获得当前页临时权限。
- `host_permissions` 只放了 `127.0.0.1:3010` / `localhost:3010`，即 AI Hub。
- `content_scripts` 用了 `<all_urls>` + `all_frames`（还带 `match_about_blank` / `match_origin_as_fallback`），安装时会提示「读取和更改您在所有网站上的数据」——因为搜索、翻译、精读、总结都要读页面内容，而正文经常在 iframe 里；网页里的快捷键也要靠它在每个 frame 里监听。`match_origin_as_fallback` 需要 Chrome 119+（`minimum_chrome_version` 已同步）。
  如果只想在用户主动点击后才碰页面，可以删掉 `content_scripts` 段，改成 `activeTab` + `chrome.scripting.executeScript` 按需注入（这时 iframe 里的正文读不到）。

## 已知限制

- AI 会话、翻译和联网搜索需要本地 AI Hub；顶栏显示「未连接」不影响本地 Markdown 阅读。
- 翻译走的是对话模型，长文成本和延迟都高；想换专用翻译 API，只改 `modules/en/module.js` 里的 `runTranslate()`。
- 页面内查找只查顶层文档的 DOM，iframe 里的正文不参与查找；懒加载内容需要滚动后再查。
- 深读会真的滚动页面（最多 2.6 秒），读完再还原滚动位置；虚拟滚动的文档只能读到滚动期间渲染出来的内容，页面上有「加载更多」按钮之类的还需要手动点。
- 分段总结按「网页正文长度」切块，最多 8 段；再长的文档会只读前 8 段，提示里会注明。
- 会话流式进行中切走 Tab 会中断（`hide()` 里 abort），这是有意的。
- 网页里的 `Ctrl+M` 现在每个 frame 都会监听（焦点在跨域 iframe 里也能用）；但 `sandbox` 里跑不了脚本的框架收不到，用 `Ctrl+Shift+Y` 或点工具栏图标。

## 版本

`2.10.0`。「总结当前网页」能读全嵌套 iframe 和长文档了：content script 注入到每个 frame（含 about:blank / srcdoc / data / blob），顶层用 `postMessage` 汇总各层正文并按 DOM 顺序拼接、标注来源；子框架先发 `hello` 再交正文，读得慢的框架不会被提前收工；少于 40 字的框架丢掉、完全重复的去掉。新增深读：虚拟滚动的文档（飞书这类只渲染屏幕附近几块）先滚一遍、每屏读一次再按行去重，最后还原滚动位置，普通页面两屏没新内容就停。正文上限从 1.2 万字提到 12 万字，光标在 iframe 里也能选中/读正文。长文档总结改成先分段提炼再合并（每块大小取「网页正文长度」设置，最多 8 段，带进度提示），不会再只总结到开头；扩展重载后没刷新的页面会提示按 F5，而不是喂半截正文给模型。

`2.9.1`。修「总结当前网页」读不到嵌套 iframe 正文：content script 改成注入所有 frame，侧边栏只和顶层文档对话（`tabs.sendMessage` 带 `frameId: 0`），顶层用 `postMessage` 收集各层文本。补了跨 frame 读正文（同源 / 跨域 / 两层嵌套 / display:none / sandbox / 重复包装 / 长文档 / 虚拟滚动）和长文档分段总结两个验收脚本。

`2.8.1`。首屏再让一步：AI Hub 的连接与探活整段挪到页面内容出来之后（`boot()` 里只保留一次本地读来先画顶栏状态，`startHub()` 在 `activate()` 完成并让出一帧后才发第一个请求），探活不再跟模块的 js/css 抢通路；45 秒轮询和「从后台切回来补一次」也只在首屏之后才注册。

`2.8.0`。「翻译」与「English」合并成一个 **EN** 模块：顶栏从五个按钮变成四个，EN 内用「翻译 / 精读 / 生词本」三个子页签切换，精读里的「整段翻译」直接切到翻译页签开跑。翻译只保留中英互译，目标语言按原文自动判断（中文多就译成英文，否则译成中文），也可以手动改或用 `⇄` 交换方向；旧的 `ja` / `ko` 目标语言设置自动收回到中文。生词本沿用 `english.words`，升级不丢；旧存档里的 `lastTab: translate / english` 和预热提示都会映射到 EN。

`2.7.4`。侧边栏启动不再等 AI Hub：会话 / 搜索 / 翻译先用本地历史和设置把界面画出来，服务列表到了只更新下拉框（Hub 3 秒才响应时，首屏从 3.1s 变成 ~0.1s）；首屏模块按上次的 Tab 在解析 HTML 时就预热（`core/preload.js` 的 `modulepreload` + 提前挂样式），`boot()` 里也把模块 js 的 `import` 提前到读设置之前，和 `chrome.storage` 并行；核心模块加了 `modulepreload`；模块启动的多份本地状态合并成一次 `readStates`；服务列表在 session 里缓存 3 分钟，第二次打开不再等接口。启动日志改成一行可复制的 `page/state/loaded/import/module/activated/lcp`，`activated > 500ms` 时自动打印。

`2.7.3`。默认快捷键改为 `Ctrl+M`（macOS `⌃M`，避开 `⌘M` 最小化）；旧默认值自动跟随，用户自己改过的组合和「停用」状态保留。

`2.7.2`。补上侧边栏内部的快捷键监听：焦点在面板里时按快捷键直接关闭，不再落到浏览器的打印命令上。

`2.7.1`。默认快捷键改为 `Ctrl+P`（macOS `⌘P`）；旧默认值自动跟随，用户自己改过的组合和「停用」状态保留。

`2.7.0`。快捷键改成开关：侧边栏已打开时再按一次会关闭。后台用 `chrome.runtime.getContexts` 判断当前窗口的面板状态，已打开时由面板页 `window.close()` 关闭；关不掉时退回禁用该标签页的面板，下次打开自动恢复。

`2.6.5`。默认快捷键改为 `Ctrl+0`（macOS `⌘0`）；旧默认值自动跟随，用户自己改过的组合和「停用」状态保留。

`2.6.4`。默认快捷键改为 `Ctrl+/`（macOS `⌘/`），设置页录制器支持 `/` 等符号键；旧默认值自动跟随，用户自己改过的组合和「停用」状态保留。

`2.6.3`。默认快捷键改为 `Ctrl+Shift+K`（macOS `⌘⇧K`）；旧默认值自动跟随，用户自己改过的组合和「停用」状态保留。

`2.6.2`。默认快捷键改为 `Ctrl+Shift+Z`（macOS `⌘⇧Z`）；旧默认值 `Mod+K` / `Mod+Z` 自动跟随，用户自己改过的组合和「停用」状态保留。

`2.6.1`。默认快捷键从 `Ctrl+K` 调整为 `Ctrl+Z`（macOS `⌘Z`），设置页「恢复默认」同步改为 `Ctrl+Z`。旧存档里的默认 `Mod+K` 会自动跟随新默认；用户自己改过的组合和「停用」状态保留。

`2.6.0`。新增调出侧边栏的快捷键：网页里默认 `Ctrl+K`（macOS `⌘K`），设置页可录制新组合或停用；`chrome://` 等内置页面继续用 `Ctrl+Shift+Y`。因为 Chrome 把 Ctrl+K 保留给地址栏，快捷键由 content script 监听，而不是 manifest 的 commands。

`2.5.0`。会话支持多会话：顶部 `＋` 新建、点标题打开历史列表（按最近使用排序、可切换、两步确认删除、空会话自动回收），标题自动取自第一条用户消息；工作区整体存在 `chat.workspace`，旧的单会话历史自动迁移。顺带修了用 `createElement('svg')` 画图标不显示的问题。

`2.4.0`。MD 预览新增悬浮大纲：侧边栏预览区和整页预览的网页侧都可拖动、收起，滚动高亮当前章节，点击跳转，位置与收起状态跨刷新保留。

`2.3.1`。启动与检测提速：侧边栏不再等 Hub 探活完成才渲染（探活转后台、用 session 缓存先显示上次状态）；设置、交接数据、服务列表改为并行读取并加缓存；服务列表 30 秒内复用、带 3 秒超时；Markdown 页面识别加 10 秒缓存，普通文章页不再强制 `innerText` 布局，只扫前 20KB；content script 提前到 `document_start`，扩展重载前就开着的标签页会自动补注入。

`2.3.0`。「页面预览」改成开关：按钮与页面浮动条都能在「预览 ⇄ 原文」之间来回切，关闭浮动条用 ✕；面板与页面的状态双向同步。

`2.2.0`。MD 预览会识别当前页是不是 Markdown 原文（`.md` 链接 / `text/markdown` / 内容特征），自动载入渲染；并支持把渲染结果覆盖到页面上看、随时还原。

`2.1.0`。新增第 5 个模块「MD 预览」，并把 `core/dom.js` 的 Markdown 渲染器从「够用」升级为完整行级解析器（表格、引用、任务列表、嵌套列表、代码块语言标记），会话里的模型输出也一并受益。

`2.0.0` 把整个扩展重做成侧边栏形态；v1 的「划词高亮」示例已合并进来——页面内查找与选区读取的能力现在在 `content/content.js` 里，供各模块共用。

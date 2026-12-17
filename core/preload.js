/**
 * preload.js —— 首屏预热（普通脚本，在 <head> 里同步执行）
 *
 * 侧边栏每次打开都是一个新页面：等 core/app.js 下载、解析、再去 import 模块，
 * 模块的 js/css 才刚开始下载，这一轮是串行的。这里在解析 HTML 时就按上次的
 * Tab 把模块拉起来（modulepreload + 提前挂样式），和 app.js 的下载并行。
 *
 * 模块路径按约定推导：modules/<id>/module.js 与 modules/<id>/<id>.css，
 * 所以加新模块不用改这里。真正的 Tab 归属仍由 app.js 按设置决定，
 * 猜错了只是多下载一个文件，不影响功能。
 */
(function () {
  var HINT_KEY = 'assistant.bootHint';
  var DEFAULT_TAB = 'chat';
  // 「翻译」和「English」合并成 EN 后，旧提示指向不存在的目录，映射一下
  var LEGACY_TABS = { translate: 'en', english: 'en', markdown: 'chat' };

  var tab = DEFAULT_TAB;
  try {
    var hint = JSON.parse(localStorage.getItem(HINT_KEY) || 'null');
    if (hint && typeof hint.tab === 'string' && /^[a-z][a-z0-9-]*$/.test(hint.tab)) tab = hint.tab;
    if (LEGACY_TABS[tab]) tab = LEGACY_TABS[tab];
  } catch (error) {
    /* 提示坏了就按默认走 */
  }

  var base = document.baseURI;
  var script = new URL('modules/' + tab + '/module.js', base).href;
  var style = new URL('modules/' + tab + '/' + tab + '.css', base).href;

  function add(rel, href, attributes) {
    var link = document.createElement('link');
    link.rel = rel;
    link.href = href;
    if (attributes) {
      for (var key in attributes) link.setAttribute(key, attributes[key]);
    }
    document.head.appendChild(link);
  }

  add('modulepreload', script);
  // 样式提前挂上、并打上和 app.js 一致的标记，injectStyles 会跳过它，不会插两份
  add('stylesheet', style, { 'data-module-css': style });
})();

/** 文件句柄只在编辑页内存中使用；不读取路径、不后台申请权限。 */
const LIMIT = 1_000_000;
const types = [{ description: 'Markdown 文档', accept: { 'text/markdown': ['.md', '.markdown', '.mdown', '.mkd'] } }];
const picker = { types, excludeAcceptAllOption: true };
const conflict = '磁盘上的文件已变化，未覆盖。请重新打开，或另存为其他文件。';

function checkName(name) {
  if (!/\.(md|markdown|mdown|mkd)$/i.test(name)) throw new Error('请选择 .md、.markdown、.mdown 或 .mkd 文件');
}

function checkText(text) {
  if (typeof text !== 'string' || text.includes('\0') || /[\ud800-\udfff]/u.test(text)) {
    throw new Error('内容不是有效的 UTF-8 文本，请检查文件编码');
  }
  if (text.length > LIMIT) throw new Error('文件超过 100 万字符，无法在编辑器中处理');
  if (/\r(?!\n)/.test(text) || (text.includes('\r\n') && /(^|[^\r])\n/.test(text))) {
    throw new Error('不支持混合换行或单独的 CR，请先统一为 LF 或 CRLF');
  }
}

function snapshot(handle, baseline) {
  const bom = baseline.startsWith('\uFEFF');
  const raw = bom ? baseline.slice(1) : baseline;
  checkText(raw);
  return {
    handle, name: handle.name, baseline, bom,
    eol: raw.includes('\r\n') ? '\r\n' : '\n',
    text: raw.replaceAll('\r\n', '\n'),
  };
}

async function read(handle) {
  checkName(handle.name);
  let bytes;
  try {
    const file = await handle.getFile();
    if (file.size <= LIMIT * 3 + 3) bytes = await file.arrayBuffer();
  } catch (cause) {
    throw new Error('无法读取文件，请确认文件未被移动、删除，且已授予读取权限', { cause });
  }
  if (!bytes) throw new Error('文件超过 100 万字符，无法在编辑器中处理');
  let raw;
  try {
    // ignoreBOM 保留解码后的 U+FEFF，以便比较完整基线并按原格式写回。
    raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch (cause) {
    throw new Error('仅支持 UTF-8 编码的 Markdown 文件，请先转换编码', { cause });
  }
  return snapshot(handle, raw);
}

async function pick(saveName) {
  const save = saveName !== undefined;
  const method = save ? 'showSaveFilePicker' : 'showOpenFilePicker';
  if (typeof globalThis[method] !== 'function') throw new Error('此浏览器不支持本地文件选择，请使用新版 Chrome');
  try {
    const handle = save
      ? await globalThis.showSaveFilePicker({ ...picker, suggestedName: saveName })
      : (await globalThis.showOpenFilePicker({ ...picker, multiple: false }))[0];
    if (!handle) throw new DOMException('已取消选择', 'AbortError');
    return handle;
  } catch (error) {
    if (error.name === 'AbortError') throw error;
    throw new Error('无法打开文件选择器，请在编辑器中点击按钮重试并允许访问', { cause: error });
  }
}

export async function openFile() {
  return read(await pick());
}

function matchOriginal(file, name, originalText) {
  if (file.name !== name) throw new Error('文件名不一致，请选择阅读器中打开的原文件');
  // Chrome 纯文本页面会去掉 BOM 并将换行归一为 LF，不可 trim 其他空白。
  if (typeof originalText !== 'string' || file.text !== originalText.replace(/^\uFEFF/, '').replaceAll('\r\n', '\n')) {
    throw new Error('所选文件与阅读器中的原文不一致，未覆盖。请核对文件或重新打开。');
  }
  return file;
}

export async function authorizeOriginal(name, originalText) {
  checkName(name);
  const handle = await pick();
  if (handle.name !== name) throw new Error('文件名不一致，请选择阅读器中打开的原文件');
  await requireWrite(handle);
  return matchOriginal(await read(handle), name, originalText);
}

async function requireWrite(handle) {
  let granted;
  try {
    granted = await handle.requestPermission({ mode: 'readwrite' });
  } catch (cause) {
    if (cause.name === 'AbortError') throw cause;
    throw new Error('无法申请写入权限，请重新授权或另存为', { cause });
  }
  if (granted !== 'granted') throw new Error('未获得文件写入权限，请重新授权或另存为');
}

async function targetFor(file, as) {
  if (file?.handle && !as) return file;
  if (file && !file.handle && !as) return authorizeOriginal(file.name, file.text);
  const suggested = file?.name ? file.name.replace(/(\.[^.]+)$/, ' - 副本$1') : '未命名.md';
  const handle = await pick(suggested);
  checkName(handle.name);
  if (file?.handle) {
    // 另存为仍可能选回同一文件，必须沿用打开时的基线，不能刷新掉外部改动。
    let same;
    try {
      same = await handle.isSameEntry(file.handle);
    } catch (cause) {
      throw new Error('无法核实目标文件，请重新选择', { cause });
    }
    if (same) return { ...file, handle };
  }
  const target = await read(handle);
  if (file && !file.handle && target.name.toLowerCase() === file.name.toLowerCase()) {
    return matchOriginal(target, file.name, file.text);
  }
  return target;
}

export async function saveFile(file, text, { as = false } = {}) {
  checkText(text);
  const target = await targetFor(file, as);
  const { handle } = target;
  const format = file?.handle ? file : target;
  const raw = (format.bom ? '\uFEFF' : '') + text.replace(/\r?\n/g, format.eol);
  const saved = snapshot(handle, raw);
  const verify = async () => {
    if ((await read(handle)).baseline !== target.baseline) throw new Error(conflict);
  };
  await requireWrite(handle);
  await verify();
  let writer;
  try {
    // File System Access 在 close 时提交；写入期间原文件仍可用于最后一次冲突检查。
    writer = await handle.createWritable();
    await writer.write(new TextEncoder().encode(raw));
    await verify();
    await writer.close();
  } catch (cause) {
    try { await writer?.abort(); } catch { /* 流可能已关闭 */ }
    if (cause.message === conflict) throw cause;
    throw new Error('文件写入失败，请检查写入权限、文件占用或磁盘空间，或另存为', { cause });
  }
  return saved;
}

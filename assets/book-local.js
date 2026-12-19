/* book-local.js —— 书架文件存储 + 导入管线 + 直链下载
 *
 * 存储：书本体统一存 MD 同目录的 <MD名>.ebooks/ 文件夹（内容哈希命名，永不进 git），
 *   内部按类型分目录：书籍本体在 ebooks/，封面图片在 pictures/；
 *   旧版平铺文件与旧分类目录（files/、covers/）自动迁移归位。
 * 通道与本地音乐同一套：桌面/安卓原生桥 → 浏览器目录句柄(FSA)
 *   → 本机服务 /api/music（端点复用，目录白名单放宽到 .ebooks 及其 ebooks/pictures 子目录）→ OPFS 兜底。
 * 元数据全进 MD（book-record.js 的「书架」「书源」行），本模块只管文件。
 *
 * 解析引擎 foliate-js 按需动态 import：启动与书架浏览零解析开销，
 * 首次导入 EPUB/MOBI/FB2/CBZ 或打开书时才加载 vendor。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.BookLocal = api;
})(typeof window !== 'undefined' ? window : null, function () {
  'use strict';

  const BOOK_EXTS = ['epub', 'pdf', 'mobi', 'azw3', 'fb2', 'cbz', 'txt', 'md'];
  // Fushi 沉浸学习复用同一套存储：视频 / 有声 / 字幕 / Yomitan 词典 zip 也按哈希入库。
  const MEDIA_EXTS = ['mp4', 'webm', 'mov', 'm4v', 'mkv', 'mp3', 'm4a', 'aac',
    'flac', 'ogg', 'opus', 'wav', 'srt', 'vtt', 'ass', 'zip', 'lrc'];
  const ALL_EXTS = BOOK_EXTS.concat(MEDIA_EXTS);
  const BOOK_MIME = {
    epub: 'application/epub+zip', pdf: 'application/pdf',
    mobi: 'application/x-mobipocket-ebook', azw3: 'application/vnd.amazon.ebook',
    fb2: 'application/x-fictionbook+xml', cbz: 'application/vnd.comicbook+zip',
    txt: 'text/plain', md: 'text/markdown',
    mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
    m4v: 'video/x-m4v', mkv: 'video/x-matroska',
    mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac',
    flac: 'audio/flac', ogg: 'audio/ogg', opus: 'audio/ogg', wav: 'audio/wav',
    srt: 'application/x-subrip', vtt: 'text/vtt', ass: 'text/x-ssa',
    zip: 'application/zip', lrc: 'text/plain'
  };
  const NAME_RE = new RegExp('^[0-9a-f]{16}\\.(' + ALL_EXTS.join('|') + '|jpg|png|webp)$');
  const MAX_DOWNLOAD = 200 * 1024 * 1024; // 与桥 dataUrl 传输能力一致的硬上限

  let cfg = null;
  function configure(options) { cfg = options; }
  function dirName() { return cfg && cfg.dir ? cfg.dir() : '人生日历.ebooks'; }
  /* 分类子目录：封面图片进 pictures/，书籍本体进 ebooks/（文件名仍为 哈希.ext）。 */
  function subDirFor(name) { return /\.(jpg|png|webp)$/.test(name) ? 'pictures' : 'ebooks'; }
  function dirFor(name) { return dirName() + '/' + subDirFor(name); }
  /* 读取兜底顺序：新分类位置 → 旧分类位置（files/covers）→ 根平铺（旧版遗留）。 */
  function readDirsFor(name) {
    const root = dirName();
    const legacy = /\.(jpg|png|webp)$/.test(name) ? 'covers' : 'files';
    return [dirFor(name), root + '/' + legacy, root];
  }

  /* ---------------- 存储通道（与 music-local 同构） ---------------- */

  let serveReady = null;
  async function probeServe() {
    if (serveReady !== null) return serveReady;
    try {
      const resp = await fetch('/api/music/info', { cache: 'no-store' });
      const data = await resp.json();
      serveReady = !!(data && data.ok);
    } catch (err) { serveReady = false; }
    return serveReady;
  }

  async function fsDirAt(path, create) {
    if (!cfg || !cfg.fsDir) return null;
    try {
      let handle = await cfg.fsDir(false);
      if (!handle) return null;
      for (const part of path.split('/')) {
        handle = await handle.getDirectoryHandle(part, { create: !!create });
      }
      return handle;
    } catch (err) { return null; }
  }

  async function opfsDirAt(path, create) {
    try {
      if (!navigator.storage || !navigator.storage.getDirectory) return null;
      let handle = await navigator.storage.getDirectory();
      for (const part of path.split('/')) {
        handle = await handle.getDirectoryHandle(part, { create: !!create });
      }
      return handle;
    } catch (err) { return null; }
  }

  function bridgeOn() { return !!(cfg && cfg.bridge && cfg.bridge()); }

  async function dataUrlToBytes(dataUrl) {
    const resp = await fetch(dataUrl);
    return new Uint8Array(await resp.arrayBuffer());
  }

  function bytesToDataUrl(bytes, mime) {
    return new Promise(function (resolve, reject) {
      const reader = new FileReader();
      reader.onload = function () { resolve(String(reader.result)); };
      reader.onerror = function () { reject(reader.error || new Error('编码失败')); };
      reader.readAsDataURL(new Blob([bytes], { type: mime || 'application/octet-stream' }));
    });
  }

  async function saveFile(name, bytes, mime) {
    if (!NAME_RE.test(name)) throw new Error('文件名不合法');
    const dir = dirFor(name);
    if (bridgeOn()) {
      const dataUrl = await bytesToDataUrl(bytes, mime);
      let res = await cfg.call('save_music', { dir: dir, name: name, dataUrl: dataUrl });
      if (res && res.needTree) {
        const pick = await cfg.call('pick_assets_dir', {});
        if (pick && pick.ok) {
          res = await cfg.call('save_music', { dir: dir, name: name, dataUrl: dataUrl });
        }
      }
      if (res && res.ok) { markPresent(name); return 'bridge'; }
      throw new Error((res && res.error) || '保存书籍文件失败');
    }
    const fs = await fsDirAt(dir, true);
    if (fs) {
      try {
        const handle = await fs.getFileHandle(name, { create: true });
        const writable = await handle.createWritable();
        await writable.write(bytes);
        await writable.close();
        markPresent(name);
        return 'fs';
      } catch (err) { /* 落到其余通道 */ }
    }
    if (await probeServe()) {
      const resp = await fetch('/api/music/write?dir=' + encodeURIComponent(dir) +
        '&name=' + encodeURIComponent(name), {
        method: 'POST',
        headers: { 'Content-Type': mime || 'application/octet-stream' },
        body: bytes
      });
      const data = await resp.json().catch(function () { return null; });
      if (data && data.ok) { markPresent(name); return 'serve'; }
      throw new Error((data && data.error) || '保存书籍文件失败（磁盘空间不足？）');
    }
    const opfs = await opfsDirAt(dir, true);
    if (opfs) {
      const handle = await opfs.getFileHandle(name, { create: true });
      const writable = await handle.createWritable();
      await writable.write(bytes);
      await writable.close();
      markPresent(name);
      return 'opfs';
    }
    throw new Error('当前环境没有可用的书籍存储通道');
  }

  async function readFile(name) {
    if (!NAME_RE.test(name)) return null;
    const dir = dirFor(name);
    if (bridgeOn()) {
      let res = await cfg.call('read_music', { dir: dir, name: name });
      if (!(res && res.ok && res.dataUrl)) {
        res = await cfg.call('read_music', { dir: readDirsFor(name)[1], name: name }); // 旧分类目录遗留
      }
      if (!(res && res.ok && res.dataUrl)) {
        res = await cfg.call('read_music', { dir: dirName(), name: name }); // 旧版平铺遗留
      }
      if (res && res.ok && res.dataUrl) {
        markPresent(name);
        return await dataUrlToBytes(res.dataUrl);
      }
    }
    for (const path of readDirsFor(name)) {
      const fs = await fsDirAt(path, false);
      if (!fs) continue;
      try {
        const handle = await fs.getFileHandle(name);
        const file = await handle.getFile();
        markPresent(name);
        return new Uint8Array(await file.arrayBuffer());
      } catch (err) { /* 下一位置 */ }
    }
    if (await probeServe()) {
      for (const path of readDirsFor(name)) {
        try {
          const resp = await fetch(fileUrl(name, path), { cache: 'no-store' });
          if (resp.ok) {
            markPresent(name);
            return new Uint8Array(await resp.arrayBuffer());
          }
        } catch (err) { /* 下一位置 */ }
      }
    }
    for (const path of readDirsFor(name)) {
      const opfs = await opfsDirAt(path, false);
      if (!opfs) continue;
      try {
        const handle = await opfs.getFileHandle(name);
        const file = await handle.getFile();
        markPresent(name);
        return new Uint8Array(await file.arrayBuffer());
      } catch (err) { /* 缺失 */ }
    }
    return null;
  }

  function fileUrl(name, dir) {
    return '/api/music/file?dir=' + encodeURIComponent(dir || dirFor(name)) + '&name=' + encodeURIComponent(name);
  }

  /* 本机已有文件清单：各通道并集（同 music-local，任何一个通道都不当权威）。 */
  const present = new Set();
  const savedAt = new Map();
  function markPresent(name) {
    present.add(name);
    savedAt.set(name, Date.now());
  }
  /* 待整理文件：根平铺（sub ''）或旧分类目录 files/covers 里的 哈希.ext，后台搬进新分类子目录。 */
  const legacyPending = new Set();
  let migrating = false;
  let listedAt = 0;
  let listedDir = '';
  async function listPresent(force) {
    const dir = dirName();
    if (!force && dir === listedDir && Date.now() - listedAt < 4000) return present;
    const scanStart = Date.now();
    const seen = new Set();
    if (bridgeOn()) {
      const res = await cfg.call('list_music', { dir: dir });
      if (res && res.ok && Array.isArray(res.files)) {
        res.files.forEach(function (entry) {
          if (!entry || !entry.name) return;
          seen.add(entry.name);
          if (entry.sub !== subDirFor(entry.name)) legacyPending.add(entry.name);
        });
      }
    }
    const fs = await fsDirAt(dir, false);
    if (fs) {
      try {
        for await (const entry of fs.values()) {
          if (entry.kind === 'file' && NAME_RE.test(entry.name)) {
            seen.add(entry.name);
            legacyPending.add(entry.name);
          } else if (entry.kind === 'directory' &&
              (entry.name === 'ebooks' || entry.name === 'pictures' || entry.name === 'files' || entry.name === 'covers')) {
            for await (const sub of entry.values()) {
              if (sub.kind === 'file' && NAME_RE.test(sub.name)) {
                seen.add(sub.name);
                if (entry.name !== subDirFor(sub.name)) legacyPending.add(sub.name);
              }
            }
          }
        }
      } catch (err) { /* 忽略 */ }
    }
    if (await probeServe()) {
      try {
        const resp = await fetch('/api/music/list?dir=' + encodeURIComponent(dir), { cache: 'no-store' });
        const data = await resp.json();
        if (data && data.ok && Array.isArray(data.files)) {
          data.files.forEach(function (entry) {
            if (!entry || !entry.name) return;
            seen.add(entry.name);
            if (entry.sub !== subDirFor(entry.name)) legacyPending.add(entry.name);
          });
        }
      } catch (err) { /* 走其余通道并集 */ }
    }
    const opfs = await opfsDirAt(dir, false);
    if (opfs) {
      try {
        for await (const entry of opfs.values()) {
          if (entry.kind === 'file' && NAME_RE.test(entry.name)) {
            seen.add(entry.name);
            legacyPending.add(entry.name);
          } else if (entry.kind === 'directory' &&
              (entry.name === 'ebooks' || entry.name === 'pictures' || entry.name === 'files' || entry.name === 'covers')) {
            for await (const sub of entry.values()) {
              if (sub.kind === 'file' && NAME_RE.test(sub.name)) {
                seen.add(sub.name);
                if (entry.name !== subDirFor(sub.name)) legacyPending.add(sub.name);
              }
            }
          }
        }
      } catch (err) { /* 忽略 */ }
    }
    if (dir !== dirName()) return present;
    listedAt = Date.now();
    listedDir = dir;
    present.clear();
    seen.forEach(function (name) { present.add(name); });
    savedAt.forEach(function (at, name) {
      if (at >= scanStart) present.add(name);
      else if (scanStart - at > 60000) savedAt.delete(name);
    });
    if (legacyPending.size) migrateLegacy(); // 后台整理，不阻塞书架渲染
    return present;
  }

  async function hasFile(name) {
    if (present.has(name)) return true;
    await listPresent(true);
    return present.has(name);
  }

  function mimeFor(name) {
    const ext = name.split('.').pop();
    return BOOK_MIME[ext] || (ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg');
  }

  /* 删除分类子目录之外的同名旧文件（根平铺、旧分类 files/covers），各通道都清一遍。 */
  async function removeLegacy(name) {
    let done = false;
    for (const root of readDirsFor(name).slice(1)) {
      if (bridgeOn()) {
        const res = await cfg.call('delete_music', { dir: root, names: [name], pruneEmpty: true });
        if (res && res.ok && res.removed > 0) done = true;
      }
      const fs = await fsDirAt(root, false);
      if (fs) { try { await fs.removeEntry(name); done = true; } catch (err) { /* 不存在 */ } }
      if (await probeServe()) {
        try {
          const resp = await fetch('/api/music/delete', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ dir: root, names: [name], pruneEmpty: true })
          });
          const data = await resp.json();
          if (data && data.ok && data.removed > 0) done = true;
        } catch (err) { /* 忽略 */ }
      }
      const opfs = await opfsDirAt(root, false);
      if (opfs) { try { await opfs.removeEntry(name); done = true; } catch (err) { /* 不存在 */ } }
      if (root !== dirName()) await pruneLegacyDir(root);
    }
    return done;
  }

  /* 旧分类目录（files/covers）清空后连目录一并移除，库里不留空壳；非空自动保留。 */
  async function pruneLegacyDir(path) {
    const sub = path.slice(dirName().length + 1);
    if (sub !== 'files' && sub !== 'covers') return;
    const fs = await fsDirAt(dirName(), false);
    if (fs) { try { await fs.removeEntry(sub); } catch (err) { /* 非空或不存在 */ } }
    const opfs = await opfsDirAt(dirName(), false);
    if (opfs) { try { await opfs.removeEntry(sub); } catch (err) { /* 非空或不存在 */ } }
  }

  /* 后台把平铺/旧分类遗留搬进新分类子目录：读出字节 → 幂等写入分类位置 → 清掉旧位置文件。
   * 失败不重试轰炸：名字移出待办，下次扫描若仍见旧位置会再登记。 */
  async function migrateLegacy() {
    if (migrating) return;
    migrating = true;
    try {
      const names = Array.from(legacyPending);
      legacyPending.clear();
      for (const name of names) {
        try {
          const bytes = await readFile(name);
          if (!bytes) continue;
          await saveFile(name, bytes, mimeFor(name));
          await removeLegacy(name);
        } catch (err) { /* 下次扫描再试 */ }
      }
    } finally { migrating = false; }
  }

  async function deleteFile(name) {
    if (!NAME_RE.test(name)) return false;
    const dir = dirFor(name);
    let done = false;
    if (bridgeOn()) {
      const res = await cfg.call('delete_music', { dir: dir, names: [name] });
      if (res && res.ok) done = true;
    }
    const fs = await fsDirAt(dir, false);
    if (fs) { try { await fs.removeEntry(name); done = true; } catch (err) { /* 不存在 */ } }
    if (await probeServe()) {
      try {
        const resp = await fetch('/api/music/delete', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ dir: dir, names: [name] })
        });
        const data = await resp.json();
        if (data && data.ok) done = true;
      } catch (err) { /* 忽略 */ }
    }
    const opfs = await opfsDirAt(dir, false);
    if (opfs) { try { await opfs.removeEntry(name); done = true; } catch (err) { /* 不存在 */ } }
    if (await removeLegacy(name)) done = true;
    legacyPending.delete(name);
    present.delete(name);
    savedAt.delete(name);
    dropUrl(name);
    return done;
  }

  /* 书本体 blob 地址：阅读引擎要 File/Blob（zip 随机读），统一读字节转 blob。 */
  const urlCache = new Map();
  function dropUrl(name) {
    const hit = urlCache.get(name);
    if (hit) URL.revokeObjectURL(hit);
    urlCache.delete(name);
  }
  async function bookFile(item) {
    const name = item.hash + '.' + item.ext;
    const bytes = await readFile(name);
    if (!bytes) return null;
    return new File([bytes], name, { type: BOOK_MIME[item.ext] || 'application/octet-stream' });
  }
  async function coverSrc(item) {
    if (!item.cover) return null;
    const cached = urlCache.get(item.cover);
    if (cached) return cached;
    const bytes = await readFile(item.cover);
    if (!bytes) return null;
    const ext = item.cover.split('.').pop();
    const mime = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
    const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
    urlCache.set(item.cover, url);
    return url;
  }

  /* 媒体流式地址（Fushi 视频/有声）：本机服务支持 Range，拖动进度条秒响应；
   * 无服务通道时退回字节 → Blob URL（整块入内存，大视频慎用）。 */
  const mediaUrlCache = new Map();
  async function mediaSrc(item) {
    const name = item.hash + '.' + item.ext;
    const cached = mediaUrlCache.get(name);
    if (cached) return cached;
    if (await probeServe()) {
      try {
        const head = await fetch(fileUrl(name), { method: 'HEAD', cache: 'no-store' });
        if (head.ok) {
          const url = fileUrl(name);
          mediaUrlCache.set(name, url);
          return url;
        }
      } catch (err) { /* 落到字节通道 */ }
    }
    const bytes = await readFile(name);
    if (!bytes) return null;
    const url = URL.createObjectURL(new Blob([bytes], { type: BOOK_MIME[item.ext] || 'application/octet-stream' }));
    mediaUrlCache.set(name, url);
    // Blob URL 上限 4 个：超出释放最旧的（流式 URL 不占内存，不释放）。
    const blobs = Array.from(mediaUrlCache.entries()).filter(function (pair) { return pair[1].indexOf('blob:') === 0; });
    while (blobs.length > 4) {
      const old = blobs.shift();
      URL.revokeObjectURL(old[1]);
      mediaUrlCache.delete(old[0]);
    }
    return url;
  }

  /* ---------------- foliate-js 按需加载 ---------------- */

  let foliateTask = null;
  function loadFoliate() {
    if (!foliateTask) {
      foliateTask = import('./vendor/foliate-js/view.js').catch(function (err) {
        foliateTask = null;
        throw err;
      });
    }
    return foliateTask;
  }
  let opdsTask = null;
  function loadOpds() {
    if (!opdsTask) {
      opdsTask = import('./vendor/foliate-js/opds.js').catch(function (err) {
        opdsTask = null;
        throw err;
      });
    }
    return opdsTask;
  }

  /* ---------------- 导入管线 ---------------- */

  function extOf(fileName) {
    const match = /\.([a-z0-9]+)$/i.exec(String(fileName || ''));
    return match ? match[1].toLowerCase() : '';
  }

  function titleFromFileName(name) {
    return String(name || '').replace(/\.[a-z0-9]+$/i, '').replace(/[_]+/g, ' ').trim() || '未命名书籍';
  }

  function metaText(value) {
    if (!value) return '';
    if (typeof value === 'string') return value.replace(/\s+/g, ' ').trim();
    if (Array.isArray(value)) return value.map(metaText).filter(Boolean).join(' / ');
    if (typeof value === 'object' && value.name) return metaText(value.name);
    return '';
  }

  /* 提取元数据与封面：EPUB/MOBI/AZW3/FB2/CBZ 走 foliate（首次才加载引擎）；
   * PDF 不在导入时解析（避免为封面提前加载 3MB pdf.js），首次打开书时补封面。 */
  async function extractMeta(file, ext) {
    if (ext === 'pdf' || ext === 'txt' || ext === 'md') return { title: '', author: '', cover: null };
    try {
      const { makeBook } = await loadFoliate();
      const book = await makeBook(file);
      const meta = book.metadata || {};
      let cover = null;
      try {
        if (typeof book.getCover === 'function') cover = await book.getCover();
      } catch (err) { /* 封面失败不拦入库 */ }
      try { if (typeof book.destroy === 'function') book.destroy(); } catch (err) { /* 忽略 */ }
      return { title: metaText(meta.title), author: metaText(meta.author), cover: cover };
    } catch (err) {
      return { title: '', author: '', cover: null };
    }
  }

  /* 单份字节入库：哈希去重 → 元数据/封面 → 存 .ebooks → 返回条目（不含 added）。
   * sourceUrl 是直链下载来源，写进 MD 书目行，换设备可重新下载。 */
  async function importBytes(bytes, fileName, ext, sourceUrl, knownHashes) {
    const hash = (await cfg.hash(bytes)).slice(0, 16);
    if (knownHashes && knownHashes.has(hash)) return { dup: true, hash: hash };
    const file = new File([bytes], hash + '.' + ext, { type: BOOK_MIME[ext] });
    const meta = await extractMeta(file, ext);
    await saveFile(hash + '.' + ext, bytes, BOOK_MIME[ext]);
    let cover = '';
    if (meta.cover && meta.cover.size && meta.cover.size <= 4 * 1024 * 1024) {
      const coverExt = meta.cover.type === 'image/png' ? 'png' : meta.cover.type === 'image/webp' ? 'webp' : 'jpg';
      try {
        const coverBytes = new Uint8Array(await meta.cover.arrayBuffer());
        await saveFile(hash + '.' + coverExt, coverBytes, meta.cover.type || 'image/jpeg');
        cover = hash + '.' + coverExt;
      } catch (err) { /* 封面失败不拦书 */ }
    }
    if (knownHashes) knownHashes.add(hash);
    return {
      dup: false,
      item: {
        hash: hash, ext: ext,
        title: meta.title || titleFromFileName(fileName),
        author: meta.author,
        size: bytes.length,
        progress: 0, added: '', cover: cover, status: '',
        source: sourceUrl || ''
      }
    };
  }

  /* 单文件导入超时：存储通道或解析引擎挂起时也要收敛到失败清单，
   * 不让「正在导入…」永远停住。按体积放宽：30s 起，每 MB +3s，上限 10min。 */
  function importTimeoutMs(size) {
    return Math.min(600000, 30000 + Math.ceil((size || 0) / 1048576) * 3000);
  }
  function withTimeout(task, ms) {
    return new Promise(function (resolve, reject) {
      const timer = setTimeout(function () {
        reject(new Error('导入超时（' + Math.round(ms / 1000) + 's 无响应），已跳过，可重试'));
      }, ms);
      task.then(function (value) { clearTimeout(timer); resolve(value); },
        function (err) { clearTimeout(timer); reject(err); });
    });
  }

  /* files: File[]；knownHashes: Set；onProgress(done,total,label)。 */
  async function importFiles(files, knownHashes, onProgress) {
    const added = [];
    const failed = [];
    let dup = 0;
    const list = Array.from(files || []);
    for (let index = 0; index < list.length; index += 1) {
      const file = list[index];
      const ext = extOf(file.name);
      const label = file.name || ('文件 ' + (index + 1));
      if (onProgress) onProgress(index, list.length, label);
      if (BOOK_EXTS.indexOf(ext) < 0) {
        failed.push({ name: label, error: '不支持的格式（可导入 EPUB/PDF/MOBI/AZW3/FB2/CBZ/TXT/MD）' });
        continue;
      }
      try {
        const res = await withTimeout((async function () {
          const bytes = new Uint8Array(await file.arrayBuffer());
          return importBytes(bytes, file.name, ext, '', knownHashes);
        })(), importTimeoutMs(file.size));
        if (res.dup) { dup += 1; continue; }
        added.push(res.item);
      } catch (err) {
        failed.push({ name: label, error: err && err.message ? err.message : '导入失败' });
      }
    }
    if (onProgress) onProgress(list.length, list.length, '');
    return { added: added, dup: dup, failed: failed };
  }

  /* ---------------- 直链下载 ----------------
   * 桌面/安卓壳走原生桥 fetch_url（不受 CORS 限制）；纯网页用浏览器 fetch，
   * 目标站不给 CORS 头时明确报错，不做静默失败、不引入第三方中转。 */

  function fileNameFromUrl(url, disposition) {
    const cd = /filename\*?=(?:UTF-8''|")?([^";]+)/i.exec(String(disposition || ''));
    if (cd) {
      try { return decodeURIComponent(cd[1].replace(/"$/, '')); } catch (err) { /* 用 URL 兜底 */ }
    }
    try {
      const path = new URL(url).pathname;
      const last = path.split('/').filter(Boolean).pop() || '';
      return decodeURIComponent(last);
    } catch (err) { return ''; }
  }

  /* github.com 的 /blob/、/raw/ 是网页视图（无 CORS 头，内容也是 HTML），
   * raw.githubusercontent.com 同路径才是文件本体且带 ACAO:*。
   * 下载前自动改写；MD 里仍保存用户粘贴的原链接（重下载会再次改写）。 */
  function normalizeDownloadUrl(url) {
    const m = /^https?:\/\/(?:www\.)?github\.com\/([^/]+)\/([^/]+)\/(?:blob|raw)\/(.+)$/i.exec(url);
    return m ? 'https://raw.githubusercontent.com/' + m[1] + '/' + m[2] + '/' + m[3] : url;
  }

  async function downloadUrl(url) {
    if (!/^https?:\/\//i.test(String(url || ''))) throw new Error('只支持 http/https 直链');
    url = normalizeDownloadUrl(String(url));
    if (bridgeOn()) {
      const res = await cfg.call('fetch_url', { url: url, maxBytes: MAX_DOWNLOAD });
      if (res && res.ok && res.dataUrl) {
        const bytes = await dataUrlToBytes(res.dataUrl);
        return { bytes: bytes, name: res.name || fileNameFromUrl(url, ''), mime: res.mime || '' };
      }
      if (res && res.error && res.error !== '桥不可用') throw new Error(res.error);
      /* 旧壳没有 fetch_url：落到浏览器 fetch */
    }
    let resp;
    try {
      resp = await fetch(url, { cache: 'no-store' });
    } catch (err) {
      throw new Error('下载失败：目标站不允许网页直接访问（CORS）。可在桌面版/安卓版里下载，或先手动下载后本地导入');
    }
    if (!resp.ok) throw new Error('下载失败：HTTP ' + resp.status + '（链接可能已失效）');
    const length = Number(resp.headers.get('Content-Length') || 0);
    if (length > MAX_DOWNLOAD) throw new Error('文件超过 200MB 上限，请手动下载后本地导入');
    const bytes = new Uint8Array(await resp.arrayBuffer());
    if (bytes.length > MAX_DOWNLOAD) throw new Error('文件超过 200MB 上限，请手动下载后本地导入');
    return {
      bytes: bytes,
      name: fileNameFromUrl(url, resp.headers.get('Content-Disposition')),
      mime: resp.headers.get('Content-Type') || ''
    };
  }

  /* 下载并入库：格式按文件名 → Content-Type → 魔数兜底判定。 */
  async function importFromUrl(url, knownHashes) {
    const res = await downloadUrl(url);
    let ext = extOf(res.name);
    if (BOOK_EXTS.indexOf(ext) < 0) {
      const mime = String(res.mime || '').split(';')[0].trim().toLowerCase();
      const hit = Object.keys(BOOK_MIME).filter(function (key) { return BOOK_MIME[key] === mime; })[0];
      if (hit) ext = hit;
    }
    if (BOOK_EXTS.indexOf(ext) < 0) {
      // 魔数兜底：ZIP(EPUB/CBZ) 与 %PDF-。
      if (res.bytes.length > 5 && res.bytes[0] === 0x25 && res.bytes[1] === 0x50 &&
          res.bytes[2] === 0x44 && res.bytes[3] === 0x46) ext = 'pdf';
      else if (res.bytes.length > 4 && res.bytes[0] === 0x50 && res.bytes[1] === 0x4b) ext = 'epub';
    }
    if (BOOK_EXTS.indexOf(ext) < 0) {
      throw new Error('链接指向的不是可导入的书籍格式（EPUB/PDF/MOBI/AZW3/FB2/CBZ/TXT/MD）');
    }
    return importBytes(res.bytes, res.name || ('下载书籍.' + ext), ext, url, knownHashes);
  }

  /* ---------------- 局域网互取（复用音乐配对码链路） ---------------- */

  function peers() {
    return window.MusicLocal ? window.MusicLocal.peers() : [];
  }

  /* 带超时的 fetch：AbortController 覆盖连接与下载全程，对端不可达时快速失败，
   * 不再无限挂起（此前表现为点「设备拉取」长时间没反应）。 */
  async function fetchTimed(url, options, ms, read) {
    const ctrl = new AbortController();
    const timer = setTimeout(function () { ctrl.abort(); }, ms);
    try {
      const resp = await fetch(url, Object.assign({}, options, { signal: ctrl.signal }));
      return await read(resp);
    } catch (err) {
      if (ctrl.signal.aborted) throw new Error('超时（' + Math.round(ms / 1000) + ' 秒），设备不可达或传输中断');
      throw err;
    } finally { clearTimeout(timer); }
  }

  async function pullMissing(items, onProgress) {
    const errors = [];
    if (!window.MusicLocal) {
      return { pulled: 0, failed: [], total: 0, errors: ['当前环境不支持设备拉取'] };
    }
    await listPresent(true);
    const info = await window.MusicLocal.localInfo();
    const selfKey = info && info.key ? info.key : '';
    const list = peers().filter(function (peer) { return !selfKey || peer.key !== selfKey; });
    const wanted = [];
    items.forEach(function (item) {
      const name = item.hash + '.' + item.ext;
      if (!present.has(name)) wanted.push(name);
      if (item.cover && !present.has(item.cover)) wanted.push(item.cover);
    });
    if (!list.length) {
      return { pulled: 0, failed: wanted.slice(), total: wanted.length, noPeers: true, errors: errors };
    }
    // 先探测哪些对端在线（5 秒超时）：不可达的设备不参与下载，避免逐文件长时间挂起。
    const alive = [];
    for (let pi = 0; pi < list.length; pi += 1) {
      let base = String(list[pi].address || '').trim().replace(/\/+$/, '');
      if (!/^https?:\/\//.test(base)) base = 'http://' + base;
      // 互取走局域网只读端口（serve.py / 桌面 / 安卓壳都是 8766），不是主站 8765。
      if (!/:\d+$/.test(base.replace(/^https?:\/\//, ''))) base += ':8766';
      try {
        const probe = await fetchTimed(base + '/api/music/list?dir=' + encodeURIComponent(dirName()), {
          headers: { 'X-Music-Key': String(list[pi].key || '') }, cache: 'no-store'
        }, 5000, async function (resp) {
          const data = await resp.json().catch(function () { return null; });
          return { ok: resp.ok && !!(data && data.ok), error: data && data.error };
        });
        if (probe.ok) alive.push({ base: base, key: String(list[pi].key || '') });
        else errors.push(list[pi].address + '：' + (probe.error || '配对码不正确'));
      } catch (err) {
        errors.push(list[pi].address + '：' + (err && err.message ? err.message : '连接失败'));
      }
    }
    let pulled = 0;
    const failed = [];
    for (let index = 0; index < wanted.length; index += 1) {
      const name = wanted[index];
      if (onProgress) onProgress(index, wanted.length, name);
      let ok = false;
      for (let pi = 0; pi < alive.length && !ok; pi += 1) {
        try {
          let bytes = null;
          for (const path of readDirsFor(name)) { // 对端可能是旧目录布局，逐位置试
            bytes = await fetchTimed(alive[pi].base + '/api/music/file?dir=' + encodeURIComponent(path) +
              '&name=' + encodeURIComponent(name), { headers: { 'X-Music-Key': alive[pi].key } },
              120000, async function (resp) {
                return resp.ok ? new Uint8Array(await resp.arrayBuffer()) : null;
              });
            if (bytes) break;
          }
          if (!bytes) continue;
          const ext = name.split('.').pop();
          await saveFile(name, bytes, BOOK_MIME[ext] || 'image/jpeg');
          pulled += 1;
          ok = true;
        } catch (err) {
          errors.push(err && err.message ? err.message : '拉取失败');
        }
      }
      if (!ok) failed.push(name);
    }
    if (onProgress) onProgress(wanted.length, wanted.length, '');
    return { pulled: pulled, failed: failed, total: wanted.length, errors: errors };
  }

  return {
    configure: configure,
    dirName: dirName,
    BOOK_EXTS: BOOK_EXTS,
    MEDIA_EXTS: MEDIA_EXTS,
    BOOK_MIME: BOOK_MIME,
    mediaSrc: mediaSrc,
    saveFile: saveFile,
    readFile: readFile,
    deleteFile: deleteFile,
    listPresent: listPresent,
    hasFile: hasFile,
    bookFile: bookFile,
    coverSrc: coverSrc,
    loadFoliate: loadFoliate,
    loadOpds: loadOpds,
    importFiles: importFiles,
    importBytes: importBytes,
    importFromUrl: importFromUrl,
    downloadUrl: downloadUrl,
    pullMissing: pullMissing,
    probeServe: probeServe,
    extOf: extOf,
    titleFromFileName: titleFromFileName
  };
});

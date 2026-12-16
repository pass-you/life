/* music-local.js —— 本地音乐库：导入入库 / 音频存储 / 播放引擎
 *
 * 存储：音频统一存 MD 同目录的 <MD名>.music/ 文件夹（内容哈希命名，永不进 git）。
 * 写入/读取通道按环境自动选择：桌面/安卓原生桥 → 浏览器目录句柄(FSA)
 *   → 本机服务 /api/music（支持 Range 流式播放）→ 浏览器 OPFS（静态托管兜底）。
 * 元数据全进 MD（music-record.js 的「本地音乐」行），本模块只管文件与播放。
 *
 * 播放引擎：整曲播放，进度/倍速/倒放/上下首/随机/循环/音量。
 *   正向用 HTMLAudioElement；倒放用 Web Audio 解码后反转 PCM 播放（浏览器不支持负倍速）。
 *   引擎是模块级单例：关掉播放页/音乐页音乐继续播，迷你条与播放页共享同一状态。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.MusicLocal = api;
})(typeof window !== 'undefined' ? window : null, function () {
  'use strict';

  const AUDIO_EXTS = ['mp3', 'm4a', 'aac', 'flac', 'ogg', 'opus', 'wav', 'webm'];
  const AUDIO_MIME = {
    mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac',
    ogg: 'audio/ogg', opus: 'audio/ogg', wav: 'audio/wav', webm: 'audio/webm'
  };
  const NAME_RE = /^[0-9a-f]{16}\.(mp3|m4a|aac|flac|ogg|opus|wav|webm|jpg|png|webp)$/;

  let cfg = null;
  function configure(options) { cfg = options; }
  function dirName() { return cfg && cfg.dir ? cfg.dir() : '人生日历.music'; }

  /* ---------------- 存储通道 ---------------- */

  let serveReady = null; // null 未探测 / false 不可用 / true 可用
  async function probeServe() {
    if (serveReady !== null) return serveReady;
    try {
      const resp = await fetch('/api/music/info', { cache: 'no-store' });
      const data = await resp.json();
      serveReady = !!(data && data.ok);
    } catch (err) { serveReady = false; }
    return serveReady;
  }

  async function fsMusicDir(create) {
    if (!cfg || !cfg.fsDir) return null;
    try {
      const parent = await cfg.fsDir(false);
      if (!parent) return null;
      return await parent.getDirectoryHandle(dirName(), { create: !!create });
    } catch (err) { return null; }
  }

  async function opfsDir(create) {
    try {
      if (!navigator.storage || !navigator.storage.getDirectory) return null;
      const rootDir = await navigator.storage.getDirectory();
      return await rootDir.getDirectoryHandle(dirName(), { create: !!create });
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
      // File/Blob 直接编码（浏览器内部流式读盘），不再包一层 Blob 拷字节。
      if (typeof Blob === 'function' && bytes instanceof Blob) reader.readAsDataURL(bytes);
      else reader.readAsDataURL(new Blob([bytes], { type: mime || 'application/octet-stream' }));
    });
  }

  /* 写文件：name 必须是 哈希.ext；无总量上限，只受磁盘约束。 */
  async function saveFile(name, bytes, mime) {
    if (!NAME_RE.test(name)) throw new Error('文件名不合法');
    if (bridgeOn()) {
      const dataUrl = await bytesToDataUrl(bytes, mime);
      let res = await cfg.call('save_music', { dir: dirName(), name: name, dataUrl: dataUrl });
      if (res && res.needTree) {
        const pick = await cfg.call('pick_assets_dir', {});
        if (pick && pick.ok) {
          res = await cfg.call('save_music', { dir: dirName(), name: name, dataUrl: dataUrl });
        }
      }
      if (res && res.ok) { markPresent(name); return 'bridge'; }
      throw new Error((res && res.error) || '保存音频失败');
    }
    const fs = await fsMusicDir(true);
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
      const resp = await fetch('/api/music/write?dir=' + encodeURIComponent(dirName()) +
        '&name=' + encodeURIComponent(name), {
        method: 'POST',
        headers: { 'Content-Type': mime || 'application/octet-stream' },
        body: bytes
      });
      const data = await resp.json().catch(function () { return null; });
      if (data && data.ok) { markPresent(name); return 'serve'; }
      throw new Error((data && data.error) || '保存音频失败（磁盘空间不足？）');
    }
    const opfs = await opfsDir(true);
    if (opfs) {
      const handle = await opfs.getFileHandle(name, { create: true });
      const writable = await handle.createWritable();
      await writable.write(bytes);
      await writable.close();
      markPresent(name);
      return 'opfs';
    }
    throw new Error('当前环境没有可用的音频存储通道');
  }

  /* 读字节：桥 → FSA → 本机服务 → OPFS；都没有返回 null。 */
  async function readFile(name) {
    if (!NAME_RE.test(name)) return null;
    if (bridgeOn()) {
      const res = await cfg.call('read_music', { dir: dirName(), name: name });
      if (res && res.ok && res.dataUrl) {
        markPresent(name);
        return await dataUrlToBytes(res.dataUrl);
      }
    }
    const fs = await fsMusicDir(false);
    if (fs) {
      try {
        const handle = await fs.getFileHandle(name);
        const file = await handle.getFile();
        markPresent(name);
        return new Uint8Array(await file.arrayBuffer());
      } catch (err) { /* 下一通道 */ }
    }
    if (await probeServe()) {
      try {
        const resp = await fetch(fileUrl(name), { cache: 'no-store' });
        if (resp.ok) {
          markPresent(name);
          return new Uint8Array(await resp.arrayBuffer());
        }
      } catch (err) { /* 下一通道 */ }
    }
    const opfs = await opfsDir(false);
    if (opfs) {
      try {
        const handle = await opfs.getFileHandle(name);
        const file = await handle.getFile();
        markPresent(name);
        return new Uint8Array(await file.arrayBuffer());
      } catch (err) { /* 缺失 */ }
    }
    return null;
  }

  function fileUrl(name) {
    return '/api/music/file?dir=' + encodeURIComponent(dirName()) + '&name=' + encodeURIComponent(name);
  }

  /* 本机已有文件清单：所有可用通道的并集。
   * 各通道可能指向不同目录（浏览器 FSA 指 MD 所在文件夹、serve.py 指项目目录、
   * 桌面桥指 MD 目录），任何一个通道都不能当"权威"清掉其他通道的结果，
   * 否则文件明明在本机却被误报"本机没有音频文件"。
   * 每次扫描重建并集（外部删除能反映出来）；扫描期间刚写入的文件单独保留。 */
  const present = new Set();
  const savedAt = new Map(); // name -> 最近一次本机写入/读取确认时间
  function markPresent(name) {
    present.add(name);
    savedAt.set(name, Date.now());
  }
  let listedAt = 0;
  let listedDir = '';
  let scanTask = null;
  let scanDir = '';
  let scanSeq = 0;
  async function listPresent(force) {
    const dir = dirName();
    if (!force && dir === listedDir && Date.now() - listedAt < 4000) return present;
    // 单飞：同目录的并发扫描共用一次；换目录（导入新 MD）则发起新扫描并作废旧扫描。
    if (scanTask && scanDir === dir) return scanTask;
    const seq = ++scanSeq;
    const scanStart = Date.now();
    scanDir = dir;
    const task = scanPresent(dir, seq, scanStart);
    scanTask = task;
    try { return await task; } finally { if (scanTask === task) scanTask = null; }
  }

  async function scanPresent(dir, seq, scanStart) {
    const seen = new Set();
    if (bridgeOn()) {
      const res = await cfg.call('list_music', { dir: dir });
      if (res && res.ok && Array.isArray(res.files)) {
        res.files.forEach(function (entry) { if (entry && entry.name) seen.add(entry.name); });
      }
    }
    const fs = await fsMusicDir(false);
    if (fs) {
      try {
        for await (const entry of fs.values()) {
          if (entry.kind === 'file' && NAME_RE.test(entry.name)) seen.add(entry.name);
        }
      } catch (err) { /* 忽略 */ }
    }
    if (await probeServe()) {
      try {
        const resp = await fetch('/api/music/list?dir=' + encodeURIComponent(dir), { cache: 'no-store' });
        const data = await resp.json();
        if (data && data.ok && Array.isArray(data.files)) {
          data.files.forEach(function (entry) { if (entry && entry.name) seen.add(entry.name); });
        }
      } catch (err) { /* 忽略，走其余通道并集 */ }
    }
    const opfs = await opfsDir(false);
    if (opfs) {
      try {
        for await (const entry of opfs.values()) {
          if (entry.kind === 'file' && NAME_RE.test(entry.name)) seen.add(entry.name);
        }
      } catch (err) { /* 忽略 */ }
    }
    // 换目录或更新的扫描已发起：本轮结果作废，绝不能拿旧目录清单清空当前状态。
    if (seq !== scanSeq || dir !== dirName()) return present;
    listedAt = Date.now();
    listedDir = dir;
    present.clear();
    seen.forEach(function (name) { present.add(name); });
    // 扫描开始后写入/确认过的文件可能没被本轮枚举到：保留，防竞态误报缺失。
    savedAt.forEach(function (at, name) {
      if (at >= scanStart) present.add(name);
      else if (scanStart - at > 60000) savedAt.delete(name);
    });
    return present;
  }

  async function hasFile(name) {
    if (present.has(name)) return true;
    await listPresent(true);
    return present.has(name);
  }

  /* 删除本机文件（释放空间 / 移除歌曲连带清理）。所有通道都删，防孤儿。 */
  async function deleteFile(name) {
    if (!NAME_RE.test(name)) return false;
    let done = false;
    if (bridgeOn()) {
      const res = await cfg.call('delete_music', { dir: dirName(), names: [name] });
      if (res && res.ok) done = true;
    }
    const fs = await fsMusicDir(false);
    if (fs) { try { await fs.removeEntry(name); done = true; } catch (err) { /* 不存在 */ } }
    if (await probeServe()) {
      try {
        const resp = await fetch('/api/music/delete', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ dir: dirName(), names: [name] })
        });
        const data = await resp.json();
        if (data && data.ok) done = true;
      } catch (err) { /* 忽略 */ }
    }
    const opfs = await opfsDir(false);
    if (opfs) { try { await opfs.removeEntry(name); done = true; } catch (err) { /* 不存在 */ } }
    present.delete(name);
    savedAt.delete(name);
    dropUrl(name);
    return done;
  }

  /* 播放地址：本机服务在且文件在 → 流式 URL（Range，秒开不占内存）；
   * 其余通道读字节转 blob URL。blob 缓存按 LRU 限额（借鉴 Velopack 包缓存
   * 「保留有限份、超限清最旧」）：整曲字节驻留内存，不设上限连播一张专辑
   * 就是几百 MB；当前播放中的条目永不驱逐。 */
  const urlCache = new Map(); // name -> {url, blob, kind:'audio'|'cover', bytes}
  const AUDIO_BLOB_MAX_COUNT = 3;
  const AUDIO_BLOB_MAX_BYTES = 96 * 1024 * 1024;
  const COVER_BLOB_MAX_COUNT = 32;
  function dropUrl(name) {
    const hit = urlCache.get(name);
    if (hit && hit.blob) URL.revokeObjectURL(hit.url);
    urlCache.delete(name);
  }
  function touchUrl(name) {
    const hit = urlCache.get(name);
    if (hit) { urlCache.delete(name); urlCache.set(name, hit); }
    return hit;
  }
  function trimBlobCache() {
    let audioCount = 0;
    let audioBytes = 0;
    let coverCount = 0;
    urlCache.forEach(function (hit) {
      if (!hit.blob) return;
      if (hit.kind === 'cover') coverCount += 1;
      else { audioCount += 1; audioBytes += hit.bytes || 0; }
    });
    const current = currentItem();
    const keepName = current ? current.hash + '.' + current.ext : '';
    // Map 迭代序 = 插入序 = LRU（命中即重插）：最旧的先驱逐。
    for (const entry of Array.from(urlCache.entries())) {
      const name = entry[0];
      const hit = entry[1];
      if (!hit.blob) continue;
      if (hit.kind === 'cover') {
        if (coverCount <= COVER_BLOB_MAX_COUNT) continue;
        if (current && name === current.cover) continue;
        coverCount -= 1;
        dropUrl(name);
        continue;
      }
      if (audioCount <= AUDIO_BLOB_MAX_COUNT && audioBytes <= AUDIO_BLOB_MAX_BYTES) continue;
      if (name === keepName || hit.url === el.src) continue;
      audioCount -= 1;
      audioBytes -= hit.bytes || 0;
      dropUrl(name);
    }
  }
  async function audioSrc(item) {
    const name = item.hash + '.' + item.ext;
    const cached = touchUrl(name);
    if (cached) return cached.url;
    if (await probeServe()) {
      try {
        // 存在性探测必须绕过 HTTP 缓存：文件响应是 immutable 长缓存，
        // 释放后若命中旧 200 会把"已释放"误判成"本机已有"，先拉后播永不触发。
        const head = await fetch(fileUrl(name), { method: 'HEAD', cache: 'no-store' });
        if (head.ok) {
          const url = fileUrl(name);
          urlCache.set(name, { url: url, blob: false, kind: 'audio', bytes: 0 });
          present.add(name);
          return url;
        }
      } catch (err) { /* 落到字节通道 */ }
    }
    const bytes = await readFile(name);
    if (!bytes) return null;
    const url = URL.createObjectURL(new Blob([bytes], { type: AUDIO_MIME[item.ext] || 'audio/mpeg' }));
    urlCache.set(name, { url: url, blob: true, kind: 'audio', bytes: bytes.length });
    trimBlobCache();
    return url;
  }

  /* 封面地址：内嵌封面（本机文件）优先；没有或读不到时用 Apple 曲库匹配的在线封面兜底。 */
  async function coverSrc(item) {
    if (item.cover) {
      const cached = touchUrl(item.cover);
      if (cached) return cached.url;
      const bytes = await readFile(item.cover);
      if (bytes) {
        const ext = item.cover.split('.').pop();
        const mime = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
        const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
        urlCache.set(item.cover, { url: url, blob: true, kind: 'cover', bytes: bytes.length });
        trimBlobCache();
        return url;
      }
    }
    return item.coverUrl || null;
  }

  /* ---------------- Apple 曲库匹配 ----------------
   * 本地导入的歌按「歌名 + 歌手」回查 iTunes（免 Key），命中后补 itunes id /
   * 在线封面 / 专辑 / 年份 / 流派 / 地区，详情页与封面兜底共用这份资料。
   * 结果（含未命中）记 localStorage，避免每次打开库都重复打接口。 */

  const MATCH_KEY = 'life.music.match';
  let matchMemo = null;
  function matchCache() {
    if (matchMemo) return matchMemo;
    try { matchMemo = JSON.parse(localStorage.getItem(MATCH_KEY) || '{}') || {}; }
    catch (err) { matchMemo = {}; }
    return matchMemo;
  }
  function saveMatchCache() {
    try {
      const keys = Object.keys(matchMemo);
      if (keys.length > 2000) {
        keys.slice(0, keys.length - 2000).forEach(function (key) { delete matchMemo[key]; });
      }
      localStorage.setItem(MATCH_KEY, JSON.stringify(matchMemo));
    } catch (err) { /* 隐私模式：会话内缓存仍有效 */ }
  }

  /* 把曲库条目合并进本地条目：只补空缺字段，用户标签里已有的信息不覆盖。
   * 返回是否有改动（调用方据此 markDirty 写回 MD）。 */
  function applyMatch(item, track) {
    if (!item || !track) return false;
    let changed = false;
    const set = function (field, value) {
      if (value && !item[field]) { item[field] = value; changed = true; }
    };
    set('itunes', track.id);
    set('coverUrl', track.cover);
    set('album', track.album);
    set('year', track.year);
    if (!(item.genres || []).length && (track.genres || []).length) {
      item.genres = track.genres.slice(0, 2); changed = true;
    }
    if (!(item.regions || []).length && (track.regions || []).length) {
      item.regions = track.regions.slice(0, 2); changed = true;
    }
    return changed;
  }

  async function matchItem(item, force) {
    if (!item || !item.title || !window.MusicSource) return false;
    const cache = matchCache();
    const key = item.hash;
    if (!force) {
      if (item.itunes) return false; // 已匹配过（MD 里带 id）
      const hit = cache[key];
      if (hit && Date.now() - hit.at < 7 * 24 * 3600 * 1000) {
        if (!hit.track) return false;
        return applyMatch(item, hit.track);
      }
    }
    let track = null;
    try {
      track = await MusicSource.lookup(item.title, item.artist, item.year);
    } catch (err) { return false; } // 网络失败不缓存，下次再试
    cache[key] = { at: Date.now(), track: track || null };
    saveMatchCache();
    return track ? applyMatch(item, track) : false;
  }

  /* 批量补齐（打开本地库时后台跑）：串行小并发，避免打爆接口。 */
  async function matchAll(items, onChange) {
    if (!window.MusicSource) return 0;
    let changed = 0;
    for (const item of items || []) {
      if (item.itunes) continue;
      if (await matchItem(item, false)) {
        changed += 1;
        if (onChange) onChange(item);
      }
    }
    return changed;
  }

  /* ---------------- 导入入库 ---------------- */

  function extOf(fileName) {
    const match = /\.([a-z0-9]+)$/i.exec(String(fileName || ''));
    return match ? match[1].toLowerCase() : '';
  }

  function probeDuration(source, mime) {
    return new Promise(function (resolve) {
      // 直接收 File/Blob：探测时长不再复制一份整曲字节；
      // 类型不符用 slice 换 MIME（Blob slice 共享底层数据，不拷字节）。
      let blob;
      if (typeof Blob === 'function' && source instanceof Blob) {
        blob = source.type === mime ? source : source.slice(0, source.size, mime);
      } else {
        blob = new Blob([source], { type: mime });
      }
      const url = URL.createObjectURL(blob);
      const audio = new Audio();
      let settled = false;
      const finish = function (value) {
        if (settled) return;
        settled = true;
        audio.removeAttribute('src');
        URL.revokeObjectURL(url);
        resolve(value);
      };
      audio.addEventListener('loadedmetadata', function () {
        finish(Number.isFinite(audio.duration) ? Math.round(audio.duration) : 0);
      });
      audio.addEventListener('error', function () { finish(0); });
      setTimeout(function () { finish(0); }, 8000);
      audio.preload = 'metadata';
      audio.src = url;
    });
  }

  /* 流式哈希一个 File：按块读出喂给 Worker/原生实现，块转移后主线程即释放，
   * 峰值内存 ≈ 一块而不是整曲；重复文件在读盘写盘之前就能跳过。
   * MusicHash 不在场时回退 cfg.hash（全量字节，与旧版行为一致）。 */
  async function hashFile(file) {
    if (!window.MusicHash || !window.MusicHash.createStream) {
      return cfg.hash(new Uint8Array(await file.arrayBuffer()));
    }
    const CHUNK = 8 * 1024 * 1024;
    const stream = window.MusicHash.createStream();
    for (let off = 0; off < file.size; off += CHUNK) {
      const part = new Uint8Array(await file.slice(off, Math.min(off + CHUNK, file.size)).arrayBuffer());
      await stream.update(part);
    }
    return stream.digest();
  }

  /* files: File[]；knownHashes: Set（库里已有的哈希，去重）。
   * onProgress(done, total, label)。返回 {added, dup, failed}。 */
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
      // 诊断打点 #6：单首导入耗时 + 字节桶 + 失败原因码（不含文件名/异常原文）。
      const diagOn = !!(window.LifeDiag && window.LifeDiag.enabled());
      const diagT0 = diagOn ? performance.now() : 0;
      const diagSize = diagOn ? window.LifeDiag.sizeBucket(file.size) : '';
      if (AUDIO_EXTS.indexOf(ext) < 0) {
        failed.push({ name: label, error: '不支持的格式（可导入 MP3/M4A/AAC/FLAC/OGG/Opus/WAV/WebM）' });
        if (diagOn) window.LifeDiag.mark('music.import', performance.now() - diagT0, { size: diagSize, err: 'format' });
        continue;
      }
      try {
        // 字节只在需要时读一份：先流式哈希（原生 subtle / Worker，主线程零阻塞），
        // 重复文件在读盘写盘之前就跳过；入库直接把 File 交给存储通道（FSA/OPFS/
        // serve 都原生收 Blob，不再复制整曲字节），只有桥通道才需要字节转 dataUrl。
        const hash = (await hashFile(file)).slice(0, 16);
        if (knownHashes.has(hash)) {
          dup += 1;
          if (diagOn) window.LifeDiag.mark('music.import', performance.now() - diagT0, { size: diagSize, err: 'duplicate' });
          continue;
        }
        const tags = window.MusicTags ? await MusicTags.parse(file) : {};
        const fallback = window.MusicTags ? MusicTags.fromFileName(file.name) : { title: label, artist: '' };
        const mime = AUDIO_MIME[ext];
        const channel = await saveFile(hash + '.' + ext, file, mime);
        let cover = '';
        if (tags.cover && tags.cover.size && tags.cover.size <= 4 * 1024 * 1024) {
          const coverExt = tags.cover.type === 'image/png' ? 'png' : 'jpg';
          const coverBytes = new Uint8Array(await tags.cover.arrayBuffer());
          try {
            await saveFile(hash + '.' + coverExt, coverBytes, tags.cover.type);
            cover = hash + '.' + coverExt;
          } catch (err) { /* 封面失败不拦歌曲 */ }
        }
        const duration = await probeDuration(file, mime);
        knownHashes.add(hash);
        const entry = {
          hash: hash, ext: ext,
          title: tags.title || fallback.title,
          artist: tags.artist || fallback.artist || '未知歌手',
          album: tags.album || '',
          year: tags.year || '',
          duration: duration,
          size: file.size,
          cover: cover,
          added: '',
          itunes: '', coverUrl: '', genres: [], regions: []
        };
        // 导入即匹配 Apple 曲库：补封面 / 专辑 / 年份 / 流派，失败不拦入库。
        try { await matchItem(entry, false); } catch (err) { /* 离线照常入库 */ }
        added.push(entry);
        if (diagOn) window.LifeDiag.mark('music.import', performance.now() - diagT0, { size: diagSize, channel: channel });
      } catch (err) {
        failed.push({ name: label, error: err && err.message ? err.message : '导入失败' });
        if (diagOn) {
          const msg = String((err && err.message) || '');
          const code = msg.indexOf('不合法') >= 0 || msg.indexOf('格式') >= 0 ? 'format' :
            msg.indexOf('空间') >= 0 || msg.indexOf('保存') >= 0 || msg.indexOf('通道') >= 0 ? 'storage' : 'unknown';
          window.LifeDiag.mark('music.import', performance.now() - diagT0, { size: diagSize, err: code });
        }
      }
    }
    if (onProgress) onProgress(list.length, list.length, '');
    return { added: added, dup: dup, failed: failed };
  }

  /* ---------------- 局域网互取 ---------------- */

  const PEER_KEY = 'life.music.peers';
  function peers() {
    try { return JSON.parse(localStorage.getItem(PEER_KEY) || '[]') || []; }
    catch (err) { return []; }
  }
  function savePeers(list) {
    try { localStorage.setItem(PEER_KEY, JSON.stringify(list.slice(0, 8))); } catch (err) { /* 隐私模式 */ }
  }

  async function localInfo() {
    if (bridgeOn()) {
      const res = await cfg.call('music_info', {});
      if (res && res.ok) return res;
    }
    if (await probeServe()) {
      try {
        const resp = await fetch('/api/music/info', { cache: 'no-store' });
        const data = await resp.json();
        if (data && data.ok) return data;
      } catch (err) { /* 忽略 */ }
    }
    return null;
  }

  function peerBase(address) {
    let value = String(address || '').trim().replace(/\/+$/, '');
    if (!/^https?:\/\//.test(value)) value = 'http://' + value;
    // 互取走局域网只读端口（serve.py / 桌面 / 安卓壳都是 8766）；主站 8765 默认只绑回环，局域网不可达。
    if (!/:\d+$/.test(value.replace(/^https?:\/\//, ''))) value += ':8766';
    return value;
  }

  async function peerList(address, key) {
    const resp = await fetch(peerBase(address) + '/api/music/list?dir=' + encodeURIComponent(dirName()), {
      headers: { 'X-Music-Key': String(key || '') }, cache: 'no-store'
    });
    const data = await resp.json().catch(function () { return null; });
    if (!data || !data.ok) throw new Error((data && data.error) || '连接失败');
    return data.files || [];
  }

  /* 增量拉取：只下载本机缺的文件；逐首回调进度。返回 {pulled, bytes, failed}。 */
  async function pullMissing(items, address, key, onProgress) {
    await listPresent(true);
    const base = peerBase(address);
    const wanted = [];
    items.forEach(function (item) {
      const name = item.hash + '.' + item.ext;
      if (!present.has(name)) wanted.push(name);
      if (item.cover && !present.has(item.cover)) wanted.push(item.cover);
    });
    let pulled = 0;
    let bytes = 0;
    const failed = [];
    for (let index = 0; index < wanted.length; index += 1) {
      const name = wanted[index];
      if (onProgress) onProgress(index, wanted.length, name);
      try {
        const resp = await fetch(base + '/api/music/file?dir=' + encodeURIComponent(dirName()) +
          '&name=' + encodeURIComponent(name), { headers: { 'X-Music-Key': String(key || '') } });
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
        const data = new Uint8Array(await resp.arrayBuffer());
        const ext = name.split('.').pop();
        await saveFile(name, data, AUDIO_MIME[ext] || 'application/octet-stream');
        pulled += 1;
        bytes += data.length;
      } catch (err) {
        failed.push({ name: name, error: err && err.message ? err.message : '拉取失败' });
      }
    }
    if (onProgress) onProgress(wanted.length, wanted.length, '');
    return { pulled: pulled, bytes: bytes, failed: failed, total: wanted.length };
  }

  /* 哪些哈希在其他设备有副本（释放安全闸用）。返回 Set(hash)。
   * 与本机配对码相同的对端就是本机自己的服务（同库），不算副本。 */
  async function remoteCopies(items) {
    const copies = new Set();
    const info = await localInfo();
    const selfKey = info && info.key ? info.key : '';
    const list = peers();
    for (let index = 0; index < list.length; index += 1) {
      if (selfKey && list[index].key === selfKey) continue;
      try {
        const files = await peerList(list[index].address, list[index].key);
        files.forEach(function (entry) {
          const hash = String(entry.name || '').split('.')[0];
          if (/^[0-9a-f]{16}$/.test(hash)) copies.add(hash);
        });
      } catch (err) { /* 该设备不在线 */ }
    }
    return copies;
  }

  /* ---------------- 播放引擎 ---------------- */

  const RATES = [0.5, 0.75, 1, 1.25, 1.5, 2];
  const PREF_KEY = 'life.music.player';
  const player = {
    queue: [],
    index: -1,
    playing: false,
    rate: 1,
    reverse: false,
    shuffle: false,
    repeat: 'all', // all | one | off
    volume: 0.9,
    duration: 0,
    position: 0,
    loading: false,
    error: ''
  };
  try {
    const saved = JSON.parse(localStorage.getItem(PREF_KEY) || '{}');
    if (RATES.indexOf(saved.rate) >= 0) player.rate = saved.rate;
    if (typeof saved.volume === 'number') player.volume = Math.min(1, Math.max(0, saved.volume));
    if (typeof saved.shuffle === 'boolean') player.shuffle = saved.shuffle;
    if (['all', 'one', 'off'].indexOf(saved.repeat) >= 0) player.repeat = saved.repeat;
  } catch (err) { /* 默认值 */ }

  const listeners = new Set();
  function onChange(fn) { listeners.add(fn); return function () { listeners.delete(fn); }; }
  function savePrefs() {
    try {
      localStorage.setItem(PREF_KEY, JSON.stringify({
        rate: player.rate, volume: player.volume, shuffle: player.shuffle, repeat: player.repeat
      }));
    } catch (err) { /* 隐私模式 */ }
  }

  const el = new Audio();
  el.preload = 'auto';
  let ctx = null;         // Web Audio（倒放）
  let gain = null;
  let source = null;
  let reversedBuffer = null;
  let reversedFor = '';   // 当前反转缓冲对应的 hash
  let decodeTask = null;
  let ctxStart = 0;       // 倒放起点（context 时间）
  let posStart = 0;       // 倒放起点（歌曲时间）
  let ticker = 0;
  let playToken = 0;

  function currentItem() { return player.queue[player.index] || null; }

  // Spotify 式会话记忆：曲目 + 进度 + 是否在播随会话保存，刷新 / 重开 App
  // 回到上次听到的位置（暂停态不自动出声，点播放即从记忆位置续播）。
  const SESSION_KEY = 'life.music.session';
  let sessionTimer = 0;
  let sessionLastAt = 0;
  function saveSession() {
    try {
      const item = currentItem();
      // 会话还没恢复前不落盘：启动早期的空队列会把上次的进度记忆抹掉。
      if (!item) { if (restoredSession) localStorage.removeItem(SESSION_KEY); return; }
      localStorage.setItem(SESSION_KEY, JSON.stringify({
        hash: item.hash,
        position: Math.max(0, player.position || 0),
        duration: player.duration || item.duration || 0,
        playing: !!player.playing,
        queue: player.queue.map(function (entry) { return entry.hash; }),
        at: Date.now()
      }));
    } catch (err) { /* 隐私模式 */ }
  }
  function scheduleSessionSave() {
    const now = Date.now();
    if (now - sessionLastAt > 4000) { sessionLastAt = now; saveSession(); return; }
    if (sessionTimer) return;
    sessionTimer = setTimeout(function () {
      sessionTimer = 0;
      sessionLastAt = Date.now();
      saveSession();
    }, 4000 - (now - sessionLastAt));
  }
  function readSession() {
    try { return JSON.parse(localStorage.getItem(SESSION_KEY) || 'null'); }
    catch (err) { return null; }
  }
  let restoredSession = false;
  // items 为当前库（MD 恢复后调用）：按哈希重建队列与进度，不自动出声。
  function restoreSession(items) {
    if (restoredSession || player.queue.length) return false;
    const saved = readSession();
    if (!saved || !saved.hash) { restoredSession = true; return false; }
    const byHash = new Map((items || []).map(function (entry) { return [entry.hash, entry]; }));
    const item = byHash.get(saved.hash);
    // 库还没加载出来（启动早期解析到空 MD）：不锁定，等下一次带库调用再试。
    if (!item) return false;
    restoredSession = true;
    const queue = (Array.isArray(saved.queue) ? saved.queue : [])
      .map(function (hash) { return byHash.get(hash); })
      .filter(Boolean);
    if (!queue.some(function (entry) { return entry.hash === item.hash; })) queue.push(item);
    player.queue = queue;
    player.index = queue.findIndex(function (entry) { return entry.hash === item.hash; });
    player.duration = saved.duration || item.duration || 0;
    // 上次听到曲尾（自然播完）：这次从头开始，而不是只剩最后半秒。
    const pos = (saved.position >= player.duration - 1) ? 0 : (saved.position || 0);
    player.position = Math.max(0, Math.min(pos, Math.max(0, player.duration - 0.5)));
    player.reverse = false;
    player.playing = false;
    emit();
    return true;
  }

  function stopTicker() { if (ticker) { clearInterval(ticker); ticker = 0; } }
  function startTicker() {
    stopTicker();
    ticker = setInterval(function () {
      if (!player.playing) return;
      if (player.reverse) {
        const elapsed = (ctx.currentTime - ctxStart) * player.rate;
        player.position = Math.max(0, posStart - elapsed);
        if (player.position <= 0.05) { onEnded(); return; }
      } else {
        player.position = el.currentTime || 0;
      }
      emit();
    }, 250);
  }

  function teardownReverse() {
    if (source) {
      try { source.onended = null; source.stop(); } catch (err) { /* 已停 */ }
      source = null;
    }
  }

  function emit() {
    listeners.forEach(function (fn) { try { fn(player); } catch (err) { /* UI 异常不拦引擎 */ } });
    scheduleSessionSave();
    updateMediaSession();
  }

  /* 系统媒体控制（锁屏 / 通知栏 / 耳机键）：元数据 + 封面 + 进度 + 动作。
   * 不支持 MediaSession 的环境（部分 WebView / Node 测试）静默跳过。 */
  let mediaCoverFor = '';
  let mediaPosLast = -1;
  function updateMediaSession() {
    if (typeof navigator === 'undefined' || !navigator.mediaSession) return;
    const ms = navigator.mediaSession;
    const item = currentItem();
    try {
      ms.playbackState = item ? (player.playing ? 'playing' : 'paused') : 'none';
      if (!item) { ms.metadata = null; mediaCoverFor = ''; return; }
      if (mediaCoverFor !== item.hash) {
        mediaCoverFor = item.hash;
        mediaPosLast = -1;
        const meta = { title: item.title, artist: item.artist || '', album: item.album || '' };
        ms.metadata = new MediaMetadata(meta);
        coverSrc(item).then(function (src) {
          if (!src || mediaCoverFor !== item.hash || !navigator.mediaSession) return;
          navigator.mediaSession.metadata = new MediaMetadata(Object.assign({
            artwork: [{ src: src }]
          }, meta));
        }).catch(function () { /* 封面失败不影响控制 */ });
      }
      const posSec = Math.floor(player.position);
      if (player.duration && posSec !== mediaPosLast && ms.setPositionState) {
        mediaPosLast = posSec;
        ms.setPositionState({
          duration: player.duration,
          position: Math.min(player.position, player.duration),
          playbackRate: player.reverse ? 1 : player.rate
        });
      }
    } catch (err) { /* 某些 WebView 只实现了一半 */ }
  }
  if (typeof navigator !== 'undefined' && navigator.mediaSession) {
    const bind = function (action, fn) {
      try { navigator.mediaSession.setActionHandler(action, fn); } catch (err) { /* 不支持该动作 */ }
    };
    bind('play', function () { if (!player.playing) toggle(); });
    bind('pause', function () { if (player.playing) toggle(); });
    bind('previoustrack', prev);
    bind('nexttrack', function () { next(false); });
    bind('seekto', function (d) { if (d && typeof d.seekTime === 'number') seek(d.seekTime); });
    bind('seekbackward', function (d) { seekBy(-((d && d.seekOffset) || 10)); });
    bind('seekforward', function (d) { seekBy((d && d.seekOffset) || 10); });
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', saveSession);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', function () {
        if (document.visibilityState === 'hidden') saveSession();
      });
    }
  }

  /* Spotify 式随机：开启时生成一份乱序播放单（当前曲排第一），
   * next / prev 沿这份顺序走，一轮内不重复；手动切歌以新曲重排。 */
  let shuffleOrder = [];
  let shufflePos = -1;
  function rebuildShuffle() {
    const count = player.queue.length;
    shuffleOrder = [];
    for (let i = 0; i < count; i += 1) if (i !== player.index) shuffleOrder.push(i);
    for (let i = shuffleOrder.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      const tmp = shuffleOrder[i];
      shuffleOrder[i] = shuffleOrder[j];
      shuffleOrder[j] = tmp;
    }
    shuffleOrder.unshift(player.index);
    shufflePos = 0;
  }

  function ensureCtx() {
    if (!ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      ctx = new AC();
      gain = ctx.createGain();
      gain.connect(ctx.destination);
    }
    gain.gain.value = player.volume;
    if (ctx.state === 'suspended') ctx.resume();
    return ctx;
  }

  // 倒放要把整曲解码成 PCM（float32）：5 分钟立体声 ≈ 100MB。
  // 借鉴 Velopack「超限即回退」的防线：估算/实测超上限直接拒绝倒放，
  // 调用方回落正向播放，绝不把低内存手机推进 OOM。
  const REVERSE_PCM_MAX_BYTES = 160 * 1024 * 1024;
  async function reversedBufferFor(item) {
    if (reversedBuffer && reversedFor === item.hash) return reversedBuffer;
    if (decodeTask && decodeTask.hash === item.hash) return decodeTask.promise;
    const promise = (async function () {
      const audioCtx = ensureCtx();
      const seconds = item.duration || player.duration || 0;
      if (seconds && seconds * audioCtx.sampleRate * 2 * 4 > REVERSE_PCM_MAX_BYTES) {
        throw new Error('歌曲过长，倒放解码会超出内存上限');
      }
      const bytes = await readFile(item.hash + '.' + item.ext);
      if (!bytes) throw new Error('本机没有这首歌的音频文件');
      // decodeAudioData 会接管（detach）传入的 ArrayBuffer：整缓冲直接交出，不再复制。
      const input = (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength)
        ? bytes.buffer
        : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      const buffer = await audioCtx.decodeAudioData(input);
      if (buffer.length * buffer.numberOfChannels * 4 > REVERSE_PCM_MAX_BYTES) {
        throw new Error('歌曲过长，倒放解码会超出内存上限');
      }
      for (let channel = 0; channel < buffer.numberOfChannels; channel += 1) {
        buffer.getChannelData(channel).reverse();
      }
      reversedBuffer = buffer;
      reversedFor = item.hash;
      return buffer;
    })();
    decodeTask = { hash: item.hash, promise: promise };
    try { return await promise; } finally { decodeTask = null; }
  }

  function startReverseAt(pos, buffer) {
    buffer = buffer || reversedBuffer;
    if (!buffer) return;
    teardownReverse();
    source = ctx.createBufferSource();
    source.buffer = buffer;
    source.playbackRate.value = player.rate;
    source.connect(gain);
    const offset = Math.min(buffer.duration, Math.max(0, buffer.duration - pos));
    source.start(0, offset);
    ctxStart = ctx.currentTime;
    posStart = pos;
    player.position = pos;
    startTicker();
  }

  function startForwardAt(pos) {
    el.playbackRate = player.rate;
    el.volume = player.volume;
    if (pos > 0 && Number.isFinite(el.duration)) el.currentTime = Math.min(pos, el.duration - 0.05);
    const promise = el.play();
    if (promise) promise.catch(function () {
      player.playing = false;
      player.error = '浏览器拒绝了播放，请再点一次播放';
      emit();
    });
    startTicker();
  }

  /* 预取下一首（借鉴 Velopack 后台下载：听当前曲时把下一首先备好）：
   * 起播 1.5 秒后在后台准备下一首的播放地址，切歌秒开。流式环境只是一次
   * HEAD；字节通道读盘转 blob，受 LRU 限额约束。随机一轮将尽 / 不循环队尾
   * 不预取（下一首尚未确定）。 */
  let prefetchTimer = 0;
  function peekNextItem() {
    const count = player.queue.length;
    if (count < 2 || player.reverse) return null;
    let index;
    if (player.shuffle) {
      if (shuffleOrder.length !== count || shufflePos + 1 >= count) return null;
      index = shuffleOrder[shufflePos + 1];
    } else {
      index = player.index + 1;
      if (index >= count) {
        if (player.repeat === 'off') return null;
        index = 0;
      }
    }
    return player.queue[index] || null;
  }
  function schedulePrefetch() {
    clearTimeout(prefetchTimer);
    prefetchTimer = setTimeout(function () {
      prefetchTimer = 0;
      if (!player.playing) return;
      const item = peekNextItem();
      if (item) audioSrc(item).catch(function () { /* 预取失败不影响播放 */ });
    }, 1500);
  }

  let autoSkipCount = 0;
  async function loadAndPlay(item, startPos, auto) {
    if (!auto) autoSkipCount = 0;
    const token = ++playToken;
    player.loading = true;
    player.error = '';
    emit();
    // 诊断打点 #5：src 准备 → 元数据 → 起播三个既有 await 边界；关闭态零开销。
    const diagOn = !!(window.LifeDiag && window.LifeDiag.enabled());
    const diagT0 = diagOn ? performance.now() : 0;
    let diagPull = 0;
    let src = await audioSrc(item);
    if (token !== playToken) return;
    if (!src) {
      // 已释放/缺失的歌：按方案「先拉后播」，向已配对设备自动拉取再播。
      // 排除与本机配对码相同的对端（那是本机自己的服务，同库没有意义）。
      diagPull = 1;
      const info = await localInfo();
      const selfKey = info && info.key ? info.key : '';
      const list = peers();
      for (let index = 0; index < list.length && !src; index += 1) {
        if (selfKey && list[index].key === selfKey) continue;
        try {
          await pullMissing([item], list[index].address, list[index].key, null);
        } catch (err) { /* 该设备不在线，试下一台 */ }
        if (token !== playToken) return;
        src = await audioSrc(item);
        if (token !== playToken) return;
      }
    }
    if (!src) {
      player.loading = false;
      player.playing = false;
      // Spotify：自动连播遇到本机缺文件的歌直接跳过，不让队列卡死；
      // 手动点播仍给出可操作的提示。跳过次数以队列长度为上限，防全缺时死循环。
      if (auto && autoSkipCount < player.queue.length - 1) {
        autoSkipCount += 1;
        next(true);
        return;
      }
      player.error = '本机没有这首歌的音频文件，配对设备也没拉到；可在「同步」里检查连接';
      emit();
      return;
    }
    autoSkipCount = 0;
    el.src = src;
    const meta = await new Promise(function (resolve) {
      if (el.readyState >= 1) { resolve('ok'); return; }
      let timer = 0;
      const done = function (kind) {
        clearTimeout(timer);
        el.removeEventListener('loadedmetadata', onOk);
        el.removeEventListener('error', onErr);
        resolve(kind);
      };
      const onOk = function () { done('ok'); };
      const onErr = function () { done('error'); };
      timer = setTimeout(function () { done('timeout'); }, 10000);
      el.addEventListener('loadedmetadata', onOk);
      el.addEventListener('error', onErr);
    });
    if (token !== playToken) return;
    if (diagOn) {
      const hit = urlCache.get(item.hash + '.' + item.ext);
      const diagExtra = { channel: hit && !hit.blob ? 'serve' : 'blob' };
      if (diagPull) diagExtra.pull = 1;
      if (meta !== 'ok' || el.error) {
        diagExtra.err = meta === 'timeout' ? 'timeout' : 'read_error';
      }
      window.LifeDiag.mark('audio.load', performance.now() - diagT0, diagExtra);
    }
    if (meta !== 'ok' || el.error) {
      // 失败/超时不进播放：el.play() 必 reject，会把真实错误覆盖成「浏览器拒绝了播放」。
      player.loading = false;
      player.playing = false;
      player.error = meta === 'timeout' ? '音频加载超时，请稍后重试或检查文件' : '音频读取失败，文件可能已损坏';
      emit();
      return;
    }
    player.duration = Number.isFinite(el.duration) ? el.duration : (item.duration || 0);
    player.loading = false;
    player.playing = true;
    const pos = Math.max(0, Math.min(startPos || 0, player.duration - 0.1));
    if (player.reverse) {
      try {
        const revBuf = await reversedBufferFor(item);
        if (token !== playToken) return;
        el.pause();
        startReverseAt(pos || player.duration, revBuf);
      } catch (err) {
        player.reverse = false;
        player.error = '倒放不可用（' + (err && err.message ? err.message : '解码失败') + '），已按正向播放';
        startForwardAt(pos);
      }
    } else {
      teardownReverse();
      // 切到别的歌正向播放：旧歌的整曲 PCM 即刻释放（倒放缓冲只留当前曲）。
      if (reversedFor && reversedFor !== item.hash) { reversedBuffer = null; reversedFor = ''; }
      startForwardAt(pos);
    }
    emit();
    schedulePrefetch();
  }

  function onEnded() {
    stopTicker();
    if (player.repeat === 'one') {
      const item = currentItem();
      if (item) loadAndPlay(item, player.reverse ? player.duration : 0);
      return;
    }
    next(true);
  }
  el.addEventListener('ended', function () { if (!player.reverse) onEnded(); });
  el.addEventListener('error', function () {
    if (!el.src || player.reverse) return;
    player.playing = false;
    player.error = '音频读取失败，文件可能已损坏';
    emit();
  });

  // keepState：只展示播放页（迷你条 / 「♪ 播放中」入口），不动播放状态。
  function playQueue(items, startIndex, keepState) {
    const list = (items || []).slice();
    if (!list.length) return;
    const index = Math.max(0, Math.min(startIndex || 0, list.length - 1));
    const item = list[index];
    const current = currentItem();
    const same = current && item && current.hash === item.hash;
    player.queue = list;
    player.index = index;
    if (player.shuffle) rebuildShuffle();
    if (keepState) { emit(); return; }
    if (same) {
      // Spotify：同一首歌绝不从头重播——在播就暂停，暂停就从记住的进度续播。
      if (player.loading) { emit(); return; }
      toggle();
      return;
    }
    loadAndPlay(item, player.reverse ? (item.duration || 0) : 0);
    emit();
  }

  function playAt(index) {
    if (index < 0 || index >= player.queue.length) return;
    // 播放列表里点当前曲 = 暂停 / 继续（Spotify 行为），不重播。
    if (index === player.index) { toggle(); return; }
    player.index = index;
    if (player.shuffle) rebuildShuffle();
    const item = currentItem();
    if (item) loadAndPlay(item, player.reverse ? (item.duration || 0) : 0);
    emit();
  }

  function next(auto) {
    const count = player.queue.length;
    if (!count) return;
    let index;
    if (player.shuffle && count > 1) {
      if (shuffleOrder.length !== count) rebuildShuffle();
      if (shufflePos + 1 < shuffleOrder.length) {
        shufflePos += 1;
        index = shuffleOrder[shufflePos];
      } else if (auto && player.repeat === 'off') {
        index = -1;
      } else {
        // 一轮放完：重洗（当前曲排第一），从下一首开始新一轮。
        rebuildShuffle();
        shufflePos = 1;
        index = shuffleOrder[1];
      }
    } else {
      index = player.index + 1;
      if (index >= count) index = (auto && player.repeat === 'off') ? -1 : 0;
    }
    if (index < 0) {
      player.playing = false;
      player.position = player.reverse ? 0 : player.duration;
      stopTicker();
      emit();
      return;
    }
    player.index = index;
    const item = currentItem();
    if (item) loadAndPlay(item, player.reverse ? (item.duration || 0) : 0, auto);
    emit();
  }

  function prev() {
    // Spotify 习惯：播放超过 3 秒按上一首回到本曲起点（倒放的起点是曲尾）。
    const played = player.reverse ? player.duration - player.position : player.position;
    if (played > 3 && player.duration > 6) { seek(player.reverse ? player.duration : 0); return; }
    const count = player.queue.length;
    if (!count) return;
    let index;
    if (player.shuffle && count > 1 && shuffleOrder.length === count && shufflePos > 0) {
      shufflePos -= 1;
      index = shuffleOrder[shufflePos];
    } else {
      index = player.index > 0 ? player.index - 1 : count - 1;
    }
    player.index = index;
    if (player.shuffle && shuffleOrder[shufflePos] !== index) rebuildShuffle();
    const item = currentItem();
    if (item) loadAndPlay(item, player.reverse ? (item.duration || 0) : 0);
    emit();
  }

  function toggle() {
    const item = currentItem();
    if (!item) return;
    if (player.loading) return;
    if (!el.src && !source) {
      // 会话恢复 / 首次播放：从记住的进度续播，而不是从头。
      loadAndPlay(item, player.reverse
        ? (player.position || player.duration || item.duration || 0)
        : player.position);
      return;
    }
    if (player.playing) {
      player.playing = false;
      if (player.reverse) {
        player.position = Math.max(0, posStart - (ctx.currentTime - ctxStart) * player.rate);
        teardownReverse();
      } else {
        el.pause();
      }
      stopTicker();
    } else {
      player.playing = true;
      if (player.reverse && reversedBuffer) startReverseAt(player.position || player.duration);
      else if (player.reverse) { loadAndPlay(item, player.position || player.duration); return; }
      else startForwardAt(player.position);
    }
    emit();
  }

  function seek(pos) {
    const item = currentItem();
    if (!item || !player.duration) return;
    const target = Math.max(0, Math.min(pos, player.duration - 0.05));
    player.position = target;
    if (player.reverse) {
      if (player.playing && reversedBuffer) startReverseAt(target);
      else { posStart = target; }
    } else if (el.src) {
      el.currentTime = target;
    }
    emit();
  }

  function seekBy(delta) { seek(player.position + delta); }

  function setRate(rate) {
    if (RATES.indexOf(rate) < 0) return;
    if (player.reverse && player.playing && source && ctx) {
      // 先用旧倍速结算已播进度，再换速重锚定，进度不跳。
      player.position = Math.max(0, posStart - (ctx.currentTime - ctxStart) * player.rate);
      ctxStart = ctx.currentTime;
      posStart = player.position;
      source.playbackRate.value = rate;
    }
    player.rate = rate;
    savePrefs();
    if (!player.reverse) el.playbackRate = rate;
    emit();
  }

  async function toggleReverse() {
    player.reverse = !player.reverse;
    const item = currentItem();
    if (!item || !player.duration) { emit(); return; }
    const token = ++playToken; // 作废进行中的加载/解码；await 后校验，防双击倒放叠播或解码中切歌错曲倒放
    const pos = player.position;
    const wasPlaying = player.playing;
    if (player.reverse) {
      el.pause();
      try {
        player.loading = true;
        emit();
        const revBuf = await reversedBufferFor(item);
        if (token !== playToken || !player.reverse || (currentItem() || {}).hash !== item.hash) return;
        player.loading = false;
        if (wasPlaying) startReverseAt(pos || player.duration, revBuf);
        else { posStart = pos; player.position = pos; }
      } catch (err) {
        if (token !== playToken || !player.reverse || (currentItem() || {}).hash !== item.hash) return;
        player.loading = false;
        player.reverse = false;
        player.error = '这首歌无法解码倒放：' + (err && err.message ? err.message : '格式不支持');
        if (wasPlaying) startForwardAt(pos);
      }
    } else {
      teardownReverse();
      player.loading = false; // 若作废了进行中的加载，别让 loading 卡住
      player.position = pos;
      if (wasPlaying) startForwardAt(pos);
      else if (el.src) el.currentTime = pos;
    }
    emit();
  }

  function toggleShuffle() {
    player.shuffle = !player.shuffle;
    if (player.shuffle) rebuildShuffle();
    savePrefs();
    emit();
  }
  function cycleRepeat() {
    player.repeat = player.repeat === 'all' ? 'one' : player.repeat === 'one' ? 'off' : 'all';
    savePrefs();
    emit();
  }
  function setVolume(value) {
    player.volume = Math.max(0, Math.min(1, value));
    el.volume = player.volume;
    if (gain) gain.gain.value = player.volume;
    savePrefs();
    emit();
  }

  function stop() {
    playToken += 1;
    if (prefetchTimer) { clearTimeout(prefetchTimer); prefetchTimer = 0; }
    el.pause();
    el.removeAttribute('src');
    teardownReverse();
    stopTicker();
    reversedBuffer = null;
    reversedFor = '';
    player.queue = [];
    player.index = -1;
    player.playing = false;
    player.position = 0;
    player.duration = 0;
    player.error = '';
    emit();
  }

  /* 从库中移除歌曲后：队列里同步剔除；正在播的被移除则停。 */
  function pruneQueue(remainingHashes) {
    const current = currentItem();
    player.queue = player.queue.filter(function (item) { return remainingHashes.has(item.hash); });
    if (current && !remainingHashes.has(current.hash)) {
      stop();
      return;
    }
    player.index = current ? player.queue.indexOf(current) : -1;
    if (player.shuffle) rebuildShuffle();
    emit();
  }

  return {
    configure: configure,
    dirName: dirName,
    AUDIO_EXTS: AUDIO_EXTS,
    importFiles: importFiles,
    saveFile: saveFile,
    readFile: readFile,
    deleteFile: deleteFile,
    listPresent: listPresent,
    hasFile: hasFile,
    audioSrc: audioSrc,
    coverSrc: coverSrc,
    matchItem: matchItem,
    matchAll: matchAll,
    applyMatch: applyMatch,
    probeServe: probeServe,
    localInfo: localInfo,
    peers: peers,
    savePeers: savePeers,
    peerList: peerList,
    pullMissing: pullMissing,
    remoteCopies: remoteCopies,
    RATES: RATES,
    player: player,
    currentItem: currentItem,
    onChange: onChange,
    playQueue: playQueue,
    playAt: playAt,
    toggle: toggle,
    next: function () { next(false); },
    prev: prev,
    seek: seek,
    seekBy: seekBy,
    setRate: setRate,
    toggleReverse: toggleReverse,
    toggleShuffle: toggleShuffle,
    cycleRepeat: cycleRepeat,
    setVolume: setVolume,
    stop: stop,
    restoreSession: restoreSession,
    pruneQueue: pruneQueue
  };
});

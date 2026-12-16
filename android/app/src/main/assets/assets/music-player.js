/* music-player.js —— 本地音乐 UI：Spotify 式播放页 + 迷你播放条 + 导入/同步/释放
 *
 * 播放页是「音乐」页的二级页面：独立全屏 overlay，关掉音乐页音乐继续播。
 * 视觉跟随网站主题（--accent 系列 CSS 变量），布局仿 Spotify Now Playing：
 * 左大封面 + 右播放列表 + 底部控制条（进度/倍速/倒放/随机/循环/音量）。
 * 播放引擎在 music-local.js（模块级单例），本文件只做视图与交互。
 */
(function (root) {
  'use strict';
  if (!root || !root.MusicLocal) return;
  const ML = root.MusicLocal;

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function fmtTime(seconds) {
    const total = Math.max(0, Math.round(Number(seconds) || 0));
    return Math.floor(total / 60) + ':' + String(total % 60).padStart(2, '0');
  }

  function fmtSize(bytes) {
    if (!bytes) return '0 KB';
    if (bytes >= 1073741824) return (bytes / 1073741824).toFixed(1) + ' GB';
    if (bytes >= 1048576) return (bytes / 1048576).toFixed(1) + ' MB';
    return Math.max(1, Math.round(bytes / 1024)) + ' KB';
  }

  const ICONS = {
    play: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13l11-6.5z" fill="currentColor"/></svg>',
    pause: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 5h3.4v14H7zM13.6 5H17v14h-3.6z" fill="currentColor"/></svg>',
    prev: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 5h2.2v14H7zM19 5v14l-9.5-7z" fill="currentColor"/></svg>',
    next: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14.8 5H17v14h-2.2zM5 5v14l9.5-7z" fill="currentColor"/></svg>',
    shuffle: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h3.6c1.2 0 2.3.6 3 1.6l4.8 8.8c.7 1 1.8 1.6 3 1.6H21m0 0-2.6-2.6M21 18l-2.6 2.6M3 18h3.6c1.2 0 2.3-.6 3-1.6l.9-1.6M13.5 9.2l.9-1.6c.7-1 1.8-1.6 3-1.6H21m0 0-2.6-2.6M21 6l-2.6 2.6" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    repeat: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12V9a3 3 0 0 1 3-3h13m0 0-2.6-2.6M20 6l-2.6 2.6M20 12v3a3 3 0 0 1-3 3H4m0 0 2.6 2.6M4 18l2.6-2.6" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    note: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 18.4V6.4l10-2.2v12" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/><circle cx="6.6" cy="18.4" r="2.4" fill="currentColor"/><circle cx="16.6" cy="16.2" r="2.4" fill="currentColor"/></svg>',
    shrink: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 12h12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>'
  };

  /* ---------------- 本地库视图（嵌在音乐页里） ---------------- */

  let localViewCtx = null; // {el, items, query, sort, onChanged}

  function localFiltered(items, query, sort) {
    const needle = String(query || '').trim().toLowerCase();
    let list = items.filter(function (item) {
      if (!needle) return true;
      return [item.title, item.artist, item.album, item.year]
        .join(' ').toLowerCase().indexOf(needle) >= 0;
    });
    list = list.slice();
    list.sort(function (a, b) {
      if (sort === 'year') return String(b.year || '').localeCompare(String(a.year || ''));
      if (sort === 'title') return String(a.title || '').localeCompare(String(b.title || ''), 'zh-Hans-CN');
      if (sort === 'duration') return (a.duration || Infinity) - (b.duration || Infinity);
      return String(b.added || '').localeCompare(String(a.added || ''));
    });
    return list;
  }

  /* opts: {items, query, sort, onChanged}；el 为音乐页的清单容器。 */
  function renderLocalView(el, opts) {
    localViewCtx = Object.assign({ el: el }, opts);
    const items = opts.items || [];
    const list = localFiltered(items, opts.query, opts.sort);
    const toolbar =
      '<div class="local-toolbar">' +
      '<button type="button" class="btn btn-sm btn-primary" data-local-import>＋ 导入音乐</button>' +
      '<button type="button" class="btn btn-sm" data-local-sync>同步 / 释放空间</button>' +
      '<span class="local-count">' + items.length + ' 首 · 音频存本机「' + esc(ML.dirName()) + '」，元数据随 MD 同步</span>' +
      '</div>' +
      '<p class="local-status" data-local-status role="status" aria-live="polite" hidden></p>';
    if (!items.length) {
      el.innerHTML = toolbar +
        '<p class="movie-empty">还没有本地音乐 · 点「导入音乐」把 MP3 / M4A / FLAC 等音频文件收进来，整曲播放、无数量上限。</p>';
      bindLocalToolbar(el, opts);
      return;
    }
    if (!list.length) {
      el.innerHTML = toolbar + '<p class="movie-empty">没有符合条件的歌曲，换个关键词试试。</p>';
      bindLocalToolbar(el, opts);
      return;
    }
    const cards = list.map(function (item) {
      const current = ML.currentItem();
      const playing = current && current.hash === item.hash;
      const active = playing && ML.player.playing;
      return '<article class="movie-card local-card' + (playing ? ' is-playing' : '') + '" data-hash="' + esc(item.hash) + '">' +
        '<div class="local-cover-wrap">' +
        '<button type="button" class="movie-poster is-plain local-cover" data-local-open="' + esc(item.hash) +
        '" aria-label="查看《' + esc(item.title) + '》的详情">' +
        '<img class="movie-poster-img" data-cover-img="' + esc(item.hash) + '" alt="" loading="lazy" decoding="async" hidden>' +
        '<span class="movie-poster-fallback">' + esc((item.title || '♪').slice(0, 4)) + '</span>' +
        (item.duration ? '<span class="movie-score">' + esc(fmtTime(item.duration)) + '</span>' : '') +
        '</button>' +
        '<button type="button" class="local-play-badge" data-local-play="' + esc(item.hash) +
        '" data-play-icon="' + (active ? 'pause' : 'play') + '" aria-pressed="' + active + '" aria-label="' + (active ? '暂停' : '播放') +
        '《' + esc(item.title) + '》">' + (active ? ICONS.pause : ICONS.play) + '</button>' +
        '</div>' +
        '<div class="movie-body"><h3 class="movie-name" data-local-open="' + esc(item.hash) +
        '" title="' + esc(item.title) + '">' + esc(item.title) + '</h3>' +
        '<p class="movie-meta">' + esc([item.artist, item.album, item.year].filter(Boolean).join(' · ')) + '</p>' +
        '<p class="local-file-state" data-file-state="' + esc(item.hash) + '"></p>' +
        '<button type="button" class="movie-remove" data-local-remove="' + esc(item.hash) +
        '" aria-label="从库中移除《' + esc(item.title) + '》">移除</button>' +
        '</div></article>';
    }).join('');
    el.innerHTML = toolbar + '<div class="movie-grid">' + cards + '</div>';
    bindLocalToolbar(el, opts);
    fillLocalCovers(el, list);
    markLocalPresence(el, list);
    localViewCtx.list = list;
    // 委托只绑一次：重渲染只换 innerHTML，不再叠加监听器。
    if (!el.dataset.localBound) {
      el.dataset.localBound = '1';
      el.addEventListener('click', function (event) {
        const ctx = localViewCtx;
        if (!ctx || ctx.el !== el) return;
        const play = event.target.closest('[data-local-play]');
        if (play) {
          const hash = play.dataset.localPlay;
          const index = (ctx.list || []).findIndex(function (item) { return item.hash === hash; });
          // Spotify：卡片播放键就地播 / 暂停（同曲不重播），不弹全屏播放页；
          // 底部迷你条接管后续控制，点迷你条才进播放页。
          if (index >= 0) ML.playQueue(ctx.list, index);
          return;
        }
        const open = event.target.closest('[data-local-open]');
        if (open) {
          const item = (ctx.items || []).find(function (entry) { return entry.hash === open.dataset.localOpen; });
          if (!item) return;
          if (ctx.onOpenDetail) ctx.onOpenDetail(item);
          else {
            const index = (ctx.list || []).findIndex(function (entry) { return entry.hash === item.hash; });
            if (index >= 0) openPlayer(ctx.list, index);
          }
          return;
        }
        const remove = event.target.closest('[data-local-remove]');
        if (remove) removeLocalTrack(remove.dataset.localRemove, ctx);
      });
    }
  }

  function bindLocalToolbar(el, opts) {
    const importButton = el.querySelector('[data-local-import]');
    if (importButton) importButton.addEventListener('click', function () { startImport(opts); });
    const syncButton = el.querySelector('[data-local-sync]');
    if (syncButton) syncButton.addEventListener('click', function () { openSyncPanel(opts); });
  }

  function localStatus(text, isError) {
    if (!localViewCtx) return;
    const node = localViewCtx.el.querySelector('[data-local-status]');
    if (!node) return;
    node.hidden = !text;
    node.textContent = text || '';
    node.classList.toggle('is-error', !!isError);
  }

  async function fillLocalCovers(el, list) {
    for (const item of list) {
      const img = el.querySelector('[data-cover-img="' + item.hash + '"]');
      if (!img) continue;
      const src = await ML.coverSrc(item);
      if (src && img.isConnected) {
        img.src = src;
        img.hidden = false;
        const fallback = img.parentNode.querySelector('.movie-poster-fallback');
        if (fallback) fallback.hidden = true;
        const poster = img.closest('.movie-poster');
        if (poster) poster.classList.remove('is-plain');
      }
    }
  }

  async function markLocalPresence(el, list) {
    await ML.listPresent(false);
    for (const item of list) {
      // 视图已重渲染（换库 / 换 MD / 匹配回填）：本轮结果作废，不写新卡片。
      if (!localViewCtx || localViewCtx.el !== el || localViewCtx.list !== list) return;
      const node = el.querySelector('[data-file-state="' + item.hash + '"]');
      if (!node || !node.isConnected) continue;
      const has = await ML.hasFile(item.hash + '.' + item.ext);
      if (!localViewCtx || localViewCtx.list !== list) return;
      node.textContent = has ? '' : '本机没有音频文件 · 可在「同步」里从其他设备拉取';
      node.classList.toggle('is-missing', !has);
      const card = node.closest('.local-card');
      if (card) card.classList.toggle('is-missing', !has);
    }
  }

  /* ---------------- 导入 ---------------- */

  let importInput = null;
  function startImport(opts) {
    if (!importInput) {
      importInput = document.createElement('input');
      importInput.type = 'file';
      importInput.multiple = true;
      importInput.accept = '.mp3,.m4a,.aac,.flac,.ogg,.opus,.wav,.webm,audio/*';
      importInput.hidden = true;
      document.body.appendChild(importInput);
    }
    importInput.onchange = function () {
      const files = Array.from(importInput.files || []);
      importInput.value = '';
      if (files.length) runImport(files, opts);
    };
    importInput.click();
  }

  async function runImport(files, opts) {
    const known = new Set((opts.items || []).map(function (item) { return item.hash; }));
    localStatus('正在导入 0 / ' + files.length + ' …');
    let result;
    try {
      result = await ML.importFiles(files, known, function (done, total, label) {
        localStatus('正在导入 ' + done + ' / ' + total + (label ? ' · ' + label : '') + ' …');
      });
    } catch (err) {
      localStatus('导入失败：' + (err && err.message ? err.message : '存储不可用'), true);
      return;
    }
    // 入库前按当前库再查重：两轮导入并发时各自的 known 集合是旧快照，
    // 同一文件会被推进库两次（重复卡片）。这里以入库瞬间的库为准。
    const existed = new Set(opts.items.map(function (entry) { return entry.hash; }));
    let dupExtra = 0;
    result.added.forEach(function (item) {
      if (existed.has(item.hash)) { dupExtra += 1; return; }
      existed.add(item.hash);
      if (!item.added) {
        const now = new Date();
        item.added = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0') +
          '-' + String(now.getDate()).padStart(2, '0');
      }
      opts.items.push(item);
    });
    const addedCount = result.added.length - dupExtra;
    let note = '导入完成：新增 ' + addedCount + ' 首';
    const dupTotal = result.dup + dupExtra;
    if (dupTotal) note += ' · 重复跳过 ' + dupTotal + ' 首';
    if (result.failed.length) {
      note += ' · 失败 ' + result.failed.length + ' 首（' +
        result.failed.slice(0, 3).map(function (f) { return f.name + '：' + f.error; }).join('；') + '）';
    }
    localStatus(note, result.failed.length > 0 && !addedCount);
    if (addedCount && opts.onChanged) opts.onChanged();
    else if (localViewCtx) renderLocalView(localViewCtx.el, localViewCtx);
  }

  async function removeLocalTrack(hash, opts) {
    const item = (opts.items || []).find(function (entry) { return entry.hash === hash; });
    if (!item) return;
    if (!root.confirm('从库中移除《' + item.title + '》？\n元数据会从 MD 删除（所有设备生效），本机音频文件一并删除。')) return;
    const index = opts.items.indexOf(item);
    if (index >= 0) opts.items.splice(index, 1);
    await ML.deleteFile(item.hash + '.' + item.ext);
    if (item.cover) await ML.deleteFile(item.cover);
    ML.pruneQueue(new Set(opts.items.map(function (entry) { return entry.hash; })));
    if (opts.onChanged) opts.onChanged();
    if (localViewCtx) renderLocalView(localViewCtx.el, localViewCtx);
  }

  /* ---------------- 同步 / 释放面板 ---------------- */

  function openSyncPanel(opts) {
    if (document.querySelector('.local-sync-overlay')) return;
    const overlay = document.createElement('div');
    overlay.className = 'local-sync-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', '音乐库同步与空间释放');
    const peers = ML.peers();
    overlay.innerHTML =
      '<div class="local-sync-panel">' +
      '<div class="local-sync-head"><h3>音乐库同步</h3>' +
      '<button type="button" class="expense-close" data-sync-close aria-label="关闭">×</button></div>' +
      '<div class="local-sync-body">' +
      '<section class="local-sync-section"><h4>本机（可被其他设备拉取）</h4>' +
      '<p class="local-sync-info" data-sync-self>正在读取本机配对信息…</p></section>' +
      '<section class="local-sync-section"><h4>从其他设备拉取</h4>' +
      '<p class="local-sync-hint">两台设备连同一个 Wi-Fi，对方开着应用（桌面版 / serve.py / 手机 App）。填对方的地址和配对码，只下载本机缺的歌。</p>' +
      '<div class="local-sync-form">' +
      '<label>对方地址<input type="text" data-peer-address placeholder="192.168.1.5:8766" value="' +
      esc(peers[0] ? peers[0].address : '') + '"></label>' +
      '<label>配对码<input type="text" data-peer-key placeholder="对方的 6 位配对码" value="' +
      esc(peers[0] ? peers[0].key : '') + '"></label>' +
      '<button type="button" class="btn btn-sm btn-primary" data-sync-pull>拉取缺失音频</button>' +
      '</div><p class="local-sync-info" data-sync-pull-status role="status" aria-live="polite"></p></section>' +
      '<section class="local-sync-section"><h4>释放本机空间</h4>' +
      '<p class="local-sync-hint">只删本机音频文件，歌单和标记一个字不动；想听时再从其他设备拉回来。默认只释放确认在其他设备有副本的歌。</p>' +
      '<button type="button" class="btn btn-sm" data-sync-free>一键释放本地音频</button>' +
      '<p class="local-sync-info" data-sync-free-status role="status" aria-live="polite"></p></section>' +
      '</div></div>';
    document.body.appendChild(overlay);

    function close() {
      overlay.remove();
      document.removeEventListener('keydown', onKey);
    }
    function onKey(event) {
      if (event.key === 'Escape') { event.stopPropagation(); close(); }
    }
    document.addEventListener('keydown', onKey);
    overlay.addEventListener('click', function (event) {
      if (event.target === overlay || event.target.closest('[data-sync-close]')) close();
    });

    ML.localInfo().then(function (info) {
      const node = overlay.querySelector('[data-sync-self]');
      if (!node.isConnected) return;
      if (!info || !info.key) {
        node.textContent = '当前环境没有配对服务（GitHub Pages 异机打开时只能看歌单）。本机运行 serve.py 或桌面版 / 手机 App 后可互取。';
        return;
      }
      const addresses = (info.lan || []).join('、') || '未检测到局域网地址';
      node.innerHTML = '地址：<b>' + esc(addresses) + '</b><br>配对码：<b class="local-pair-key">' +
        esc(info.key) + '</b>（告诉另一台设备即可拉取）';
    });

    overlay.querySelector('[data-sync-pull]').addEventListener('click', async function () {
      const address = overlay.querySelector('[data-peer-address]').value.trim();
      const key = overlay.querySelector('[data-peer-key]').value.trim();
      const status = overlay.querySelector('[data-sync-pull-status]');
      if (!address || !key) { status.textContent = '请先填对方地址和配对码。'; return; }
      status.textContent = '正在连接对方设备…';
      try {
        await ML.peerList(address, key);
      } catch (err) {
        status.textContent = '连不上：' + (err && err.message ? err.message : '检查地址 / 配对码 / 是否同一 Wi-Fi');
        return;
      }
      // 只保留最近配对的一台设备：旧配对（尤其是本机自配对）会把
      // 本机文件误算成"其他设备副本"，让释放安全闸失效。
      ML.savePeers([{ address: address, key: key }]);
      const items = opts.items || [];
      status.textContent = '已连接，正在对比缺失文件…';
      const result = await ML.pullMissing(items, address, key, function (done, total) {
        status.textContent = '正在拉取 ' + done + ' / ' + total + ' 个文件…';
      });
      status.textContent = result.total === 0
        ? '本机已是最新，没有缺的音频。'
        : '拉取完成：' + result.pulled + ' 个文件 · ' + fmtSize(result.bytes) +
          (result.failed.length ? ' · 失败 ' + result.failed.length + ' 个' : '');
      if (localViewCtx) renderLocalView(localViewCtx.el, localViewCtx);
    });

    overlay.querySelector('[data-sync-free]').addEventListener('click', async function () {
      const status = overlay.querySelector('[data-sync-free-status]');
      const items = opts.items || [];
      if (!items.length) { status.textContent = '库里还没有歌。'; return; }
      status.textContent = '正在检查哪些歌在其他设备有副本…';
      const present = await ML.listPresent(true);
      const local = items.filter(function (item) { return present.has(item.hash + '.' + item.ext); });
      if (!local.length) { status.textContent = '本机没有可释放的音频文件。'; return; }
      const copies = await ML.remoteCopies(items);
      const safe = local.filter(function (item) { return copies.has(item.hash); });
      const only = local.filter(function (item) { return !copies.has(item.hash); });
      let freed = 0;
      let bytes = 0;
      for (const item of safe) {
        bytes += item.size || 0;
        if (await ML.deleteFile(item.hash + '.' + item.ext)) freed += 1;
      }
      let note = '已释放 ' + freed + ' 首（约 ' + fmtSize(bytes) + '）。歌单与标记未改动。';
      if (only.length) {
        const force = root.confirm('还有 ' + only.length + ' 首只存在本机（其他已配对设备上没有副本）：\n' +
          only.slice(0, 8).map(function (item) { return '· ' + item.title; }).join('\n') +
          (only.length > 8 ? '\n…' : '') + '\n\n释放后这些歌在任何设备都无法播放，除非重新导入。仍要释放吗？');
        if (force) {
          for (const item of only) {
            bytes += item.size || 0;
            if (await ML.deleteFile(item.hash + '.' + item.ext)) freed += 1;
          }
          note = '已释放 ' + freed + ' 首（约 ' + fmtSize(bytes) + '），含唯一副本。歌单与标记未改动。';
        } else {
          note += ' 另有 ' + only.length + ' 首唯一副本已保留。';
        }
      }
      status.textContent = note;
      if (localViewCtx) renderLocalView(localViewCtx.el, localViewCtx);
    });
  }

  /* ---------------- Spotify 式播放页 ---------------- */

  let playerOverlay = null;
  let playerUnsub = null;
  let dragging = false;

  function openPlayer(items, index, keepState) {
    ML.playQueue(items, index, keepState);
    if (playerOverlay) { renderPlayer(); return; }
    playerOverlay = document.createElement('div');
    playerOverlay.className = 'player-overlay';
    playerOverlay.setAttribute('role', 'dialog');
    playerOverlay.setAttribute('aria-modal', 'true');
    playerOverlay.setAttribute('aria-label', '正在播放');
    playerOverlay.innerHTML =
      '<div class="player-bg" aria-hidden="true"></div>' +
      '<div class="player-shell">' +
      '<header class="player-head">' +
      '<button type="button" class="player-back" data-player-close>← 返回音乐页</button>' +
      '<p class="player-kicker">正在播放 · 本地音乐库</p>' +
      '<span class="player-head-spacer"></span>' +
      '</header>' +
      '<div class="player-main">' +
      '<section class="player-now">' +
      '<div class="player-cover" data-player-cover>' +
      '<span class="player-cover-fallback">' + ICONS.note + '</span>' +
      '<img alt="" data-player-cover-img hidden>' +
      '</div>' +
      '<h2 class="player-title" data-player-title>—</h2>' +
      '<p class="player-artist" data-player-artist></p>' +
      '<p class="player-album" data-player-album></p>' +
      '<p class="player-error alert" data-player-error data-variant="danger" role="alert" hidden></p>' +
      '</section>' +
      '<section class="player-queue">' +
      '<h3 class="player-queue-title">播放列表 <span data-queue-count></span></h3>' +
      '<ol class="player-list" data-player-list></ol>' +
      '</section>' +
      '</div>' +
      '<footer class="player-controls">' +
      '<div class="player-progress">' +
      '<span class="player-time" data-time-now>0:00</span>' +
      '<input type="range" data-seek min="0" max="100" step="0.1" value="0" aria-label="播放进度">' +
      '<span class="player-time" data-time-total>0:00</span>' +
      '</div>' +
      '<div class="player-buttons">' +
      '<button type="button" class="player-btn" data-shuffle aria-pressed="false" title="随机播放" aria-label="随机播放">' + ICONS.shuffle + '</button>' +
      '<button type="button" class="player-btn" data-prev title="上一首" aria-label="上一首">' + ICONS.prev + '</button>' +
      '<button type="button" class="player-btn player-play" data-toggle aria-label="播放 / 暂停">' + ICONS.play + '</button>' +
      '<button type="button" class="player-btn" data-next title="下一首" aria-label="下一首">' + ICONS.next + '</button>' +
      '<button type="button" class="player-btn" data-repeat title="循环模式" aria-label="循环模式">' + ICONS.repeat + '<b data-repeat-mode></b></button>' +
      '</div>' +
      '<div class="player-extra">' +
      '<label class="player-rate">倍速<select data-rate aria-label="播放倍速">' +
      ML.RATES.map(function (rate) {
        return '<option value="' + rate + '">' + rate + '×</option>';
      }).join('') + '</select></label>' +
      '<button type="button" class="player-btn player-reverse" data-reverse aria-pressed="false" title="倒放">倒放</button>' +
      '<label class="player-volume">音量<input type="range" data-volume min="0" max="1" step="0.02" aria-label="音量"></label>' +
      '<span class="player-keys-hint">空格 播放/暂停 · ←/→ 快退/快进 5 秒 · ↑/↓ 音量</span>' +
      '</div>' +
      '</footer>' +
      '</div>';
    document.body.appendChild(playerOverlay);
    document.body.classList.add('modal-open');

    const seek = playerOverlay.querySelector('[data-seek]');
    seek.addEventListener('pointerdown', function () { dragging = true; });
    seek.addEventListener('input', function () {
      // 拖动时只预览时间，不逐帧 seek（音频会咔哒作响）；松手才真正跳转。
      const t = playerOverlay && playerOverlay.querySelector('[data-time-now]');
      if (t) t.textContent = fmtTime(Number(seek.value));
      seek.style.setProperty('--fill',
        (Number(seek.max) ? (Number(seek.value) / Number(seek.max)) * 100 : 0) + '%');
    });
    const commitSeek = function () {
      if (!dragging) return;
      dragging = false;
      ML.seek(Number(seek.value));
    };
    seek.addEventListener('pointerup', commitSeek);
    seek.addEventListener('pointercancel', commitSeek);
    seek.addEventListener('change', commitSeek);
    const volume = playerOverlay.querySelector('[data-volume]');
    volume.addEventListener('input', function () { ML.setVolume(Number(volume.value)); });
    playerOverlay.querySelector('[data-rate]').addEventListener('change', function (event) {
      ML.setRate(Number(event.target.value));
    });
    playerOverlay.querySelector('[data-toggle]').addEventListener('click', function () { ML.toggle(); });
    playerOverlay.querySelector('[data-prev]').addEventListener('click', function () { ML.prev(); });
    playerOverlay.querySelector('[data-next]').addEventListener('click', function () { ML.next(); });
    playerOverlay.querySelector('[data-shuffle]').addEventListener('click', function () { ML.toggleShuffle(); });
    playerOverlay.querySelector('[data-repeat]').addEventListener('click', function () { ML.cycleRepeat(); });
    playerOverlay.querySelector('[data-reverse]').addEventListener('click', function () { ML.toggleReverse(); });
    playerOverlay.querySelector('[data-player-close]').addEventListener('click', closePlayer);
    playerOverlay.querySelector('[data-player-list]').addEventListener('click', function (event) {
      const row = event.target.closest('[data-queue-index]');
      if (row) ML.playAt(Number(row.dataset.queueIndex));
    });
    document.addEventListener('keydown', onPlayerKey);
    playerUnsub = ML.onChange(renderPlayer);
    renderPlayer();
    playerOverlay.querySelector('[data-player-close]').focus();
  }

  function onPlayerKey(event) {
    if (!playerOverlay) return;
    const tag = (event.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'select' || tag === 'textarea') {
      if (event.key === 'Escape') closePlayer();
      return;
    }
    if (event.key === 'Escape') { event.preventDefault(); closePlayer(); return; }
    if (event.key === ' ' || event.code === 'Space') { event.preventDefault(); ML.toggle(); return; }
    if (event.key === 'ArrowLeft') { event.preventDefault(); ML.seekBy(-5); return; }
    if (event.key === 'ArrowRight') { event.preventDefault(); ML.seekBy(5); return; }
    if (event.key === 'ArrowUp') { event.preventDefault(); ML.setVolume(ML.player.volume + 0.05); return; }
    if (event.key === 'ArrowDown') { event.preventDefault(); ML.setVolume(ML.player.volume - 0.05); }
  }

  function closePlayer() {
    if (!playerOverlay) return;
    playerOverlay.remove();
    playerOverlay = null;
    if (playerUnsub) { playerUnsub(); playerUnsub = null; }
    document.removeEventListener('keydown', onPlayerKey);
    if (!document.querySelector('.expense-modal')) document.body.classList.remove('modal-open');
    renderMiniBar();
  }

  let coverFor = '';
  function renderPlayer() {
    if (!playerOverlay) return;
    const p = ML.player;
    const item = ML.currentItem();
    const q = function (sel) { return playerOverlay.querySelector(sel); };
    q('[data-player-title]').textContent = item ? item.title : '—';
    q('[data-player-artist]').textContent = item ? (item.artist || '未知歌手') : '';
    q('[data-player-album]').textContent = item
      ? [item.album, item.year].filter(Boolean).join(' · ') : '';
    const error = q('[data-player-error]');
    error.hidden = !p.error;
    error.textContent = p.error || '';
    const toggle = q('[data-toggle]');
    toggle.innerHTML = p.loading ? '<span class="player-spinner"></span>' : (p.playing ? ICONS.pause : ICONS.play);
    toggle.setAttribute('aria-label', p.playing ? '暂停' : '播放');
    const seek = q('[data-seek]');
    seek.max = String(Math.max(1, p.duration || (item && item.duration) || 1));
    if (!dragging) {
      seek.value = String(p.position || 0);
      seek.style.setProperty('--fill', (p.duration ? (p.position / p.duration) * 100 : 0) + '%');
      q('[data-time-now]').textContent = fmtTime(p.position);
    }
    q('[data-time-total]').textContent = fmtTime(p.duration || (item && item.duration) || 0);
    q('[data-rate]').value = String(p.rate);
    const shuffle = q('[data-shuffle]');
    shuffle.classList.toggle('is-on', p.shuffle);
    shuffle.setAttribute('aria-pressed', String(p.shuffle));
    const repeat = q('[data-repeat]');
    repeat.classList.toggle('is-on', p.repeat !== 'off');
    q('[data-repeat-mode]').textContent = p.repeat === 'one' ? '1' : '';
    repeat.title = p.repeat === 'all' ? '列表循环' : p.repeat === 'one' ? '单曲循环' : '不循环';
    const reverse = q('[data-reverse]');
    reverse.classList.toggle('is-on', p.reverse);
    reverse.setAttribute('aria-pressed', String(p.reverse));
    q('[data-volume]').value = String(p.volume);
    q('[data-queue-count]').textContent = '· ' + p.queue.length + ' 首';

    const list = q('[data-player-list]');
    const signature = p.queue.map(function (entry) { return entry.hash; }).join(',') + '|' + p.index + '|' + p.playing;
    if (list.dataset.signature !== signature) {
      list.dataset.signature = signature;
      list.innerHTML = p.queue.map(function (entry, index) {
        const current = index === p.index;
        return '<li class="player-row' + (current ? ' is-current' : '') + '">' +
          '<button type="button" class="player-row-btn" data-queue-index="' + index + '">' +
          '<span class="player-row-no">' + (current && p.playing ? '♪' : index + 1) + '</span>' +
          '<span class="player-row-main"><b>' + esc(entry.title) + '</b>' +
          '<small>' + esc(entry.artist || '未知歌手') + '</small></span>' +
          '<span class="player-row-album">' + esc(entry.album || '') + '</span>' +
          '<span class="player-row-time">' + esc(fmtTime(entry.duration)) + '</span>' +
          '</button></li>';
      }).join('');
      const currentRow = list.querySelector('.is-current');
      if (currentRow) currentRow.scrollIntoView({ block: 'nearest' });
    }

    if (item && item.hash !== coverFor) {
      coverFor = item.hash;
      const img = q('[data-player-cover-img]');
      const fallback = q('.player-cover-fallback');
      const bg = q('.player-bg');
      img.hidden = true;
      fallback.hidden = false;
      bg.style.backgroundImage = '';
      if (item.cover || item.coverUrl) {
        ML.coverSrc(item).then(function (src) {
          if (!src || !playerOverlay || coverFor !== item.hash) return;
          img.src = src;
          img.hidden = false;
          fallback.hidden = true;
          // src 可能来自 MD 里的外链，JSON.stringify 转义后再进 url()，防 CSS 注入。
          bg.style.backgroundImage = 'url(' + JSON.stringify(src) + ')';
        });
      }
    }
    renderMiniBar();
    syncCardState();
  }

  /* 卡片播放键 / 高亮跟随引擎状态就地更新，不整页重渲染（滚动位置不丢）。 */
  function syncCardState() {
    if (!localViewCtx || !localViewCtx.el.isConnected) return;
    const cur = ML.currentItem();
    const hash = cur ? cur.hash : '';
    const playing = ML.player.playing;
    localViewCtx.el.querySelectorAll('.local-card').forEach(function (card) {
      const isCur = card.dataset.hash === hash;
      card.classList.toggle('is-playing', isCur);
      const btn = card.querySelector('[data-local-play]');
      if (!btn) return;
      const active = isCur && playing;
      if (btn.dataset.playIcon !== (active ? 'pause' : 'play')) {
        btn.dataset.playIcon = active ? 'pause' : 'play';
        btn.innerHTML = active ? ICONS.pause : ICONS.play;
        btn.setAttribute('aria-pressed', String(active));
        const title = (localViewCtx.items || []).find(function (entry) {
          return entry.hash === card.dataset.hash;
        });
        btn.setAttribute('aria-label', (active ? '暂停' : '播放') +
          '《' + (title ? title.title : '') + '》');
      }
    });
  }
  ML.onChange(syncCardState);

  /* ---------------- 迷你播放条（可拖动 / 缩小成音符圆圈 / 关闭退出播放） ---------------- */

  const MINI_KEY = 'life.music.minibar';
  let miniBar = null;
  let miniUnsub = null;
  let miniDrag = null;
  let miniSuppressClick = false;

  function miniPrefs() {
    try { return JSON.parse(localStorage.getItem(MINI_KEY) || '{}') || {}; }
    catch (err) { return {}; }
  }

  function saveMiniPrefs(patch) {
    try {
      localStorage.setItem(MINI_KEY, JSON.stringify(Object.assign(miniPrefs(), patch)));
    } catch (err) { /* 隐私模式 */ }
  }

  /* 只在用户拖过（is-placed）后生效：把条 clamp 回视口内。 */
  function clampMini() {
    if (!miniBar || miniBar.hidden || !miniBar.classList.contains('is-placed')) return;
    const rect = miniBar.getBoundingClientRect();
    const x = Math.min(Math.max(rect.left, 8), Math.max(8, window.innerWidth - rect.width - 8));
    const y = Math.min(Math.max(rect.top, 8), Math.max(8, window.innerHeight - rect.height - 8));
    if (x !== rect.left) miniBar.style.left = x + 'px';
    if (y !== rect.top) miniBar.style.top = y + 'px';
  }

  function placeMini(x, y) {
    miniBar.classList.add('is-placed');
    miniBar.style.left = x + 'px';
    miniBar.style.top = y + 'px';
    clampMini();
  }

  function setMiniDot(dot) {
    if (!miniBar) return;
    miniBar.classList.toggle('is-dot', dot);
    saveMiniPrefs({ dot: dot });
    clampMini();
  }

  function mountMiniBar() {
    if (miniBar) return;
    miniBar = document.createElement('div');
    miniBar.className = 'player-mini';
    miniBar.hidden = true;
    miniBar.innerHTML =
      '<div class="player-mini-body">' +
      '<button type="button" class="player-mini-main" data-mini-open aria-label="打开播放页">' +
      '<span class="player-mini-cover" data-mini-cover>' + ICONS.note + '</span>' +
      '<span class="player-mini-text"><b data-mini-title>—</b><small data-mini-artist></small></span>' +
      '</button>' +
      '<button type="button" class="player-mini-btn" data-mini-toggle aria-label="播放 / 暂停">' + ICONS.play + '</button>' +
      '<button type="button" class="player-mini-btn" data-mini-next aria-label="下一首">' + ICONS.next + '</button>' +
      '<span class="player-mini-actions">' +
      '<button type="button" class="player-mini-tool" data-mini-shrink title="缩小为小圆圈" aria-label="缩小为小圆圈">' + ICONS.shrink + '</button>' +
      '<button type="button" class="player-mini-tool" data-mini-close title="停止播放并关闭" aria-label="停止播放并关闭">×</button>' +
      '</span>' +
      '<span class="player-mini-progress" data-mini-progress></span>' +
      '</div>' +
      '<button type="button" class="player-mini-dot" data-mini-expand aria-label="展开播放条">' + ICONS.note + '</button>';
    document.body.appendChild(miniBar);
    miniBar.querySelector('[data-mini-open]').addEventListener('click', function () {
      const p = ML.player;
      // 只展示播放页：继续当前播放 / 暂停状态，绝不重启当前曲。
      if (p.queue.length) openPlayer(p.queue, Math.max(0, p.index), true);
    });
    miniBar.querySelector('[data-mini-toggle]').addEventListener('click', function () { ML.toggle(); });
    miniBar.querySelector('[data-mini-next]').addEventListener('click', function () { ML.next(); });
    miniBar.querySelector('[data-mini-shrink]').addEventListener('click', function () { setMiniDot(true); });
    miniBar.querySelector('[data-mini-expand]').addEventListener('click', function () { setMiniDot(false); });
    miniBar.querySelector('[data-mini-close]').addEventListener('click', function () {
      setMiniDot(false); // 下次播放从完整条开始
      ML.stop();         // 清队列并停播：退出播放状态，条随 currentItem 清空自动隐藏
    });

    // 拖动：主区 / 圆点按下后位移超过阈值才算拖动，控制键不受影响。
    miniBar.addEventListener('pointerdown', function (event) {
      miniSuppressClick = false;
      if (event.button) return;
      const btn = event.target.closest('button');
      if (btn && !btn.hasAttribute('data-mini-open') && !btn.hasAttribute('data-mini-expand')) return;
      const rect = miniBar.getBoundingClientRect();
      miniDrag = { id: event.pointerId, sx: event.clientX, sy: event.clientY, ox: rect.left, oy: rect.top, moved: false };
    });
    miniBar.addEventListener('pointermove', function (event) {
      if (!miniDrag || event.pointerId !== miniDrag.id) return;
      const dx = event.clientX - miniDrag.sx;
      const dy = event.clientY - miniDrag.sy;
      if (!miniDrag.moved && Math.abs(dx) < 6 && Math.abs(dy) < 6) return;
      if (!miniDrag.moved) {
        // 确定是拖动才捕获指针：过早 capture 会把 click 目标改写成容器，
        // 普通点击（打开播放页 / 展开圆圈）就再也到不了按钮。
        try { miniBar.setPointerCapture(event.pointerId); } catch (err) { /* 旧 WebView */ }
      }
      miniDrag.moved = true;
      miniBar.classList.add('is-dragging');
      placeMini(miniDrag.ox + dx, miniDrag.oy + dy);
    });
    function endMiniDrag(event) {
      if (!miniDrag || event.pointerId !== miniDrag.id) return;
      if (miniDrag.moved) {
        miniSuppressClick = true;
        const rect = miniBar.getBoundingClientRect();
        saveMiniPrefs({ x: Math.round(rect.left), y: Math.round(rect.top) });
      }
      miniDrag = null;
      miniBar.classList.remove('is-dragging');
    }
    miniBar.addEventListener('pointerup', endMiniDrag);
    miniBar.addEventListener('pointercancel', endMiniDrag);
    // 拖动结束吞掉随之而来的合成 click，避免误开播放页 / 误展开圆点。
    miniBar.addEventListener('click', function (event) {
      if (!miniSuppressClick) return;
      miniSuppressClick = false;
      event.preventDefault();
      event.stopPropagation();
    }, true);
    window.addEventListener('resize', clampMini);

    const saved = miniPrefs();
    if (saved.dot) miniBar.classList.add('is-dot');
    if (typeof saved.x === 'number' && typeof saved.y === 'number') {
      miniBar.classList.add('is-placed');
      miniBar.style.left = saved.x + 'px';
      miniBar.style.top = saved.y + 'px';
    }
    miniUnsub = ML.onChange(renderMiniBar);
    renderMiniBar();
  }

  function renderMiniBar() {
    if (!miniBar) return;
    const p = ML.player;
    const item = ML.currentItem();
    // Spotify：迷你条常驻——音乐页里也保留播放条，控制随手可及。
    const show = !!item && !playerOverlay;
    miniBar.hidden = !show;
    if (!show) return;
    miniBar.querySelector('[data-mini-title]').textContent = item.title;
    miniBar.querySelector('[data-mini-artist]').textContent = item.artist || '未知歌手';
    miniBar.querySelector('[data-mini-toggle]').innerHTML = p.playing ? ICONS.pause : ICONS.play;
    miniBar.querySelector('[data-mini-progress]').style.width =
      (p.duration ? (p.position / p.duration) * 100 : 0) + '%';
    miniBar.querySelector('[data-mini-expand]').setAttribute('aria-label', '展开播放条 · ' + item.title);
    const cover = miniBar.querySelector('[data-mini-cover]');
    if (cover.dataset.hash !== item.hash) {
      cover.dataset.hash = item.hash;
      cover.innerHTML = ICONS.note;
      if (item.cover || item.coverUrl) {
        ML.coverSrc(item).then(function (src) {
          if (src && cover.dataset.hash === item.hash) {
            const img = document.createElement('img');
            img.src = src;
            img.alt = '';
            cover.replaceChildren(img);
          }
        });
      }
    }
    clampMini();
  }

  root.MusicPlayerUI = {
    renderLocalView: renderLocalView,
    openPlayer: openPlayer,
    closePlayer: closePlayer,
    mountMiniBar: mountMiniBar,
    isPlayerOpen: function () { return !!playerOverlay; }
  };
})(typeof window !== 'undefined' ? window : null);

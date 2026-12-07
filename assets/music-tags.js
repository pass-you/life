/* music-tags.js —— 本地音频标签解析（纯标准 JS，零依赖）
 *
 * 从用户导入的音频文件里读出 歌名 / 歌手 / 专辑 / 年份 / 内嵌封面：
 *   MP3  → ID3v2.2/2.3/2.4（TIT2/TPE1/TALB/TYER/TDRC/APIC），ID3v1 兜底
 *   M4A/MP4 → ilst 原子（©nam/©ART/©alb/©day/covr）
 *   FLAC → VORBIS_COMMENT + PICTURE 元数据块
 *   OGG/Opus → 注释头（vorbis comment / OpusTags）
 *   WAV 等无标签格式 → 返回空，由调用方用文件名兜底
 * 只读文件头部（必要时补读尾部找 MP4 moov），不解码音频；时长交给 <audio> 元数据。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.MusicTags = api;
})(typeof window !== 'undefined' ? window : null, function () {
  'use strict';

  const HEAD_BYTES = 8 * 1024 * 1024;
  const TAIL_BYTES = 8 * 1024 * 1024;

  function latin1(bytes, start, end) {
    let out = '';
    for (let i = start; i < end; i += 1) out += String.fromCharCode(bytes[i]);
    return out;
  }

  function decodeText(bytes, encoding) {
    // ID3 文本编码：0 latin1，1 UTF-16 带 BOM，2 UTF-16BE，3 UTF-8
    try {
      if (encoding === 0) return latin1(bytes, 0, bytes.length).replace(/\0+$/, '');
      if (encoding === 1) {
        if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
          return new TextDecoder('utf-16le').decode(bytes.subarray(2)).replace(/\0+$/, '');
        }
        if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
          return new TextDecoder('utf-16be').decode(bytes.subarray(2)).replace(/\0+$/, '');
        }
        return new TextDecoder('utf-16le').decode(bytes).replace(/\0+$/, '');
      }
      if (encoding === 2) return new TextDecoder('utf-16be').decode(bytes).replace(/\0+$/, '');
      return new TextDecoder('utf-8').decode(bytes).replace(/\0+$/, '');
    } catch (err) {
      return '';
    }
  }

  function be32(b, p) {
    return ((b[p] << 24) | (b[p + 1] << 16) | (b[p + 2] << 8) | b[p + 3]) >>> 0;
  }
  function le32(b, p) {
    return (b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24)) >>> 0;
  }
  function synchsafe(b, p) {
    return ((b[p] & 0x7f) << 21) | ((b[p + 1] & 0x7f) << 14) |
      ((b[p + 2] & 0x7f) << 7) | (b[p + 3] & 0x7f);
  }

  function yearOf(value) {
    const match = /(\d{4})/.exec(String(value || ''));
    if (!match) return '';
    const y = Number(match[1]);
    return y >= 1000 && y <= 2999 ? String(y) : '';
  }

  function pictureBlob(bytes, mime) {
    if (!bytes || !bytes.length) return null;
    const type = /^image\/[a-z0-9.+-]+$/i.test(mime || '') ? mime : 'image/jpeg';
    return new Blob([bytes], { type: type });
  }

  /* ---- ID3v2 ---- */
  function parseId3v2(bytes, out) {
    if (bytes.length < 10 || latin1(bytes, 0, 3) !== 'ID3') return false;
    const version = bytes[3];
    const flags = bytes[5];
    const tagSize = synchsafe(bytes, 6);
    let pos = 10;
    const end = Math.min(10 + tagSize, bytes.length);
    if (flags & 0x40) { // 扩展头
      const extSize = version === 4 ? synchsafe(bytes, pos) : be32(bytes, pos) + 4;
      pos += extSize;
    }
    const idLen = version === 2 ? 3 : 4;
    const headLen = version === 2 ? 6 : 10;
    while (pos + headLen <= end) {
      const id = latin1(bytes, pos, pos + idLen);
      if (!/^[A-Z0-9]{3,4}$/.test(id)) break;
      let size;
      if (version === 2) {
        size = (bytes[pos + 3] << 16) | (bytes[pos + 4] << 8) | bytes[pos + 5];
      } else if (version === 4) {
        size = synchsafe(bytes, pos + 4);
      } else {
        size = be32(bytes, pos + 4);
      }
      const body = pos + headLen;
      if (size <= 0 || body + size > end) break;
      const data = bytes.subarray(body, body + size);
      const map2 = { TT2: 'title', TP1: 'artist', TAL: 'album', TYE: 'year' };
      const key = version === 2 ? map2[id]
        : id === 'TIT2' ? 'title'
        : id === 'TPE1' ? 'artist'
        : id === 'TALB' ? 'album'
        : (id === 'TYER' || id === 'TDRC') ? 'year' : null;
      if (key && data.length > 1) {
        const text = decodeText(data.subarray(1), data[0]).trim();
        if (text && !out[key]) out[key] = key === 'year' ? yearOf(text) : text;
      } else if ((id === 'APIC' || id === 'PIC') && !out.cover) {
        let p = 1;
        let mime;
        if (version === 2) {
          mime = 'image/' + latin1(data, p, p + 3).toLowerCase().replace('jpg', 'jpeg');
          p += 3;
        } else {
          let z = p;
          while (z < data.length && data[z]) z += 1;
          mime = latin1(data, p, z);
          p = z + 1;
        }
        p += 1; // 图片类型
        const encoding = data[0];
        const term = (encoding === 1 || encoding === 2) ? 2 : 1;
        while (p < data.length) {
          if (term === 1 && data[p] === 0) { p += 1; break; }
          if (term === 2 && data[p] === 0 && data[p + 1] === 0) { p += 2; break; }
          p += term;
        }
        if (p < data.length) out.cover = pictureBlob(data.subarray(p), mime);
      }
      pos = body + size;
    }
    return true;
  }

  function parseId3v1(fileBytes, out) {
    // 调用方传入文件最后 128 字节
    if (fileBytes.length < 128 || latin1(fileBytes, 0, 3) !== 'TAG') return;
    const field = function (start, len) {
      return decodeText(fileBytes.subarray(start, start + len), 0).trim();
    };
    if (!out.title) out.title = field(3, 30);
    if (!out.artist) out.artist = field(33, 30);
    if (!out.album) out.album = field(63, 30);
    if (!out.year) out.year = yearOf(field(93, 4));
  }

  /* ---- FLAC ---- */
  function parseFlac(bytes, out) {
    if (bytes.length < 8 || latin1(bytes, 0, 4) !== 'fLaC') return false;
    let pos = 4;
    while (pos + 4 <= bytes.length) {
      const header = bytes[pos];
      const last = header & 0x80;
      const type = header & 0x7f;
      const size = (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3];
      const body = pos + 4;
      if (body + size > bytes.length) break;
      if (type === 4) parseVorbisComment(bytes.subarray(body, body + size), out);
      else if (type === 6 && !out.cover) {
        let p = body + 4; // 图片类型
        const mimeLen = be32(bytes, p); p += 4;
        const mime = latin1(bytes, p, p + mimeLen); p += mimeLen;
        const descLen = be32(bytes, p); p += 4 + descLen;
        p += 16; // 宽/高/色深/索引色
        const dataLen = be32(bytes, p); p += 4;
        if (p + dataLen <= body + size) out.cover = pictureBlob(bytes.subarray(p, p + dataLen), mime);
      }
      pos = body + size;
      if (last) break;
    }
    return true;
  }

  function parseVorbisComment(data, out) {
    if (data.length < 8) return;
    let p = 0;
    const vendorLen = le32(data, p); p += 4 + vendorLen;
    if (p + 4 > data.length) return;
    const count = le32(data, p); p += 4;
    for (let i = 0; i < count && p + 4 <= data.length; i += 1) {
      const len = le32(data, p); p += 4;
      if (p + len > data.length) break;
      const text = new TextDecoder('utf-8').decode(data.subarray(p, p + len));
      p += len;
      const eq = text.indexOf('=');
      if (eq < 0) continue;
      const key = text.slice(0, eq).toUpperCase();
      const value = text.slice(eq + 1).trim();
      if (!value) continue;
      if (key === 'TITLE' && !out.title) out.title = value;
      else if (key === 'ARTIST' && !out.artist) out.artist = value;
      else if (key === 'ALBUM' && !out.album) out.album = value;
      else if ((key === 'DATE' || key === 'YEAR') && !out.year) out.year = yearOf(value);
      else if (key === 'METADATA_BLOCK_PICTURE' && !out.cover) {
        try {
          const raw = Uint8Array.from(atob(value), function (ch) { return ch.charCodeAt(0); });
          let q = 4;
          const mimeLen = be32(raw, q); q += 4;
          const mime = latin1(raw, q, q + mimeLen); q += mimeLen;
          const descLen = be32(raw, q); q += 4 + descLen + 16;
          const dataLen = be32(raw, q); q += 4;
          if (q + dataLen <= raw.length) out.cover = pictureBlob(raw.subarray(q, q + dataLen), mime);
        } catch (err) { /* 封面损坏忽略 */ }
      }
    }
  }

  /* ---- OGG（vorbis / opus 注释头） ---- */
  function parseOgg(bytes, out) {
    if (bytes.length < 4 || latin1(bytes, 0, 4) !== 'OggS') return false;
    const limit = Math.min(bytes.length, 256 * 1024);
    const markers = ['\x03vorbis', 'OpusTags'];
    for (let m = 0; m < markers.length; m += 1) {
      const marker = markers[m];
      for (let i = 0; i + marker.length < limit; i += 1) {
        let hit = true;
        for (let j = 0; j < marker.length; j += 1) {
          if (bytes[i + j] !== marker.charCodeAt(j)) { hit = false; break; }
        }
        if (hit) {
          parseVorbisComment(bytes.subarray(i + marker.length), out);
          return true;
        }
      }
    }
    return true;
  }

  /* ---- MP4 / M4A ---- */
  function findBox(bytes, start, end, name) {
    let pos = start;
    while (pos + 8 <= end) {
      let size = be32(bytes, pos);
      const type = latin1(bytes, pos + 4, pos + 8);
      let head = 8;
      if (size === 1) {
        if (pos + 16 > end) return null;
        size = be32(bytes, pos + 8) * 4294967296 + be32(bytes, pos + 12);
        head = 16;
      } else if (size === 0) {
        size = end - pos;
      }
      if (size < head || pos + size > end) return null;
      if (type === name) return { start: pos + head, end: pos + size };
      pos += size;
    }
    return null;
  }

  function parseMp4(bytes, out) {
    if (bytes.length < 12 || latin1(bytes, 4, 8) !== 'ftyp') return false;
    const moov = findBox(bytes, 0, bytes.length, 'moov');
    if (!moov) return true; // moov 在文件尾：调用方补读尾部重试
    const udta = findBox(bytes, moov.start, moov.end, 'udta');
    if (!udta) return true;
    const meta = findBox(bytes, udta.start, udta.end, 'meta');
    if (!meta) return true;
    const ilst = findBox(bytes, meta.start + 4, meta.end, 'ilst');
    if (!ilst) return true;
    let pos = ilst.start;
    while (pos + 8 <= ilst.end) {
      const size = be32(bytes, pos);
      if (size < 8 || pos + size > ilst.end) break;
      const type = latin1(bytes, pos + 4, pos + 8);
      const data = findBox(bytes, pos + 8, pos + size, 'data');
      if (data && data.end - data.start > 8) {
        const flags = be32(bytes, data.start) & 0xffffff;
        const payload = bytes.subarray(data.start + 8, data.end);
        const text = flags === 1 ? new TextDecoder('utf-8').decode(payload).trim() : '';
        if (type === '\xa9nam' && text && !out.title) out.title = text;
        else if ((type === '\xa9ART' || type === 'aART') && text && !out.artist) out.artist = text;
        else if (type === '\xa9alb' && text && !out.album) out.album = text;
        else if (type === '\xa9day' && text && !out.year) out.year = yearOf(text);
        else if (type === 'covr' && !out.cover) {
          out.cover = pictureBlob(payload, flags === 14 ? 'image/png' : 'image/jpeg');
        }
      }
      pos += size;
    }
    return true;
  }

  /* 入口：file 为 Blob/File。返回 {title, artist, album, year, cover}。 */
  async function parse(file) {
    const out = { title: '', artist: '', album: '', year: '', cover: null };
    try {
      const head = new Uint8Array(await file.slice(0, HEAD_BYTES).arrayBuffer());
      const handled = parseId3v2(head, out) || parseFlac(head, out) ||
        parseOgg(head, out) || parseMp4(head, out);
      if (!handled && file.size >= 128) {
        const tail = new Uint8Array(await file.slice(file.size - 128).arrayBuffer());
        parseId3v1(tail, out);
      }
      // MP4 moov 常在 mdat 之后：头部没读到标题时补读尾部。
      if (latin1(head, 4, 8) === 'ftyp' && !out.title && file.size > HEAD_BYTES) {
        const tail = new Uint8Array(await file.slice(Math.max(0, file.size - TAIL_BYTES)).arrayBuffer());
        const moov = findBox(tail, 0, tail.length, 'moov');
        if (moov) {
          const bodyStart = moov.start - 8;
          const chunk = new Uint8Array(12 + moov.end - bodyStart);
          // 拼一个只含 moov 的伪 mp4 让解析器复用（ftyp 占位 + moov 原样）。
          chunk.set(head.subarray(0, 12), 0);
          chunk.set(tail.subarray(bodyStart, moov.end), 12);
          parseMp4(chunk, out);
        }
      }
      if (!out.title && /\.mp3$/i.test(file.name || '') && file.size >= 128) {
        const tail = new Uint8Array(await file.slice(file.size - 128).arrayBuffer());
        parseId3v1(tail, out);
      }
    } catch (err) { /* 标签损坏不拦导入，文件名兜底 */ }
    return out;
  }

  /* 文件名兜底：「歌手 - 歌名」或纯歌名。 */
  function fromFileName(name) {
    const base = String(name || '').replace(/\.[a-z0-9]+$/i, '').replace(/_/g, ' ').trim();
    const parts = base.split(/\s+-\s+/);
    if (parts.length >= 2 && parts[0].trim() && parts.slice(1).join(' - ').trim()) {
      return { title: parts.slice(1).join(' - ').trim(), artist: parts[0].trim() };
    }
    return { title: base || '未命名', artist: '' };
  }

  return { parse: parse, fromFileName: fromFileName };
});

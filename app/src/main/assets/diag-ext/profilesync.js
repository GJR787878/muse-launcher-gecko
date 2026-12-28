// 头像+名称同步隔离世界版（gecko27）：逻辑同源 AccountProfileSyncHelper
// .buildExtractOnlineProfileScript。原脚本经页面 eval 执行，CSP 拦注入时
// window.MusePool 不存在、静默失效；改由 native 下发 profilesync-control，
// 本模块在 content script 隔离世界提取 DOM 头像/名称，经隔离桥
// MusePool.onProfileSync 回传 native handleProfileSyncResult 落盘。
// 全链路 [profilesync] trigger/extract/name/avatarBytes/send/fail。
(function () {
  'use strict';
  var VERSION = '1.2-isolated-video';
  if (window.__museProfileSync && window.__museProfileSync.version === VERSION) return;

  function plog(msg) {
    try {
      if (typeof window.__museDiagLog === 'function') {
        window.__museDiagLog('profilesync', '[profilesync] ' + msg);
      }
    } catch (e) {}
  }
  function send(name, avatarDataUrl, via, extra) {
    dumpCurrentPage('sync-result');
    var obj = {
      name: String(name || '').trim(),
      avatarDataUrl: String(avatarDataUrl || ''),
      via: String(via || '')
    };
    if (extra) {
      if (extra.avatarPending) obj.avatarPending = true;
      if (extra.rect) obj.avatarRect = extra.rect;
    }
    var payload = JSON.stringify(obj);
    plog('stage=send name=' + (name ? String(name).slice(0, 24) : '(empty)') +
      ' avatarBytes~' + Math.round(String(avatarDataUrl || '').length * 3 / 4) +
      ' via=' + (via || '-') +
      (extra && extra.avatarPending ? ' pending=true' : ''));
    try {
      if (window.MusePool && typeof window.MusePool.onProfileSync === 'function') {
        window.MusePool.onProfileSync(payload);
      } else {
        plog('stage=send FAILED MusePool missing');
      }
    } catch (e) { plog('stage=send FAILED ' + (e && e.message)); }
  }
  function cleanCandidateName(raw) {
    if (!raw) return '';
    return String(raw)
      .replace(/(?:空闲中?|正在预热|预热中|思考中|努力工作中|工作中|生成中|连接中|已连接|在线|离线|\bidle\b|warming\s*up|\bthinking\b|\bworking\b|\bgenerating\b|\bconnecting\b|\bonline\b|\boffline\b)/gi, ' ')
      .replace(/[☀-➿⬀-⯿️•●·⚡☀]+/g, ' ')
      .replace(/\s+/g, ' ').trim();
  }
  function isBadName(n) {
    var s = cleanCandidateName(n);
    if (s.length < 1 || s.length > 24) return true;
    if (/^\d+[:：]\d+$/.test(s)) return true;
    return /^(muse|meta|meta\s*ai|meta\s*账户|meta\s*account|通用|设置|settings|general|chat|聊天|免费版|free|pro|plus|upgrade|升级|登录|sign\s*in|log\s*in|you|你)$/i.test(s);
  }
  function isBadImg(u) {
    if (!u) return true;
    var s = String(u);
    return s.indexOf('data:image/svg') === 0 || s.indexOf('favicon') !== -1;
  }
  function isSquareLike(w, h) {
    if (!w || !h) return false;
    return Math.max(w / h, h / w) <= 1.5;
  }
  function findCompanionMedia() {
    var vw = window.innerWidth || 390;
    var els = document.querySelectorAll('img,video,canvas');
    var best = null, bestScore = -1, hiddenBlob = null;
    for (var i = 0; i < els.length; i++) {
      var el = els[i], tag = el.tagName;
      var src = (tag === 'IMG') ? (el.currentSrc || el.src || '') : '';
      if (tag === 'IMG' && (!src || isBadImg(src))) continue;
      if (tag === 'VIDEO' && (el.readyState < 2 || el.videoWidth < 24 || el.videoHeight < 24)) continue;
      if (tag === 'CANVAS' && (el.width < 24 || el.height < 24)) continue;
      var r = el.getBoundingClientRect();
      if (tag === 'IMG' && src.indexOf('blob:') === 0 && el.naturalWidth >= 24 &&
          el.naturalHeight >= 24 && isSquareLike(el.naturalWidth, el.naturalHeight) && !hiddenBlob) {
        hiddenBlob = el;
      }
      if (!r || r.width < 24 || r.height < 24 || r.width > 200 || r.height > 200) continue;
      if (!isSquareLike(r.width, r.height)) continue;
      var cx = r.left + r.width / 2;
      var nearTop = r.top >= -10 && r.top < 260;
      var nearCenter = Math.abs(cx - vw / 2) < vw * 0.32;
      var isBlob = (tag === 'IMG' && src.indexOf('blob:') === 0);
      var inMsg = !!(el.closest && el.closest('[data-message-item="true"]'));
      if (inMsg) continue;
      var score = (nearTop ? 40 : 0) + (nearCenter ? 40 : 0) +
        (isBlob ? 25 : (tag === 'IMG' ? 10 : 5)) +
        (r.width >= 36 && r.width <= 130 ? 15 : 0);
      if (score > bestScore) { bestScore = score; best = el; }
    }
    plog('stage=extract media=' + els.length + ' bestScore=' + bestScore +
      ' hiddenBlob=' + !!hiddenBlob);
    if (bestScore >= 55) return best;
    return hiddenBlob;
  }
  function extractCompanionNameNear(el) {
    if (!el) return '';
    var alt = cleanCandidateName((el.getAttribute && el.getAttribute('alt')) || '');
    if (alt && !isBadName(alt) && !/avatar|profile|头像/i.test(alt)) return alt;
    var ar = el.getBoundingClientRect();
    var cur = el.parentElement;
    for (var depth = 0; depth < 5 && cur && cur !== document.body; depth++) {
      var cr = cur.getBoundingClientRect();
      if (cr && cr.width > 0 && cr.width <= 280 && cr.height <= 240) {
        var leaves = cur.querySelectorAll('span,div,p,strong,b,h1,h2,h3');
        for (var lj = 0; lj < leaves.length; lj++) {
          if (leaves[lj].children && leaves[lj].children.length > 0) continue;
          var lc = cleanCandidateName(leaves[lj].textContent || '');
          if (lc && !isBadName(lc)) return lc;
        }
        var lines = (cur.innerText || '').split(/\r?\n+/);
        for (var li = 0; li < lines.length; li++) {
          var cand = cleanCandidateName(lines[li]);
          if (cand && !isBadName(cand)) return cand;
        }
      }
      cur = cur.parentElement;
    }
    if (ar && ar.width > 0) {
      var acx = ar.left + ar.width / 2;
      var nodes = document.querySelectorAll('span,div,p,button,h1,h2,h3');
      for (var ei = 0; ei < nodes.length; ei++) {
        var nd = nodes[ei];
        if (nd.children && nd.children.length > 2) continue;
        if (nd.closest && nd.closest('[data-message-item="true"]')) continue;
        var er = nd.getBoundingClientRect();
        if (!er || er.width < 8 || er.height < 8 || er.height > 44 || er.width > 220) continue;
        var ecx = er.left + er.width / 2;
        if (Math.abs(ecx - acx) > 90) continue;
        if (er.top < ar.top || er.top > ar.bottom + 54) continue;
        var lines2 = (nd.innerText || '').split(/\r?\n+/);
        for (var j = 0; j < lines2.length; j++) {
          var c2 = cleanCandidateName(lines2[j]);
          if (c2 && !isBadName(c2)) return c2;
        }
      }
    }
    return '';
  }
  function canvasLooksBlank(ctx, w, h) {
    try {
      if (!w || !h) return true;
      var data = ctx.getImageData(0, 0, w, h).data;
      var grid = 16, visible = 0, min = 255, max = 0;
      for (var gy = 0; gy < grid; gy++) {
        for (var gx = 0; gx < grid; gx++) {
          var x = Math.min(w - 1, Math.floor((gx + 0.5) * w / grid));
          var y = Math.min(h - 1, Math.floor((gy + 0.5) * h / grid));
          var i = (y * w + x) * 4;
          var a = data[i + 3];
          if (a > 8) {
            visible++;
            var l = Math.round(0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]);
            if (l < min) min = l;
            if (l > max) max = l;
          }
        }
      }
      if (visible < 4) return true;
      return (max - min) < 4;
    } catch (e) {
      return true;
    }
  }
  function toPngDataUrlFromEl(el) {
    try {
      var tag = el.tagName;
      var w = tag === 'IMG' ? (el.naturalWidth || el.width || 0)
        : (tag === 'VIDEO' ? el.videoWidth : el.width);
      var h = tag === 'IMG' ? (el.naturalHeight || el.height || 0)
        : (tag === 'VIDEO' ? el.videoHeight : el.height);
      if (w < 16 || h < 16) return '';
      var side = Math.min(w, h);
      var sx = Math.max(0, Math.floor((w - side) / 2));
      var sy = Math.max(0, Math.floor((h - side) / 4));
      var sz = Math.min(256, side);
      var c = document.createElement('canvas');
      c.width = sz; c.height = sz;
      var ctx = c.getContext('2d');
      ctx.drawImage(el, sx, sy, side, side, 0, 0, sz, sz);
      if (canvasLooksBlank(ctx, sz, sz)) {
        plog('stage=extract blank-canvas tag=' + tag + ' size=' + sz);
        return '';
      }
      return c.toDataURL('image/png');
    } catch (e) {
      plog('stage=extract canvas FAILED ' + (e && e.message));
      return '';
    }
  }
  function blobToDataUrl(blob) {
    return new Promise(function (res) {
      try {
        var r = new FileReader();
        r.onloadend = function () { res(String(r.result || '')); };
        r.onerror = function () { res(''); };
        r.readAsDataURL(blob);
      } catch (e) { res(''); }
    });
  }
  function findFixedAvatarRoot() {
    var list = [];
    try {
      list = document.querySelectorAll(
        '[class*="status-avatar"] [role="img"][aria-label="Muse虚拟形象"],' +
        '[role="img"][aria-label="Muse虚拟形象"][data-hatch-avatar-interaction="true"]');
    } catch (e) {}
    for (var i = 0; i < list.length; i++) {
      var r = list[i].getBoundingClientRect();
      if (r && r.width >= 24 && r.height >= 24 && r.width <= 400 && r.height <= 400) return list[i];
    }
    try {
      var vids = document.querySelectorAll('[class*="status-avatar"] video[data-hatch-avatar-slot="current"]');
      for (var j = 0; j < vids.length; j++) {
        var rr = vids[j].getBoundingClientRect();
        if (rr && rr.width >= 24 && rr.height >= 24 && rr.width <= 400 && rr.height <= 400) {
          return (vids[j].closest && vids[j].closest('[class*="status-avatar"]')) || vids[j];
        }
      }
    } catch (e2) {}
    return null;
  }
  function findAvatarMediaInRoot(root) {
    if (!root) return null;
    try {
      var v = root.querySelector('video[data-hatch-avatar-slot="current"]')
        || root.querySelector('video[data-hatch-avatar-layer="ready"]')
        || root.querySelector('video');
      if (v) return v;
      return root.querySelector('img') || root.querySelector('canvas');
    } catch (e) { return null; }
  }
  function rectBoxFor(root, el) {
    var target = root || el;
    if (!target) return null;
    try {
      var r = target.getBoundingClientRect();
      if (r && r.width >= 16 && r.height >= 16) {
        return {
          x: Math.round(r.left), y: Math.round(r.top),
          w: Math.round(r.width), h: Math.round(r.height),
          vw: window.innerWidth || 0, vh: window.innerHeight || 0,
          dpr: window.devicePixelRatio || 1
        };
      }
    } catch (e) {}
    return null;
  }
  function fetchVideoDataUrl(src) {
    if (!src) return Promise.reject(new Error('empty-src'));
    function direct() {
      return fetch(src, { credentials: 'include' }).then(function (resp) {
        if (!resp || !resp.ok) throw new Error('http-' + (resp && resp.status));
        return resp.blob();
      }).then(function (b) {
        if (!b || !b.size) throw new Error('empty-blob');
        if (b.size > 8 * 1024 * 1024) throw new Error('too-large-' + b.size);
        return blobToDataUrl(b);
      });
    }
    function pageWorld() {
      if (typeof window.__museFetchVideoDataUrl === 'function') {
        return window.__museFetchVideoDataUrl(src);
      }
      return Promise.reject(new Error('page-fetch-helper-missing'));
    }
    return direct().catch(function (e) {
      plog('stage=video direct-fetch FAILED ' + (e && e.message));
      return pageWorld();
    });
  }
  function sendVideoProfile(name, dataUrl, rect) {
    try {
      var comma = dataUrl.indexOf(',');
      if (comma < 0) throw new Error('not-data-url');
      var head = dataUrl.slice(0, comma), b64 = dataUrl.slice(comma + 1);
      var m = /^data:([^;]*)/i.exec(head);
      var mime = (m && m[1]) ? m[1] : 'video/mp4';
      if (b64.length > 12 * 1024 * 1024) throw new Error('base64-too-large-' + b64.length);
      var token = String(Date.now()) + '-' + Math.floor(Math.random() * 1000000);
      send(name, '', 'video-pending', { avatarPending: true, rect: rect });
      plog('stage=video token=' + token + ' mime=' + mime +
        ' bytes~' + Math.round(b64.length * 3 / 4));
      var chunkSize = 16000;
      var total = Math.max(1, Math.ceil(b64.length / chunkSize));
      for (var i = 0; i < total; i++) {
        if (!window.MusePool || typeof window.MusePool.onProfileVideo !== 'function') {
          plog('stage=video FAILED MusePool.onProfileVideo missing');
          return;
        }
        window.MusePool.onProfileVideo(token, i, total, mime,
          b64.slice(i * chunkSize, (i + 1) * chunkSize));
      }
    } catch (e) {
      plog('stage=video FAILED ' + (e && e.message));
      send(name, '', 'screenshot-fallback', { avatarPending: true, rect: rect });
    }
  }
  function attemptOnce() {
    var root = findFixedAvatarRoot();
    var el = findAvatarMediaInRoot(root);
    var fixed = !!el;
    if (!el) { el = findCompanionMedia(); root = null; }
    if (!el) return Promise.resolve(null);
    var name = extractCompanionNameNear(root || el);
    var box = rectBoxFor(root || el, el);
    var tag = el.tagName;
    if (tag === 'VIDEO') {
      var vsrc = el.currentSrc || el.src || '';
      plog('stage=extract fixed=' + fixed + ' tag=VIDEO name=' + (name || '(empty)') +
        ' srcScheme=' + (String(vsrc).split(':')[0] || '-'));
      if (!vsrc) {
        return Promise.resolve((name || box)
          ? { name: name, dataUrl: '', rect: box, via: 'screenshot-fallback' } : null);
      }
      return fetchVideoDataUrl(vsrc).then(function (vdu) {
        if (vdu && vdu.indexOf('data:') === 0 && vdu.indexOf(';base64,') > 0) {
          plog('stage=extract video-bytes~' + Math.round(vdu.length * 3 / 4));
          return { name: name, videoDataUrl: vdu, rect: box, via: 'video-blob' };
        }
        return { name: name, dataUrl: '', rect: box, via: 'screenshot-fallback' };
      }).catch(function (e) {
        plog('stage=extract video-fetch FAILED ' + (e && e.message));
        return { name: name, dataUrl: '', rect: box, via: 'screenshot-fallback' };
      });
    }
    var dataUrl = toPngDataUrlFromEl(el);
    plog('stage=extract fixed=' + fixed + ' tag=' + tag + ' name=' + (name || '(empty)') +
      ' canvasBytes~' + Math.round(dataUrl.length * 3 / 4));
    if (dataUrl) return Promise.resolve({ name: name, dataUrl: dataUrl, rect: box, via: 'canvas' });
    if (tag === 'IMG') {
      var src = el.currentSrc || el.src || '';
      if (src) {
        return fetch(src, { credentials: 'include' }).then(function (resp) {
          if (!resp || !resp.ok) throw new Error('http-' + (resp && resp.status));
          return resp.blob();
        }).then(function (b) {
          if (!b || b.size === 0 || b.size >= 4 * 1024 * 1024) {
            throw new Error('blob-size-' + (b && b.size));
          }
          return blobToDataUrl(b);
        }).then(function (du) {
          if (du.indexOf('data:image/') === 0) {
            return { name: name, dataUrl: du, rect: box, via: 'fetch' };
          }
          throw new Error('not-image-dataurl');
        }).catch(function (e) {
          plog('stage=extract fetch FAILED ' + (e && e.message));
          return (name || box)
            ? { name: name, dataUrl: '', rect: box, via: 'screenshot-fallback' } : null;
        });
      }
    }
    return Promise.resolve((name || box)
      ? { name: name, dataUrl: '', rect: box, via: 'screenshot-fallback' } : null);
  }

  function rectInfo(el) {
    try {
      var r = el.getBoundingClientRect();
      return { x: Math.round(r.left), y: Math.round(r.top),
        w: Math.round(r.width), h: Math.round(r.height) };
    } catch (e) { return null; }
  }
  function ancestorChain(el, max) {
    var out = [], cur = el;
    for (var i = 0; cur && cur.tagName && i < max; i++, cur = cur.parentElement) {
      var c = '';
      try { c = String(cur.className || '').slice(0, 120); } catch (e) {}
      out.push(cur.tagName.toLowerCase() + (cur.id ? '#' + cur.id : '') +
        (c ? '.' + c.split(/\s+/).slice(0, 4).join('.') : ''));
    }
    return out;
  }
  function mediaSummary(el) {
    var tag = el.tagName;
    var o = { tag: tag, id: el.id || '',
      cls: String(el.className || '').slice(0, 160),
      rect: rectInfo(el), chain: ancestorChain(el, 6),
      outerHTML: String(el.outerHTML || '').slice(0, 1800) };
    try {
      if (tag === 'IMG') {
        o.src = String(el.src || '').slice(0, 600);
        o.currentSrc = String(el.currentSrc || '').slice(0, 600);
        o.naturalWidth = el.naturalWidth || 0;
        o.naturalHeight = el.naturalHeight || 0;
      } else if (tag === 'VIDEO') {
        o.src = String(el.src || '').slice(0, 600);
        o.currentSrc = String(el.currentSrc || '').slice(0, 600);
        o.poster = String(el.poster || '').slice(0, 600);
        o.videoWidth = el.videoWidth || 0;
        o.videoHeight = el.videoHeight || 0;
        o.readyState = el.readyState;
        o.paused = !!el.paused;
        o.autoplay = !!el.autoplay;
        o.loop = !!el.loop;
        o.muted = !!el.muted;
        o.hasSrcObject = !!el.srcObject;
        try {
          o.srcObjectType = el.srcObject
            ? String((el.srcObject.constructor && el.srcObject.constructor.name) || '')
            : '';
        } catch (e2) {}
        o.hasControls = typeof el.controls === 'boolean' ? !!el.controls : undefined;
      } else if (tag === 'CANVAS') {
        o.width = el.width || 0;
        o.height = el.height || 0;
      }
      var cs = window.getComputedStyle ? window.getComputedStyle(el) : null;
      if (cs) o.computedBg = String(cs.backgroundImage || '').slice(0, 300);
    } catch (e) {}
    return o;
  }
  function collectAvatarContainers() {
    var out = [], seen = [];
    function add(selector, limit) {
      var ns;
      try { ns = document.querySelectorAll(selector); } catch (e) { return; }
      for (var i = 0; i < ns.length && out.length < limit; i++) {
        var el = ns[i];
        if (seen.indexOf(el) >= 0) continue;
        seen.push(el);
        out.push({
          selector: selector,
          rect: rectInfo(el),
          text: String(el.innerText || '').slice(0, 300),
          chain: ancestorChain(el, 4),
          outerHTML: String(el.outerHTML || '').slice(0, 20000)
        });
      }
    }
    add('[class*="status-avatar"]', 4);
    if (out.length === 0) add('[class*="avatar"]', 4);
    return out;
  }
  function collectDomMeta(tag) {
    var all = [];
    try { all = document.querySelectorAll('img,video,canvas'); } catch (e) {}
    var media = [];
    for (var i = 0; i < all.length && i < 40; i++) media.push(mediaSummary(all[i]));
    return {
      tag: tag,
      href: String(location.href || ''),
      title: String(document.title || ''),
      readyState: String(document.readyState || ''),
      ua: String(navigator.userAgent || ''),
      viewport: {
        w: window.innerWidth || 0,
        h: window.innerHeight || 0,
        dpr: window.devicePixelRatio || 1
      },
      capturedAt: Date.now(),
      mediaTotal: all.length,
      media: media,
      avatarContainers: collectAvatarContainers()
    };
  }
  function sendDomChunks(dumpId, kind, text) {
    var chunkSize = 12000;
    var total = Math.max(1, Math.ceil(text.length / chunkSize));
    for (var i = 0; i < total; i++) {
      try {
        if (!window.MusePool || typeof window.MusePool.onProfileDom !== 'function') {
          plog('stage=domdump FAILED MusePool.onProfileDom missing');
          return false;
        }
        window.MusePool.onProfileDom(dumpId, kind, i, total,
          text.slice(i * chunkSize, (i + 1) * chunkSize));
      } catch (e) {
        plog('stage=domdump send FAILED ' + (e && e.message));
        return false;
      }
    }
    return true;
  }
  function dumpCurrentPage(tag) {
    try {
      var html = '';
      try {
        html = document.documentElement ? String(document.documentElement.outerHTML || '') : '';
      } catch (e) {}
      var htmlTotal = html.length;
      var maxHtml = 1200000;
      var htmlOut = htmlTotal > maxHtml ? html.slice(0, maxHtml) : html;
      var meta = collectDomMeta(tag);
      meta.htmlTotalLen = htmlTotal;
      meta.htmlSentLen = htmlOut.length;
      meta.htmlTruncated = htmlTotal > maxHtml;
      var dumpId = String(Date.now()) + '-' + Math.floor(Math.random() * 1000000);
      var metaJson = JSON.stringify(meta);
      var okMeta = sendDomChunks(dumpId, 'meta', metaJson);
      var okHtml = sendDomChunks(dumpId, 'html', htmlOut);
      plog('stage=domdump tag=' + tag + ' id=' + dumpId + ' ok=' + (okMeta && okHtml) +
        ' media=' + meta.media.length + '/' + meta.mediaTotal +
        ' containers=' + meta.avatarContainers.length +
        ' metaLen=' + metaJson.length + ' htmlLen=' + htmlOut.length +
        ' htmlTotal=' + htmlTotal + ' truncated=' + meta.htmlTruncated);
    } catch (e) {
      plog('stage=domdump FAILED ' + (e && e.message));
    }
  }

  var running = false;
  function run(source) {
    if (running) { plog('stage=trigger skip already-running source=' + source); return; }
    running = true;
    setTimeout(function () { dumpCurrentPage('t+2200ms'); }, 2200);
    plog('stage=trigger source=' + source + ' top=' + (window === window.top) +
      ' readyState=' + document.readyState);
    var tries = 0;
    function step() {
      attemptOnce().then(function (res) {
        if (res) {
          running = false;
          if (res.videoDataUrl) {
            sendVideoProfile(res.name, res.videoDataUrl, res.rect);
          } else if (res.dataUrl) {
            send(res.name, res.dataUrl, res.via, { rect: res.rect });
          } else if (res.rect) {
            send(res.name, '', res.via || 'screenshot-fallback',
              { avatarPending: true, rect: res.rect });
          } else {
            send(res.name, '', res.via);
          }
          return;
        }
        tries++;
        if (tries < 9) {
          plog('stage=extract retry=' + tries + ' (DOM not ready)');
          setTimeout(step, 450);
        } else {
          running = false;
          plog('stage=fail reason=no-companion-media-after-9-tries');
          send('', '', 'empty');
        }
      }).catch(function (e) {
        running = false;
        plog('stage=fail reason=' + (e && e.message));
        send('', '', 'error');
      });
    }
    step();
  }

  window.__museProfileSync = { version: VERSION, run: run };
})();

// 头像+名称同步隔离世界版（gecko27）：逻辑同源 AccountProfileSyncHelper
// .buildExtractOnlineProfileScript。原脚本经页面 eval 执行，CSP 拦注入时
// window.MusePool 不存在、静默失效；改由 native 下发 profilesync-control，
// 本模块在 content script 隔离世界提取 DOM 头像/名称，经隔离桥
// MusePool.onProfileSync 回传 native handleProfileSyncResult 落盘。
// 全链路 [profilesync] trigger/extract/name/avatarBytes/send/fail。
(function () {
  'use strict';
  var VERSION = '1.0-isolated';
  if (window.__museProfileSync && window.__museProfileSync.version === VERSION) return;

  function plog(msg) {
    try {
      if (typeof window.__museDiagLog === 'function') {
        window.__museDiagLog('profilesync', '[profilesync] ' + msg);
      }
    } catch (e) {}
  }
  function send(name, avatarDataUrl, via) {
    var payload = JSON.stringify({
      name: String(name || '').trim(),
      avatarDataUrl: String(avatarDataUrl || '')
    });
    plog('stage=send name=' + (name ? String(name).slice(0, 24) : '(empty)') +
      ' avatarBytes~' + Math.round(String(avatarDataUrl || '').length * 3 / 4) +
      ' via=' + (via || '-'));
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
      var px = ctx.getImageData(Math.floor(sz / 2), Math.floor(sz / 2), 1, 1).data;
      var px2 = ctx.getImageData(Math.floor(sz / 3), Math.floor(sz / 3), 1, 1).data;
      if (tag === 'CANVAS' && px[3] === 0 && px2[3] === 0) return '';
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
  function attemptOnce() {
    var el = findCompanionMedia();
    if (!el) return Promise.resolve(null);
    var name = extractCompanionNameNear(el);
    var dataUrl = toPngDataUrlFromEl(el);
    var via = dataUrl ? 'canvas' : '';
    plog('stage=extract tag=' + el.tagName + ' name=' + (name || '(empty)') +
      ' canvasBytes~' + Math.round(dataUrl.length * 3 / 4));
    if (dataUrl || el.tagName !== 'IMG') {
      return Promise.resolve((dataUrl || name) ? { name: name, dataUrl: dataUrl, via: via } : null);
    }
    var src = el.currentSrc || el.src || '';
    if (!src) return Promise.resolve(name ? { name: name, dataUrl: '', via: 'name-only' } : null);
    // 隔离世界 fetch：同源/blob 带 contextId cookie；跨域无 CORS 时失败走 name-only
    return fetch(src, { credentials: 'include' }).then(function (resp) {
      if (!resp || !resp.ok) throw new Error('http-' + (resp && resp.status));
      return resp.blob();
    }).then(function (b) {
      if (!b || b.size === 0 || b.size >= 4 * 1024 * 1024) throw new Error('blob-size-' + (b && b.size));
      return blobToDataUrl(b);
    }).then(function (du) {
      if (du.indexOf('data:image/') === 0) return { name: name, dataUrl: du, via: 'fetch' };
      throw new Error('not-image-dataurl');
    }).catch(function (e) {
      plog('stage=extract fetch FAILED ' + (e && e.message));
      return name ? { name: name, dataUrl: '', via: 'name-only' } : null;
    });
  }

  var running = false;
  function run(source) {
    if (running) { plog('stage=trigger skip already-running source=' + source); return; }
    running = true;
    plog('stage=trigger source=' + source + ' top=' + (window === window.top) +
      ' readyState=' + document.readyState);
    var tries = 0;
    function step() {
      attemptOnce().then(function (res) {
        if (res) { running = false; send(res.name, res.dataUrl, res.via); return; }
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

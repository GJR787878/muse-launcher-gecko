// 下载隔离世界版（gecko28）：
// 旧链路 blob:/data: 靠页面 eval fetch 桥 + revokeObjectURL guard，
// CSP 拦页面注入时 guard 只装进隔离世界、页面立刻 revoke，blob 失效；
// a[download] 点击也只能等 Gecko downloads 事件回 native 再 eval fetch，
// 同样受 CSP/时序影响。改在本模块（content script 隔离世界）直接拦截
// a[download] 与 blob:/data: 链接点击，fetch 流式分块（240KB）base64
// 经 MuseDownload 桥回 native 落盘；native 主动下发 download-control
// （http 附件/external-response）也走同一 fetch 通道，cookie/代理与
// 页面一致。长按图片：Gecko 无 WebView HitTestResult，隔离世界监听
// 长按 img 后回 native 弹保存菜单。
// 全链路 [download] trigger/scheme/file/mime/bytes/fail。
(function () {
  'use strict';
  var VERSION = '1.0-isolated';
  if (window.__museDownloadModule && window.__museDownloadModule.version === VERSION) return;

  var CHUNK = 245760;

  function dlog(msg) {
    try {
      if (typeof window.__museDiagLog === 'function') {
        window.__museDiagLog('download', '[download] ' + msg);
      }
    } catch (e) {}
  }
  function schemeOf(u) {
    var m = /^([a-z][a-z0-9+.-]*):/i.exec(String(u || ''));
    return m ? m[1].toLowerCase() : '?';
  }
  function safeUrl(u) {
    try {
      var x = new URL(String(u), location.href);
      return x.protocol + '//' + x.host + x.pathname;
    } catch (e) { return schemeOf(u) + ':(unparsable)'; }
  }
  function bridge() {
    return (window.MuseDownload && typeof window.MuseDownload.onChunk === 'function')
      ? window.MuseDownload : null;
  }
  function cancelled(token) {
    try {
      var b = bridge();
      return !!(b && b.isCancelled && b.isCancelled(token));
    } catch (e) { return false; }
  }
  function emitSlice(b, token, u8) {
    for (var off = 0; off < u8.length; off += CHUNK) {
      if (cancelled(token)) return false;
      var end = Math.min(off + CHUNK, u8.length);
      var parts = [];
      for (var i = off; i < end; i += 8192) {
        parts.push(String.fromCharCode.apply(null, u8.subarray(i, Math.min(i + 8192, end))));
      }
      b.onChunk(token, btoa(parts.join('')));
    }
    return !cancelled(token);
  }

  // 统一 fetch 下载：beginMode='intercept' 时 native 尚无 session，
  // 先 onInterceptBegin 建 session；'control' 时 session 已由
  // handleWebDownload 建好，直接 onBegin。失败统一 onFetchFailed，
  // native 对 http 回退原生重下、blob/data 报错。
  function runDownload(token, url, filename, trigger, beginMode) {
    var scheme = schemeOf(url);
    dlog('stage=trigger via=' + trigger + ' scheme=' + scheme +
      ' file=' + (filename || '-') + ' url=' + safeUrl(url) +
      ' top=' + (window === window.top));
    var b = bridge();
    if (!b) {
      dlog('stage=fail reason=bridge-missing via=' + trigger + ' scheme=' + scheme);
      return;
    }
    var began = false;
    function begin(ct, cd, length) {
      if (began) return;
      began = true;
      dlog('stage=begin via=' + trigger + ' scheme=' + scheme +
        ' mime=' + (ct || '-') + ' length=' + length +
        ' file=' + (filename || '-'));
      if (beginMode === 'intercept') {
        b.onInterceptBegin(token, url, filename || '', ct || '', cd || '', length || 0);
      } else {
        b.onBegin(token, ct || '', cd || filename || '', length || 0);
      }
    }
    function fail(err) {
      var reason = String(err && err.message || err).slice(0, 200);
      dlog('stage=fail via=' + trigger + ' scheme=' + scheme +
        ' began=' + began + ' reason=' + reason);
      if (cancelled(token)) return;
      try {
        if (began || beginMode !== 'intercept') b.onFetchFailed(token, reason);
        else b.onInterceptFailed(token, url, filename || '', reason);
      } catch (e) {}
    }
    fetch(url, { credentials: 'include' }).then(function (resp) {
      if (cancelled(token)) return;
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      var ct = resp.headers ? resp.headers.get('content-type') || '' : '';
      var cd = resp.headers ? resp.headers.get('content-disposition') || '' : '';
      var cl = resp.headers
        ? parseInt(resp.headers.get('content-length') || '0', 10) || 0 : 0;
      if (resp.body && typeof resp.body.getReader === 'function') {
        var reader = resp.body.getReader();
        var total = 0;
        var pump = function () {
          if (cancelled(token)) { try { reader.cancel(); } catch (e) {} return; }
          return reader.read().then(function (step) {
            if (cancelled(token)) { try { reader.cancel(); } catch (e) {} return; }
            if (step.done) {
              if (total === 0) throw new Error('EMPTY');
              dlog('stage=end via=' + trigger + ' scheme=' + scheme +
                ' bytes=' + total);
              b.onEnd(token);
              return;
            }
            var v = step.value;
            if (v && v.length > 0) {
              begin(ct, cd, cl);
              total += v.length;
              if (!emitSlice(b, token, v)) {
                try { reader.cancel(); } catch (e) {}
                dlog('stage=cancelled via=' + trigger + ' bytes=' + total);
                return;
              }
            }
            return pump();
          });
        };
        return pump();
      }
      return resp.arrayBuffer().then(function (buf) {
        if (cancelled(token)) return;
        var u8 = new Uint8Array(buf);
        if (u8.length === 0) throw new Error('EMPTY');
        begin(ct, cd, u8.length);
        if (!emitSlice(b, token, u8)) {
          dlog('stage=cancelled via=' + trigger + ' bytes=' + u8.length);
          return;
        }
        dlog('stage=end via=' + trigger + ' scheme=' + scheme +
          ' bytes=' + u8.length);
        b.onEnd(token);
      });
    }).catch(fail);
  }

  // a[download] / blob: / data: 点击拦截（capture，先于页面 handler
  // 与 Gecko 默认下载，避免 revoke 竞态与 downloads 事件双路）。
  document.addEventListener('click', function (ev) {
    try {
      if (ev.defaultPrevented || ev.button > 0) return;
      var el = ev.target;
      var a = el && el.closest ? el.closest('a[href]') : null;
      if (!a) return;
      var href = a.href || '';
      var scheme = schemeOf(href);
      var hasDownload = a.hasAttribute('download');
      if (scheme !== 'blob' && scheme !== 'data' && !hasDownload) return;
      if (scheme !== 'blob' && scheme !== 'data' &&
          scheme !== 'http' && scheme !== 'https') return;
      ev.preventDefault();
      ev.stopPropagation();
      var filename = hasDownload ? (a.getAttribute('download') || '') : '';
      var token = 'iso-' + Date.now().toString(36) + '-' +
        Math.random().toString(36).slice(2, 10);
      runDownload(token, href, filename, 'click-intercept', 'intercept');
    } catch (e) {
      dlog('stage=fail reason=click-handler ' + (e && e.message));
    }
  }, true);

  // 长按图片保存：600ms 按住 img 且位移 <12px 触发，回 native 弹菜单。
  var pressTimer = null;
  var pressStart = null;
  function clearPress() {
    if (pressTimer) { clearTimeout(pressTimer); pressTimer = null; }
    pressStart = null;
  }
  document.addEventListener('pointerdown', function (ev) {
    try {
      clearPress();
      var el = ev.target;
      var img = el && el.closest ? el.closest('img') : null;
      if (!img || !(img.currentSrc || img.src)) return;
      pressStart = { x: ev.clientX, y: ev.clientY };
      var src = img.currentSrc || img.src;
      var link = img.closest('a[href]');
      var linkHref = link ? link.href : '';
      pressTimer = setTimeout(function () {
        pressTimer = null;
        var b = bridge();
        dlog('stage=longpress-image scheme=' + schemeOf(src) +
          ' url=' + safeUrl(src) + ' hasLink=' + !!linkHref);
        if (b && typeof b.onLongPressImage === 'function') {
          b.onLongPressImage(src, linkHref || '');
        } else {
          dlog('stage=fail reason=longpress-bridge-missing');
        }
      }, 600);
    } catch (e) { clearPress(); }
  }, true);
  document.addEventListener('pointermove', function (ev) {
    if (pressStart &&
        (Math.abs(ev.clientX - pressStart.x) > 12 ||
         Math.abs(ev.clientY - pressStart.y) > 12)) clearPress();
  }, true);
  ['pointerup', 'pointercancel', 'scroll', 'contextmenu'].forEach(function (type) {
    document.addEventListener(type, clearPress, true);
  });

  window.__museDownloadModule = {
    version: VERSION,
    // native download-control 下发（http 附件/external-response/长按保存）
    run: function (token, url, filename) {
      runDownload(String(token || ''), String(url || ''),
        String(filename || ''), 'native-control', 'control');
    }
  };
  dlog('stage=module-loaded version=' + VERSION +
    ' top=' + (window === window.top));
})();

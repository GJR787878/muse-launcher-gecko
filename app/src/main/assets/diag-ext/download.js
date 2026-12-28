// 下载隔离世界版（gecko30 多路兜底）：
// gecko29 真机证据：用户点的下载是 radix 菜单 button（非 a[href]），
// 旧 click handler 无 a[href] 直接 return 不打日志 -> 零 click-miss；
// 页面世界 hook（content.js 内联注入）被 CSP script-src 拦，
// hookInstalled=false，临时 a[download].click()（未挂 DOM）与
// fetch->blob->createObjectURL 全程无人看见，零 intercept/banner。
// gecko30 三路兜底，任一路命中即横幅 0%->百分比->完成：
//  1) document capture click 全量记录（首条必记+限流）；button/
//     menuitem/a 无下载特征点击记 click-intent，开 15s 下载意图窗
//     并通知 background（webRequest 附件响应按窗匹配，见 background.js）。
//  2) 页面世界 hook 绕 CSP：wrappedJSObject + exportFunction 直接
//     覆盖页面 URL.createObjectURL/revokeObjectURL、
//     HTMLAnchorElement.prototype.click、window.open（不经内联脚本/
//     eval，CSP 管不到）。createObjectURL 记录 blob 对象引用（大小/
//     type），强意图窗内命中即接管：直接读 blob 对象分块回传
//     （免疫页面随即 revokeObjectURL，也不依赖 blob URL 跨世界
//     fetch）；临时 a.click 带 download 文件名时采用其文件名。
//  3) background webRequest fetch/XHR 附件响应（CD attachment /
//     octet-stream / 文件类 content-type）与意图窗吻合时回 native
//     接管（download-created -> handleWebDownload -> download-control
//     回本模块 fetch），json/text 等普通 API 不拦。
// 意图窗单次认领：任一路接管后其余路对同一意图只记 dedup-suppressed，
// 避免 blob 路与 fetch-attachment 路双份下载。
// 全链路 [download] stage=click/click-intent/hook-install/
// createObjectURL/anchor-click/window-open/trigger/begin/end/fail。
(function () {
  'use strict';
  var VERSION = '2.8'; // gecko40 argsJson 桥 + ws-stat 意图进度 + 自报发送结果
  if (window.__museDownloadModule && window.__museDownloadModule.version === VERSION) return;

  var CHUNK = 1048576; // gecko36: 1MB 块减少桥往返
  var INTENT_WINDOW_MS = 15000;
  var STRONG_INTENT_WINDOW_MS = 180000; // gecko37 大文件经 WS 传输慢，意图等待 180s
  // createObjectURL 无 a.click 文件名时可认领的意图年龄上限：
  // 超过则多半是页面自身 blob（头像/预览刷新），不误认领。
  var BLOB_CLAIM_MAX_AGE_MS = 10000;
  // createObjectURL 强意图命中后等临时 a.click 补文件名的宽限；
  // a.click 通常同任务紧随其后，到了立即接管不等满宽限。宽限内
  // background 的 fetch-attachment 若已认领同一意图，blob 路让行
  // （此时尚未弹横幅，无占位 session 要收尾）。
  var BLOB_GRACE_MS = 800;

  // download.js 在 manifest 中先于 content.js 加载，__museDiagLog
  // 尚不存在：早期日志（module-loaded/hook-install）先排队，出口
  // 就绪后补发，否则正是 gecko29「零日志」类盲区。
  var diagQueue = [];
  var diagFlushTimer = null;
  function flushDiag() {
    if (typeof window.__museDiagLog !== 'function') return false;
    while (diagQueue.length) {
      try { window.__museDiagLog('download', diagQueue.shift()); } catch (e) {}
    }
    if (diagFlushTimer) { clearInterval(diagFlushTimer); diagFlushTimer = null; }
    return true;
  }
  function dlog(msg) {
    var line = '[download] ' + msg;
    if (typeof window.__museDiagLog === 'function') {
      flushDiag();
      try { window.__museDiagLog('download', line); } catch (e) {}
      return;
    }
    if (diagQueue.length < 60) diagQueue.push(line);
    if (!diagFlushTimer) {
      var tries = 0;
      diagFlushTimer = setInterval(function () {
        if (flushDiag() || ++tries > 50) {
          clearInterval(diagFlushTimer); diagFlushTimer = null;
        }
      }, 200);
    }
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
  // 文本摘要脱敏：压空白、长 token 串打码、截断。只用于判读按钮
  // 是否下载入口（如「下载」/文件名），不记正文。
  function textSummary(s, max) {
    return String(s || '').replace(/\s+/g, ' ').trim()
      .replace(/[A-Za-z0-9_\-]{24,}/g, '<tok>')
      .slice(0, max || 48);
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
  // gecko35 背压：native chunk 落盘后 ack，JS 最多 ACK_WINDOW 块
  // 在途（约 3.9MB），大文件不再瞬间灌满 native 缓冲溢出。
  // ack 10s 未到则放行（防旧 native/异常时死等），记 ack-timeout。
  var ACK_WINDOW = 32; // gecko36: 32MB 在途
  var ackState = {}; // token -> {sent, acked, waiters:[fn]}
  window.__museDownloadAck = function (token, bytes) {
    var st = ackState[token];
    if (!st) return;
    // gecko36 累计 ack：bytes 为 native 已写总字节，ack 丢失/合并
    // 不再错位（旧版 acked++，迟到 ack 使窗口长期满、每 10s 超时放行）。
    if (bytes > st.ackedBytes) st.ackedBytes = bytes;
    var byBytes = Math.ceil(st.ackedBytes / CHUNK);
    if (byBytes > st.acked) st.acked = byBytes;
    var w = st.waiters.splice(0, st.waiters.length);
    w.forEach(function (fn) { try { fn(); } catch (e) {} });
  };
  function waitAck(token, st) {
    return new Promise(function (resolve) {
      var done = false;
      var timer = setTimeout(function () {
        if (done) return;
        done = true;
        dlog('stage=ack-timeout token=' + token + ' sent=' + st.sent +
          ' acked=' + st.acked);
        st.acked = st.sent; // 放行后续，避免连环超时
        resolve();
      }, 3000);
      st.waiters.push(function () {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      });
    });
  }
  function emitSlice(b, token, u8) {
    var st = ackState[token] || (ackState[token] = { sent: 0, acked: 0, ackedBytes: 0, waiters: [] });
    var off = 0;
    function step() {
      while (off < u8.length) {
        if (cancelled(token)) return Promise.resolve(false);
        if (st.sent - st.acked >= ACK_WINDOW) {
          return waitAck(token, st).then(step);
        }
        var end = Math.min(off + CHUNK, u8.length);
        var parts = [];
        for (var i = off; i < end; i += 8192) {
          parts.push(String.fromCharCode.apply(null, u8.subarray(i, Math.min(i + 8192, end))));
        }
        b.onChunk(token, btoa(parts.join('')));
        st.sent++;
        off = end;
      }
      return Promise.resolve(!cancelled(token));
    }
    return step();
  }
  function newToken(prefix) {
    return prefix + '-' + Date.now().toString(36) + '-' +
      Math.random().toString(36).slice(2, 10);
  }

  // ---- 下载意图窗 ----
  // strong=按钮文本/aria 含下载关键词或文件名；weak=普通 button/
  // menuitem/a 点击。background 侧：CD attachment 响应 weak 即可
  // 接管，octet/文件类 content-type 须 strong（防误拦普通 API）。
  var STRONG_INTENT_RE = /下载|download|保存|导出|export|附件|attachment|\bsave\b/i;
  // 动作语义判定：带「查看/打开/预览/播放」且没有下载词时是预览动作，
  // 不能仅凭文件名（尤其 jpg/pdf/docx 等）当成下载意图；扩展名不再单独触发 strong。
  var DOWNLOAD_ACTION_RE = /(下载|保存|导出|\bdownload\b|\bsave\b|\bexport\b)/i;
  var PREVIEW_ACTION_RE = /(查看|打开|预览|播放|\bview\b|\bopen\b|\bpreview\b|\bplay\b)/i;
  function isPreviewAction(text) {
    var s = String(text || '').trim();
    return !!s && PREVIEW_ACTION_RE.test(s) && !DOWNLOAD_ACTION_RE.test(s);
  }
  var FILE_NAME_RE = /[^\s\/\\:*?"<>|]+\.(apk|zip|rar|7z|tar|gz|bz2|xz|pdf|docx?|xlsx?|pptx?|csv|txt|md|json|xml|mp3|mp4|mov|mkv|avi|wav|flac|png|jpe?g|gif|webp|svg|epub|mobi|dmg|exe|msi|deb|rpm|iso|bin)\b/i;
  var intent = null; // {id, at, strong, text, filename, claimedBy}
  function intentAgeMs() { return intent ? Date.now() - intent.at : -1; }
  function intentWindowMs() {
    return intent && intent.strong ? STRONG_INTENT_WINDOW_MS : INTENT_WINDOW_MS;
  }
  function intentActive() {
    return !!intent && intentAgeMs() <= intentWindowMs() && !intent.claimedBy;
  }
  function notifyBackground(obj) {
    try {
      if (typeof browser !== 'undefined' && browser.runtime &&
          browser.runtime.sendMessage) {
        var p = browser.runtime.sendMessage(obj);
        if (p && p.catch) p.catch(function () {});
      }
    } catch (e) {}
  }
  // gecko34-diag: 意图窗计数回 background 做窗末汇总（只记数不改行为）
  function diagCount(kind) {
    if (!intent) return;
    notifyBackground({ type: 'download-diag-count', intentId: intent.id, kind: kind });
  }
  // gecko34-diag: DOM 快照差分。只记标签/属性名/host+path，不记正文。
  function domSnapshot(btnEl) {
    var snap = { a: {}, iframe: {}, form: {}, btnText: '', btnDisabled: null };
    try {
      document.querySelectorAll('a[download]').forEach(function (el) {
        snap.a[safeUrl(el.href || '') + '|' + (el.getAttribute('download') || '')] = 1;
      });
      document.querySelectorAll('iframe').forEach(function (el) {
        snap.iframe[safeUrl(el.src || 'about:blank')] = 1;
      });
      document.querySelectorAll('form').forEach(function (el) {
        snap.form[safeUrl(el.action || '') + '|' + String(el.method || 'get')] = 1;
      });
      if (btnEl) {
        snap.btnText = textSummary(btnEl.innerText || btnEl.textContent, 32);
        snap.btnDisabled = !!(btnEl.disabled ||
          (btnEl.getAttribute && btnEl.getAttribute('aria-disabled') === 'true'));
      }
    } catch (e) {}
    return snap;
  }
  function domDiffKeys(before, after) {
    return Object.keys(after).filter(function (k) { return !before[k]; });
  }
  function scheduleDomDiff(intentId, btnEl) {
    var base = domSnapshot(btnEl);
    dlog('stage=dom-diff atMs=0 intent=' + intentId +
      ' aDownload=' + Object.keys(base.a).length +
      ' iframe=' + Object.keys(base.iframe).length +
      ' form=' + Object.keys(base.form).length +
      ' btnDisabled=' + base.btnDisabled + ' btnText=[' + base.btnText + ']');
    [1000, 3000, 10000].forEach(function (ms) {
      setTimeout(function () {
        try {
          var now = domSnapshot(btnEl);
          var na = domDiffKeys(base.a, now.a);
          var ni = domDiffKeys(base.iframe, now.iframe);
          var nf = domDiffKeys(base.form, now.form);
          dlog('stage=dom-diff atMs=' + ms + ' intent=' + intentId +
            ' newA=[' + na.slice(0, 5).join(';') + ']' +
            ' newIframe=[' + ni.slice(0, 5).join(';') + ']' +
            ' newForm=[' + nf.slice(0, 5).join(';') + ']' +
            ' aDownload=' + Object.keys(now.a).length +
            ' iframe=' + Object.keys(now.iframe).length +
            ' form=' + Object.keys(now.form).length +
            ' btnDisabled=' + now.btnDisabled +
            ' btnTextChanged=' + (now.btnText !== base.btnText) +
            ' btnText=[' + now.btnText + ']');
        } catch (e) {
          dlog('stage=dom-diff atMs=' + ms + ' intent=' + intentId +
            ' error=' + String(e && e.message || e).slice(0, 80));
        }
      }, ms);
    });
  }
  // gecko38: noise WS rx 累计（页面世界 hook 计数，见 installPageHooks）
  // gecko40: 页面世界 websocket-rx hook 已在 gecko39 移除（Xray length 崩溃），
  // 改用 content.js 对 ws-stat 的 rx 累计（window.__museWsRxBytes），此处仅兜底。
  var wsRxBytes = 0;
  function currentWsRx() {
    try {
      if (typeof window.__museWsRxBytes === 'function') {
        return Number(window.__museWsRxBytes()) || 0;
      }
    } catch (e) {}
    return wsRxBytes;
  }
  var intentProgressTimer = null;
  function parseSizeText(el) {
    // 附件卡片附近找文件大小文本（115 MB / 1.2 GB / 512 KB）
    var node = el, depth = 0;
    while (node && depth < 7) {
      var txt = '';
      try { txt = node.textContent || ''; } catch (e) {}
      if (txt.length < 4000) {
        var m = /(\d+(?:\.\d+)?)\s*(GB|MB|KB|GiB|MiB|KiB)\b/i.exec(txt);
        if (m) {
          var mult = { kb: 1e3, mb: 1e6, gb: 1e9, kib: 1024, mib: 1048576, gib: 1073741824 };
          return Math.round(parseFloat(m[1]) * mult[m[2].toLowerCase()]);
        }
      }
      node = node.parentElement; depth++;
    }
    return 0;
  }
  function stopIntentProgress() {
    if (intentProgressTimer) { clearInterval(intentProgressTimer); intentProgressTimer = null; }
    // 写盘阶段继续降载，终态后自动恢复（兜底 120s 清标志）
    setTimeout(function () { try { window.__museDownloadActive = false; } catch (e) {} }, 120000);
    try { window.__museDownloadActive = false; } catch (e) {}
  }
  function startIntentProgress(it, baseline, total) {
    stopIntentProgress();
    try { window.__museDownloadActive = true; } catch (e) {} // 降载标志
    var lastSent = -1;
    intentProgressTimer = setInterval(function () {
      if (!intent || intent.id !== it.id || intent.claimedBy ||
          intentAgeMs() > STRONG_INTENT_WINDOW_MS) { stopIntentProgress(); return; }
      var transferred = Math.max(0, currentWsRx() - baseline);
      if (transferred === lastSent) return;
      lastSent = transferred;
      var b = bridge();
      if (b && typeof b.onIntentProgress === 'function') {
        try { b.onIntentProgress(it.id, transferred, total); } catch (e) {}
      }
    }, 500);
  }
  function openIntent(strong, text, filename, via, btnEl) {
    intent = {
      id: newToken('intent'), at: Date.now(), strong: !!strong,
      text: textSummary(text, 48), filename: filename || '',
      claimedBy: ''
    };
    dlog('stage=click-intent id=' + intent.id + ' strong=' + intent.strong +
      ' via=' + via + ' windowMs=' + intentWindowMs() +
      ' text=[' + intent.text + ']' +
      (intent.filename ? ' file=' + intent.filename : '') +
      ' top=' + (window === window.top));
    notifyBackground({
      type: 'download-intent-window', intentId: intent.id,
      strong: intent.strong, at: intent.at, windowMs: intentWindowMs()
    });
    if (intent.strong) scheduleDomDiff(intent.id, btnEl || null);
    // 修复：点击即弹横幅 + 用 WS 收包字节冒充下载进度，会把「查看图片/PDF」
    // 等预览按钮显示成一直下载的 3.5MB。现在意图窗只做静默匹配，横幅只由
    // 真实下载入口（anchor-click / intercept / fetch-attachment）触发。
    dlog('stage=intent-armed id=' + intent.id +
      ' strong=' + intent.strong +
      ' file=' + (intent.filename || '-') +
      ' note=waiting-real-download');
    return intent;
  }
  // 本模块任一路接管时认领意图并通知 background 抑制其余路
  // （含待定的 POST fetch-attachment 候选）。
  function claimIntent(via) {
    if (!intentActive()) return null;
    intent.claimedBy = via;
    if (intentProgressTimer) { clearInterval(intentProgressTimer); intentProgressTimer = null; }
    dlog('stage=intent-claimed id=' + intent.id + ' via=' + via +
      ' ageMs=' + intentAgeMs());
    notifyBackground({ type: 'download-intent-claim', intentId: intent.id, via: via });
    return intent;
  }
  // background fetch-attachment 路已认领：本模块 blob/anchor 路让行。
  try {
    if (typeof browser !== 'undefined' && browser.runtime &&
        browser.runtime.onMessage) {
      browser.runtime.onMessage.addListener(function (msg) {
        if (!msg || msg.type !== 'download-fetch-claimed') return;
        dlog('stage=fetch-attachment-claimed id=' + (msg.intentId || '-') +
          ' url=' + safeUrl(msg.url || ''));
        if (intent && msg.intentId === intent.id && !intent.claimedBy) {
          intent.claimedBy = 'fetch-attachment';
        }
        if (pendingBlob && msg.intentId === pendingBlob.intentId) {
          clearTimeout(pendingBlob.timer);
          dlog('stage=dedup-suppressed via=createObjectURL reason=fetch-attachment-claimed' +
            ' file=' + (pendingBlob.filename || '-'));
          pendingBlob = null;
        }
      });
    }
  } catch (e) {}

  // 统一 fetch 下载：beginMode='intercept' 时 native 尚无 session，
  // 先 onInterceptStart 建 session；'control' 时 session 已由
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
    // 点击即弹横幅（不等首 chunk）：native 先建占位 session 显示 0%
    if (beginMode === 'intercept' && typeof b.onInterceptStart === 'function') {
      try { b.onInterceptStart(token, url, filename || '', '', 0); } catch (e) {}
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
              return emitSlice(b, token, v).then(function (ok) {
                if (!ok) {
                  try { reader.cancel(); } catch (e) {}
                  dlog('stage=cancelled via=' + trigger + ' bytes=' + total);
                  return;
                }
                return pump();
              });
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
        return emitSlice(b, token, u8).then(function (ok) {
          if (!ok) {
            dlog('stage=cancelled via=' + trigger + ' bytes=' + u8.length);
            return;
          }
          dlog('stage=end via=' + trigger + ' scheme=' + scheme +
            ' bytes=' + u8.length);
          b.onEnd(token);
        });
      });
    }).catch(fail);
  }

  // blob 对象直读下载：blob 引用在 createObjectURL 时已记录，
  // 页面 revokeObjectURL 后仍可读；不依赖 blob URL 跨世界 fetch
  // （隔离世界 fetch 页面 blob URL 可行性未证，作最后兜底）。
  function runBlobDownload(blobUrl, blobObj, filename, trigger) {
    var token = newToken('iso');
    var size = 0, mime = '';
    try { size = blobObj && blobObj.size || 0; } catch (e) {}
    try { mime = blobObj && blobObj.type || ''; } catch (e) {}
    dlog('stage=trigger via=' + trigger + ' scheme=blob file=' +
      (filename || '-') + ' mime=' + (mime || '-') + ' length=' + size +
      ' top=' + (window === window.top));
    var b = bridge();
    if (!b) {
      dlog('stage=fail reason=bridge-missing via=' + trigger + ' scheme=blob');
      return;
    }
    if (typeof b.onInterceptStart === 'function') {
      try { b.onInterceptStart(token, blobUrl, filename || '', mime || '', size || 0); } catch (e) {}
    }
    var began = false;
    function begin(length) {
      if (began) return;
      began = true;
      dlog('stage=begin via=' + trigger + ' scheme=blob mime=' +
        (mime || '-') + ' length=' + length + ' file=' + (filename || '-'));
      b.onInterceptBegin(token, blobUrl, filename || '', mime || '', '', length || 0);
    }
    function fail(err) {
      var reason = String(err && err.message || err).slice(0, 200);
      dlog('stage=fail via=' + trigger + ' scheme=blob began=' + began +
        ' reason=' + reason);
      if (cancelled(token)) return;
      // begin 前 blob 直读失败：再试隔离世界 fetch(blobUrl)，
      // 成功则同一 token 继续（占位 session 不变）；仍失败走
      // onInterceptFailed 收横幅报错。begin 后失败直接终态。
      if (!began && blobUrl) {
        dlog('stage=blob-fetch-fallback via=' + trigger + ' reason=' + reason);
        runDownload(token, blobUrl, filename || '',
          trigger + '+blob-fetch', 'intercept');
        return;
      }
      try { b.onFetchFailed(token, reason); } catch (e) {}
    }
    function emitAll(u8) {
      if (!u8 || u8.length === 0) throw new Error('EMPTY');
      begin(size || u8.length);
      return emitSlice(b, token, u8).then(function (ok) {
        if (!ok) {
          dlog('stage=cancelled via=' + trigger + ' bytes=' + u8.length);
          return;
        }
        dlog('stage=end via=' + trigger + ' scheme=blob bytes=' + u8.length);
        b.onEnd(token);
      });
    }
    try {
      if (blobObj && typeof blobObj.stream === 'function') {
        var reader = blobObj.stream().getReader();
        var total = 0;
        var pump = function () {
          if (cancelled(token)) { try { reader.cancel(); } catch (e) {} return; }
          return reader.read().then(function (step) {
            if (cancelled(token)) { try { reader.cancel(); } catch (e) {} return; }
            if (step.done) {
              if (total === 0) throw new Error('EMPTY');
              dlog('stage=end via=' + trigger + ' scheme=blob bytes=' + total);
              b.onEnd(token);
              return;
            }
            var v = step.value;
            if (v && v.length > 0) {
              // 页面世界 Uint8Array 转隔离世界副本再分块编码
              var u8 = new Uint8Array(v);
              begin(size);
              total += u8.length;
              return emitSlice(b, token, u8).then(function (ok) {
                if (!ok) {
                  try { reader.cancel(); } catch (e) {}
                  dlog('stage=cancelled via=' + trigger + ' bytes=' + total);
                  return;
                }
                return pump();
              });
            }
            return pump();
          });
        };
        pump().catch(fail);
        return;
      }
      if (blobObj && typeof blobObj.arrayBuffer === 'function') {
        blobObj.arrayBuffer().then(function (buf) {
          if (cancelled(token)) return;
          return emitAll(new Uint8Array(buf));
        }).catch(fail);
        return;
      }
      throw new Error('blob-unreadable');
    } catch (e) { fail(e); }
  }

  // 下载特征判定：download 属性 / blob / data / 文件扩展名 /
  // /download 路径 / download=1 参数。普通导航不拦。
  var FILE_EXT = /\.(apk|zip|rar|7z|tar|gz|bz2|xz|pdf|docx?|xlsx?|pptx?|csv|txt|md|json|xml|mp3|mp4|mov|mkv|avi|wav|flac|png|jpe?g|gif|webp|svg|epub|mobi|dmg|exe|msi|deb|rpm|iso|bin)(\?|#|$)/i;
  function downloadReason(href, hasDownload) {
    var scheme = schemeOf(href);
    if (scheme === 'blob' || scheme === 'data') return scheme;
    if (scheme !== 'http' && scheme !== 'https') return '';
    if (hasDownload) return 'download-attr';
    try {
      var u = new URL(href, location.href);
      if (FILE_EXT.test(u.pathname)) return 'file-ext';
      if (/\/download(\/|$)/i.test(u.pathname)) return 'download-path';
      if (/[?&](download|dl|attachment)=1(&|$)/i.test(u.search)) return 'download-param';
    } catch (e) {}
    return '';
  }
  function startIntercept(href, filename, via) {
    claimIntent(via);
    runDownload(newToken('iso'), href, filename || '', via, 'intercept');
  }

  // ---- click 全量记录 + 意图窗 ----
  // gecko29 零 click-miss 根因：无 a[href] 直接 return 不打日志。
  // 现在每条 capture click 都记（首条必记，其后 30 条/分钟限流，
  // 强意图/下载命中不限流），含 target 标签/文本摘要/最近 a href/
  // button 文本；button/menuitem/a 点击开意图窗供其余两路匹配。
  var clickSeen = 0, clickLogCount = 0, clickLogWindow = 0;
  function clickLogAllowed(always) {
    if (always || clickSeen <= 1) return true;
    var now = Date.now();
    if (now - clickLogWindow > 60000) { clickLogWindow = now; clickLogCount = 0; }
    return ++clickLogCount <= 30;
  }
  document.addEventListener('click', function (ev) {
    try {
      if (ev.button > 0) return;
      clickSeen++;
      var el = ev.target;
      var a = el && el.closest ? el.closest('a[href]') : null;
      var btn = el && el.closest
        ? el.closest('button,[role="button"],[role="menuitem"],' +
            '[role="menuitemcheckbox"],[role="menuitemradio"],' +
            'input[type="button"],input[type="submit"]')
        : null;
      var targetTag = el && el.tagName ? el.tagName.toLowerCase() : '?';
      var targetText = textSummary(el && (el.innerText || el.textContent), 48);
      var btnText = btn
        ? textSummary(btn.getAttribute && (btn.getAttribute('aria-label') ||
            btn.getAttribute('title')) || btn.innerText || btn.textContent ||
            btn.value, 64)
        : '';
      var aText = a ? textSummary(a.innerText || a.textContent, 48) : '';
      var href = a ? (a.href || '') : '';
      var hasDownload = !!(a && a.hasAttribute('download'));
      var reason = href ? downloadReason(href, hasDownload) : '';
      // gecko36: 输入框/textarea/contenteditable 内点击永不触发 intent
      // （用户打字含「下载」曾误触发，横幅显示输入内容）。
      var editable = el && el.closest
        ? el.closest('input,textarea,[contenteditable="true"],[contenteditable=""]')
        : null;
      if (editable && !(btn && !editable.contains(btn))) {
        if (clickLogAllowed(false)) {
          dlog('stage=click-skip reason=editable target=' + targetTag +
            ' top=' + (window === window.top));
        }
        return;
      }
      var intentText = btnText || aText;
      var nameMatch = (btn || a) ? FILE_NAME_RE.exec(intentText) : null;
      // 修复：只有明确的下载动作词才是 strong；「查看/打开/预览/播放」以及
      // 仅含文件名的附件/图片按钮都是 weak，绝不自动认领预览 blob 或弹横幅。
      var previewAction = isPreviewAction(intentText);
      var strong = DOWNLOAD_ACTION_RE.test(intentText) && !previewAction;
      if (clickLogAllowed(strong || !!reason)) {
        dlog('stage=click n=' + clickSeen + ' target=' + targetTag +
          ' text=[' + targetText + ']' +
          (btn ? ' button=[' + btnText + ']' : '') +
          (a ? ' a=[' + aText + '] href=' + safeUrl(href) +
            ' downloadAttr=' + hasDownload : ' a=none') +
          ' trusted=' + !!ev.isTrusted +
          ' top=' + (window === window.top));
      }
      if (ev.defaultPrevented) return;
      if (a && reason) {
        var aScheme = schemeOf(href);
        // 修复：预览语义链接，以及没有 download 属性的 blob/data 链接，
        // 放行给页面/引擎处理（PDF/文档预览常用 blob 打开，不能一律拦截成下载）。
        // 仅凭扩展名的链接（尤其附件名本身就是链接文本）也可能是预览入口，
        // 没有 download 属性/下载动作词时不强拦，交给页面跳转或引擎下载事件。
        var ambiguousFileLink = !hasDownload && reason === 'file-ext' && !strong;
        if (!hasDownload && (previewAction || ambiguousFileLink ||
            aScheme === 'blob' || aScheme === 'data')) {
          dlog('stage=click-miss reason=' +
            (previewAction ? 'preview-link' :
              (ambiguousFileLink ? 'file-link-maybe-preview' : 'blob-preview-link')) +
            ' scheme=' + aScheme + ' top=' + (window === window.top) +
            ' url=' + safeUrl(href));
        } else {
          ev.preventDefault();
          ev.stopPropagation();
          dlog('stage=click-hit reason=' + reason + ' scheme=' + aScheme +
            ' top=' + (window === window.top) + ' trusted=' + !!ev.isTrusted +
            ' url=' + safeUrl(href));
          startIntercept(href, hasDownload ? (a.getAttribute('download') || '') : '',
            'click-intercept-' + reason);
          return;
        }
      }
      if (a) {
        dlog('stage=click-miss reason=no-download-feature scheme=' +
          schemeOf(href) + ' top=' + (window === window.top) +
          ' url=' + safeUrl(href));
      }
      // 无下载特征的 button/menuitem/a 点击：开意图窗。页面 JS
      // 随后 fetch 文件 API / createObjectURL / 临时 a.click /
      // 附件响应任一出现，都能与本窗匹配接管。
      if (btn || a) {
        openIntent(strong, intentText, nameMatch ? nameMatch[0] : '',
          btn ? 'button' : 'anchor', btn || a || null);
      }
    } catch (e) {
      dlog('stage=fail reason=click-handler ' + (e && e.message));
    }
  }, true);
  // form 提交到下载地址（GET/POST 附件导出常见）
  document.addEventListener('submit', function (ev) {
    try {
      var f = ev.target;
      var action = f && f.action ? f.action : '';
      var reason = downloadReason(action, false);
      if (!reason) return;
      if (String(f.method || 'get').toLowerCase() !== 'get') {
        dlog('stage=click-miss reason=form-post-not-intercepted url=' + safeUrl(action));
        // POST 导出附件响应由 background 按意图窗接管，先开强窗
        openIntent(true, '', '', 'form-post');
        return;
      }
      ev.preventDefault();
      ev.stopPropagation();
      dlog('stage=click-hit reason=form-' + reason + ' top=' + (window === window.top) +
        ' url=' + safeUrl(action));
      startIntercept(action, '', 'form-intercept-' + reason);
    } catch (e) {}
  }, true);

  // ---- 页面世界 hook（wrappedJSObject + exportFunction 绕 CSP）----
  // blobUrl -> {blob, size, type, at}，上限 20 条/60s 过期，
  // 引用保留使 revoke 后仍可直读。
  var blobMap = {};
  var blobOrder = [];
  var pendingBlob = null; // {url, blob, filename, intentId, timer}
  var createLogCount = 0, createLogWindow = 0;
  function rememberBlob(url, blobObj, size, type) {
    if (!blobMap[url]) blobOrder.push(url);
    blobMap[url] = { blob: blobObj, size: size, type: type, at: Date.now() };
    while (blobOrder.length > 20) delete blobMap[blobOrder.shift()];
  }
  function onCreateObjectURL(url, blobObj, size, type) {
    diagCount('blob');
    rememberBlob(url, blobObj, size, type);
    var inWindow = intentActive();
    var now = Date.now();
    if (now - createLogWindow > 60000) { createLogWindow = now; createLogCount = 0; }
    if (inWindow || size > 1048576 || ++createLogCount <= 20) {
      dlog('stage=createObjectURL size=' + size + ' type=' + (type || '-') +
        ' intent=' + (intent ? intent.id : 'none') +
        ' intentAgeMs=' + intentAgeMs() +
        ' strong=' + !!(intent && intent.strong) +
        ' claimedBy=' + (intent && intent.claimedBy || '-') +
        ' top=' + (window === window.top));
    }
    if (!inWindow || !intent.strong || size <= 0) return;
    // 认领收紧（gecko31 真机误认领：点击 20s 后页面头像
    // image/webp blob 被 graceExpired 接管）：媒体类 blob
    // （image/video/audio）无临时 a[download] 文件名永不认领，
    // 页面头像/预览/播放器都走这类；非媒体文件类
    // （application/*、text/* 等）且意图年龄 <10s 才进宽限
    // 等 a.click 补名/到期接管。媒体真下载由 a.click 带
    // 文件名路径认领（onAnchorClick 不受此限）。
    var mimeBase = String(type || '').split(';')[0].trim().toLowerCase();
    var isMedia = /^(image|video|audio)\//.test(mimeBase);
    var ageMs = intentAgeMs();
    if (isMedia) {
      dlog('stage=claim-rejected reason=media-blob type=' + (type || '-') +
        ' size=' + size + ' intentAgeMs=' + ageMs +
        ' top=' + (window === window.top));
      return;
    }
    if (ageMs > BLOB_CLAIM_MAX_AGE_MS) {
      dlog('stage=claim-rejected reason=intent-too-old type=' +
        (type || '-') + ' size=' + size + ' intentAgeMs=' + ageMs +
        ' top=' + (window === window.top));
      return;
    }
    if (pendingBlob) {
      dlog('stage=dedup-suppressed via=createObjectURL reason=pending-blob' +
        ' size=' + size);
      return;
    }
    // 强意图窗内命中：宽限等临时 a.click 补文件名（或 fetch 路认领
    // 让行），宽限到期仍无人认领则以意图文件名猜测直接接管。
    var cur = intent;
    pendingBlob = {
      url: url, blob: blobObj, filename: cur.filename || '',
      intentId: cur.id, timer: null
    };
    pendingBlob.timer = setTimeout(function () {
      var p = pendingBlob;
      pendingBlob = null;
      if (!p) return;
      if (intent && intent.id === p.intentId && intent.claimedBy) {
        dlog('stage=dedup-suppressed via=createObjectURL reason=claimed-by-' +
          intent.claimedBy);
        return;
      }
      dlog('stage=createObjectURL-takeover graceExpired=true file=' +
        (p.filename || '-'));
      claimIntent('createObjectURL');
      runBlobDownload(p.url, p.blob, p.filename, 'createObjectURL');
    }, BLOB_GRACE_MS);
  }
  function onAnchorClick(href, filename, connected) {
    diagCount('anchor');
    // filename 入参：null=无 download 属性，''=有属性无值
    var reason = downloadReason(href, filename !== null);
    dlog('stage=anchor-click reason=' + (reason || 'none') +
      ' scheme=' + schemeOf(href) + ' connected=' + connected +
      ' file=' + (filename || '-') + ' url=' + safeUrl(href) +
      ' intentAgeMs=' + intentAgeMs() +
      ' claimedBy=' + (intent && intent.claimedBy || '-') +
      ' top=' + (window === window.top));
    if (!reason) return false;
    // 修复：任何 blob/data 链接没有 a[download] 文件名都不认领；预览
    // （图片/PDF/文档/音视频）常以 blob 链接打开，只有带文件名的真实下载
    // 动作才接管，避免点「查看」被偷偷保存一份预览 blob。
    if ((schemeOf(href) === 'blob' || schemeOf(href) === 'data') && !filename) {
      var rec0 = blobMap[href];
      var t0 = rec0 && rec0.type
        ? String(rec0.type).split(';')[0].trim().toLowerCase() : '';
      dlog('stage=claim-rejected reason=blob-no-filename type=' + (t0 || '-') +
        ' intentAgeMs=' + intentAgeMs() +
        ' top=' + (window === window.top));
      return false;
    }
    var name = filename || (intent && intent.filename) || '';
    // pendingBlob 同 URL：采用 a[download] 文件名立即接管
    if (pendingBlob && pendingBlob.url === href) {
      var p = pendingBlob;
      pendingBlob = null;
      clearTimeout(p.timer);
      claimIntent('anchor-click');
      runBlobDownload(p.url, p.blob, name || p.filename, 'anchor-click-blob');
      return true;
    }
    if (intent && intent.claimedBy && intentAgeMs() <= intentWindowMs()) {
      dlog('stage=dedup-suppressed via=anchor-click reason=claimed-by-' +
        intent.claimedBy + ' url=' + safeUrl(href));
      return true; // 已有路在下载，吞掉临时 a 避免 Gecko 再触发一份
    }
    claimIntent('anchor-click');
    var rec = blobMap[href];
    if (schemeOf(href) === 'blob' && rec && rec.blob) {
      runBlobDownload(href, rec.blob, name, 'anchor-click-blob');
    } else {
      runDownload(newToken('iso'), href, name,
        'anchor-click-' + reason, 'intercept');
    }
    return true;
  }
  function onWindowOpen(url) {
    diagCount('open');
    var reason = downloadReason(url, false);
    dlog('stage=window-open reason=' + (reason || 'none') +
      ' scheme=' + schemeOf(url) + ' url=' + safeUrl(url) +
      ' intentAgeMs=' + intentAgeMs() +
      ' top=' + (window === window.top));
    if (!reason) return false;
    // 修复：window.open(blob/data) 多为图片/PDF 预览，不是下载。
    if (schemeOf(url) === 'blob' || schemeOf(url) === 'data') {
      dlog('stage=window-open-skip reason=blob-preview scheme=' +
        schemeOf(url) + ' top=' + (window === window.top) +
        ' url=' + safeUrl(url));
      return false;
    }
    if (intent && intent.claimedBy && intentAgeMs() <= intentWindowMs()) {
      dlog('stage=dedup-suppressed via=window-open reason=claimed-by-' +
        intent.claimedBy + ' url=' + safeUrl(url));
      return true;
    }
    claimIntent('window-open');
    var rec = blobMap[url];
    if (schemeOf(url) === 'blob' && rec && rec.blob) {
      runBlobDownload(url, rec.blob, (intent && intent.filename) || '',
        'window-open-blob');
    } else {
      runDownload(newToken('iso'), url, (intent && intent.filename) || '',
        'window-open-' + reason, 'intercept');
    }
    return true;
  }

  // ---- 页面保存接口（Firefox 不支持 showSaveFilePicker）----
  // MDN/Mozilla 立场：File System Access picker 仅 Chromium，
  // Firefox 不实现 showSaveFilePicker/showOpenFilePicker。站点若
  // feature-detect 后走此路，在 Gecko 里本应回退 a[download]；
  // 但若站点无条件调用或检测到我们注入前不存在而静默放弃，
  // 点击就无后续。注入假实现把 write 流分块回传 native 落盘，
  // 既兜底又可观测。navigator.share 文件分享同理拦截。
  function cloneForPage(obj) {
    try {
      if (typeof cloneInto === 'function') {
        return cloneInto(obj, window.wrappedJSObject, { cloneFunctions: true });
      }
    } catch (e) {
      dlog('stage=fail reason=cloneInto ' + (e && e.message));
    }
    return obj;
  }
  function pagePromise(value) {
    try {
      var pw = window.wrappedJSObject;
      if (pw && pw.Promise) return pw.Promise.resolve(value);
    } catch (e) {}
    return Promise.resolve(value);
  }
  function onShowSaveFilePicker(options) {
    diagCount('picker');
    var filename = '';
    var mime = '';
    try {
      filename = String(options && options.suggestedName || '');
      var types = options && options.types;
      if (types && types[0] && types[0].accept) {
        mime = Object.keys(types[0].accept)[0] || '';
      }
    } catch (e) {}
    if (!filename) filename = (intent && intent.filename) || 'download';
    dlog('stage=showSaveFilePicker file=' + filename + ' mime=' + (mime || '-') +
      ' intentAgeMs=' + intentAgeMs() + ' top=' + (window === window.top));
    claimIntent('showSaveFilePicker');
    var token = newToken('savepicker');
    var url = 'savepicker:///' + filename;
    var b = bridge();
    var began = false, closed = false, total = 0, writes = 0;
    function ensureBegin() {
      if (began || !b) return;
      began = true;
      try { b.onInterceptStart(token, url, filename, mime || '', 0); } catch (e) {}
      try { b.onInterceptBegin(token, url, filename, mime || '', '', 0); } catch (e) {}
      dlog('stage=begin via=showSaveFilePicker file=' + filename);
    }
    function emitData(data) {
      // 流式分块：Blob 走 stream/arrayBuffer 分片，不整文件驻留
      if (data == null) return Promise.resolve();
      if (typeof data === 'string') {
        var u8s = new TextEncoder().encode(data);
        ensureBegin(); total += u8s.length;
        return b ? emitSlice(b, token, u8s) : Promise.resolve();
      }
      if (typeof Blob !== 'undefined' && data instanceof Blob) {
        return data.arrayBuffer().then(function (buf) {
          var u8 = new Uint8Array(buf);
          ensureBegin(); total += u8.length;
          return b ? emitSlice(b, token, u8) : null;
        });
      }
      var u8 = null;
      if (data instanceof ArrayBuffer) u8 = new Uint8Array(data);
      else if (ArrayBuffer.isView && ArrayBuffer.isView(data)) {
        u8 = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      }
      if (u8) {
        // 复制到隔离世界，避免页面后续改写同一 buffer
        var copy = new Uint8Array(u8);
        ensureBegin(); total += copy.length;
        return b ? emitSlice(b, token, copy) : Promise.resolve();
      }
      dlog('stage=fail via=showSaveFilePicker reason=unknown-write-type ' +
        Object.prototype.toString.call(data));
      return Promise.resolve();
    }
    var writable = {
      write: function (data) {
        writes++;
        var payload = data;
        try {
          if (data && typeof data === 'object' && data.type) {
            if (data.type === 'seek' || data.type === 'truncate') {
              dlog('stage=savepicker-' + data.type + ' note=append-only-ignored' +
                ' size=' + (data.size || data.position || 0));
              return pagePromise(undefined);
            }
            if (data.type === 'write') payload = data.data;
          }
        } catch (e) {}
        if (writes <= 5 || writes % 50 === 0) {
          dlog('stage=savepicker-write n=' + writes + ' total=' + total);
        }
        return emitData(payload).then(function () { return undefined; });
      },
      seek: function () { return pagePromise(undefined); },
      truncate: function () { return pagePromise(undefined); },
      close: function () {
        if (closed) return pagePromise(undefined);
        closed = true;
        ensureBegin();
        dlog('stage=end via=showSaveFilePicker bytes=' + total +
          ' writes=' + writes + ' file=' + filename);
        if (b) { try { b.onEnd(token); } catch (e) {} }
        return pagePromise(undefined);
      },
      abort: function (reason) {
        closed = true;
        dlog('stage=fail via=showSaveFilePicker reason=abort-' +
          String(reason || '').slice(0, 80) + ' bytes=' + total);
        if (b) {
          try {
            if (began) b.onFetchFailed(token, 'savepicker-abort');
            else b.onInterceptFailed(token, url, filename, 'savepicker-abort');
          } catch (e) {}
        }
        return pagePromise(undefined);
      }
    };
    var handle = {
      kind: 'file',
      name: filename,
      createWritable: function () {
        dlog('stage=savepicker-createWritable file=' + filename);
        return pagePromise(cloneForPage(writable));
      },
      getFile: function () {
        try {
          return pagePromise(new File([], filename, { type: mime || '' }));
        } catch (e) { return pagePromise(null); }
      },
      queryPermission: function () { return pagePromise('granted'); },
      requestPermission: function () { return pagePromise('granted'); }
    };
    return pagePromise(cloneForPage(handle));
  }
  function onNavigatorShare(orig, data) {
    diagCount('share');
    var files = null;
    try { files = data && data.files; } catch (e) {}
    dlog('stage=navigator-share files=' + (files ? files.length : 0) +
      ' intentAgeMs=' + intentAgeMs() + ' top=' + (window === window.top));
    if (files && files.length) {
      claimIntent('navigator-share');
      for (var i = 0; i < files.length; i++) {
        var f = files[i];
        var name = '';
        try { name = String(f.name || ''); } catch (e) {}
        runBlobDownload('share:///' + (name || 'download'), f,
          name || (intent && intent.filename) || '', 'navigator-share');
      }
      return pagePromise(undefined);
    }
    if (orig) return orig.call(window.wrappedJSObject.navigator, data);
    return pagePromise(undefined);
  }
  function onNavigatorCanShare(orig, data) {
    try {
      if (data && data.files && data.files.length) return true;
    } catch (e) {}
    if (orig) {
      try { return !!orig.call(window.wrappedJSObject.navigator, data); }
      catch (e) { return false; }
    }
    return false;
  }

  var hookState = {};
  function installPageHooks() {
    var pw = null;
    try { pw = window.wrappedJSObject; } catch (e) {}
    if (!pw) {
      dlog('stage=hook-install item=all ok=false reason=no-wrappedJSObject' +
        ' top=' + (window === window.top));
      return;
    }
    if (typeof exportFunction !== 'function') {
      dlog('stage=hook-install item=all ok=false reason=no-exportFunction' +
        ' top=' + (window === window.top));
      return;
    }
    // 每项独立安装+回读校验，单项失败不拖垮其余项；重复调用
    // （DOMContentLoaded 复检）只补装被页面覆盖/首装失败的项。
    // 校验修正（MDN Xray）：exportFunction 返回的是目标作用域
    // placeholder，从隔离世界回读 pw.* 得到的是 Xray wrapper，
    // 与 exported 恒不 ===，旧校验 readback-mismatch 是误报
    // （真机 hook 实际生效）。正确判据：回读值存在、是函数、
    // 且已不同于原函数（或 wrappedJSObject 解包后相同）。
    function verifyHook(readBack, exported, orig) {
      var rb = null;
      try { rb = readBack(); } catch (e) { return 'readback-threw'; }
      if (typeof rb !== 'function') return 'readback-not-function';
      if (rb === exported) return 'identical';
      try {
        if (rb.wrappedJSObject && rb.wrappedJSObject === exported) {
          return 'wrapped-identical';
        }
      } catch (e) {}
      if (orig && rb === orig) return 'still-original';
      return 'changed-from-original';
    }
    function install(name, getOrig, makeHook, assign, readBack) {
      if (hookState[name] === 'ok') {
        var v0 = verifyHook(readBack, hookState[name + 'Fn'],
          hookState[name + 'Orig']);
        if (v0 !== 'still-original' && v0 !== 'readback-not-function' &&
            v0 !== 'readback-threw') return;
        dlog('stage=hook-install item=' + name +
          ' ok=false reason=overwritten-reinstalling verify=' + v0);
      }
      try {
        var orig = getOrig();
        if (typeof orig !== 'function') throw new Error('orig-missing');
        var hook = makeHook(orig);
        var exported = exportFunction(hook, pw);
        assign(exported);
        var verify = verifyHook(readBack, exported, orig);
        var ok = verify === 'identical' || verify === 'wrapped-identical' ||
          verify === 'changed-from-original';
        hookState[name] = ok ? 'ok' : 'fail';
        hookState[name + 'Fn'] = exported;
        hookState[name + 'Orig'] = orig;
        dlog('stage=hook-install item=' + name + ' ok=' + ok +
          ' verify=' + verify +
          ' top=' + (window === window.top));
      } catch (e) {
        hookState[name] = 'fail';
        dlog('stage=hook-install item=' + name + ' ok=false reason=' +
          String(e && e.message || e).slice(0, 120) +
          ' top=' + (window === window.top));
      }
    }
    // gecko39: websocket-rx hook removed (Xray length crash)
    // gecko34-diag: 页面错误捕获（wrappedJSObject+exportFunction 绕 CSP，
    // 与已生效 download hook 同法）。只记首行脱敏摘要，限 30 条/分钟。
    if (hookState['page-error'] !== 'ok') {
      try {
        var errLogCount = 0, errLogWindow = 0;
        var pageErr = function (kind, msg, src) {
          var now = Date.now();
          if (now - errLogWindow > 60000) { errLogWindow = now; errLogCount = 0; }
          diagCount('pageError');
          if (++errLogCount > 30) return;
          dlog('stage=page-error kind=' + kind +
            ' intentAgeMs=' + intentAgeMs() +
            ' msg=[' + textSummary(String(msg || '').split('\n')[0], 160) + ']' +
            (src ? ' src=' + safeUrl(src) : '') +
            ' top=' + (window === window.top));
        };
        var onErr = exportFunction(function (ev) {
          try {
            var m = '';
            try { m = ev && (ev.message || (ev.error && ev.error.message) || ''); } catch (e) {}
            var src = '';
            try { src = ev && ev.filename || ''; } catch (e) {}
            if (!m && ev && ev.target && ev.target !== pw) {
              m = 'resource-error ' + (ev.target.tagName || '?');
              try { src = ev.target.src || ev.target.href || ''; } catch (e) {}
            }
            pageErr('window-error', m || 'unknown', src);
          } catch (e) {}
        }, pw);
        pw.addEventListener('error', onErr, true);
        var onRej = exportFunction(function (ev) {
          try {
            var r = ev && ev.reason;
            pageErr('unhandledrejection',
              (r && (r.message || r)) || 'unknown', '');
          } catch (e) {}
        }, pw);
        pw.addEventListener('unhandledrejection', onRej);
        hookState['page-error'] = 'ok';
        dlog('stage=hook-install item=page-error ok=true verify=listener-added' +
          ' top=' + (window === window.top));
      } catch (e) {
        hookState['page-error'] = 'fail';
        dlog('stage=hook-install item=page-error ok=false reason=' +
          String(e && e.message || e).slice(0, 120));
      }
    }
    install('console.error',
      function () { return pw.console && pw.console.error; },
      function (orig) {
        return function () {
          try {
            var first = arguments.length ? String(arguments[0]) : '';
            var now = Date.now();
            if (now - (hookState._ceWin || 0) > 60000) {
              hookState._ceWin = now; hookState._ceCount = 0;
            }
            diagCount('pageError');
            if (++hookState._ceCount <= 30) {
              dlog('stage=page-error kind=console-error' +
                ' intentAgeMs=' + intentAgeMs() +
                ' msg=[' + textSummary(first.split('\n')[0], 160) + ']' +
                ' top=' + (window === window.top));
            }
          } catch (e) {}
          return orig.apply(pw.console, arguments);
        };
      },
      function (fn) { pw.console.error = fn; },
      function () { return pw.console.error; });
    install('URL.createObjectURL',
      function () { return pw.URL && pw.URL.createObjectURL; },
      function (orig) {
        return function (obj) {
          var url = orig.call(pw.URL, obj);
          try {
            var size = 0, type = '';
            try { size = obj && obj.size || 0; } catch (e) {}
            try { type = obj && obj.type || ''; } catch (e) {}
            onCreateObjectURL(String(url), obj, size, type);
          } catch (e) {
            dlog('stage=fail reason=createObjectURL-hook ' + (e && e.message));
          }
          return url;
        };
      },
      function (fn) { pw.URL.createObjectURL = fn; },
      function () { return pw.URL.createObjectURL; });
    install('URL.revokeObjectURL',
      function () { return pw.URL && pw.URL.revokeObjectURL; },
      function (orig) {
        return function (url) {
          try {
            if (blobMap[String(url)]) {
              dlog('stage=revokeObjectURL mapped=true pending=' +
                !!(pendingBlob && pendingBlob.url === String(url)) +
                ' note=blob-ref-retained');
            }
          } catch (e) {}
          return orig.call(pw.URL, url);
        };
      },
      function (fn) { pw.URL.revokeObjectURL = fn; },
      function () { return pw.URL.revokeObjectURL; });
    install('HTMLAnchorElement.prototype.click',
      function () {
        return pw.HTMLAnchorElement && pw.HTMLAnchorElement.prototype &&
          pw.HTMLAnchorElement.prototype.click;
      },
      function (orig) {
        return function () {
          try {
            var href = '';
            var filename = null;
            var connected = false;
            try { href = this.href || ''; } catch (e) {}
            try {
              filename = this.hasAttribute && this.hasAttribute('download')
                ? (this.getAttribute('download') || '') : null;
            } catch (e) {}
            try { connected = !!this.isConnected; } catch (e) {}
            if (href && onAnchorClick(String(href), filename, connected)) return;
          } catch (e) {
            dlog('stage=fail reason=anchor-click-hook ' + (e && e.message));
          }
          return orig.apply(this, arguments);
        };
      },
      function (fn) { pw.HTMLAnchorElement.prototype.click = fn; },
      function () { return pw.HTMLAnchorElement.prototype.click; });
    install('window.open',
      function () { return pw.open; },
      function (orig) {
        return function (url) {
          try {
            if (url && onWindowOpen(String(url))) return null;
          } catch (e) {
            dlog('stage=fail reason=window-open-hook ' + (e && e.message));
          }
          return orig.apply(pw, arguments);
        };
      },
      function (fn) { pw.open = fn; },
      function () { return pw.open; });
    // 原生缺失的 API 也注入（showSaveFilePicker 在 Firefox 不存在）：
    // orig 可为 undefined，校验只看回读为函数且非原值。
    function installDefine(name, getOrig, makeHook, assign, readBack) {
      if (hookState[name] === 'ok') {
        var v0 = verifyHook(readBack, hookState[name + 'Fn'],
          hookState[name + 'Orig']);
        if (v0 !== 'still-original' && v0 !== 'readback-not-function' &&
            v0 !== 'readback-threw') return;
        dlog('stage=hook-install item=' + name +
          ' ok=false reason=overwritten-reinstalling verify=' + v0);
      }
      try {
        var orig = null;
        try { orig = getOrig(); } catch (e) {}
        var existed = typeof orig === 'function';
        var hook = makeHook(existed ? orig : null);
        var exported = exportFunction(hook, pw);
        assign(exported);
        var verify = verifyHook(readBack, exported, existed ? orig : null);
        var ok = verify !== 'readback-not-function' &&
          verify !== 'readback-threw' && verify !== 'still-original';
        hookState[name] = ok ? 'ok' : 'fail';
        hookState[name + 'Fn'] = exported;
        hookState[name + 'Orig'] = existed ? orig : null;
        dlog('stage=hook-install item=' + name + ' ok=' + ok +
          ' verify=' + verify + ' existed=' + existed +
          ' top=' + (window === window.top));
      } catch (e) {
        hookState[name] = 'fail';
        dlog('stage=hook-install item=' + name + ' ok=false reason=' +
          String(e && e.message || e).slice(0, 120) +
          ' top=' + (window === window.top));
      }
    }
    installDefine('window.showSaveFilePicker',
      function () { return pw.showSaveFilePicker; },
      function () {
        return function (options) { return onShowSaveFilePicker(options); };
      },
      function (fn) { pw.showSaveFilePicker = fn; },
      function () { return pw.showSaveFilePicker; });
    installDefine('navigator.share',
      function () { return pw.navigator && pw.navigator.share; },
      function (orig) {
        return function (data) { return onNavigatorShare(orig, data); };
      },
      function (fn) {
        try { pw.navigator.share = fn; }
        catch (e) {
          Object.defineProperty(pw.navigator, 'share',
            { value: fn, configurable: true, writable: true });
        }
      },
      function () { return pw.navigator.share; });
    installDefine('navigator.canShare',
      function () { return pw.navigator && pw.navigator.canShare; },
      function (orig) {
        return function (data) { return onNavigatorCanShare(orig, data); };
      },
      function (fn) {
        try { pw.navigator.canShare = fn; }
        catch (e) {
          Object.defineProperty(pw.navigator, 'canShare',
            { value: fn, configurable: true, writable: true });
        }
      },
      function () { return pw.navigator.canShare; });
    installDefine('navigator.msSaveBlob',
      function () { return pw.navigator && pw.navigator.msSaveBlob; },
      function () {
        return function (blob, filename) {
          dlog('stage=msSaveBlob file=' + (filename || '-') +
            ' size=' + (blob && blob.size || 0));
          claimIntent('msSaveBlob');
          runBlobDownload('mssave:///' + (filename || 'download'), blob,
            filename || '', 'msSaveBlob');
          return true;
        };
      },
      function (fn) {
        try { pw.navigator.msSaveBlob = fn; } catch (e) {}
      },
      function () { return pw.navigator.msSaveBlob; });
  }
  installPageHooks();
  // document_start 时页面对象可能尚未齐备/被后续脚本覆盖：
  // DOMContentLoaded 与 +2.5s 各复检补装一次（已 ok 且未被覆盖跳过）。
  try {
    document.addEventListener('DOMContentLoaded', installPageHooks);
  } catch (e) {}
  setTimeout(installPageHooks, 2500);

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
    },
    // 页面世界 hook（content.js 内联版，若 CSP 放行）转来的下载
    // 意图，在本 frame 隔离世界 fetch（blob 归属 frame 正确）。
    runIntercept: function (url, filename, via) {
      var href = String(url || '');
      var rec = blobMap[href];
      if (schemeOf(href) === 'blob' && rec && rec.blob) {
        claimIntent(String(via || 'page-intent'));
        runBlobDownload(href, rec.blob, String(filename || ''),
          String(via || 'page-intent'));
        return;
      }
      startIntercept(href, String(filename || ''),
        String(via || 'page-intent'));
    },
    downloadReason: downloadReason,
    hookState: function () { return hookState; },
    intentState: function () {
      return intent ? {
        id: intent.id, strong: intent.strong, ageMs: intentAgeMs(),
        claimedBy: intent.claimedBy
      } : null;
    }
  };
  dlog('stage=module-loaded version=' + VERSION +
    ' top=' + (window === window.top));
})();

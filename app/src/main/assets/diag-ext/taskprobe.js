// TaskProbe 隔离世界版（Gecko content script 直接执行，不经页面内联注入/eval，
// 不受 muse.ai CSP 拦截）。逻辑同源 TaskProbeHelper.getCoreScript()，
// 改逻辑先改 Java 版再重新提取同步本文件（VERSION 后缀 -isolated）。
// gecko15 按原版方法对齐：started 只由发送回车/发送点击/重试触发
// （原版无 idle 停止按钮兜底，gecko5 加入的 idle-stop 会造重复标题
// 「生成中任务」与假 running/completed 循环，已删）；完成判定恢复原版
// （停止按钮可见或流在途则继续，否则 DOM 静默 4.5s+网络静默 2.5s，
// 或 DOM 静默 12s 兜底；gecko11 的 stop-missing 6s 已删）。
// 隔离世界差异：页面 fetch/EventSource wrap 失效，流在途信号改由
// background webRequest 等价提供（POST 开始/响应头/完成，见
// background.js task-net），inFlightStreams/lastStreamActivityAt 语义同原版。
// 回传经 content.js 隔离桥垫片 MuseTask.onTaskEvent；
// start/stop 由 native 经 port 下发 taskprobe-control（见 content.js）。
// [taskboard] 五段：probe-start / emit / bridge / store / render。
(function () {
  'use strict';

  var VERSION = '1.8-isolated';
  if (window.__museTaskProbe && window.__museTaskProbe.version === VERSION) {
    return;
  }
  if (window.__museTaskProbe && typeof window.__museTaskProbe.stop === 'function') {
    try { window.__museTaskProbe.stop(); } catch (e) {}
  }

  var POLL_MS = 1500;
  var MIN_ACTIVE_MS = 2500;
  var QUIET_COMPLETE_MS = 4500;
  var QUIET_FALLBACK_MS = 12000;
  var STREAM_STALE_MS = 30000;
  var IDLE_APPROVAL_DEBOUNCE_MS = 600;
  var HEARTBEAT_MS = 30000;
  var RE_STOP_BTN = /^(stop|stop generating|停止|停止生成|取消生成|abort)$/i;
  var RE_SEND_BTN = /(send|submit|发送|提交|重试|重新生成|regenerate|retry|arrow-up|paper-plane)/i;
  var RE_REVIEW_WORD = /^(允许|允许一次|仅允许一次|始终允许|总是允许|永远允许|始终允许此站点|总是允许此站点|审核|批准|allow|allow once|always allow|always allow this site|approve|review)$/i;
  var RE_IGNORE_URL = /\.(js|css|png|jpg|jpeg|webp|svg|woff2?|ico|map)(\?|$)|telemetry|analytics|beacon|metrics|heartbeat|favicon/i;
  // gecko43: 发送卡住标记（页面气泡下方状态文字），持续出现才上报
  var RE_SEND_STUCK = /(仍在发送中|未确认送达|发送失败|failed\s+to\s+send|not\s+delivered|still\s+sending)/i;
  var SEND_STUCK_MS = 30000;

  var running = false;
  var pollTimer = null;
  var domObserver = null;
  var idleApprovalObserver = null;
  var idleCheckTimer = null;
  var taskActive = false;
  var taskStartedAt = 0;
  var currentTaskUrl = '';
  var currentTitle = '';
  var reviewReportedForTask = false;
  var inFlightStreams = 0;
  var lastStreamActivityAt = 0;
  var lastDomChangedAt = 0;
  var lastObservedUrl = '';
  var lastHeartbeatAt = 0;
  var sendStuckSince = 0;
  var sendStuckActive = false;

  function norm(s) {
    return (s || '').replace(/\s+/g, ' ').trim();
  }

  function diagLog(msg) {
    try { if (window.__museDiagLog) window.__museDiagLog('taskboard', '[taskboard] ' + msg); } catch (e) {}
  }

  function emit(payload) {
    if (!running || !payload || !payload.type) return;
    var msg = {
      __museTask: true,
      type: payload.type,
      url: payload.url || (window.location ? window.location.href : ''),
      title: payload.title || '',
      summary: payload.summary || '',
      source: payload.source || ''
    };
    var raw = JSON.stringify(msg);
    diagLog('stage=emit type=' + msg.type + ' source=' + (msg.source || '-') + ' title=' + String(msg.title || '').slice(0, 48));
    try {
      if (window.chrome && window.chrome.webview && typeof window.chrome.webview.postMessage === 'function') {
        window.chrome.webview.postMessage(raw);
        return;
      }
    } catch (e) {}
    try {
      if (window.MuseTask && typeof window.MuseTask.onTaskEvent === 'function') {
        window.MuseTask.onTaskEvent(raw);
      }
    } catch (e) {}
  }

  function isMuseApiUrl(url) {
    if (!url || typeof url !== 'string') return false;
    if (RE_IGNORE_URL.test(url)) return false;
    if (url.charAt(0) === '/') return true;
    try {
      var u = new URL(url, window.location.href);
      var h = (u.hostname || '').toLowerCase();
      return h === 'muse.ai' || h.endsWith('.muse.ai') || h === 'meta.ai' || h.endsWith('.meta.ai');
    } catch (e) {
      return false;
    }
  }

  function proxyStreamReader(body) {
    if (!body || body.__museReaderWrapped || typeof body.getReader !== 'function') return;
    try {
      body.__museReaderWrapped = true;
      var origGetReader = body.getReader;
      body.getReader = function () {
        var reader = origGetReader.apply(this, arguments);
        if (!reader || reader.__museStreamProxied || typeof reader.read !== 'function') return reader;
        try {
          reader.__museStreamProxied = true;
          var active = true;
          inFlightStreams += 1;
          lastStreamActivityAt = Date.now();
          var finishReader = function () {
            if (!active) return;
            active = false;
            inFlightStreams = Math.max(0, inFlightStreams - 1);
            lastStreamActivityAt = Date.now();
          };
          var origRead = reader.read;
          reader.read = function () {
            lastStreamActivityAt = Date.now();
            return origRead.apply(this, arguments).then(function (res) {
              lastStreamActivityAt = Date.now();
              if (!res || res.done) finishReader();
              return res;
            }, function (err) {
              finishReader();
              throw err;
            });
          };
          if (typeof reader.cancel === 'function') {
            var origCancel = reader.cancel;
            reader.cancel = function () {
              finishReader();
              return origCancel.apply(this, arguments);
            };
          }
          if (typeof reader.releaseLock === 'function') {
            var origRelease = reader.releaseLock;
            reader.releaseLock = function () {
              finishReader();
              return origRelease.apply(this, arguments);
            };
          }
        } catch (e) {}
        return reader;
      };
    } catch (e) {}
  }

  function wrapNetworkOnce() {
    if (window.__museTaskNetWrapped) return;
    window.__museTaskNetWrapped = true;
    // 原版在页面世界 wrap fetch/EventSource 数在途流；隔离世界
    // window.fetch 只读且拦不到页面流。等价事件源：background
    // webRequest 统计本 tab 的 muse POST 在途数，经 runtime 消息
    // 下发 {type:'task-net', inFlight, lastActivity}。流式响应
    // onCompleted 在流结束时触发，等价原版 reader done。
    try {
      browser.runtime.onMessage.addListener(function (msg) {
        if (!msg || msg.type !== 'task-net') return;
        inFlightStreams = Math.max(0, msg.inFlight | 0);
        lastStreamActivityAt = msg.lastActivity || Date.now();
        diagLog('stage=probe-net inFlight=' + inFlightStreams);
      });
      diagLog('stage=probe-netwrap source=background-webRequest');
    } catch (e) {
      diagLog('stage=probe-netwrap FAILED ' + (e && e.message) + ' degrade=dom-only');
    }
  }

  function composerValue(el) {
    if (!el) return '';
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') return norm(el.value);
    return norm(el.textContent);
  }

  function findComposerNear(el) {
    var node = el;
    for (var d = 0; d < 6 && node && node.nodeType === 1; d++) {
      if (node.querySelector) {
        var box = node.querySelector('textarea, [contenteditable="true"], [role="textbox"]');
        if (box) return composerValue(box);
      }
      node = node.parentElement;
    }
    var fallback = document.querySelector('textarea, [contenteditable="true"][role="textbox"], [contenteditable="true"]');
    return composerValue(fallback);
  }

  function isVisibleControl(el) {
    if (!el || !el.isConnected || !el.getClientRects) return false;
    var r = el.getBoundingClientRect();
    if (!r || r.width <= 0 || r.height <= 0) return false;
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
    return true;
  }

  function hasVisibleStopButton() {
    var btns = document.querySelectorAll('button, [role="button"]');
    for (var i = 0; i < btns.length; i++) {
      var b = btns[i];
      if (!isVisibleControl(b)) continue;
      var t = norm(b.textContent);
      var lbl = norm(b.getAttribute('aria-label') || b.getAttribute('title') || '');
      if ((t && RE_STOP_BTN.test(t)) || (lbl && RE_STOP_BTN.test(lbl))) return true;
    }
    return false;
  }

  function hasVisibleApprovalPrompt() {
    var arrows = document.querySelectorAll('button[aria-label*="更多允许选项"], button[aria-label*="more allow" i]');
    for (var a = 0; a < arrows.length; a++) {
      if (isVisibleControl(arrows[a])) return true;
    }
    var cards = document.querySelectorAll('[role="group"][aria-label*="批准请求"], [role="group"][aria-label*="审批请求"], [role="group"][aria-label*="approval request" i], section[aria-label="需要审核"], section[aria-label*="Needs review" i]');
    for (var c = 0; c < cards.length; c++) {
      var cardBtns = cards[c].querySelectorAll('button, [role="button"]');
      for (var j = 0; j < cardBtns.length; j++) {
        if (isVisibleControl(cardBtns[j])) return true;
      }
    }
    var scopes = document.querySelectorAll('[role="dialog"], [role="alertdialog"], [class*="modal"], [class*="dialog"], [class*="panel"], [class*="approval"], [class*="permission"], [class*="banner"]');
    for (var s = 0; s < scopes.length; s++) {
      var btns = scopes[s].querySelectorAll('button, [role="button"]');
      for (var i = 0; i < btns.length; i++) {
        var b = btns[i];
        if (!isVisibleControl(b)) continue;
        var t = norm(b.textContent).replace(/[▾⌄▼∨⌵▽]/g, '').trim();
        if (t && RE_REVIEW_WORD.test(t)) return true;
      }
    }
    return false;
  }


  function hasSendStuckMarker() {
    try {
      var main = document.querySelector('main') || document.body;
      if (!main) return false;
      var txt = String(main.innerText || main.textContent || '');
      var tail = txt.length > 3000 ? txt.slice(-3000) : txt;
      return RE_SEND_STUCK.test(tail);
    } catch (e) { return false; }
  }

  function clearSendStuck(reason) {
    var was = sendStuckActive;
    sendStuckSince = 0;
    sendStuckActive = false;
    if (was) diagLog('stage=send-clear reason=' + (reason || '-') + ' title=' + String(currentTitle || '').slice(0, 48));
  }

  function checkSendStuck(now) {
    var marker = hasSendStuckMarker();
    if (marker) {
      if (!sendStuckSince) sendStuckSince = now;
      if (!sendStuckActive && now - sendStuckSince >= SEND_STUCK_MS) {
        sendStuckActive = true;
        diagLog('stage=send-stuck elapsed=' + (now - sendStuckSince) + ' title=' + String(currentTitle || '').slice(0, 48));
      }
    } else if (sendStuckActive) {
      clearSendStuck('marker-gone');
    } else {
      sendStuckSince = 0;
    }
  }

  function extractLastSnippet() {
    var main = document.querySelector('main') || document.body;
    if (!main || !main.querySelectorAll) return '';
    var blocks = main.querySelectorAll('article, [data-message-author-role="assistant"], [class*="assistant"], [class*="message"], p');
    for (var i = blocks.length - 1; i >= 0; i--) {
      var t = norm(blocks[i].textContent);
      if (t && t.length >= 6 && t !== currentTitle) {
        return t.length > 80 ? t.slice(0, 80) : t;
      }
    }
    return '';
  }

  function stopActiveTracking() {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    if (domObserver) { try { domObserver.disconnect(); } catch (e) {} domObserver = null; }
  }

  function startActiveTracking() {
    if (!running) return;
    if (!pollTimer) {
      pollTimer = setInterval(poll, POLL_MS);
    }
    if (!domObserver && typeof MutationObserver === 'function') {
      try {
        var root = document.body || document.querySelector('main') || document.documentElement;
        if (root) {
          domObserver = new MutationObserver(function () {
            lastDomChangedAt = Date.now();
          });
          domObserver.observe(root, { childList: true, characterData: true, subtree: true });
        }
      } catch (e) {}
    }
  }

  function beginTask(promptTitle, source) {
    var now = Date.now();
    var href = window.location ? window.location.href : '';
    taskActive = true;
    taskStartedAt = now;
    currentTaskUrl = href;
    currentTitle = norm(promptTitle).slice(0, 48) || '新对话任务';
    reviewReportedForTask = false;
    lastObservedUrl = href;
    lastDomChangedAt = now;
    lastStreamActivityAt = now;
    lastHeartbeatAt = now;
    clearSendStuck('new-task');
    startActiveTracking();
    emit({ type: 'started', source: source || 'send', url: href, title: currentTitle, summary: '正在生成回复…' });
  }

  function onKeyDown(e) {
    if (!running || !e) return;
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
    var target = e.target;
    if (!target || target.nodeType !== 1) return;
    var isComposer = target.tagName === 'TEXTAREA' || target.isContentEditable || target.getAttribute('role') === 'textbox';
    if (!isComposer) return;
    var txt = composerValue(target);
    if (!txt) return;
    beginTask(txt, 'send-enter');
  }

  function onClick(e) {
    if (!running || !e || !e.target) return;
    var btn = e.target.closest ? e.target.closest('button, [role="button"], input[type="submit"]') : null;
    if (!btn || !isVisibleControl(btn)) return;
    var sig = [
      btn.type, btn.getAttribute('aria-label'), btn.getAttribute('title'),
      btn.getAttribute('data-testid'), norm(btn.textContent), String(btn.className || '')
    ].join(' ');
    if (btn.type === 'submit' || RE_SEND_BTN.test(sig)) {
      var txt = findComposerNear(btn);
      if (txt || /(重试|重新生成|regenerate|retry)/i.test(sig)) {
        beginTask(txt || currentTitle || '重新生成任务', 'send-click');
      }
    }
  }

  function onIdleDomMutations(records) {
    if (!running || taskActive || idleCheckTimer || !records) return;
    var hasEl = false;
    for (var i = 0; i < records.length && !hasEl; i++) {
      var added = records[i].addedNodes;
      if (!added) continue;
      for (var j = 0; j < added.length; j++) {
        if (added[j] && added[j].nodeType === 1) {
          hasEl = true;
          break;
        }
      }
    }
    if (!hasEl) return;
    idleCheckTimer = setTimeout(function () {
      idleCheckTimer = null;
      if (!running || taskActive) return;
      if (hasVisibleApprovalPrompt()) {
        var now = Date.now();
        var href = window.location ? window.location.href : '';
        taskActive = true;
        taskStartedAt = now;
        currentTaskUrl = href;
        currentTitle = currentTitle || '等待审批';
        reviewReportedForTask = true;
        lastObservedUrl = href;
        lastDomChangedAt = now;
        lastStreamActivityAt = now;
        startActiveTracking();
        diagLog('stage=probe-idle-detect approval confirmed begin review source=idle-review');
        emit({ type: 'review', source: 'idle-review', url: href, title: currentTitle, summary: '等待审核确认' });
      } else {
        diagLog('stage=probe-filter idle-review dropped reason=not-visible-on-recheck');
      }
    }, IDLE_APPROVAL_DEBOUNCE_MS);
  }

  function poll() {
    if (window.__museDownloadActive) return; // gecko38 下载降载
    if (!running || !taskActive) return;
    var now = Date.now();
    var href = window.location ? window.location.href : '';
    checkSendStuck(now);

    if (inFlightStreams > 0 && (now - lastStreamActivityAt) >= STREAM_STALE_MS) {
      inFlightStreams = 0;
    }

    if (href && href !== lastObservedUrl) {
      lastObservedUrl = href;
      currentTaskUrl = href;
      emit({ type: 'progress', url: href, title: currentTitle, summary: '正在生成回复…' });
    }

    // 心跳仅供 Store 失联过期续命（gecko11 保留项），不参与检测判定。
    if (now - lastHeartbeatAt >= HEARTBEAT_MS) {
      lastHeartbeatAt = now;
      emit({ type: 'progress', source: 'heartbeat', url: href || currentTaskUrl, title: currentTitle, summary: '正在生成回复…' });
    }
    var approvalVisible = hasVisibleApprovalPrompt();
    if (approvalVisible) {
      if (!reviewReportedForTask) {
        reviewReportedForTask = true;
        emit({ type: 'review', source: 'poll-review', url: href || currentTaskUrl, title: currentTitle, summary: '等待审核确认' });
      }
      return;
    }

    var stopVisible = hasVisibleStopButton();
    if (stopVisible || inFlightStreams > 0) {
      if (reviewReportedForTask) {
        reviewReportedForTask = false;
        emit({ type: 'progress', url: href || currentTaskUrl, title: currentTitle, summary: '正在生成回复…' });
      }
      return;
    }

    var elapsed = now - taskStartedAt;
    var domQuiet = now - lastDomChangedAt;
    var netQuiet = now - lastStreamActivityAt;
    // gecko44: 页面仍有「仍在发送中/未确认送达」时不判完成，避免断链后被 dom-quiet 误判
    if (hasSendStuckMarker()) return;
    if (elapsed >= MIN_ACTIVE_MS && ((domQuiet >= QUIET_COMPLETE_MS && netQuiet >= 2500) || domQuiet >= QUIET_FALLBACK_MS)) {
      diagLog('stage=probe-complete reason=dom-quiet elapsed=' + elapsed
        + ' domQuiet=' + domQuiet + ' netQuiet=' + netQuiet + ' inFlight=' + inFlightStreams);
      var doneUrl = href || currentTaskUrl;
      var doneTitle = currentTitle;
      clearSendStuck('completed');
      taskActive = false;
      currentTitle = '';
      reviewReportedForTask = false;
      stopActiveTracking();
      emit({ type: 'completed', source: 'dom-quiet', url: doneUrl, title: doneTitle, summary: extractLastSnippet() || '回复已完成' });
    }
  }

  function start() {
    if (running) { diagLog('stage=probe-start already-running'); return; }
    running = true;
    diagLog('stage=probe-start version=' + VERSION + ' world=isolated url=' + location.pathname);
    try { wrapNetworkOnce(); } catch (e) {
      diagLog('stage=probe-netwrap FAILED ' + (e && e.message) + ' continue=dom-only');
    }
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('click', onClick, true);
    lastObservedUrl = window.location ? window.location.href : '';
    lastDomChangedAt = Date.now();
    if (!idleApprovalObserver && typeof MutationObserver === 'function') {
      try {
        var root = document.documentElement || document.body;
        if (root) {
          idleApprovalObserver = new MutationObserver(onIdleDomMutations);
          idleApprovalObserver.observe(root, { childList: true, subtree: true });
        }
      } catch (e) {}
    }
  }

  function stop() {
    if (!running) return;
    diagLog('stage=probe-stop');
    running = false;
    taskActive = false;
    clearSendStuck('stop');
    currentTitle = '';
    reviewReportedForTask = false;
    inFlightStreams = 0;
    document.removeEventListener('keydown', onKeyDown, true);
    document.removeEventListener('click', onClick, true);
    stopActiveTracking();
    if (idleApprovalObserver) { try { idleApprovalObserver.disconnect(); } catch (e) {} idleApprovalObserver = null; }
    if (idleCheckTimer) { clearTimeout(idleCheckTimer); idleCheckTimer = null; }
  }

  window.__museTaskProbe = {
    version: VERSION,
    start: start,
    stop: stop,
    isRunning: function () { return running; },
    stats: function () { return { running: running, taskActive: taskActive, inFlightStreams: inFlightStreams, version: VERSION }; }
  };
})();


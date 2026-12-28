// Muse Launcher 内置扩展 content script（document_start, all_frames）
// 职责：1) 页面世界 hook 注入（WS/fetch/XHR/RTC/Worker/WebCodecs/canvas）
//       2) native <-> page JS eval 桥（JsBridge）；页面 hook 被 CSP 拦时
//          eval 降级到本隔离世界执行（DOM 探针可用，fiber 不可见）
//       3) AutoApprove 在隔离世界执行（autoapprove.js 同目录先加载），
//          native 只下发 autoapprove-control 策略，不依赖页面注入/CSP
//       4) 额度探针在隔离世界执行（quota.js 同目录先加载），native 下发
//          quota-control 触发，[quota] 四段打点 req/resp/parse/emit
//       5) 任务探针在隔离世界执行（taskprobe.js 同目录先加载），native
//          下发 taskprobe-control，[taskboard] 五段打点
// 全链路打点：[chain] 扩展注入/content-hello/hook/CSP/eval 路径，
// [autoapprove] 引擎 start/scan/click（autoapprove.js 内），均带 acct（native 补）
// 脱敏：URL 去 query，文本截断，敏感键打码（native 侧再兜底）。
(function () {
  "use strict";
  var NONCE = "muse-bridge-" + Math.random().toString(36).slice(2);
  var port = null;
  try {
    port = browser.runtime.connectNative("muse_diag");
  } catch (e) { /* native 未就绪时 diag 事件走 sendNativeMessage 兜底 */ }

  function send(obj) {
    try {
      if (port) { port.postMessage(obj); return "port"; }
    } catch (e) {
      logPostFailure(obj, e);
    }
    try { browser.runtime.sendNativeMessage("muse_diag", obj); return "native"; } catch (e) {
      logPostFailure(obj, e);
    }
    return "fail";
  }
  var __postFailAt = 0;
  function logPostFailure(obj, e) {
    var now = Date.now();
    if (now - __postFailAt < 5000) return;
    __postFailAt = now;
    try {
      send({ type: "diag", kind: "chain",
        text: "port-post-failed type=" + String(obj && obj.type || "?") +
          " method=" + String(obj && obj.method || "-") +
          " err=" + String(e && e.message || e).slice(0, 120),
        url: safeUrl(location.href), top: window === window.top });
    } catch (e2) {}
  }
  // gecko40: bridge 消息参数统一 JSON 字符串化（argsJson 单字符串字段）。
  // gecko39 日志实证：带 number 的 args 数组（onIntentStart/onIntentProgress/
  // onInterceptBegin）内容脚本发出后原生收不到，纯字符串 args 都能到；
  // 改用单字符串字段绕开该通道对混合类型数组的传递问题；send 异常留日志，
  // 便于下次日志确认丢在哪一层（postMessage 抛错 vs 通道静默丢）。
  function sendBridge(name, method, args) {
    var json = "[]";
    try { json = JSON.stringify(args || []); } catch (e) { json = "[]"; }
    var route = send({ type: "bridge", name: name, method: method, argsJson: json,
      url: safeUrl(location.href) });
    // gecko40 取证：MuseDownload 桥（onChunk 除外）记一条发送结果，
    // 配合原生 [[bridge]] 行定位丢失层：
    //   route=port 且原生无 [[bridge]] -> GeckoView 端口通道静默丢；
    //   route=fail 或伴随 port-post-failed -> 发送端异常。
    if (name === "MuseDownload" && method !== "onChunk" && method !== "onMediaChunk") {
      diag("chain", "bridge-sent " + name + "." + method + " route=" + route +
        " jsonLen=" + json.length + " top=" + (window === window.top));
    }
  }
  function safeUrl(u) {
    try { var x = new URL(String(u), location.href); return x.protocol + "//" + x.host + x.pathname; }
    catch (e) { return "invalid-url"; }
  }
  function diag(kind, text) {
    send({ type: "diag", kind: kind, text: String(text).slice(0, 600), url: safeUrl(location.href), top: window === window.top });
  }
  // 隔离世界 diag 出口：autoapprove.js 的 diagLog 走这里直达 native，
  // 不经页面 postMessage（CSP 拦页面注入时依然可用）。
  window.__museDiagLog = function (kind, msg) { diag(kind, msg); };
  window.__museAutoApproveWorld = "isolated";
  var hookInstalled = false;
  var evalMode = "page"; // page | isolated（hook 被拦后锁定 isolated 防双跑）
  var injectAt = Date.now();
  // 隔离世界桥垫片：eval 降级隔离执行时探针脚本调用 MuseTask 等仍能回 native
  function isoBridge(name, methods) {
    var obj = {};
    methods.forEach(function (m) {
      obj[m] = function () {
        var args = Array.prototype.slice.call(arguments);
        if (name === "MuseTask") diag("taskboard", "[taskboard] stage=bridge MuseTask." + m + " len=" + String(args[0] || "").length);
        else if (m !== "onChunk" && m !== "onMediaChunk" && m !== "onProfileDom" && m !== "onProfileVideo") diag("bridge", name + "." + m + " (isolated)");
        sendBridge(name, m, args);
      };
    });
    return obj;
  }
  window.MuseTask = isoBridge("MuseTask", ["onTaskEvent"]);
  window.MuseNotify = isoBridge("MuseNotify", ["onNotifyEvent"]);
  window.MuseFuelNative = isoBridge("MuseFuelNative", ["onFuelEvent"]);
  window.MusePool = isoBridge("MusePool", ["onPoolEvent", "onMediaBegin", "onMediaChunk",
    "onMediaEnd", "onHandoffStreamConsumed", "onHandoffRevealReady", "onProfileSync",
    "onStandaloneQuota", "onProfileDom", "onProfileVideo"]);
  var isoCancelled = {};
  window.__museCancelDownload = function (token) { isoCancelled[token] = true; };
  window.MuseDownload = isoBridge("MuseDownload", ["onBegin", "onChunk", "onEnd", "onFetchFailed",
    "onInterceptStart", "onInterceptBegin", "onInterceptFailed", "onLongPressImage", "onIntentStart", "onIntentProgress"]);
  window.MuseDownload.isCancelled = function (token) { return !!isoCancelled[token]; };

  // ---- 页面世界脚本：hook + eval 执行器 ----
  // 以函数 toString 注入，避免字符串转义；CSP 拦截时降级为 wrappedJSObject 基础 hook。
  function pageMain(nonce) {
    if (window.__museBridgeInstalled) return;
    window.__museBridgeInstalled = true;
    function safe(u) {
      try { var x = new URL(String(u), location.href); return x.protocol + "//" + x.host + x.pathname; }
      catch (e) { return "invalid-url"; }
    }
    function emit(kind, msg) {
      try { window.postMessage({ __muse: nonce, type: "diag", kind: kind, text: String(msg).slice(0, 600) }, "*"); } catch (e) {}
    }
    // 页面脚本（AutoApprove/TaskProbe 等）统一 diag 出口 -> DiagLog
    window.__museDiagLog = function (kind, msg) { emit(kind, msg); };
    var budget = { ok: 300 };
    function netOk() { if (budget.ok > 0) { budget.ok--; return true; } return false; }

    // WebSocket + 每秒流量汇总（接管画面命脉）
    try {
      var OrigWS = window.WebSocket;
      var trackedSockets = []; // gecko43: 供 net-control reset-ws 主动重建半死连接
      window.WebSocket = function (url, protocols) {
        var ws = protocols ? new OrigWS(url, protocols) : new OrigWS(url);
        for (var si = trackedSockets.length - 1; si >= 0; si--) {
          if (!trackedSockets[si] || trackedSockets[si].readyState === 3) trackedSockets.splice(si, 1);
        }
        trackedSockets.push(ws);
        var st = { rx: 0, rxBytes: 0, tx: 0, txBytes: 0, max: 0, bin: 0, txt: 0 };
        emit("ws", "connect " + safe(url));
        ws.addEventListener("open", function () { emit("ws", "open " + safe(url)); });
        ws.addEventListener("error", function () { emit("ws", "error " + safe(url)); });
        ws.addEventListener("close", function (ev) { emit("ws", "close code=" + ev.code + " " + safe(url)); });
        ws.addEventListener("message", function (ev) {
          var n = 0;
          if (typeof ev.data === "string") { n = ev.data.length; st.txt++; }
          else if (ev.data && ev.data.byteLength) { n = ev.data.byteLength; st.bin++; }
          else if (ev.data && ev.data.size) { n = ev.data.size; st.bin++; }
          st.rx++; st.rxBytes += n; if (n > st.max) st.max = n;
        });
        var origSend = ws.send.bind(ws);
        ws.send = function (data) {
          var n = typeof data === "string" ? data.length : (data && (data.byteLength || data.size)) || 0;
          st.tx++; st.txBytes += n;
          return origSend(data);
        };
        var timer = setInterval(function () {
          if (ws.readyState === 3) { clearInterval(timer); return; }
          if (st.rx || st.tx) {
            emit("ws-stat", safe(url) + " rx=" + st.rx + "/" + st.rxBytes + "B tx=" + st.tx + "/" + st.txBytes + "B max=" + st.max + " bin=" + st.bin + " txt=" + st.txt);
            st = { rx: 0, rxBytes: 0, tx: 0, txBytes: 0, max: 0, bin: 0, txt: 0 };
          }
        }, 1000);
        return ws;
      };
      window.WebSocket.prototype = OrigWS.prototype;
      ["CONNECTING", "OPEN", "CLOSING", "CLOSED"].forEach(function (k) { window.WebSocket[k] = OrigWS[k]; });
    } catch (e) { emit("hook", "ws-wrap-failed " + e.message); }

    // fetch / XHR
    try {
      var origFetch = window.fetch;
      window.fetch = function (input, init) {
        var url = typeof input === "string" ? input : (input && input.url) || "";
        var method = (init && init.method) || (input && input.method) || "GET";
        return origFetch.apply(this, arguments).then(function (resp) {
          if (resp.status >= 400 || netOk()) emit("fetch", method + " " + resp.status + " " + safe(url));
          return resp;
        }, function (err) { emit("fetch", method + " FAILED " + safe(url) + " " + err.message); throw err; });
      };
    } catch (e) { emit("hook", "fetch-wrap-failed " + e.message); }
    try {
      var origOpen = XMLHttpRequest.prototype.open;
      var origSendX = XMLHttpRequest.prototype.send;
      XMLHttpRequest.prototype.open = function (method, url) {
        this.__museMethod = method; this.__museUrl = url;
        return origOpen.apply(this, arguments);
      };
      XMLHttpRequest.prototype.send = function () {
        var xhr = this;
        xhr.addEventListener("loadend", function () {
          if (xhr.status >= 400 || xhr.status === 0 || netOk()) {
            emit("xhr", (xhr.__museMethod || "?") + " " + xhr.status + " " + safe(xhr.__museUrl || ""));
          }
        });
        return origSendX.apply(this, arguments);
      };
    } catch (e) { emit("hook", "xhr-wrap-failed " + e.message); }

    // RTCPeerConnection
    try {
      if (window.RTCPeerConnection) {
        var OrigRTC = window.RTCPeerConnection;
        window.RTCPeerConnection = function (cfg) {
          var pc = new OrigRTC(cfg);
          emit("rtc", "created iceServers=" + ((cfg && cfg.iceServers) ? cfg.iceServers.length : 0));
          ["iceconnectionstatechange", "connectionstatechange", "signalingstatechange"].forEach(function (ev) {
            pc.addEventListener(ev, function () {
              emit("rtc", ev + " ice=" + pc.iceConnectionState + " conn=" + pc.connectionState + " sig=" + pc.signalingState);
            });
          });
          pc.addEventListener("icecandidate", function (ev) {
            if (ev.candidate && ev.candidate.candidate) {
              var m = /typ (\w+)/.exec(ev.candidate.candidate);
              var p = / (udp|tcp) /i.exec(ev.candidate.candidate);
              emit("rtc", "candidate typ=" + (m ? m[1] : "?") + " proto=" + (p ? p[1] : "?"));
            }
          });
          pc.addEventListener("track", function (ev) {
            emit("rtc", "track kind=" + (ev.track && ev.track.kind));
          });
          return pc;
        };
        window.RTCPeerConnection.prototype = OrigRTC.prototype;
      }
    } catch (e) { emit("hook", "rtc-wrap-failed " + e.message); }

    // Worker / SharedWorker
    try {
      if (window.Worker) {
        var OrigWorker = window.Worker;
        window.Worker = function (url, opts) {
          var w = new OrigWorker(url, opts);
          emit("worker", "created " + safe(url) + " type=" + ((opts && opts.type) || "classic"));
          w.addEventListener("error", function (ev) { emit("worker", "error " + (ev.message || "") + " " + safe(ev.filename || url) + ":" + (ev.lineno || 0)); });
          w.addEventListener("messageerror", function () { emit("worker", "messageerror " + safe(url)); });
          return w;
        };
        window.Worker.prototype = OrigWorker.prototype;
      }
      if (window.SharedWorker) {
        var OrigSW = window.SharedWorker;
        window.SharedWorker = function (url, opts) {
          var w = new OrigSW(url, opts);
          emit("worker", "shared-created " + safe(url));
          w.addEventListener("error", function (ev) { emit("worker", "shared-error " + (ev.message || "")); });
          return w;
        };
        window.SharedWorker.prototype = OrigSW.prototype;
      }
    } catch (e) { emit("hook", "worker-wrap-failed " + e.message); }

    // WebCodecs VideoDecoder/AudioDecoder/Encoder
    ["VideoDecoder", "AudioDecoder", "VideoEncoder", "AudioEncoder"].forEach(function (name) {
      try {
        var Orig = window[name];
        if (!Orig) { emit("webcodecs", name + " MISSING"); return; }
        window[name] = function (init) {
          var counts = { decode: 0, output: 0 };
          var wrapped = {
            output: function (frame) {
              counts.output++;
              if (counts.output === 1 || counts.output % 300 === 0) {
                emit("webcodecs", name + " output#" + counts.output +
                  (frame && frame.codedWidth ? " " + frame.codedWidth + "x" + frame.codedHeight : ""));
              }
              if (init && init.output) init.output(frame);
            },
            error: function (err) {
              emit("webcodecs", name + " ERROR " + (err && err.message));
              if (init && init.error) init.error(err);
            }
          };
          var inst = new Orig(wrapped);
          emit("webcodecs", name + " created");
          var origConfigure = inst.configure.bind(inst);
          inst.configure = function (cfg) {
            emit("webcodecs", name + " configure codec=" + (cfg && cfg.codec) +
              (cfg && cfg.codedWidth ? " " + cfg.codedWidth + "x" + cfg.codedHeight : "") +
              " hw=" + (cfg && cfg.hardwareAcceleration));
            return origConfigure(cfg);
          };
          var verb = name.indexOf("Encoder") >= 0 ? "encode" : "decode";
          if (inst[verb]) {
            var origVerb = inst[verb].bind(inst);
            inst[verb] = function (chunk) {
              counts.decode++;
              if (counts.decode === 1 || counts.decode % 300 === 0) {
                emit("webcodecs", name + " " + verb + "#" + counts.decode + " queue=" + inst.decodeQueueSize + " state=" + inst.state);
              }
              return origVerb(chunk);
            };
          }
          return inst;
        };
        window[name].prototype = Orig.prototype;
        if (Orig.isConfigSupported) window[name].isConfigSupported = Orig.isConfigSupported.bind(Orig);
      } catch (e) { emit("hook", name + "-wrap-failed " + e.message); }
    });

    // OffscreenCanvas / createImageBitmap / canvas+video 出现
    try {
      if (window.OffscreenCanvas) {
        var OrigOC = window.OffscreenCanvas;
        window.OffscreenCanvas = function (w, h) {
          emit("canvas", "offscreen-created " + w + "x" + h);
          return new OrigOC(w, h);
        };
        window.OffscreenCanvas.prototype = OrigOC.prototype;
      }
      if (HTMLCanvasElement.prototype.transferControlToOffscreen) {
        var origTransfer = HTMLCanvasElement.prototype.transferControlToOffscreen;
        HTMLCanvasElement.prototype.transferControlToOffscreen = function () {
          try { var r = origTransfer.call(this); emit("canvas", "transferControlToOffscreen ok"); return r; }
          catch (e) { emit("canvas", "transferControlToOffscreen FAILED " + e.message); throw e; }
        };
      }
      if (window.createImageBitmap) {
        var origCIB = window.createImageBitmap;
        var cibCount = 0;
        window.createImageBitmap = function () {
          cibCount++;
          var n = cibCount;
          return origCIB.apply(this, arguments).then(function (bmp) {
            if (n === 1 || n % 100 === 0) emit("canvas", "createImageBitmap#" + n + " ok " + bmp.width + "x" + bmp.height);
            return bmp;
          }, function (err) { emit("canvas", "createImageBitmap#" + n + " FAILED " + err.message); throw err; });
        };
      }
      var seenMedia = new WeakSet();
      function scanMedia(root) {
        try {
          var els = (root.querySelectorAll ? root.querySelectorAll("canvas,video") : []);
          els.forEach(function (el) {
            if (seenMedia.has(el)) return;
            seenMedia.add(el);
            emit("media-el", el.tagName.toLowerCase() + " added " +
              (el.width || el.videoWidth || 0) + "x" + (el.height || el.videoHeight || 0) +
              " class=" + String(el.className || "").slice(0, 60));
          });
        } catch (e) {}
      }
      new MutationObserver(function (muts) {
        muts.forEach(function (m) {
          m.addedNodes.forEach(function (n) { if (n.nodeType === 1) scanMedia(n.parentNode || document); });
        });
      }).observe(document.documentElement || document, { childList: true, subtree: true });
    } catch (e) { emit("hook", "canvas-wrap-failed " + e.message); }

    // window error / unhandledrejection / click（只记目标祖先标签，不记文本）
    window.addEventListener("error", function (ev) {
      emit("window-error", (ev.message || "") + " " + safe(ev.filename || "") + ":" + (ev.lineno || 0));
    });
    window.addEventListener("unhandledrejection", function (ev) {
      var r = ev.reason;
      emit("unhandledrejection", (r && (r.stack || r.message)) ? String(r.stack || r.message).slice(0, 400) : String(r));
    });
    document.addEventListener("click", function (ev) {
      try {
        var chain = [];
        var el = ev.target;
        for (var i = 0; i < 5 && el && el.tagName; i++) {
          chain.push(el.tagName.toLowerCase() + (el.id ? "#" + el.id : "") +
            (el.className && typeof el.className === "string" ? "." + el.className.split(/\s+/).slice(0, 2).join(".") : ""));
          el = el.parentElement;
        }
        emit("click", chain.join(" < "));
      } catch (e) {}
    }, true);

    // iframe 出现
    try {
      new MutationObserver(function (muts) {
        muts.forEach(function (m) {
          m.addedNodes.forEach(function (n) {
            if (n.tagName === "IFRAME") emit("iframe", "added " + safe(n.src || ""));
            else if (n.querySelectorAll) n.querySelectorAll("iframe").forEach(function (f) { emit("iframe", "added " + safe(f.src || "")); });
          });
        });
      }).observe(document.documentElement || document, { childList: true, subtree: true });
    } catch (e) {}

    // 下载意图 hook：window.open(文件/blob) 与程序化 a.click()
    // （按钮 JS 触发下载常见路径，隔离世界 click 监听可能错过
    // 未挂 DOM 的临时 a）。命中下载特征才转隔离世界接管，
    // 普通导航/弹窗原样放行。
    try {
      var DL_EXT = /\.(apk|zip|rar|7z|tar|gz|pdf|docx?|xlsx?|pptx?|csv|txt|md|json|mp3|mp4|mov|mkv|png|jpe?g|gif|webp|svg|epub|dmg|exe|msi|iso|bin)(\?|#|$)/i;
      var dlReason = function (u, hasDl) {
        var s = String(u || "");
        if (/^(blob|data):/i.test(s)) return s.slice(0, 4).toLowerCase();
        if (!/^https?:/i.test(s)) return "";
        if (hasDl) return "download-attr";
        try {
          var x = new URL(s, location.href);
          if (DL_EXT.test(x.pathname)) return "file-ext";
          if (/\/download(\/|$)/i.test(x.pathname)) return "download-path";
        } catch (e) {}
        return "";
      };
      var dlIntent = function (u, filename, via) {
        window.postMessage({ __muse: nonce, type: "download-intent",
          url: String(u), filename: filename || "", via: via }, "*");
      };
      var origOpen = window.open;
      window.open = function (u, target, features) {
        var su = String(u || "");
        // 修复：blob/data 的 window.open 通常是图片/PDF/文档预览，不拦成下载。
        if (/^(blob|data):/i.test(su)) {
          emit("download", "[download] stage=window-open-skip reason=blob-preview top=" +
            (window === window.top) + " url=" + safe(su));
          return origOpen.apply(window, arguments);
        }
        var reason = su ? dlReason(u, false) : "";
        if (reason) {
          emit("download", "[download] stage=click-hit reason=window-open-" + reason +
            " top=" + (window === window.top) + " url=" + safe(u));
          dlIntent(new URL(String(u), location.href).href, "", "window-open-" + reason);
          return null;
        }
        return origOpen.apply(window, arguments);
      };
      var origAnchorClick = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function () {
        var href = this.href || "";
        var hasDl = !!(this.hasAttribute && this.hasAttribute("download"));
        // 修复：没有 download 属性的 blob/data 锚点放行给页面预览。
        if (!hasDl && /^(blob|data):/i.test(String(href))) {
          return origAnchorClick.apply(this, arguments);
        }
        var reason = dlReason(href, hasDl);
        if (reason && !this.isConnected) {
          emit("download", "[download] stage=click-hit reason=anchor-click-" + reason +
            " top=" + (window === window.top) + " url=" + safe(href));
          dlIntent(href, this.getAttribute("download") || "", "anchor-click-" + reason);
          return;
        }
        return origAnchorClick.apply(this, arguments);
      };
    } catch (e) { emit("download", "[download] stage=fail reason=page-hook " + e.message); }

    // 原 JavascriptInterface 桥 shim：页面脚本原样调用，事件经 postMessage 回 native
    function bridge(name, methods) {
      var obj = {};
      methods.forEach(function (m) {
        obj[m] = function () {
          var args = Array.prototype.slice.call(arguments);
          if (m !== "onChunk" && m !== "onMediaChunk" && m !== "onProfileDom" && m !== "onProfileVideo") emit("bridge", name + "." + m);
          window.postMessage({ __muse: nonce, type: "bridge", name: name, method: m, args: args }, "*");
        };
      });
      return obj;
    }
    window.MuseTask = bridge("MuseTask", ["onTaskEvent"]);
    window.MuseNotify = bridge("MuseNotify", ["onNotifyEvent"]);
    window.MuseFuelNative = bridge("MuseFuelNative", ["onFuelEvent"]);
    window.MusePool = bridge("MusePool", ["onPoolEvent", "onMediaBegin", "onMediaChunk",
      "onMediaEnd", "onHandoffStreamConsumed", "onHandoffRevealReady", "onProfileSync",
      "onStandaloneQuota", "onProfileDom", "onProfileVideo"]);
    var cancelledDownloads = {};
    window.__museCancelDownload = function (token) { cancelledDownloads[token] = true; };
    window.MuseDownload = bridge("MuseDownload", ["onBegin", "onChunk", "onEnd", "onFetchFailed",
      "onInterceptBegin", "onInterceptFailed", "onLongPressImage"]);
    window.MuseDownload.isCancelled = function (token) { return !!cancelledDownloads[token]; };

    // gecko43: 窗口上行卡住时由 native 下发 net-reset，关闭页面世界所有
    // hatch/其它 WS，让页面自身的重连逻辑重新握手（不刷新页面、不丢草稿）。
    window.addEventListener("message", function (ev) {
      var d = ev.data;
      if (!d || d.__muse !== nonce || d.type !== "net-reset") return;
      var closed = 0;
      try {
        for (var ri = 0; ri < trackedSockets.length; ri++) {
          var rw = trackedSockets[ri];
          if (rw && (rw.readyState === 0 || rw.readyState === 1)) {
            try { rw.close(4000, "muse-net-reset"); closed++; } catch (e) {}
          }
        }
        trackedSockets.length = 0;
      } catch (e) {}
      emit("ws", "reset count=" + closed + " reason=" + String(d.reason || "").slice(0, 40));
    });

    // eval 执行器（JsBridge / AutoApprove / 探针统一入口）
    window.addEventListener("message", function (ev) {
      var d = ev.data;
      if (!d || d.__muse !== nonce || d.type !== "eval") return;
      var result = null, error = null;
      try {
        result = (0, eval)(d.script);
        if (result && typeof result.then === "function") {
          result.then(function (v) { reply(v, null); }, function (e) { reply(null, String(e && e.message || e)); });
          return;
        }
      } catch (e) { error = String(e && e.message || e); }
      reply(result, error);
      function reply(v, err) {
        var out, kind = typeof v;
        try { out = v === undefined ? null : (kind === "string" || kind === "number" || kind === "boolean" ? v : JSON.stringify(v)); }
        catch (e) { out = String(v); kind = "string"; }
        window.postMessage({ __muse: nonce, type: "eval-result", id: d.id, result: out, kind: kind, error: err }, "*");
      }
    });

    // 页面主世界读取头像 Blob（隔离世界直接 fetch blob: 可能因 principal 受限）。
    window.addEventListener("message", function (ev) {
      var d = ev.data;
      if (!d || d.__muse !== nonce || d.type !== "fetch-video") return;
      var id = d.id, url = String(d.url || "");
      function reply(ok, extra) {
        var msg = { __muse: nonce, type: "fetch-video-result", id: id, ok: ok };
        if (extra) { for (var k in extra) msg[k] = extra[k]; }
        try { window.postMessage(msg, "*"); } catch (e) {}
      }
      fetch(url, { credentials: "include" }).then(function (r) {
        if (!r || !r.ok) throw new Error("http-" + (r && r.status));
        return r.blob();
      }).then(function (b) {
        if (!b || !b.size) throw new Error("empty-blob");
        if (b.size > 8 * 1024 * 1024) throw new Error("too-large-" + b.size);
        var fr = new FileReader();
        fr.onloadend = function () {
          var du = String(fr.result || "");
          if (!du) { reply(false, { error: "read-empty" }); return; }
          reply(true, { dataUrl: du, mime: String(b.type || ""), size: b.size });
        };
        fr.onerror = function () { reply(false, { error: "read-failed" }); };
        fr.readAsDataURL(b);
      }).catch(function (e) { reply(false, { error: String(e && e.message || e) }); });
    });

    emit("hook", "installed url=" + safe(location.href) + " top=" + (window === window.top));
  }

  try {
    var cspLogAt = 0;
    document.addEventListener("securitypolicyviolation", function (ev) {
      var now = Date.now(); if (now - cspLogAt < 60000) return; cspLogAt = now;
      diag("chain", "csp-violation directive=" + (ev.violatedDirective || ev.effectiveDirective || "?") +
        " blocked=" + String(ev.blockedURI || "").slice(0, 80) + " disposition=" + (ev.disposition || "?"));
    }, true);
  } catch (e) {}
  try {
    var script = document.createElement("script");
    script.textContent = "(" + pageMain.toString() + ")(" + JSON.stringify(NONCE) + ");";
    (document.documentElement || document.head || document).appendChild(script);
    script.remove();
    diag("chain", "page-inject-attempted top=" + (window === window.top) + " readyState=" + document.readyState);
  } catch (e) {
    diag("hook", "page-inject-failed " + e.message);
  }
  setTimeout(function () {
    if (!hookInstalled) {
      diag("chain", "hook-NOT-installed after " + (Date.now() - injectAt) + "ms suspected-csp top=" +
        (window === window.top) + " evalMode->isolated autoapprove=isolated-unaffected");
      if (evalMode === "page") evalMode = "isolated";
    }
  }, 1500);

  // 页面 -> native（diag / eval-result）
  var wsRxTotal = 0; // gecko40: 页面世界 ws-stat 的 rx 累计，供下载意图进度用
  window.__museWsRxBytes = function () { return wsRxTotal; };
  var pageVideoFetchSeq = 0;
  var pageVideoFetchPending = {};
  window.__museFetchVideoDataUrl = function (url) {
    return new Promise(function (resolve, reject) {
      var id = "pvf-" + (++pageVideoFetchSeq) + "-" + Date.now();
      pageVideoFetchPending[id] = { resolve: resolve, reject: reject };
      try {
        window.postMessage({ __muse: NONCE, type: "fetch-video", id: id,
          url: String(url || "") }, "*");
      } catch (e) {
        delete pageVideoFetchPending[id];
        reject(e);
        return;
      }
      setTimeout(function () {
        if (pageVideoFetchPending[id]) {
          delete pageVideoFetchPending[id];
          reject(new Error("page-fetch-timeout"));
        }
      }, 7000);
    });
  };
  window.addEventListener("message", function (ev) {
    if (ev.source !== window) return;
    var d = ev.data;
    if (!d || d.__muse !== NONCE) return;
    if (d.type === "diag") {
      if (d.kind === "hook" && String(d.text).indexOf("installed") === 0) {
        hookInstalled = true;
        diag("chain", "hook-installed confirmed in " + (Date.now() - injectAt) + "ms top=" + (window === window.top));
      }
      if (d.kind === "ws-stat") {
        var wm = /rx=\d+\/(\d+)B/.exec(String(d.text || ""));
        if (wm) wsRxTotal += parseInt(wm[1], 10) || 0;
      }
      diag(d.kind || "js", d.text || "");
    }
    else if (d.type === "bridge") {
      sendBridge(d.name, d.method, d.args);
    }
    else if (d.type === "download-intent") {
      var dlm = window.__museDownloadModule;
      diag("download", "[download] stage=intent via=" + (d.via || "?") +
        " module=" + (dlm ? dlm.version : "MISSING") +
        " top=" + (window === window.top) + " url=" + safeUrl(d.url));
      if (dlm && dlm.runIntercept) dlm.runIntercept(d.url, d.filename, d.via);
    }
    else if (d.type === "fetch-video-result") {
      var pv = pageVideoFetchPending[d.id];
      if (pv) {
        delete pageVideoFetchPending[d.id];
        if (d.ok) pv.resolve(String(d.dataUrl || ""));
        else pv.reject(new Error(String(d.error || "page-fetch-failed")));
      }
    }
    else if (d.type === "eval-result") {
      send({ type: "eval-result", id: d.id, result: d.result, kind: d.kind, error: d.error, url: safeUrl(location.href) });
    }
  });

  var evalCspBlocked = false;
  function evalIsolated(msg) {
    if (evalCspBlocked) {
      send({ type: "eval-result", id: msg.id, result: null, kind: "object", error: "eval-csp-blocked-stopped", url: safeUrl(location.href) });
      return;
    }
    var result = null, error = null;
    try {
      result = (0, eval)(msg.script);
      if (result && typeof result.then === "function") {
        result.then(function (v) { replyIso(v, null); },
          function (e) { replyIso(null, String(e && e.message || e)); });
        return;
      }
    } catch (e) {
      error = String(e && e.message || e);
      if (/eval|CSP|Content Security/i.test(error) && !evalCspBlocked) {
        evalCspBlocked = true;
        diag("chain", "eval-csp-blocked stop-retry error=" + error.slice(0, 160));
      }
    }
    replyIso(result, error);
    function replyIso(v, err) {
      var out, kind = typeof v;
      try { out = v === undefined ? null : (kind === "string" || kind === "number" || kind === "boolean" ? v : JSON.stringify(v)); }
      catch (e) { out = String(v); kind = "string"; }
      if (err) diag("chain", "eval-isolated-error id=" + msg.id + " " + String(err).slice(0, 200));
      send({ type: "eval-result", id: msg.id, result: out, kind: kind, error: err, url: safeUrl(location.href) });
    }
  }

  // gecko22: captureTab 不通时的安全降级。只读本 tab DOM 文本/状态，
  // 在隔离世界 canvas 生成预览卡；图内与 native 角标都明确写
  // 「DOM 预览 · 非截图」，不假装截图实时。文本只进本地预览图，
  // 不写 diag 日志；不挂 session、不改 current/focus。
  var captureTabNextTryAt = 0;
  var captureTabLastError = "";
  function domPreviewDataUrl(captureError, lang) {
    var W = 480, H = 288;
    var canvas = document.createElement("canvas");
    canvas.width = W; canvas.height = H;
    var ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("dom-preview-no-2d-context");
    var root = document.documentElement;
    var dark = !!(root && root.classList && root.classList.contains("dark"));
    if (!dark && root && root.classList && !root.classList.contains("light")) {
      try {
        var bg = getComputedStyle(document.body || root).backgroundColor || "";
        var m = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
        if (m) dark = (0.2126 * +m[1] + 0.7152 * +m[2] + 0.0722 * +m[3]) < 128;
      } catch (e) {}
    }
    var colors = dark
      ? { bg: "#121316", card: "#1D1F24", text: "#E9EBEE", muted: "#9AA1AB",
          line: "#2A2E36", badge: "#7C4A03", badgeText: "#FFE1A8" }
      : { bg: "#FCFCFC", card: "#FFFFFF", text: "#17191E", muted: "#5F6672",
          line: "#DCE1E8", badge: "#FFF1D6", badgeText: "#8A5A00" };
    ctx.fillStyle = colors.bg; ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = colors.card; ctx.fillRect(14, 14, W - 28, H - 28);
    ctx.strokeStyle = colors.line; ctx.strokeRect(14.5, 14.5, W - 29, H - 29);
    // 顶部降级徽标
    ctx.fillStyle = colors.badge;
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(26, 24, 150, 24, 12);
    else ctx.rect(26, 24, 150, 24);
    ctx.fill();
    ctx.fillStyle = colors.badgeText;
    ctx.font = "bold 13px sans-serif";
    ctx.fillText(lang && lang.indexOf("zh") === 0 ? "DOM 预览 · 非截图" : "DOM preview · Not a screenshot", 38, 41);
    ctx.fillStyle = colors.muted;
    ctx.font = "12px sans-serif";
    var time = new Date().toLocaleTimeString([], { hour12: false });
    ctx.fillText(time, W - 82, 41);

    var clean = function (s, max) {
      return String(s || "").replace(/\s+/g, " ").trim().slice(0, max || 4000);
    };
    var wrap = function (text, x, y, maxW, lineH, maxLines) {
      var chars = Array.from(String(text || ""));
      var line = "", lines = 0;
      for (var i = 0; i < chars.length && lines < maxLines; i++) {
        var next = line + chars[i];
        if (line && ctx.measureText(next).width > maxW) {
          ctx.fillText(line, x, y + lines * lineH);
          lines++; line = chars[i];
        } else line = next;
      }
      if (line && lines < maxLines) {
        ctx.fillText(line, x, y + lines * lineH);
        lines++;
      }
      return y + lines * lineH;
    };
    ctx.fillStyle = colors.text;
    ctx.font = "bold 19px sans-serif";
    var y = wrap(clean(document.title || location.hostname || "Muse", 120),
      26, 76, W - 52, 24, 2);
    // 状态信号：只判存在性，不记录页面文本到日志。
    var btnText = "";
    try {
      var btns = document.querySelectorAll("button,[role='button']");
      for (var bi = 0; bi < Math.min(btns.length, 240); bi++) {
        btnText += " " + clean(btns[bi].textContent, 40) + " " +
          clean(btns[bi].getAttribute && btns[bi].getAttribute("aria-label"), 40);
      }
    } catch (e) {}
    var states = [];
    if (/停止|stop generating|stop response/i.test(btnText)) states.push("生成中");
    if (/需要审核|允许|approve|allow/i.test(btnText)) states.push("待审核");
    if (document.querySelector("textarea,[contenteditable='true'],[role='textbox']")) {
      states.push("可输入");
    }
    states.push(document.visibilityState || "visible");
    states.push(document.readyState || "");
    ctx.fillStyle = colors.muted;
    ctx.font = "13px sans-serif";
    y = wrap(states.filter(Boolean).join(" · ") + " · " + safeUrl(location.href),
      26, y + 8, W - 52, 18, 2);
    var main = document.querySelector("main,[role='main'],article") || document.body;
    var bodyText = "";
    try {
      // 有界遍历文本节点（跳 script/style），只留尾部最新内容，
      // 避免每秒 innerText 全页布局或 textContent 拼超大字符串。
      var walker = document.createTreeWalker(main, NodeFilter.SHOW_TEXT);
      var node, seen = 0;
      while ((node = walker.nextNode()) && seen < 3000) {
        seen++;
        var parent = node.parentElement;
        var tag = parent && parent.tagName;
        if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT") continue;
        var piece = clean(node.nodeValue, 500);
        if (!piece) continue;
        bodyText += (bodyText ? " " : "") + piece;
        if (bodyText.length > 3600) bodyText = bodyText.slice(-2400);
      }
    } catch (e) {
      bodyText = clean(main && main.textContent, 2400);
    }
    if (bodyText.length > 1800) bodyText = "…" + bodyText.slice(-1800);
    ctx.fillStyle = colors.text;
    ctx.font = "14px sans-serif";
    wrap(bodyText || "页面文本暂不可读", 26, Math.min(y + 16, 150),
      W - 52, 20, 5);
    ctx.fillStyle = colors.muted;
    ctx.font = "11px sans-serif";
    wrap("captureTab 失败后降级：" + clean(captureError, 110),
      26, H - 28, W - 52, 14, 1);
    return canvas.toDataURL("image/jpeg", 0.72);
  }

  // native -> 隔离世界（autoapprove-control）/ 页面或隔离 eval
  if (port) {
    port.onMessage.addListener(function (msg) {
      if (!msg) return;
      if (msg.type === "autoapprove-control") {
        var aa = window.__museAutoApprove;
        diag("autoapprove", "[autoapprove] control-received action=" + msg.action +
          " level=" + msg.level + " bg=" + !!msg.allowBackground +
          " module=" + (aa ? aa.version : "MISSING") + " top=" + (window === window.top));
        try {
          if (!aa) throw new Error("autoapprove.js not loaded");
          window.__museAutoApproveLevel = msg.level;
          if (msg.action === "start") aa.start(!!msg.allowBackground);
          else if (msg.action === "stop") aa.stop();
          diag("autoapprove", "[autoapprove] control-applied action=" + msg.action +
            " running=" + aa.isRunning() + " stats=" + JSON.stringify(aa.stats()));
        } catch (e) {
          diag("autoapprove", "[autoapprove] control-FAILED action=" + msg.action + " " + e.message);
        }
        send({ type: "autoapprove-ack", action: msg.action, level: msg.level,
          running: !!(aa && aa.isRunning()), url: safeUrl(location.href) });
      } else if (msg.type === "quota-control") {
        var qp = window.__museQuotaProbe;
        diag("quota", "[quota] stage=req control-received mode=" + msg.mode +
          " force=" + !!msg.force + " module=" + (qp ? qp.version : "MISSING") +
          " top=" + (window === window.top));
        try {
          if (!qp) throw new Error("quota.js not loaded");
          qp.probe({ mode: msg.mode, cachedActionId: msg.cachedActionId || "",
            accountId: msg.accountId || 0, force: !!msg.force,
            source: msg.source || "native" });
        } catch (e) {
          diag("quota", "[quota] stage=req control-FAILED " + e.message);
        }
        send({ type: "quota-ack", mode: msg.mode, url: safeUrl(location.href) });
      } else if (msg.type === "taskprobe-control") {
        var tp = window.__museTaskProbe;
        diag("taskboard", "[taskboard] stage=control-received action=" + msg.action +
          " module=" + (tp ? tp.version : "MISSING") + " top=" + (window === window.top));
        try {
          if (!tp) throw new Error("taskprobe.js not loaded");
          if (msg.action === "start") tp.start();
          else if (msg.action === "stop") tp.stop();
          diag("taskboard", "[taskboard] stage=control-applied action=" + msg.action +
            " stats=" + JSON.stringify(tp.stats()));
        } catch (e) {
          diag("taskboard", "[taskboard] stage=control-FAILED action=" + msg.action + " " + e.message);
        }
        send({ type: "taskprobe-ack", action: msg.action,
          running: !!(tp && tp.isRunning()), url: safeUrl(location.href) });
      } else if (msg.type === "profilesync-control") {
        var ps = window.__museProfileSync;
        diag("profilesync", "[profilesync] stage=recv control-received" +
          " module=" + (ps ? ps.version : "MISSING") +
          " top=" + (window === window.top));
        try {
          if (!ps) throw new Error("profilesync.js not loaded");
          ps.run(msg.source || "native");
        } catch (e) {
          diag("profilesync", "[profilesync] stage=fail control-FAILED " + e.message);
        }
        send({ type: "profilesync-ack", url: safeUrl(location.href) });
      } else if (msg.type === "eval" || msg.type === "autoapprove" || msg.type === "probe") {
        if (evalMode === "isolated" || !hookInstalled) {
          if (evalMode !== "isolated") {
            evalMode = "isolated";
            diag("chain", "eval-mode->isolated (hook not installed) id=" + msg.id);
          }
          evalIsolated(msg);
        } else {
          window.postMessage({ __muse: NONCE, type: "eval", id: msg.id, script: msg.script }, "*");
        }
      } else if (msg.type === "theme-control") {
        // CSP 环境下 eval 主题脚本会被拦截（日志 eval-csp-blocked/page=null）。
        // 这里直接在隔离世界操作 DOM class + localStorage + document.cookie，
        // 不依赖 eval，配合原生 cookies API + preferredColorScheme 生效。
        var tm = msg.mode === "dark" ? "dark" : "light";
        try {
          var tr = document.documentElement;
          if (tr) {
            tr.classList.remove("light", "dark");
            tr.classList.add(tm);
            tr.style.colorScheme = tm;
          }
          try {
            var tkeys = ["theme", "color-theme", "colorTheme", "mode", "ui-theme"];
            for (var ti = 0; ti < tkeys.length; ti++) {
              var tlv = localStorage.getItem(tkeys[ti]);
              if (tlv !== null) {
                try {
                  var tlo = JSON.parse(tlv);
                  if (tlo && typeof tlo === "object") {
                    tlo.mode = tm;
                    localStorage.setItem(tkeys[ti], JSON.stringify(tlo));
                  } else {
                    localStorage.setItem(tkeys[ti], tm);
                  }
                } catch (e2) { localStorage.setItem(tkeys[ti], tm); }
              }
            }
          } catch (e3) {}
          var thost = (location.hostname || "").toLowerCase();
          var tcookie = "";
          if (thost === "muse.ai" || thost.indexOf(".muse.ai") >= 0) {
            var tobj = {};
            var tparts = (document.cookie || "").split(";");
            for (var tj = 0; tj < tparts.length; tj++) {
              var tp = tparts[tj].trim();
              if (tp.indexOf("theme=") === 0) {
                try {
                  var traw = decodeURIComponent(tp.substring(6));
                  if (traw && traw.charAt(0) === "{") {
                    var tparsed = JSON.parse(traw);
                    if (tparsed && typeof tparsed === "object" && !Array.isArray(tparsed)) {
                      var tks = Object.keys(tparsed);
                      for (var tk = 0; tk < tks.length; tk++) tobj[tks[tk]] = tparsed[tks[tk]];
                    }
                  }
                } catch (e4) {}
              }
            }
            tobj.mode = tm;
            try {
              document.cookie = "theme=; Path=/; Max-Age=0; SameSite=Lax; Secure";
              document.cookie = "theme=" + encodeURIComponent(JSON.stringify(tobj)) +
                "; Domain=.muse.ai; Path=/; Max-Age=31536000; SameSite=Lax; Secure";
              tcookie = "set";
            } catch (e5) { tcookie = "err"; }
          }
          diag("theme", "[theme] dom-sync mode=" + tm +
            " cls=" + (tr ? (tr.classList.contains("light") ? "light" :
              tr.classList.contains("dark") ? "dark" : "none") : "no-root") +
            " cookie=" + (tcookie || "-") +
            " top=" + (window === window.top));
        } catch (e) {
          diag("theme", "[theme] dom-sync failed " + String(e && e.message || e));
        }
        if (msg.id) send({ type: "eval-result", id: msg.id,
          result: tm, kind: "string", error: null, url: safeUrl(location.href) });
      } else if (msg.type === "theme-probe") {
        var pr = document.documentElement;
        var pcls = pr ? (pr.classList.contains("dark") ? "dark" :
          pr.classList.contains("light") ? "light" : "none") : "none";
        send({ type: "eval-result", id: msg.id, result: pcls, kind: "string",
          error: null, url: safeUrl(location.href) });
      } else if (msg.type === "net-control") {
        var ncAction = String(msg.action || "");
        if (ncAction === "reset-ws") {
          if (!hookInstalled) {
            diag("chain", "net-control reset-ws skipped hook=no reason=" + String(msg.reason || "").slice(0, 60));
          } else {
            window.postMessage({ __muse: NONCE, type: "net-reset", reason: String(msg.reason || "") }, "*");
            diag("chain", "net-control reset-ws forwarded reason=" + String(msg.reason || "").slice(0, 60));
          }
        }
      } else if (msg.type === "download-control") {
        var dl = window.__museDownloadModule;
        diag("download", "[download] stage=recv control-received" +
          " module=" + (dl ? dl.version : "MISSING") +
          " top=" + (window === window.top));
        try {
          if (!dl) throw new Error("download.js not loaded");
          dl.run(msg.token, msg.url, msg.filename);
        } catch (e) {
          diag("download", "[download] stage=fail control-FAILED " + e.message);
          // 回 native 走 onFetchFailed：http 原生重下兜底，blob 报错
          sendBridge("MuseDownload", "onFetchFailed",
            [String(msg.token || ""), "control-failed:" + e.message]);
        }
        send({ type: "download-ack", url: safeUrl(location.href) });
      } else if (msg.type === "download-ack-chunk") {
        if (window.__museDownloadAck) {
          window.__museDownloadAck(String(msg.token || ""), Number(msg.bytes || 0));
        }
      } else if (msg.type === "download-cancel") {
        if (window.__museCancelDownload) window.__museCancelDownload(String(msg.token || ""));
        window.postMessage({ __muse: NONCE, type: "eval", id: -1,
          script: "window.__museCancelDownload&&window.__museCancelDownload(" +
            JSON.stringify(String(msg.token || "")) + ")" }, "*");
      } else if (msg.type === "capture-preview") {
        // gecko22: native 要本账号实时帧。只经 runtime 请求 background
        // captureTab(sender.tab)；带当前视口 rect 供 ImageDetails 裁剪。
        // captureTab 全失败则生成 DOM 预览卡（source=dom-fallback），
        // 仍不挂 session、不改 current/focus。
        var capId = msg.id;
        var capStarted = Date.now();
        var rect = {
          x: Math.max(0, Math.round(window.scrollX || 0)),
          y: Math.max(0, Math.round(window.scrollY || 0)),
          width: Math.max(0, Math.round(window.innerWidth || 0)),
          height: Math.max(0, Math.round(window.innerHeight || 0))
        };
        diag("realtime", "[realtime] capture-preview req id=" + capId +
          " top=" + (window === window.top) +
          " viewport=" + rect.width + "x" + rect.height +
          " visibility=" + document.visibilityState);
        var sendCapture = function (r, captureError, fromCooldown) {
          if (r && r.ok && r.dataUrl) {
            captureTabNextTryAt = 0;
            captureTabLastError = "";
            send({ type: "capture-preview-result", id: capId, ok: true,
              source: "captureTab", dataUrl: r.dataUrl, error: "",
              tabId: typeof r.tabId === "number" ? r.tabId : -1,
              attempts: r.attempts || 0, url: safeUrl(location.href) });
            return;
          }
          var err = String(captureError || (r && r.error) || "captureTab-failed")
            .slice(0, 320);
          if (!fromCooldown) {
            captureTabLastError = err;
            captureTabNextTryAt = Date.now() + 10000;
          }
          try {
            var domUrl = domPreviewDataUrl(err, msg.lang);
            diag("realtime", "[realtime] dom-preview ok id=" + capId +
              " bytes~" + Math.round(domUrl.length * 3 / 4) +
              " costMs=" + (Date.now() - capStarted) +
              " captureError=" + err.slice(0, 180));
            send({ type: "capture-preview-result", id: capId, ok: true,
              source: "dom-fallback", dataUrl: domUrl, error: err,
              tabId: r && typeof r.tabId === "number" ? r.tabId : -1,
              attempts: r ? (r.attempts || 0) : 0,
              url: safeUrl(location.href) });
          } catch (domErr) {
            var domError = String(domErr && domErr.message || domErr).slice(0, 160);
            diag("realtime", "[realtime] dom-preview FAILED id=" + capId +
              " error=" + domError + " captureError=" + err.slice(0, 180));
            send({ type: "capture-preview-result", id: capId, ok: false,
              source: "static", dataUrl: "",
              error: err + " | dom:" + domError,
              tabId: r && typeof r.tabId === "number" ? r.tabId : -1,
              attempts: r ? (r.attempts || 0) : 0,
              url: safeUrl(location.href) });
          }
        };
        if (Date.now() < captureTabNextTryAt) {
          // captureTab 刚全失败：10s 内直接 DOM 预览保 1s 更新，
          // 避免每秒三级重试拖慢后台 tab；到期自动再试真截图。
          diag("realtime", "[realtime] captureTab cooldown id=" + capId +
            " retryInMs=" + (captureTabNextTryAt - Date.now()));
          sendCapture(null, captureTabLastError || "captureTab-cooldown", true);
          return;
        }
        try {
          Promise.race([
            browser.runtime.sendMessage({ type: "capture-tab", rect: rect }),
            new Promise(function (_, reject) {
              setTimeout(function () {
                reject(new Error("capture-tab-message-timeout-3400ms"));
              }, 3400);
            })
          ]).then(function (r) { sendCapture(r, ""); },
            function (e) { sendCapture(null, e && e.message || e); });
        } catch (e) {
          sendCapture(null, e && e.message || e);
        }
      } else if (msg.type === "ping") {
        send({ type: "pong", url: safeUrl(location.href), top: window === window.top });
      }
    });
    port.onDisconnect.addListener(function () { port = null; });
  }

  // 能力探针（导出日志时 native 下发 probe 脚本；此处先报基础能力）
  try {
    var caps = {
      VideoDecoder: !!window.VideoDecoder, AudioDecoder: !!window.AudioDecoder,
      OffscreenCanvas: !!window.OffscreenCanvas, Worker: !!window.Worker,
      SharedWorker: !!window.SharedWorker, SharedArrayBuffer: !!window.SharedArrayBuffer,
      Atomics: !!window.Atomics, crossOriginIsolated: !!window.crossOriginIsolated,
      RTCPeerConnection: !!window.RTCPeerConnection
    };
    diag("caps", JSON.stringify(caps));
    if (window.VideoDecoder && VideoDecoder.isConfigSupported) {
      ["avc1.640028", "avc1.42E01E", "vp8", "vp9", "av01.0.04M.08"].forEach(function (codec) {
        VideoDecoder.isConfigSupported({ codec: codec, codedWidth: 1280, codedHeight: 720 })
          .then(function (r) { diag("caps", "VideoDecoder " + codec + " supported=" + r.supported); })
          .catch(function (e) { diag("caps", "VideoDecoder " + codec + " error=" + e.message); });
      });
    }
  } catch (e) { diag("caps", "probe-failed " + e.message); }

  // hello：native 据此只把顶层 frame 的 port 注册为 eval 通道，
  // 避免 iframe（cvm 等）后连接覆盖顶层 port 导致探针/自动同意脚本落进 iframe。
  send({ type: "content-hello", top: window === window.top, url: safeUrl(location.href),
    bridgeProto: 2,
    hookInstalled: hookInstalled, autoapproveModule: !!(window.__museAutoApprove),
    quotaModule: !!(window.__museQuotaProbe),
    taskprobeModule: !!(window.__museTaskProbe),
    profilesyncModule: !!(window.__museProfileSync),
    downloadModule: !!(window.__museDownloadModule),
    readyState: document.readyState });
  diag("chain", "content-loaded url=" + safeUrl(location.href) + " top=" + (window === window.top) +
    " readyState=" + document.readyState + " hookInstalled=" + hookInstalled +
    " autoapproveModule=" + (window.__museAutoApprove ? window.__museAutoApprove.version : "MISSING") +
    " quotaModule=" + (window.__museQuotaProbe ? window.__museQuotaProbe.version : "MISSING") +
    " taskprobeModule=" + (window.__museTaskProbe ? window.__museTaskProbe.version : "MISSING") +
    " profilesyncModule=" + (window.__museProfileSync ? window.__museProfileSync.version : "MISSING") +
    " downloadModule=" + (window.__museDownloadModule ? window.__museDownloadModule.version : "MISSING") +
    " port=" + !!port);
})();

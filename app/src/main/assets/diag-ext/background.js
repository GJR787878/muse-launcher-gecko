// Muse Launcher 内置扩展 background script
// 职责：proxy.onRequest（指向本地 LocalProxyRelay 中继）、webRequest 记录、
//       downloads 事件、cookies 读写命令（native 下发）。
// 脱敏：URL 去 query；cookie 值只回 native（备份用途），不进 diag 日志。
(function () {
  "use strict";
  var port = null;
  var proxyState = { enabled: false, host: "127.0.0.1", port: 0, accountId: -1 };

  function safeUrl(u) {
    try { var x = new URL(String(u)); return x.protocol + "//" + x.host + x.pathname; }
    catch (e) { return "invalid-url"; }
  }
  function send(obj) {
    try { if (port) port.postMessage(obj); } catch (e) {}
  }
  function diag(kind, text) {
    send({ type: "diag", kind: kind, text: String(text).slice(0, 600), url: "", top: false });
  }

  // contextId -> cookie storeId：GeckoView 隔离账号的 store 形如
  // firefox-container-<contextId>；不带 storeId 的 getAll 只查默认
  // store，隔离账号的 hatch_sess 永远查不到（全显示未登录根因）。
  function storeCandidates(msg) {
    var list = [];
    if (msg.storeId) list.push(msg.storeId);
    if (msg.contextId) {
      // GeckoView 实测 storeId 形态可能是 contextId 本身
      // （acct-<id>），也可能是 firefox-container-<contextId>；
      // 两个都试，以实际查到 cookie 的为准，不再枚举不到就
      // 盲选首选候选（旧版查错 store 全显示未登录）。
      list.push(msg.contextId);
      list.push("firefox-container-" + msg.contextId);
    }
    return list;
  }
  function resolveStore(msg, cb) {
    var cands = storeCandidates(msg);
    if (!cands.length || !browser.cookies.getAllCookieStores) { cb(null, []); return; }
    browser.cookies.getAllCookieStores().then(function (stores) {
      var ids = (stores || []).map(function (st) { return st.id; });
      var hit = null;
      for (var i = 0; i < cands.length && !hit; i++) {
        if (ids.indexOf(cands[i]) >= 0) hit = cands[i];
      }
      // gecko39: 只用枚举到的真实 storeId，自造 id 会 Invalid store id。
      cb(hit, ids);
    }, function () { cb(null, []); });
  }
  function handleCookies(msg) {
    resolveStore(msg, function (storeId, storeIds) {
      var storesStr = storeIds.join("|").slice(0, 200);
      diag("cookies", msg.type + " acct=" + msg.accountId + " ctx=" + (msg.contextId || "-") +
        " store=" + (storeId || "default") + " stores=[" + storesStr + "]");
      if (msg.type === "cookies-get") {
        // 全候选 store 扫描：枚举到的 store + 候选 store 逐个查，
        // 命中 hatch_sess 或 cookie 最多的 store 胜出；每步打日志，
        // 真机能看到枚举实测值与每 store 的 cookie 名。
        var cands = storeCandidates(msg).filter(function (id) {
          return storeIds.indexOf(id) >= 0;
        });
        storeIds.forEach(function (id) {
          if (cands.indexOf(id) < 0 && msg.contextId &&
              id.indexOf(msg.contextId) >= 0) cands.push(id);
        });
        if (!cands.length) cands = [null];
        var host = "";
        try { host = new URL(msg.url).hostname; } catch (e) {}
        var results = [], pendingStores = cands.length;
        cands.forEach(function (sid) {
          var queries = [{ url: msg.url }];
          if (host) queries.push({ domain: host });
          var merged = {}, order = [], pending = queries.length, errMsg = "";
          queries.forEach(function (q) {
            if (sid) q.storeId = sid;
            browser.cookies.getAll(q).then(function (cookies) {
              (cookies || []).forEach(function (c) {
                var key = c.name + "|" + (c.domain || "") + "|" + (c.path || "");
                if (!merged[key]) { merged[key] = c; order.push(key); }
              });
              if (--pending === 0) finishStore();
            }, function (e) {
              errMsg = String(e && e.message || e).slice(0, 80);
              if (--pending === 0) finishStore();
            });
          });
          function finishStore() {
            var list = order.map(function (k) { return merged[k]; });
            var names = list.map(function (c) { return c.name; }).join(",");
            diag("login", "[login] acct=" + msg.accountId + " ctx=" + (msg.contextId || "-")
              + " store-try=" + (sid || "default") + " count=" + list.length
              + " names=[" + names.slice(0, 160) + "]"
              + " hatch=" + (names.indexOf("hatch_sess") >= 0)
              + (errMsg ? " err=" + errMsg : ""));
            results.push({ storeId: sid, cookies: list,
              hatch: names.indexOf("hatch_sess") >= 0 });
            if (--pendingStores === 0) {
              results.sort(function (x, y) {
                if (x.hatch !== y.hatch) return x.hatch ? -1 : 1;
                return y.cookies.length - x.cookies.length;
              });
              var best = results[0] || { storeId: null, cookies: [] };
              diag("login", "[login] acct=" + msg.accountId + " store-picked="
                + (best.storeId || "default") + " stores-enum=[" + storesStr + "]"
                + " hatch=" + !!best.hatch + " count=" + best.cookies.length);
              send({ type: "cookies-result", id: msg.id, ok: true,
                cookies: best.cookies,
                storeIdUsed: best.storeId || "default", stores: storesStr });
            }
          }
        });
      } else if (msg.type === "cookies-set") {
        // gecko20: cookie-api 全部 ok=false（dark true/false 都失败）且旧版
        // 吞掉 error。resolveStore 枚举不到时盲选 contextId 本身，若真实
        // store 是 firefox-container-<ctx>，带错 storeId 的 set 直接 reject。
        // 改全候选重试：枚举匹配 store -> 候选 store -> 默认 store；
        // 每 store 再试 domain=.muse.ai / muse.ai / host-only 三变体，
        // 继承已有 cookie 的 firstPartyDomain/partitionKey，写后 getAll
        // 验证 theme 存在才算成功。每步 diag 记 store/domain/error。
        var list = msg.cookies || [];
        if (!list.length) { send({ type: "cookies-set-result", id: msg.id, ok: true, count: 0 }); return; }
        var storeTries = [];
        storeIds.forEach(function (id) {
          if (msg.contextId && id.indexOf(msg.contextId) >= 0 &&
              storeTries.indexOf(id) < 0) storeTries.push(id);
        });
        storeCandidates(msg).forEach(function (id) {
          if (storeIds.indexOf(id) >= 0 && storeTries.indexOf(id) < 0) storeTries.push(id);
        });
        storeTries.push(null);
        var attempts = 0, lastErr = "", finished = false;
        function finishSet(ok, usedStore, usedDomain) {
          if (finished) return; finished = true;
          diag("theme", "[theme] cookie-set done acct=" + msg.accountId +
            " ok=" + ok + " store=" + (usedStore || "default") +
            " domain=" + (usedDomain || "host-only") + " attempts=" + attempts +
            (ok ? "" : " error=" + lastErr));
          send({ type: "cookies-set-result", id: msg.id, ok: ok,
            count: ok ? list.length : 0, error: ok ? "" : lastErr,
            storeIdUsed: usedStore || "default",
            domainUsed: usedDomain || "host-only", attempts: attempts,
            stores: storesStr });
        }
        function tryStore(si) {
          if (finished) return;
          if (si >= storeTries.length) { finishSet(false, null, null); return; }
          var sid = storeTries[si];
          // 先查该 store 已有同名 cookie，继承分区字段
          var q = { url: msg.url }; if (sid) q.storeId = sid;
          browser.cookies.getAll(q).then(function (existing) {
            tryDomain(si, sid, existing || [], 0);
          }, function (e) {
            diag("theme", "[theme] cookie-set preget acct=" + msg.accountId +
              " store=" + (sid || "default") + " error=" +
              String(e && e.message || e).slice(0, 120));
            tryDomain(si, sid, [], 0);
          });
        }
        function tryDomain(si, sid, existing, di) {
          if (finished) return;
          var domains = [".muse.ai", "muse.ai", null];
          if (di >= domains.length) { tryStore(si + 1); return; }
          var dom = domains[di];
          var pending = list.length, failedHere = 0;
          list.forEach(function (c) {
            var d = { url: msg.url, name: c.name, value: c.value,
              path: c.path || "/", sameSite: "lax" };
            if (dom) d.domain = dom;
            if (c.secure) d.secure = true;
            if (c.httpOnly) d.httpOnly = true;
            if (c.expirationDate) d.expirationDate = c.expirationDate;
            if (sid) d.storeId = sid;
            for (var i = 0; i < existing.length; i++) {
              if (existing[i].name === c.name) {
                if (existing[i].firstPartyDomain)
                  d.firstPartyDomain = existing[i].firstPartyDomain;
                if (existing[i].partitionKey)
                  d.partitionKey = existing[i].partitionKey;
                break;
              }
            }
            attempts++;
            browser.cookies.set(d).then(function (setCookie) {
              if (!setCookie) {
                failedHere++;
                lastErr = "set-returned-null";
                diag("theme", "[theme] cookie-set try acct=" + msg.accountId +
                  " store=" + (sid || "default") + " domain=" + (dom || "host-only") +
                  " name=" + c.name + " ok=false error=set-returned-null");
              }
              if (--pending === 0) afterDomain();
            }, function (e) {
              failedHere++;
              lastErr = String(e && e.message || e).slice(0, 160);
              diag("theme", "[theme] cookie-set try acct=" + msg.accountId +
                " store=" + (sid || "default") + " domain=" + (dom || "host-only") +
                " name=" + c.name + " ok=false error=" + lastErr);
              if (--pending === 0) afterDomain();
            });
          });
          function afterDomain() {
            if (failedHere > 0) { tryDomain(si, sid, existing, di + 1); return; }
            // 写后验证：该 store 能读回同名 cookie 才算真成功
            var vq = { url: msg.url }; if (sid) vq.storeId = sid;
            browser.cookies.getAll(vq).then(function (cookies) {
              var names = (cookies || []).map(function (x) { return x.name; });
              var okAll = list.every(function (c) {
                return names.indexOf(c.name) >= 0;
              });
              diag("theme", "[theme] cookie-set verify acct=" + msg.accountId +
                " store=" + (sid || "default") + " domain=" + (dom || "host-only") +
                " ok=" + okAll + " names=[" + names.join(",").slice(0, 160) + "]");
              if (okAll) finishSet(true, sid, dom);
              else { lastErr = "verify-missing"; tryDomain(si, sid, existing, di + 1); }
            }, function (e) {
              lastErr = "verify-" + String(e && e.message || e).slice(0, 120);
              tryDomain(si, sid, existing, di + 1);
            });
          }
        }
        tryStore(0);
      } else if (msg.type === "cookies-clear") {
        var cd = { url: msg.url };
        if (storeId) cd.storeId = storeId;
        browser.cookies.getAll(cd).then(function (cookies) {
          cookies.forEach(function (c) {
            var rd = { url: msg.url, name: c.name };
            if (storeId) rd.storeId = storeId;
            browser.cookies.remove(rd);
          });
          send({ type: "cookies-clear-result", id: msg.id, ok: true, count: cookies.length });
        }, function (e) {
          send({ type: "cookies-clear-result", id: msg.id, ok: false, error: String(e && e.message || e) });
        });
      }
    });
  }

  try {
    port = browser.runtime.connectNative("muse_diag");
    port.onMessage.addListener(function (msg) {
      if (!msg) return;
      if (msg.type === "proxy-set") {
        proxyState = {
          enabled: !!msg.enabled,
          host: msg.host || "127.0.0.1",
          port: msg.port | 0,
          accountId: msg.accountId
        };
        diag("proxy", "set enabled=" + proxyState.enabled + " relay=" +
          proxyState.host + ":" + proxyState.port + " acct=" + proxyState.accountId);
        send({ type: "proxy-ack", enabled: proxyState.enabled, port: proxyState.port });
      } else if (msg.type === "cookies-get" || msg.type === "cookies-set" ||
                 msg.type === "cookies-clear") {
        handleCookies(msg);
      } else if (msg.type === "ping") {
        send({ type: "pong-bg", proxy: proxyState });
      }
    });
    port.onDisconnect.addListener(function () { port = null; });
  } catch (e) { /* native 未就绪 */ }

  // 代理：所有请求指向本地中继（中继按当前账号切上游，含直连/HTTP/SOCKS）。
  // 本地地址直连，避免中继回环。
  try {
    if (browser.proxy && browser.proxy.onRequest) {
      browser.proxy.onRequest.addListener(function (details) {
        if (!proxyState.enabled || !proxyState.port) return { type: "direct" };
        try {
          var host = new URL(details.url).hostname;
          if (host === "localhost" || host === "127.0.0.1" || host === "::1") return { type: "direct" };
        } catch (e) {}
        return { type: "http", host: proxyState.host, port: proxyState.port };
      }, { urls: ["<all_urls>"] });
      diag("proxy", "onRequest listener installed");
    } else {
      diag("proxy", "browser.proxy.onRequest MISSING");
    }
  } catch (e) { diag("proxy", "onRequest install FAILED " + e.message); }

  // webRequest 记录（替代 shouldInterceptRequest）：只记 method+host+path。
  var reqCounts = {};
  var reqTotal = 0;
  try {
    browser.webRequest.onBeforeRequest.addListener(function (details) {
      reqTotal++;
      var safe = safeUrl(details.url);
      var key = details.method + " " + safe;
      reqCounts[key] = (reqCounts[key] || 0) + 1;
      var interesting = /metaaivm|usercontent|cvm/.test(safe);
      if (interesting || reqCounts[key] === 1 || reqCounts[key] % 50 === 0) {
        diag("request", key + " type=" + details.type + " seen=" + reqCounts[key] + (interesting ? " *" : ""));
      }
      if (reqTotal % 5000 === 0) reqCounts = {};
    }, { urls: ["<all_urls>"] });
  } catch (e) { diag("request", "webRequest install FAILED " + e.message); }

  // 任务流在途信号（gecko15）：等价原版页面 fetch/EventSource wrap。
  // 统计每 tab 的 muse POST 在途数，开始/响应头/完成/失败时经
  // tabs.sendMessage 下发 content 探针；流式响应 onCompleted 在流
  // 结束时触发，等价原版 reader done。在途期间 10s 心跳刷新活动
  // 时间，避免探针 STREAM_STALE 误清长流。只记 host+path 不记 body。
  var netTabs = {};
  var RE_NET_IGNORE = /\.(js|css|png|jpg|jpeg|webp|svg|woff2?|ico|map)(\?|$)|telemetry|analytics|beacon|metrics|heartbeat|favicon/i;
  function netTrackable(details) {
    if (!details || details.method !== "POST" || details.tabId < 0) return false;
    if (RE_NET_IGNORE.test(details.url)) return false;
    try {
      var h = new URL(details.url).hostname.toLowerCase();
      return h === "muse.ai" || h.endsWith(".muse.ai") ||
             h === "meta.ai" || h.endsWith(".meta.ai");
    } catch (e) { return false; }
  }
  function netSend(tabId) {
    var st = netTabs[tabId];
    var n = st ? Object.keys(st.ids).length : 0;
    try {
      var pr = browser.tabs.sendMessage(tabId,
        { type: "task-net", inFlight: n, lastActivity: Date.now() },
        { frameId: 0 });
      if (pr && pr.catch) pr.catch(function () {});
    } catch (e) {}
  }
  function netStart(details) {
    if (!netTrackable(details)) return;
    var st = netTabs[details.tabId] || (netTabs[details.tabId] = { ids: {}, timer: null });
    st.ids[details.requestId] = 1;
    if (!st.timer) st.timer = setInterval(function () { netSend(details.tabId); }, 10000);
    diag("taskboard", "[taskboard] stage=net start tab=" + details.tabId +
      " inFlight=" + Object.keys(st.ids).length + " " + safeUrl(details.url));
    netSend(details.tabId);
  }
  function netEnd(details) {
    var st = netTabs[details.tabId];
    if (!st || !st.ids[details.requestId]) return;
    delete st.ids[details.requestId];
    if (!Object.keys(st.ids).length && st.timer) {
      clearInterval(st.timer); st.timer = null;
    }
    diag("taskboard", "[taskboard] stage=net end tab=" + details.tabId +
      " inFlight=" + Object.keys(st.ids).length + " " + safeUrl(details.url));
    netSend(details.tabId);
  }
  try {
    browser.webRequest.onBeforeRequest.addListener(netStart, { urls: ["<all_urls>"] });
    browser.webRequest.onHeadersReceived.addListener(function (details) {
      var st = netTabs[details.tabId];
      if (st && st.ids[details.requestId]) netSend(details.tabId);
    }, { urls: ["<all_urls>"] });
    browser.webRequest.onCompleted.addListener(netEnd, { urls: ["<all_urls>"] });
    browser.webRequest.onErrorOccurred.addListener(netEnd, { urls: ["<all_urls>"] });
  } catch (e) { diag("taskboard", "[taskboard] stage=net install FAILED " + e.message); }

  // downloads 事件：回 native 走 MediaDownloadHelper 产物检测/落盘。
  // 注：扩展 downloads 默认落系统下载目录；native 收到事件后按 URL 原生重下
  // 到应用下载目录并校验，扩展侧取消默认下载避免双份（见 GeckoEngine）。
  try {
    if (browser.downloads && browser.downloads.onCreated) {
      browser.downloads.onCreated.addListener(function (item) {
        send({
          type: "download-created", downloadId: item.id, url: item.url,
          filename: item.filename || "", mime: item.mime || "",
          fileSize: item.fileSize || -1, referrer: item.referrer || ""
        });
        diag("download", "created " + safeUrl(item.url) + " mime=" + (item.mime || ""));
        // native 已接管落盘+校验，取消扩展默认下载避免系统目录多一份
        try { browser.downloads.cancel(item.id); } catch (e) {}
      });
      browser.downloads.onChanged.addListener(function (delta) {
        if (delta.state && delta.state.current) {
          diag("download", "state id=" + delta.id + " " + delta.state.current);
        }
        if (delta.error && delta.error.current) {
          diag("download", "error id=" + delta.id + " " + delta.error.current);
        }
      });
    }
  } catch (e) { diag("download", "downloads listener FAILED " + e.message); }

  // 附件响应兜底：导航响应带 Content-Disposition: attachment
  // （或 octet-stream）时，Gecko 可能既不触发 downloads.onCreated
  // 也不走 onExternalResponse（页面当导航处理/子 frame），native
  // 全程无感。webRequest 看响应头命中即回 native 接管下载；
  // 与 external-response/downloads 双路靠 native 3s 去重。
  // 只看 main_frame/sub_frame 导航，不拦 fetch/XHR 附件接口。
  try {
    browser.webRequest.onHeadersReceived.addListener(function (details) {
      try {
        if (details.type !== "main_frame" && details.type !== "sub_frame") return;
        var cd = "", ct = "", cl = -1;
        (details.responseHeaders || []).forEach(function (h) {
          var n = String(h.name || "").toLowerCase();
          if (n === "content-disposition") cd = h.value || "";
          else if (n === "content-type") ct = h.value || "";
          else if (n === "content-length") cl = parseInt(h.value || "-1", 10);
        });
        var isAttachment = /attachment/i.test(cd);
        var isOctet = /application\/octet-stream/i.test(ct);
        if (!isAttachment && !isOctet) return;
        if (/(speed-insights|\/vitals(\?|$)|analytics|beacon|\/collect(\?|$)|\/telemetry)/i.test(details.url || "") || cl === 0) {
          diag("download", "[download] stage=claim-rejected via=attachment-response" +
            " reason=" + (cl === 0 ? "zero-length" : "analytics-url") +
            " length=" + cl + " url=" + safeUrl(details.url));
          return;
        }
        diag("download", "[download] stage=trigger via=attachment-response" +
          " type=" + details.type + " frameId=" + details.frameId +
          " cd=" + (cd ? "yes" : "no") + " mime=" + ct +
          " length=" + cl + " url=" + safeUrl(details.url));
        send({
          type: "download-created", downloadId: -1, url: details.url,
          filename: cd, mime: ct, fileSize: cl, referrer: details.originUrl || "",
          via: "attachment-response"
        });
      } catch (e) {}
    }, { urls: ["<all_urls>"] }, ["responseHeaders"]);
  } catch (e) {
    diag("download", "[download] stage=fail reason=attachment-listener " + e.message);
  }

  // fetch/XHR 附件响应兜底（gecko30）：muse.ai 文件下载大概率
  // 按钮 JS fetch 文件 API -> blob -> 临时 a.click，导航附件监听与
  // downloads 事件都看不见。download.js 点击开 15s 意图窗经
  // runtime 消息报到这里（按 sender.tab.id 记）；fetch/XHR 响应
  // 带 Content-Disposition: attachment / octet-stream / 文件类
  // content-type 且与意图窗吻合时，回 native 接管下载
  // （download-created -> handleWebDownload 建 session 弹横幅 ->
  // download-control 回 download.js 同 cookie/代理重 fetch）。
  // 误拦防护：json/text/html 等普通 API 一律不算候选（CD
  // attachment 除外，那本身就是下载信号）；octet/文件类须强意图
  // （按钮文本含下载关键词/文件名），CD attachment 弱意图即可；
  // 无意图窗只记候选日志不接管。意图单次认领：download.js 的
  // blob/anchor 路先认领则本路抑制，反之本路认领后通知 content
  // 让 blob 路让行，避免双份。POST 候选重 fetch 只能发 GET 大
  // 概率失败，延迟 2.5s 等 blob 路认领，超时才接管。
  var dlIntents = {}; // tabId -> {id, at, strong, frameId, claimedBy, pendingTimer, pending}
  var dlCandidateLogCount = 0, dlCandidateLogWindow = 0;
  var DL_FILE_CT_RE = /^(application\/(octet-stream|pdf|zip|x-zip-compressed|x-rar-compressed|x-7z-compressed|gzip|x-gzip|x-tar|msword|vnd\.openxmlformats-officedocument\.[a-z.]+|vnd\.ms-[a-z]+|epub\+zip|x-mobipocket-ebook|x-msdownload|x-apple-diskimage|vnd\.android\.package-archive)|image\/(png|jpe?g|gif|webp|svg\+xml|bmp|x-icon)|audio\/[a-z0-9.+-]+|video\/[a-z0-9.+-]+|font\/[a-z0-9.+-]+|text\/csv)/i;
  var DL_ANALYTICS_RE = /(speed-insights|\/vitals(\?|$)|analytics|beacon|\/collect(\?|$)|\/track(\?|$)|\/telemetry|\/metrics(\?|$)|google-analytics|googletagmanager|segment\.io|mixpanel|amplitude|sentry\.io|\/rum(\?|$))/i;
  function dlCandidateKind(cd, ct) {
    if (/attachment/i.test(cd || "")) return "cd-attachment";
    var mime = String(ct || "").split(";")[0].trim().toLowerCase();
    if (!mime) return "";
    // 普通 API 响应不拦（强意图窗内也一样，页面下载接口若回
    // json 只可能是错误/元数据，真文件必带 CD 或文件类 type）
    if (/^(application\/json|text\/(html|javascript|css|xml)|application\/(javascript|xml|xhtml\+xml))/.test(mime)) return "";
    if (mime === "application/octet-stream") return "octet-stream";
    if (DL_FILE_CT_RE.test(mime)) return "file-content-type";
    if (mime === "text/plain") return "text-plain";
    return "";
  }
  function dlTakeover(tabId, intentRec, cand, via) {
    intentRec.claimedBy = via;
    if (intentRec.pendingTimer) {
      clearTimeout(intentRec.pendingTimer);
      intentRec.pendingTimer = null;
      intentRec.pending = null;
    }
    diag("download", "[download] stage=fetch-attachment-takeover kind=" + cand.kind +
      " method=" + cand.method + " tab=" + tabId +
      " intent=" + intentRec.id + " intentAgeMs=" + (Date.now() - intentRec.at) +
      " strong=" + intentRec.strong + " mime=" + cand.ct +
      " length=" + cand.cl + " url=" + safeUrl(cand.url));
    send({
      type: "download-created", downloadId: -1, url: cand.url,
      filename: cand.cd, mime: cand.ct, fileSize: cand.cl,
      referrer: cand.referrer, via: "fetch-attachment-" + cand.kind
    });
    // 通知 content 的 blob/anchor 路让行（同一意图已认领）
    try {
      var pr = browser.tabs.sendMessage(tabId,
        { type: "download-fetch-claimed", intentId: intentRec.id, url: cand.url },
        { frameId: intentRec.frameId });
      if (pr && pr.catch) pr.catch(function () {});
    } catch (e) {}
  }
  try {
    browser.runtime.onMessage.addListener(function (msg, sender) {
      if (!msg || (msg.type !== "download-intent-window" &&
                   msg.type !== "download-intent-claim" &&
                   msg.type !== "download-diag-count")) return;
      var tabId = sender && sender.tab && typeof sender.tab.id === "number"
        ? sender.tab.id : -1;
      if (tabId < 0) return;
      if (msg.type === "download-intent-window") {
        var prev = dlIntents[tabId];
        if (prev && prev.pendingTimer) clearTimeout(prev.pendingTimer);
        if (prev && prev.summaryTimer) clearTimeout(prev.summaryTimer);
        dlIntents[tabId] = {
          id: String(msg.intentId || ""), at: Date.now(),
          windowMs: msg.windowMs || 15000, reqLogged: 0,
          strong: !!msg.strong,
          frameId: sender && typeof sender.frameId === "number" ? sender.frameId : 0,
          claimedBy: "", pendingTimer: null, pending: null,
          // gecko34-diag 窗内统计，窗末汇总一行
          stats: { req: 0, types: {}, reqErrors: 0, fullLogged: 0,
            blob: 0, anchor: 0, open: 0, share: 0, picker: 0, pageError: 0 },
          summaryTimer: null
        };
        (function (rec, tid) {
          rec.summaryTimer = setTimeout(function () {
            rec.summaryTimer = null;
            var st = rec.stats;
            var typeStr = Object.keys(st.types).map(function (k) {
              return k + ":" + st.types[k];
            }).join(",");
            diag("download", "[download] stage=intent-summary tab=" + tid +
              " intent=" + rec.id + " strong=" + rec.strong +
              " windowMs=" + rec.windowMs +
              " req=" + st.req + " types=[" + typeStr + "]" +
              " reqErrors=" + st.reqErrors +
              " blob=" + st.blob + " anchor=" + st.anchor +
              " open=" + st.open + " share=" + st.share +
              " picker=" + st.picker + " pageErrors=" + st.pageError +
              " claimedBy=" + (rec.claimedBy || "none"));
          }, rec.windowMs + 500);
        })(dlIntents[tabId], tabId);
        diag("download", "[download] stage=intent-window tab=" + tabId +
          " frame=" + dlIntents[tabId].frameId +
          " id=" + dlIntents[tabId].id + " strong=" + dlIntents[tabId].strong +
          " windowMs=" + (msg.windowMs || 15000));
      } else if (msg.type === "download-diag-count") {
        var recD = dlIntents[tabId];
        if (recD && recD.id === String(msg.intentId || "") &&
            recD.stats && typeof recD.stats[msg.kind] === "number") {
          recD.stats[msg.kind]++;
        }
      } else {
        var rec = dlIntents[tabId];
        if (rec && rec.id === String(msg.intentId || "") && !rec.claimedBy) {
          rec.claimedBy = String(msg.via || "content");
          if (rec.pendingTimer) {
            clearTimeout(rec.pendingTimer);
            rec.pendingTimer = null;
            diag("download", "[download] stage=dedup-suppressed" +
              " via=fetch-attachment reason=claimed-by-" + rec.claimedBy +
              " tab=" + tabId + " intent=" + rec.id +
              " url=" + safeUrl(rec.pending ? rec.pending.url : ""));
            rec.pending = null;
          }
        }
      }
    });
  } catch (e) {
    diag("download", "[download] stage=fail reason=intent-listener " + e.message);
  }
  try {
    browser.webRequest.onHeadersReceived.addListener(function (details) {
      try {
        if (details.type !== "xmlhttprequest") return;
        if (details.statusCode < 200 || details.statusCode >= 300) return;
        var cd = "", ct = "", cl = -1;
        (details.responseHeaders || []).forEach(function (h) {
          var n = String(h.name || "").toLowerCase();
          if (n === "content-disposition") cd = h.value || "";
          else if (n === "content-type") ct = h.value || "";
          else if (n === "content-length") cl = parseInt(h.value || "-1", 10);
        });
        var tabId = details.tabId;
        var rec = tabId >= 0 ? dlIntents[tabId] : null;
        var ageMs = rec ? Date.now() - rec.at : -1;
        var inWindow = !!rec && ageMs <= (rec.windowMs || 15000);
        // 意图窗内全量记录 fetch/XHR（限 60 条/窗）：判断文件是
        // 否经 HTTP 到达，还是 WS 传输后走 save picker/share/blob。
        if (inWindow && rec.reqLogged < 60) {
          rec.reqLogged++;
          diag("download", "[download] stage=intent-request method=" + details.method +
            " status=" + details.statusCode + " type=" + details.type +
            " mime=" + (ct || "-") + " length=" + cl +
            " cd=" + (cd ? "yes" : "no") +
            " intentAgeMs=" + ageMs + " strong=" + rec.strong +
            " url=" + safeUrl(details.url));
        }
        var kind = dlCandidateKind(cd, ct);
        if (!kind) return;
        // gecko33 误认领收紧：vitals 类 text/plain length=0 POST
        // 曾在意图 42s 后被 takeover。takeover 只认 CD attachment、
        // octet-stream、明确文件 mime 且 length>0（未知长度仅 CD
        // 明确时放行）；其余一律 claim-rejected 并细分原因。
        var method = String(details.method || "GET").toUpperCase();
        var decision = "log-only", rejectReason = "";
        if (!inWindow) { decision = "claim-rejected"; rejectReason = "no-intent-window"; }
        else if (rec.claimedBy) { decision = "claim-rejected"; rejectReason = "claimed-by-" + rec.claimedBy; }
        else if (DL_ANALYTICS_RE.test(details.url || "")) { decision = "claim-rejected"; rejectReason = "analytics-url"; }
        else if (cl === 0) { decision = "claim-rejected"; rejectReason = "zero-length"; }
        else if (kind === "text-plain") { decision = "claim-rejected"; rejectReason = "text-plain-no-cd"; }
        else if (method !== "GET" && ageMs > 15000) { decision = "claim-rejected"; rejectReason = "post-intent-too-old"; }
        else if (kind !== "cd-attachment" && cl < 0) { decision = "claim-rejected"; rejectReason = "unknown-length-no-cd"; }
        else if (kind === "cd-attachment") decision = "takeover";
        else if (rec.strong) decision = "takeover";
        else { decision = "claim-rejected"; rejectReason = "weak-intent-file-type"; }
        var now = Date.now();
        if (now - dlCandidateLogWindow > 60000) {
          dlCandidateLogWindow = now; dlCandidateLogCount = 0;
        }
        if (decision === "takeover" || ++dlCandidateLogCount <= 30) {
          diag("download", "[download] stage=fetch-attachment-candidate kind=" + kind +
            " method=" + details.method + " status=" + details.statusCode +
            " tab=" + tabId + " frameId=" + details.frameId +
            " cd=" + (cd ? "yes" : "no") + " mime=" + ct + " length=" + cl +
            " intent=" + (rec ? rec.id : "none") + " intentAgeMs=" + ageMs +
            " strong=" + !!(rec && rec.strong) +
            " decision=" + decision + (rejectReason ? " reason=" + rejectReason : "") +
            " url=" + safeUrl(details.url));
        }
        if (decision !== "takeover") return;
        var cand = {
          kind: kind, method: details.method, url: details.url,
          cd: cd, ct: ct, cl: cl, referrer: details.originUrl || ""
        };
        if (String(details.method || "GET").toUpperCase() !== "GET") {
          // POST 导出：重 fetch 只能 GET，先等 blob/anchor 路认领
          if (rec.pendingTimer) clearTimeout(rec.pendingTimer);
          rec.pending = cand;
          rec.pendingTimer = setTimeout(function () {
            rec.pendingTimer = null;
            var p = rec.pending;
            rec.pending = null;
            if (!p || rec.claimedBy) return;
            diag("download", "[download] stage=fetch-attachment-post-grace-expired" +
              " tab=" + tabId + " intent=" + rec.id +
              " note=refetch-will-be-GET url=" + safeUrl(p.url));
            dlTakeover(tabId, rec, p, "fetch-attachment-post");
          }, 2500);
          diag("download", "[download] stage=fetch-attachment-pending" +
            " reason=non-get-grace tab=" + tabId + " intent=" + rec.id +
            " graceMs=2500 url=" + safeUrl(details.url));
          return;
        }
        dlTakeover(tabId, rec, cand, "fetch-attachment");
      } catch (e) {}
    }, { urls: ["<all_urls>"] }, ["responseHeaders"]);
  } catch (e) {
    diag("download", "[download] stage=fail reason=fetch-attachment-listener " + e.message);
  }

  // gecko34-diag: 意图窗内全量请求记录（只加日志不改行为）。
  // 旧 intent-request 只记 2xx xmlhttprequest 响应头，导航/
  // websocket/失败请求/请求发起全是盲区。这里 onBeforeRequest+
  // onHeadersReceived+onErrorOccurred 全 type 记录，只记
  // host+path 不记 query，限 300 条/窗。
  function dlIntentFor(details) {
    var rec = details && details.tabId >= 0 ? dlIntents[details.tabId] : null;
    if (!rec) return null;
    var age = Date.now() - rec.at;
    return age <= rec.windowMs ? { rec: rec, ageMs: age } : null;
  }
  function dlFullLog(phase, details, extra) {
    try {
      var hit = dlIntentFor(details);
      if (!hit) return;
      var rec = hit.rec;
      if (phase === "before") {
        rec.stats.req++;
        rec.stats.types[details.type] = (rec.stats.types[details.type] || 0) + 1;
      }
      if (phase === "error") rec.stats.reqErrors++;
      if (++rec.stats.fullLogged > 300) return;
      diag("download", "[download] stage=intent-req-full phase=" + phase +
        " method=" + (details.method || "-") +
        " type=" + details.type +
        " frameId=" + details.frameId +
        " intentAgeMs=" + hit.ageMs + extra +
        " url=" + safeUrl(details.url));
    } catch (e) {}
  }
  try {
    browser.webRequest.onBeforeRequest.addListener(function (details) {
      dlFullLog("before", details, "");
    }, { urls: ["<all_urls>"] });
    browser.webRequest.onHeadersReceived.addListener(function (details) {
      var ct = "", cl = -1, cd = "";
      (details.responseHeaders || []).forEach(function (h) {
        var n = String(h.name || "").toLowerCase();
        if (n === "content-type") ct = h.value || "";
        else if (n === "content-length") cl = parseInt(h.value || "-1", 10);
        else if (n === "content-disposition") cd = h.value || "";
      });
      dlFullLog("headers", details,
        " status=" + details.statusCode + " mime=" + (ct || "-") +
        " length=" + cl + " cd=" + (cd ? "yes" : "no"));
    }, { urls: ["<all_urls>"] }, ["responseHeaders"]);
    browser.webRequest.onErrorOccurred.addListener(function (details) {
      dlFullLog("error", details,
        " error=" + String(details.error || "-").slice(0, 80));
    }, { urls: ["<all_urls>"] });
  } catch (e) {
    diag("download", "[download] stage=fail reason=intent-req-full-listener " + e.message);
  }

  // gecko22: 全账号实时小窗只走 tabs.captureTab。content 请求自己所在
  // tab，background 严格用 sender.tab.id 路由（不查 active tab、不激活
  // tab、不挂 session）。manifest 已声明 tabs + <all_urls>；ImageDetails
  // 用 Firefox 支持的 format/quality/rect/scale。带 rect+低 scale 首抓，
  // 失败/超时逐级降参数重试；全失败回 content 生成明确标注的 DOM 预览，
  // 绝不回退隐藏 GeckoView 轮换（gecko21 已证会抢 display 致跳窗）。
  try {
    var captureErrText = function (e) {
      return String(e && e.message || e || "unknown").slice(0, 180);
    };
    var captureWithTimeout = function (tabId, options, timeoutMs) {
      return Promise.race([
        browser.tabs.captureTab(tabId, options),
        new Promise(function (_, reject) {
          setTimeout(function () {
            reject(new Error("captureTab-timeout-" + timeoutMs + "ms"));
          }, timeoutMs);
        })
      ]);
    };
    var saneRect = function (r) {
      if (!r) return null;
      var x = Number(r.x), y = Number(r.y);
      var w = Number(r.width), h = Number(r.height);
      if (!isFinite(x) || !isFinite(y) || !isFinite(w) || !isFinite(h)) return null;
      w = Math.max(0, Math.min(4096, Math.round(w)));
      h = Math.max(0, Math.min(4096, Math.round(h)));
      if (w < 32 || h < 32) return null;
      return { x: Math.max(0, Math.round(x)), y: Math.max(0, Math.round(y)),
        width: w, height: h };
    };
    browser.runtime.onMessage.addListener(function (msg, sender) {
      if (!msg || msg.type !== "capture-tab") return;
      var tabId = sender && sender.tab && typeof sender.tab.id === "number"
        ? sender.tab.id : -1;
      var rect = saneRect(msg.rect);
      var started = Date.now();
      diag("realtime", "[realtime] captureTab req tab=" + tabId +
        " frame=" + (sender && typeof sender.frameId === "number" ? sender.frameId : -1) +
        " rect=" + (rect ? rect.width + "x" + rect.height + "@" + rect.x + "," + rect.y : "none") +
        " api=" + !!(browser.tabs && browser.tabs.captureTab));
      if (tabId < 0 || !browser.tabs || !browser.tabs.captureTab) {
        return Promise.resolve({ ok: false, tabId: tabId, source: "captureTab",
          attempts: 0, error: "captureTab-unavailable tab=" + tabId });
      }
      var attempts = [];
      if (rect) attempts.push({ label: "rect-scale0.5",
        options: { format: "jpeg", quality: 55, scale: 0.5, rect: rect },
        timeoutMs: 1200 });
      attempts.push({ label: "scale0.35",
        options: { format: "jpeg", quality: 45, scale: 0.35 }, timeoutMs: 900 });
      attempts.push({ label: "plain-jpeg",
        options: { format: "jpeg", quality: 40 }, timeoutMs: 700 });
      var errors = [];
      var run = function (i) {
        if (i >= attempts.length) {
          var err = errors.join(" | ").slice(0, 320);
          diag("realtime", "[realtime] captureTab FAILED tab=" + tabId +
            " attempts=" + attempts.length + " costMs=" + (Date.now() - started) +
            " error=" + err);
          return { ok: false, tabId: tabId, source: "captureTab",
            attempts: attempts.length, error: err || "captureTab-failed" };
        }
        var a = attempts[i];
        return captureWithTimeout(tabId, a.options, a.timeoutMs).then(function (dataUrl) {
          if (!dataUrl || typeof dataUrl !== "string" ||
              dataUrl.indexOf("data:image/") !== 0) {
            throw new Error("empty-or-invalid-dataUrl");
          }
          diag("realtime", "[realtime] captureTab ok tab=" + tabId +
            " attempt=" + (i + 1) + "/" + attempts.length + " mode=" + a.label +
            " bytes~" + Math.round(dataUrl.length * 3 / 4) +
            " costMs=" + (Date.now() - started));
          return { ok: true, tabId: tabId, source: "captureTab",
            attempts: i + 1, dataUrl: dataUrl, error: "" };
        }, function (e) {
          var err = a.label + ":" + captureErrText(e);
          errors.push(err);
          diag("realtime", "[realtime] captureTab attempt-failed tab=" + tabId +
            " attempt=" + (i + 1) + "/" + attempts.length + " error=" + err);
          return run(i + 1);
        });
      };
      return run(0);
    });
  } catch (e) { diag("realtime", "[realtime] captureTab install FAILED " + e.message); }

  diag("background", "loaded");
})();

// 额度探针隔离世界版（Gecko content script 直接执行，不经页面内联注入/eval，
// 不受 muse.ai CSP 拦截）。逻辑同源：AccountProfileSyncHelper
// .buildStandaloneQuotaProbeScript（独立账号）与 MergedPoolBridgeHelper
// probeQuota（池账号），改逻辑先改 Java 版再同步本文件。
// 隔离世界差异：
//  - window.__next_f 是页面变量，经 wrappedJSObject 读取（Xray 正道）；
//  - 无法 wrap 页面 window.fetch 拦截订阅响应（降级：靠主动 POST 探测 +
//    DOM 刮取 + 90s 定时复探，native 下发 quota-control 触发）；
//  - fetch POST Next-Action 在 content script 同源发起，带 contextId cookie；
//  - 回传经 content.js 隔离桥垫片 MusePool.onStandaloneQuota/onPoolEvent。
// 全链路打点 [quota] stage=req/resp/parse/emit（render 段在 native），
// diag 出口 window.__museDiagLog 由 content.js 提供（调用时已就绪）。
(function () {
  'use strict';

  var VERSION = '1.2-isolated';
  if (window.__museQuotaProbe && window.__museQuotaProbe.version === VERSION) return;

  var DEFAULT_SUB_ACT = '406cd44441421b58cea8309747129141947de9f499';
  var state = {
    inFlight: false, lastProbeAt: 0, lastActionId: '', lastOpts: null,
    probes: 0, emits: 0, lastResult: '', timer: null, domTimer: null,
    lastDomSig: ''
  };

  function qlog(msg) {
    try {
      if (typeof window.__museDiagLog === 'function') {
        window.__museDiagLog('quota', '[quota] ' + msg);
      }
    } catch (e) {}
  }
  function actTag(id) { return id ? String(id).slice(0, 6) : 'none'; }
  // content script 里 fetch 相对路径没有页面 base（真机报
  // "/ is not a valid URL"），一律先拼成绝对 URL 再发。
  function absUrl(path) {
    try { return new URL(path, location.href).href; } catch (e) {}
    try { return location.origin + (path.charAt(0) === '/' ? path : '/' + path); } catch (e) {}
    return path;
  }
  function snippetOf(txt) {
    // 响应前 200 字脱敏摘要：长 hex/token 串打码，只留结构判读
    var s = String(txt || '').slice(0, 200)
      .replace(/[0-9a-f]{24,}/gi, '<hex>')
      .replace(/[A-Za-z0-9_\-]{32,}/g, '<tok>')
      .replace(/\s+/g, ' ');
    return '[' + s + ']';
  }
  function pathOf(url) {
    try { var u = new URL(url); return u.origin + u.pathname; } catch (e) { return String(url).split('?')[0]; }
  }

  function emitQuota(opts, pct, resetMs, tb, tt, qs, usageLabel, topupLabel, actId, via) {
    state.emits++;
    state.lastResult = 'pct=' + pct + ' via=' + via;
    qlog('stage=emit mode=' + opts.mode + ' via=' + via + ' pct=' + pct +
      ' resetMs=' + (resetMs || 0) + ' topup=' + tb +
      ' usageLabelLen=' + String(usageLabel || '').length +
      ' topupLabelLen=' + String(topupLabel || '').length +
      ' act=' + actTag(actId));
    try {
      if (!window.MusePool) { qlog('stage=emit FAILED MusePool missing'); return false; }
      if (opts.mode === 'pool') {
        window.MusePool.onPoolEvent(JSON.stringify({
          __musePool: true, type: 'QUOTA_STATUS', accountId: opts.accountId || 0,
          weeklyPercentUsed: pct, weeklyQuotaStatus: qs || '',
          weeklyResetAtMs: resetMs || 0, topupBalance: tb, topupTotal: tt,
          usageLabel: String(usageLabel || ''), topupLabel: String(topupLabel || ''),
          actionId: String(actId || '')
        }));
      } else {
        window.MusePool.onStandaloneQuota(JSON.stringify({
          weeklyPercentUsed: pct, weeklyResetAtMs: resetMs || 0, topupBalance: tb,
          usageLabel: String(usageLabel || ''), topupLabel: String(topupLabel || ''),
          actionId: String(actId || '')
        }));
      }
      return true;
    } catch (e) {
      qlog('stage=emit FAILED ' + (e && e.message));
      return false;
    }
  }

  function findSub(obj, d) {
    if (!obj || typeof obj !== 'object' || d > 6) return null;
    if (obj.subscription && typeof obj.subscription === 'object') return obj.subscription;
    if (('usageRowValueLabel' in obj) || ('topupRowValueLabel' in obj) ||
        ('topupBalance' in obj)) return obj;
    if (Array.isArray(obj)) {
      for (var i = 0; i < obj.length; i++) { var r = findSub(obj[i], d + 1); if (r) return r; }
      return null;
    }
    var ks = Object.keys(obj);
    for (var j = 0; j < ks.length; j++) { var r2 = findSub(obj[ks[j]], d + 1); if (r2) return r2; }
    return null;
  }
  function parsePct(raw, label) {
    var lm = String(label || '').match(/(\d+(?:\.\d+)?)\s*%/);
    var lp = lm ? Math.max(0, Math.min(100, Math.round(parseFloat(lm[1])))) : -1;
    var np = -1;
    if (typeof raw === 'number' && isFinite(raw) && raw >= 0) {
      np = (raw > 0 && raw < 1) ? Math.round(raw * 100) : Math.round(raw);
      np = Math.max(0, Math.min(100, np));
    }
    return lp >= 0 ? lp : np;
  }
  function parseMonthDayText(txt) {
    if (!txt) return 0;
    var s = String(txt), now = new Date(), mo = -1, dy = -1;
    var mZh = s.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*日/);
    if (mZh) { mo = parseInt(mZh[1], 10); dy = parseInt(mZh[2], 10); }
    if (mo < 1) {
      var ms = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
      var mEn = s.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})\b/i);
      if (mEn) { mo = ms[mEn[1].toLowerCase().slice(0, 3)] || -1; dy = parseInt(mEn[2], 10); }
    }
    if (mo < 1 || mo > 12 || dy < 1 || dy > 31) return 0;
    var y = now.getFullYear(), d = new Date(y, mo - 1, dy, 23, 59, 59);
    if (d.getTime() < now.getTime() - 86400000) d = new Date(y + 1, mo - 1, dy, 23, 59, 59);
    return d.getTime();
  }
  function parseResetVal(v) {
    if (typeof v === 'number' && isFinite(v) && v > 0) {
      return v < 100000000000 ? Math.round(v * 1000) : Math.round(v);
    }
    if (typeof v === 'string' && v.trim()) {
      var s = v.trim();
      if (s.indexOf('$D') === 0) s = s.slice(2);
      if (/^\d{10,13}$/.test(s)) { var n = parseInt(s, 10); return n < 100000000000 ? n * 1000 : n; }
      var dp = Date.parse(s);
      if (isFinite(dp) && dp > 0) return Math.round(dp);
      return parseMonthDayText(s);
    }
    return 0;
  }
  function resolveResetMs(u, sub) {
    var cands = [u.resetsAt, u.resetAt, u.nextResetAt, u.periodEnd, u.windowEndsAt,
      u.resetTime, sub.resetsAt, sub.resetAt, sub.usageResetAt, sub.weeklyResetAt,
      sub.usageRowSubtitle, sub.usageRowSubLabel, sub.usageRowDescription,
      u.resetLabel, u.subtitle];
    for (var i = 0; i < cands.length; i++) { var ms = parseResetVal(cands[i]); if (ms > 0) return ms; }
    return 0;
  }
  function emitFromSub(opts, sub, actId, via) {
    if (!sub || typeof sub !== 'object') return false;
    var u = sub.usage || sub.weeklyUsage || sub.weekly || {};
    var st = String(u.state || sub.state || '');
    var uLabel = String(sub.usageRowValueLabel || u.rowValueLabel || u.label || '');
    var tLabel = String(sub.topupRowValueLabel || sub.extraUsageRowValueLabel || '');
    var rawPct = (typeof u.percentUsed === 'number') ? u.percentUsed
      : (typeof u.usedPercent === 'number' ? u.usedPercent
      : (typeof u.percentage === 'number' ? u.percentage
      : (typeof u.percent === 'number' ? u.percent
      : (typeof sub.percentUsed === 'number' ? sub.percentUsed : -1))));
    var pct = (st === 'UNLIMITED') ? 0 : parsePct(rawPct, uLabel);
    var resetMs = resolveResetMs(u, sub);
    var tb = (typeof sub.topupBalance === 'number') ? Math.max(0, Math.round(sub.topupBalance)) : -1;
    var tt = (typeof sub.topupTotal === 'number') ? Math.max(0, Math.round(sub.topupTotal)) : -1;
    var qs = String(u.quotaStatus || sub.quotaStatus || '');
    qlog('stage=parse via=' + via + ' pct=' + pct + ' rawPct=' + rawPct +
      ' state=' + (st || '-') + ' topup=' + tb + ' qs=' + (qs || '-'));
    if (pct >= 0 || tb >= 0 || tLabel) {
      if (actId) state.lastActionId = actId;
      return emitQuota(opts, pct, resetMs, tb, tt, qs, uLabel, tLabel, actId, via);
    }
    return false;
  }
  function parseRscText(opts, txt, actId, via) {
    var has = !!txt && (txt.indexOf('"subscription"') !== -1 ||
      txt.indexOf('usageRowValueLabel') !== -1 || txt.indexOf('topupBalance') !== -1);
    if (!has) {
      qlog('stage=parse via=' + via + ' no-subscription len=' + (txt ? txt.length : 0) +
        ' hasUsage=' + (String(txt || '').indexOf('usage') !== -1) +
        ' hasError=' + /error|unauthorized|forbidden/i.test(String(txt || '').slice(0, 500)) +
        ' snippet=' + snippetOf(txt));
      return false;
    }
    var lines = txt.split('\n');
    for (var i = 0; i < lines.length; i++) {
      var ln = lines[i], idx = ln.indexOf('{');
      if (idx < 0) continue;
      if (ln.indexOf('subscription') === -1 && ln.indexOf('usageRowValueLabel') === -1 &&
          ln.indexOf('topupBalance') === -1) continue;
      try {
        var sub = findSub(JSON.parse(ln.slice(idx)), 0);
        if (sub && emitFromSub(opts, sub, actId, via)) return true;
      } catch (e) {}
    }
    qlog('stage=parse via=' + via + ' subscription-unparsed lines=' + lines.length);
    return false;
  }
  function scanInlineNextF(opts) {
    // __next_f 数组在 hydration 后可能被消费/清空（真机 chunks=0），但初始
    // RSC 仍在内联 <script> 的 self.__next_f.push([1,"..."]) 里，DOM 可读。
    var scripts = [], withNextF = 0, withSub = 0, parsed = 0;
    try { scripts = document.querySelectorAll('script:not([src])'); } catch (e) {}
    for (var i = 0; i < scripts.length; i++) {
      var txt = scripts[i].textContent || '';
      if (txt.indexOf('__next_f') === -1) continue;
      withNextF++;
      if (txt.indexOf('subscription') === -1 && txt.indexOf('usageRowValueLabel') === -1 &&
          txt.indexOf('topupBalance') === -1) continue;
      withSub++;
      var re = /push\(\[(\d+),("(?:[^"\\]|\\.)*")\]\)/g, m;
      while ((m = re.exec(txt)) !== null) {
        var s = '';
        try { s = JSON.parse(m[2]); } catch (e) { continue; }
        if (typeof s !== 'string' || !s) continue;
        parsed++;
        if (parseRscText(opts, s, '', 'next_f-inline')) return true;
      }
    }
    qlog('stage=req via=next_f-inline scripts=' + scripts.length +
      ' withNextF=' + withNextF + ' withSub=' + withSub + ' parsed=' + parsed);
    return false;
  }
  function scanNextF(opts) {
    try {
      var chunks = null, wrapped = false, wrappedErr = '', hasWrappedObj = false;
      try {
        hasWrappedObj = !!window.wrappedJSObject;
        if (hasWrappedObj && window.wrappedJSObject.__next_f) {
          chunks = window.wrappedJSObject.__next_f; wrapped = true;
        }
      } catch (e) { wrappedErr = String((e && e.message) || e).slice(0, 60); }
      if (!chunks && Array.isArray(window.__next_f)) chunks = window.__next_f;
      qlog('stage=req via=next_f wrappedObj=' + hasWrappedObj + ' wrapped=' + wrapped +
        ' chunks=' + (chunks && chunks.length ? chunks.length : 0) +
        ' readyState=' + document.readyState +
        (wrappedErr ? ' wrappedErr=' + wrappedErr : ''));
      if (chunks && typeof chunks.length === 'number') {
        for (var i = 0; i < chunks.length; i++) {
          var it = chunks[i];
          var s = '';
          try {
            s = (it && typeof it[1] === 'string') ? it[1] : (typeof it === 'string' ? it : '');
          } catch (e) {}
          if (s && parseRscText(opts, s, '', 'next_f')) return true;
        }
      }
      return scanInlineNextF(opts);
    } catch (e) { qlog('stage=parse via=next_f FAILED ' + (e && e.message)); }
    return false;
  }
  function scrapeUsageDom(opts) {
    try {
      if (document.hidden) return false;
      var txt = (document.body && document.body.innerText) || '';
      if (!/(使用情况|周限额|额外的使用额度|Extra\s+usage|Weekly\s+limit)/i.test(txt)) return false;
      var wm = txt.match(/(?:免费版|Pro|Plus|周限额|Weekly\s+limit)[\s\S]{0,120}?(已使用\s*\d+(?:\.\d+)?%|\d+(?:\.\d+)?%\s*used)/i) ||
        txt.match(/(已使用\s*\d+(?:\.\d+)?%|\d+(?:\.\d+)?%\s*used)/i);
      var em = txt.match(/(?:额外的使用额度|Extra\s+usage)[\s\S]{0,140}?((?:已使用\s*\d+(?:\.\d+)?%\s*[（(][^）)]+[）)])|(?:剩余\s*\d+(?:[.,]\d+)?\s*(?:亿|万|B|M)[^\n]{0,20})|(?:\d+(?:[.,]\d+)?\s*(?:B|M)\s*tokens?\s*remaining))/i);
      var uLabel = wm ? wm[1].replace(/\s+/g, ' ').trim() : '';
      var tLabel = em ? em[1].replace(/\s+/g, ' ').trim() : '';
      var rm = txt.match(/(?:周限额重置时间|重置时间|Resets?|Refreshes?)[：:\s]{0,8}([^\n]{2,24})/i);
      var resetMs = rm ? parseMonthDayText(rm[1]) : 0;
      var pct = parsePct(-1, uLabel);
      if (pct >= 0 || tLabel) {
        var sig = pct + '|' + resetMs + '|' + uLabel + '|' + tLabel;
        if (state.lastDomSig !== sig) {
          state.lastDomSig = sig;
          qlog('stage=parse via=dom pct=' + pct);
          return emitQuota(opts, pct, resetMs, -1, -1, '', uLabel, tLabel, '', 'dom');
        }
        return true;
      }
    } catch (e) {}
    return false;
  }
  async function discoverAct() {
    var urls = [], seen = {};
    try {
      var res = performance.getEntriesByType('resource');
      for (var i = 0; i < res.length; i++) {
        var u = (res[i] && res[i].name) || '';
        if (u.indexOf('/_next/static/') !== -1 && u.indexOf('.js') !== -1 && !seen[u]) {
          seen[u] = 1; urls.push(u);
        }
      }
    } catch (e) {}
    try {
      var sc = document.querySelectorAll('script[src]');
      for (var j = 0; j < sc.length; j++) {
        var su = sc[j].src || '';
        if (su.indexOf('/_next/static/') !== -1 && su.indexOf('.js') !== -1 && !seen[su]) {
          seen[su] = 1; urls.push(su);
        }
      }
    } catch (e) {}
    var re1 = /createServerReference\(["']([0-9a-f]{32,64})["'][^)]{0,180}fetchSubscription/i;
    var re2 = /["']([0-9a-f]{40,64})["'][^;]{0,180}fetchSubscription/i;
    var re3 = /fetchSubscription[^;]{0,180}["']([0-9a-f]{40,64})["']/i;
    for (var k = 0; k < urls.length; k++) {
      try {
        var r = await fetch(absUrl(urls[k]), { cache: 'force-cache', credentials: 'include' });
        if (!r.ok) continue;
        var t = await r.text();
        if (t.indexOf('fetchSubscription') === -1) continue;
        var m = t.match(re1) || t.match(re2) || t.match(re3);
        if (m && m[1]) {
          state.lastActionId = m[1];
          qlog('stage=req discover chunks=' + urls.length + ' found act=' + actTag(m[1]));
          return m[1];
        }
      } catch (e) {}
    }
    qlog('stage=req discover chunks=' + urls.length + ' found=none');
    return '';
  }
  async function tryPost(opts, actId) {
    var paths = [], p = location.pathname || '/';
    paths.push(p);
    if (p !== '/') paths.push('/');
    for (var i = 0; i < paths.length; i++) {
      try {
        var url = absUrl(paths[i]);
        qlog('stage=req POST path=' + pathOf(url) + ' act=' + actTag(actId) +
          ' mode=' + opts.mode + ' hidden=' + document.hidden);
        var init = {
          method: 'POST', credentials: 'include',
          headers: {
            'Accept': 'text/x-component',
            'Content-Type': 'text/plain;charset=UTF-8',
            'Next-Action': actId
          },
          body: '[{"includeAgreement":false}]'
        };
        // 优先页面世界 fetch（Origin/cookie 与页面一致，Server Action
        // 校验 Origin）；隔离世界 fetch 可能带扩展 origin 被拒。
        var resp = null, viaFetch = 'content';
        try {
          var pw = window.wrappedJSObject;
          if (pw && typeof pw.fetch === 'function' && typeof cloneInto === 'function') {
            resp = await pw.fetch.call(pw, url, cloneInto(init, window));
            viaFetch = 'page';
          }
        } catch (e) {
          qlog('stage=resp page-fetch FAILED ' + (e && e.message) + ' fallback=content');
          resp = null;
        }
        if (!resp) resp = await fetch(url, init);
        var txt = resp ? await resp.text() : '';
        qlog('stage=resp path=' + pathOf(url) + ' status=' + (resp ? resp.status : 0) +
          ' len=' + (txt ? txt.length : 0) + ' viaFetch=' + viaFetch +
          ' ct=' + ((resp && resp.headers && resp.headers.get('content-type')) || '-') +
          ' snippet=' + snippetOf(txt));
        if (resp && resp.ok && parseRscText(opts, txt, actId, 'post')) return true;
      } catch (e) {
        qlog('stage=resp path=' + pathOf(url) + ' FAILED ' + (e && e.message));
      }
    }
    return false;
  }

  async function probe(opts) {
    opts = opts || {};
    opts.mode = opts.mode === 'pool' ? 'pool' : 'standalone';
    state.lastOpts = opts;
    if (state.inFlight) {
      qlog('stage=req skipped inFlight mode=' + opts.mode);
      return false;
    }
    var now = Date.now();
    if (!opts.force && now - state.lastProbeAt < 20000) {
      qlog('stage=req skipped throttle mode=' + opts.mode +
        ' sinceMs=' + (now - state.lastProbeAt));
      return false;
    }
    state.inFlight = true;
    state.lastProbeAt = now;
    state.probes++;
    qlog('stage=req probe#' + state.probes + ' mode=' + opts.mode +
      ' force=' + !!opts.force + ' source=' + (opts.source || '-') +
      ' cachedAct=' + actTag(opts.cachedActionId) +
      ' lastAct=' + actTag(state.lastActionId) + ' world=isolated');
    try {
      if (scrapeUsageDom(opts)) return true;
      if (scanNextF(opts)) return true;
      var tried = {};
      async function runCand(id, label) {
        if (!id || tried[id]) return false;
        tried[id] = 1;
        qlog('stage=req candidate=' + label + ' act=' + actTag(id));
        return tryPost(opts, id);
      }
      if (await runCand(state.lastActionId, 'last')) return true;
      if (await runCand(opts.cachedActionId, 'cached')) return true;
      var disc = await discoverAct();
      if (await runCand(disc, 'discovered')) return true;
      if (await runCand(DEFAULT_SUB_ACT, 'default')) return true;
      qlog('stage=parse probe#' + state.probes + ' exhausted no-quota mode=' + opts.mode);
      return false;
    } catch (e) {
      qlog('stage=parse probe FAILED ' + (e && e.message));
      return false;
    } finally {
      state.inFlight = false;
    }
  }

  function ensureTimers() {
    if (!state.domTimer) {
      // 设置页「使用情况」DOM 监听（原 standalone 4s 刮取，隔离世界可读 DOM）
      state.domTimer = setInterval(function () {
        if (state.lastOpts) scrapeUsageDom(state.lastOpts);
      }, 4000);
    }
    if (!state.timer) {
      // 原池桥 90s quotaTimer；隔离世界无法 wrap 页面 fetch 被动监听，
      // 以定时主动复探补齐（后台 hidden 时 POST 仍可发，DOM 刮取跳过）。
      state.timer = setInterval(function () {
        if (state.lastOpts) {
          var o = {};
          for (var k in state.lastOpts) o[k] = state.lastOpts[k];
          o.force = false; o.source = 'timer90s';
          probe(o);
        }
      }, 90000);
    }
  }

  window.__museQuotaProbe = {
    version: VERSION,
    probe: function (opts) { ensureTimers(); return probe(opts); },
    stats: function () {
      return {
        probes: state.probes, emits: state.emits, inFlight: state.inFlight,
        lastResult: state.lastResult, lastActionId: actTag(state.lastActionId)
      };
    }
  };
})();

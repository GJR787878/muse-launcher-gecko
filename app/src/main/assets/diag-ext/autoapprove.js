// AutoApprove 隔离世界版（Gecko content script 直接执行，不经页面内联注入/eval，
// 不受 muse.ai CSP 拦截）。逻辑与 AutoApproveHelper.getCoreScript() 同源：
// 改逻辑先改 Java 版，再重新提取同步本文件（VERSION 后缀 -isolated 区分）。
// diag 出口 window.__museDiagLog 由 content.js 在隔离世界提供；
// start/stop 由 native 经 port 下发 autoapprove-control（见 content.js）。
(function () {
  'use strict';

  var VERSION = '2.10-isolated';
  if (window.__museAutoApprove && window.__museAutoApprove.version === VERSION) {
    return;
  }
  if (window.__museAutoApprove && typeof window.__museAutoApprove.stop === 'function') {
    try { window.__museAutoApprove.stop(); } catch (e) {}
  }

  var PERMANENT_TEXTS = [
    '总是允许此站点', '总是允许', '始终允许此站点', '始终允许', '永远允许此站点', '永远允许',
    '总是接受', '始终接受', '永远接受', '总是接收', '始终接收', '永远接收',
    'always allow this site', 'always allow', 'always permit this site', 'always permit',
    'always allow this website', 'always permit this website', 'always accept', 'always receive'
  ];
  var DIRECT_ALLOW_TEXTS = [
    '允许', '允许访问', '允许访问此站点', '允许访问此网站',
    '接受', '接收', '确认接收', '接受文件', '接收文件',
    'allow', 'allow access', 'allow access to this site', 'approve', 'approve access', 'accept', 'receive'
  ];
  var ALLOW_ONCE_TEXTS = [
    '允许一次', '仅允许一次', '仅此次允许', '接受一次', '仅接受一次', '接收一次',
    'allow once', 'allow just once', 'just this once', 'accept once', 'receive once'
  ];
  var REJECT_TEXTS = [
    '拒绝', '拒绝访问', '不允许', '取消', 'reject', 'deny', 'cancel',
    'never allow', "don't allow", 'do not allow'
  ];
  var REVIEW_TEXTS = ['审核', '批准'];
  var ARROW_GLYPHS = ['▾', '⌄', '▼', '∨', '⌵', '▽'];

  var RE_PERMANENT_CN = /^(总是|始终|永远)(允许|授权|批准|接受|接收|发送|执行|运行|继续|信任)/;
  var RE_PERMANENT_EN = /^(always|forever)\s+(allow|permit|approve|accept|receive|send|run|continue|trust)\b/i;
  var RE_STRONG_SITE = /(此站点|此网站|这个站点|这个网站|this site|this website)/i;
  var RE_MENU_ROLE = /^(menu|menubar|listbox)$/i;
  var RE_PANEL_ROLE = /^(dialog|alertdialog|menu|listbox|popover)$/i;
  var RE_PANEL_CLASS = /(^|[-_\s])(modal|dialog|drawer|sheet|panel|popover|popup|side|approval|permission|banner)([-_\s]|$)/i;
  var RE_RECORD_CLASS = /(^|[-_\s])(record|records|history|activity|timeline|audit-log|approval-history)([-_\s]|$)/i;
  var RE_CHEVRON_HINT = /(chevron|caret|arrow|triangle|drop-?down|expand|展开|更多.*(允许|选项)|允许选项|more\s+options)/i;
  var RE_APPROVAL_ARIA = /(批准请求|审批请求|权限请求|审核请求|需要审核|待审核|待批准|approval request|permission request|review request|needs?\s+review|pending\s+approval|approval\s+required)/i;
  var RE_RECORD_ARIA = /(批准记录|审核记录|审批记录|历史记录|活动记录|approval history|approved history|activity log|recent approvals)/i;
  var RE_NON_ACTION_BTN = /(编辑|详情|展开|收起|隐藏|显示|复制|查看|edit|detail|show|hide|copy|view|more\s+options)/i;

  var MIN_CLICK_INTERVAL = 1000;
  var MAX_ATTEMPTS = 6;
  var P1_MAX_CLICKS = 2;
  var ARROW_MAX_CLICKS = 1;
  var REVIEW_MAX_CLICKS = 1;
  var MENU_FOLLOWUP = 6000;
  var VERIFY_DELAY = 1200;
  var FALLBACK_GRACE = 3000;
  var FALLBACK_COOLDOWN = 5000;
  var ALLOW_MAX_CLICKS = 1;
  var DIM_OPACITY = 0.55;
  var BLUE_MARGIN = 14;
  var P1_PRIORITY_HOLD = 8000;
  var DEBOUNCE_MS = 500;
  var POLL_MS = 2000;
  var RPC_APPROVAL_POLL_MS = 2000;
  var RPC_APPROVAL_COOLDOWN_MS = 8000;
  var RPC_TRANSPORT_WAKE_MS = 15000;
  var RE_RPC_PEER_SAFE = /(receive\s+files?\s+(?:from|sent\s+by)\s+a\s+contact|wants?\s+to\s+(?:receive|send).{0,60}(?:contact|peer|muse)|send\s+files?\s+to\s+a\s+contact|接受来自|接收来自|发给.{0,12}联系人|发送.{0,20}(?:给|至).{0,24}(?:联系人|muse|_[0-9]{2,6})|sharing\s+rules?|分享规则|共享规则|pair\s+with|peer\s+device|peer_connection|peer_transfer|peer_media|peer_file|incoming_peer|outgoing_peer|contact_file|建立连接|互信|muse\s*互联|muse\s*network)/i;
  var RE_RPC_UNSAFE = /(checkout|payment|wallet|stripe|shopify|credit_card|credential_selection|browser_credential|jarvis|passkey|purchase|delete_account|password|otp|付款|支付|付款方式|银行卡|信用卡|删号|密码|验证码)/i;

  var running = false;
  var allowBackground = false;
  var observer = null;
  var pollTimer = null;
  var debounceTimer = null;
  var pendingTimers = new Set();
  var scanStyleCache = null;
  var scanRenderedCache = null;
  var lastRpcApprovalPollAt = 0;
  var lastTransportWakeAt = 0;
  var rpcApprovalBusy = false;
  var rpcApprovalCooldown = new Map();
  var rpcApprovals = 0;

  function isHiddenBlocked() {
    return !allowBackground && document.visibilityState === 'hidden';
  }

  function trackTimeout(fn, ms) {
    var id = setTimeout(function () {
      pendingTimers.delete(id);
      if (!running) return;
      fn();
    }, ms);
    pendingTimers.add(id);
    return id;
  }

  var lastScanLogAt = 0;
  var lastScanSig = '';
  function diagLog(msg) {
    try { if (window.__museDiagLog) window.__museDiagLog('autoapprove', '[autoapprove] ' + msg); } catch (e) {}
  }

  function norm(s) {
    return (s || '').replace(/\s+/g, ' ').trim().toLowerCase();
  }

  function textOf(el) {
    if (!el) return '';
    if (el.tagName === 'INPUT') return norm(el.value);
    return norm(el.textContent || el.value || '');
  }

  function classText(el) {
    var cn = el && el.className;
    if (cn && typeof cn === 'object' && 'baseVal' in cn) cn = cn.baseVal;
    return cn || '';
  }

  function attrSig(el) {
    return [
      el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-icon'),
      el.getAttribute('data-testid'), el.id, classText(el)
    ].join(' ');
  }

  function parseRGB(str) {
    var m = /rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)(?:[,\s/]+([\d.]+))?\s*\)/.exec(str || '');
    if (!m) return null;
    return { r: +m[1], g: +m[2], b: +m[3], a: m[4] === undefined ? 1 : parseFloat(m[4]) };
  }

  function parentOf(node) {
    if (!node) return null;
    if (node.parentElement) return node.parentElement;
    try {
      var root = node.getRootNode ? node.getRootNode() : null;
      return (root && root.host) ? root.host : null;
    } catch (e) { return null; }
  }

  function styleOf(el) {
    if (scanStyleCache && el && scanStyleCache.has(el)) {
      return scanStyleCache.get(el);
    }
    var doc = el && el.ownerDocument;
    var win = (doc && doc.defaultView) || window;
    var cs = null;
    try { cs = win.getComputedStyle(el); } catch (e) { cs = null; }
    if (scanStyleCache && el) scanStyleCache.set(el, cs);
    return cs;
  }

  function opacityOf(cs) {
    if (!cs) return 1;
    var op = parseFloat(cs.opacity);
    return isNaN(op) ? 1 : op;
  }

  function isDimmed(cs) {
    return !!cs && opacityOf(cs) < DIM_OPACITY;
  }

  function looksBlue(cs) {
    var c = cs && parseRGB(cs.backgroundColor);
    if (!c || c.a < 0.5) return false;
    return c.b - c.r >= BLUE_MARGIN && c.b - c.g >= BLUE_MARGIN;
  }

  function looksBlueText(cs) {
    var c = cs && parseRGB(cs.color);
    if (!c || c.a < 0.5) return false;
    return c.b - c.r >= 25 && c.b - c.g >= 10;
  }

  function stripArrows(s) {
    s = norm(s);
    for (var i = 0; i < ARROW_GLYPHS.length; i++) {
      s = s.split(ARROW_GLYPHS[i]).join(' ');
    }
    return norm(s);
  }

  function isDirectAllowText(t) {
    t = stripArrows(t);
    return DIRECT_ALLOW_TEXTS.indexOf(t) !== -1;
  }

  function isAllowOnceText(t) {
    t = stripArrows(t);
    return ALLOW_ONCE_TEXTS.indexOf(t) !== -1;
  }

  function isPermanentText(t) {
    t = norm(t);
    if (!t || t.length > 140) return false;
    if (isDirectAllowText(t) || isAllowOnceText(t)) return false;
    if (isRejectText(t)) return false;
    if (/允许一次|仅此次允许|allow once|just this once/.test(t)) return false;
    if (/(拒绝|取消|不允许|reject|deny|cancel|never allow)/i.test(t)) return false;
    if (PERMANENT_TEXTS.indexOf(t) !== -1) return true;
    return RE_PERMANENT_CN.test(t) || RE_PERMANENT_EN.test(t);
  }

  function isRejectText(t) {
    t = norm(t);
    if (!t) return false;
    if (REJECT_TEXTS.indexOf(t) !== -1) return true;
    if (/^(不发送|不执行|不运行|不继续|不提交|不创建|不保存|不删除|不连接|不填写|不批准|不同意|不允许|拒绝|取消|忽略|跳过|关闭|don'?t\b|do\s+not\b|never\b|decline|dismiss|reject|deny|cancel)/i.test(t)) return true;
    return /不允许|拒绝|do not allow|don't allow|never allow/.test(t);
  }

  function isVisible(el) {
    if (!el || !el.getClientRects) return false;
    var r = el.getBoundingClientRect();
    return !!(r && r.width > 0 && r.height > 0 && el.getClientRects().length);
  }

  function isRendered(el) {
    if (!el) return false;
    if (scanRenderedCache && scanRenderedCache.has(el)) {
      return scanRenderedCache.get(el);
    }
    var ok = true;
    if (!el.isConnected) {
      ok = false;
    } else if (!(allowBackground && document.visibilityState === 'hidden') && !isVisible(el)) {
      ok = false;
    } else {
      var node = el;
      while (node && node.nodeType === 1) {
        if (node.disabled || node.getAttribute('aria-disabled') === 'true'
            || node.hasAttribute('inert') || node.hasAttribute('hidden')
            || node.getAttribute('aria-hidden') === 'true') {
          ok = false;
          break;
        }
        var cs = styleOf(node);
        if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse' || isDimmed(cs))) {
          ok = false;
          break;
        }
        node = parentOf(node);
      }
    }
    if (scanRenderedCache) scanRenderedCache.set(el, ok);
    return ok;
  }

  function clickSurface(el) {
    if (!el) return null;
    try {
      var sem = el.closest('button, a, input, [role="button"], [role="menuitem"], [role="option"], [aria-haspopup="menu"]');
      if (sem) return sem;
    } catch (e) {}
    var node = el;
    for (var d = 0; d < 4 && node && node.nodeType === 1; d++) {
      var tokens = classText(node).toLowerCase().split(/\s+/);
      for (var i = 0; i < tokens.length; i++) {
        if (tokens[i] === 'btn' || tokens[i] === 'button' || tokens[i] === 'action' || /-button$/.test(tokens[i]) || /-btn$/.test(tokens[i])) return node;
      }
      node = parentOf(node);
    }
    return el;
  }

  function isP1Control(el) {
    if (!el) return false;
    var surface = clickSurface(el) || el;
    var tag = (surface.tagName || '').toUpperCase();
    if (tag === 'INPUT') return /^(button|submit)$/i.test(surface.type || '');
    if (tag === 'BUTTON') return true;
    var role = (surface.getAttribute('role') || '').toLowerCase();
    if (role === 'button' || role === 'menuitem' || role === 'option') return true;
    if (surface.getAttribute('aria-haspopup') === 'menu') return true;
    if (tag === 'A') {
      return /(^|[-_\s])(btn|button|action|menu-item|menuitem|option|review|approve)([-_\s]|$)/i.test(classText(surface));
    }
    if (surface.querySelector && surface.querySelector('button, [role="button"], [role="menuitem"], [role="option"]')) return false;
    var tokens = classText(surface).toLowerCase().split(/\s+/);
    for (var i = 0; i < tokens.length; i++) {
      if (tokens[i] === 'btn' || tokens[i] === 'button' || tokens[i] === 'action' || /-button$/.test(tokens[i]) || /-btn$/.test(tokens[i])) return true;
    }
    var cs = styleOf(el);
    return !!(cs && cs.cursor === 'pointer');
  }

  function isPointerReachable(el) {
    if (!el) return false;
    // 后台保活模式下，隐藏 WebView 的 elementFromPoint 可能返回 null，改以 isRendered 校验
    if (allowBackground && document.visibilityState === 'hidden') {
      return isRendered(el);
    }
    if (!isVisible(el)) return false;
    var doc = el.ownerDocument || document;
    var win = doc.defaultView || window;
    var r = el.getBoundingClientRect();
    var x = r.left + r.width / 2;
    var y = r.top + r.height / 2;
    if (x < 0 || y < 0 || x >= win.innerWidth || y >= win.innerHeight) return false;
    var root = el.getRootNode ? el.getRootNode() : doc;
    var hit = null;
    try {
      hit = (root && root.elementFromPoint) ? root.elementFromPoint(x, y) : doc.elementFromPoint(x, y);
    } catch (e) { return false; }
    if (!hit) return false;
    if (hit === el || el.contains(hit)) return true;
    var surface = clickSurface(el);
    return !!(surface && (hit === surface || surface.contains(hit)));
  }

  function hasControlText(node, predicate) {
    if (!node || !node.querySelectorAll) return false;
    var list = node.querySelectorAll('button, [role="button"], input[type="button"], input[type="submit"], [class*="btn"], [class*="button"]');
    for (var i = 0; i < list.length; i++) {
      if (predicate(textOf(list[i]))) return true;
    }
    return false;
  }

  function insideApprovalRequestCard(el) {
    var node = parentOf(el);
    for (var d = 0; d < 14 && node && node.nodeType === 1; d++) {
      if (node === document.body || node === document.documentElement) break;
      var aria = node.getAttribute && (node.getAttribute('aria-label') || '');
      if (aria && RE_RECORD_ARIA.test(aria)) return false;
      if (aria && RE_APPROVAL_ARIA.test(aria)) return true;
      node = parentOf(node);
    }
    return false;
  }

  function isApprovalPrimaryAction(el, surface) {
    if (!el) return false;
    var t = textOf(el);
    if (isDirectAllowText(t) || isAllowOnceText(t)) return true;
    if (!insideApprovalRequestCard(el) || isRecordContext(el)) return false;
    var clean = stripArrows(t);
    if (!clean || clean.length > 24) return false;
    if (isRejectText(clean) || RE_NON_ACTION_BTN.test(clean)) return false;
    var target = surface || clickSurface(el) || el;
    return looksBlue(styleOf(target));
  }

  function approvalContext(el) {
    if (isRecordContext(el)) return false;
    if (insideApprovalRequestCard(el)) return true;
    var node = el && parentOf(el);
    for (var d = 0; d < 8 && node && node.nodeType === 1; d++) {
      if (node === document.body || node === document.documentElement) break;
      var role = node.getAttribute && node.getAttribute('role');
      if (role && RE_PANEL_ROLE.test(role)) return true;
      var sig = classText(node) + ' ' + (node.id || '');
      if (RE_PANEL_CLASS.test(sig)) return true;
      if (hasControlText(node, isRejectText)) return true;
      if (hasControlText(node, isDirectAllowText)) return true;
      if (hasControlText(node, isAllowOnceText)) return true;
      var txt = textOf(node);
      if (txt.length <= 600 && /(需要|等待|请求).{0,12}(审核|批准|审批)|待审核|待批准|权限|permission|approval required|needs? review/i.test(txt)) return true;
      node = parentOf(node);
    }
    return false;
  }

  function hasMenuClass(node) {
    var tokens = (classText(node) + ' ' + (node.id || '')).toLowerCase().split(/\s+/);
    for (var i = 0; i < tokens.length; i++) {
      var t = tokens[i];
      if (!t) continue;
      if (t === 'menu' || /-menu$/.test(t) || /_menu$/.test(t)) return true;
    }
    return false;
  }

  function menuContext(el) {
    var role = (el.getAttribute && el.getAttribute('role') || '').toLowerCase();
    if (role === 'menuitem' || role === 'option') return true;
    var node = parentOf(el);
    for (var d = 0; d < 6 && node && node.nodeType === 1; d++) {
      var r = (node.getAttribute && node.getAttribute('role') || '').toLowerCase();
      if (RE_MENU_ROLE.test(r)) return true;
      if (r === 'dialog' || r === 'alertdialog') return false;
      if (hasMenuClass(node)) {
        if (!hasControlText(node, isRejectText) && !hasControlText(node, isDirectAllowText)) return true;
      }
      node = parentOf(node);
    }
    return false;
  }

  function isRecordContext(el) {
    var node = el;
    for (var d = 0; d < 12 && node && node.nodeType === 1; d++) {
      var aria = node.getAttribute && (node.getAttribute('aria-label') || '');
      if (aria && RE_RECORD_ARIA.test(aria)) return true;
      var sig = classText(node) + ' ' + (node.id || '');
      if (RE_RECORD_CLASS.test(sig)) return true;
      node = parentOf(node);
    }
    var t = textOf(el);
    if (/(分钟前|小时前|天前|刚刚|\bago\b|just now)/i.test(t)) return true;
    var box = parentOf(el);
    for (var d2 = 0; d2 < 5 && box && box.nodeType === 1; d2++) {
      var txt = textOf(box);
      if (txt.length <= 2500 && /(批准记录|审核记录|历史记录|活动记录|approval history|activity log)/i.test(txt)) {
        var hasActions = hasControlText(box, isRejectText) || hasControlText(box, isDirectAllowText) || hasControlText(box, isAllowOnceText);
        if (!hasActions) return true;
      }
      box = parentOf(box);
    }
    return false;
  }

  var CONTROL_SEL = 'button, [role="button"], [role="menuitem"], [role="option"], input[type="button"], input[type="submit"], [class*="btn"], [class*="button"], [aria-haspopup="menu"]';
  var CONTAINER_SEL = '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [role="popover"], [role="complementary"], aside, [class*="modal"], [class*="dialog"], [class*="drawer"], [class*="panel"], [class*="popover"], [class*="popup"], [class*="menu"], [class*="approval"], [class*="permission"], [class*="banner"], [class*="card"], [class*="sheet"], [class*="overlay"], [class*="toast"]';

  function scanLeafCandidates(container, out) {
    if (!container || !container.querySelectorAll) return;
    var leaves = container.querySelectorAll('span, div, p, a, li');
    for (var i = 0; i < leaves.length; i++) {
      var el = leaves[i];
      if (el.children.length !== 0) continue;
      var t = textOf(el);
      if (!t || t.length > 140) continue;
      var p1t = p1TextOf(el);
      if ((isPermanentText(p1t) || REVIEW_TEXTS.indexOf(t) !== -1) && (isP1Control(el) || menuContext(el) || nearArrowMenu(el))) {
        out.push(el);
      }
    }
  }

  function collectCandidates(root, out) {
    if (!root || !root.querySelectorAll) return;
    var nodes = root.querySelectorAll(CONTROL_SEL);
    for (var i = 0; i < nodes.length; i++) out.push(nodes[i]);

    var containers = root.querySelectorAll(CONTAINER_SEL);
    for (var c = 0; c < containers.length; c++) {
      scanLeafCandidates(containers[c], out);
    }
    if (root.body && root.body.children) {
      // portal 根通常追加在 body 末尾（右侧面板/浮层），常态扫最后几个，
      // 菜单打开时扩大范围。叶子只收 permanent/review 文本，不误收聊天正文。
      var bodyKids = root.body.children;
      var tail = Date.now() < menuOpenUntil ? 8 : 4;
      for (var b = Math.max(0, bodyKids.length - tail); b < bodyKids.length; b++) {
        scanLeafCandidates(bodyKids[b], out);
      }
    }

    try {
      var hosts = root.querySelectorAll('*');
      for (var h = 0; h < hosts.length; h++) {
        if (hosts[h].shadowRoot) collectCandidates(hosts[h].shadowRoot, out);
      }
    } catch (e) {}

    var frames = root.querySelectorAll('iframe, frame');
    for (var k = 0; k < frames.length; k++) {
      try {
        if (frames[k].contentDocument) collectCandidates(frames[k].contentDocument, out);
      } catch (e) {}
    }
  }

  function dedupeDeep(list) {
    var seen = new Set();
    var unique = [];
    for (var i = 0; i < list.length; i++) {
      var el = list[i];
      if (!el || seen.has(el)) continue;
      seen.add(el);
      unique.push(el);
    }
    var present = new Set(unique);
    var hasChildCandidate = new Set();
    for (var j = 0; j < unique.length; j++) {
      if (!isRendered(unique[j])) continue;
      var p = parentOf(unique[j]);
      while (p) {
        if (present.has(p)) hasChildCandidate.add(p);
        p = parentOf(p);
      }
    }
    var keep = [];
    for (var k = 0; k < unique.length; k++) {
      if (!hasChildCandidate.has(unique[k])) keep.push(unique[k]);
    }
    return keep;
  }

  function allCandidates() {
    var raw = [];
    collectCandidates(document, raw);
    return dedupeDeep(raw);
  }

  var menuAnchorRect = null;
  var menuOpenUntil = 0;
  var unreachableP1 = new WeakMap();
  var p1FirstSeen = new WeakMap();
  var arrowChainActive = false;
  var arrowChainAnchor = null;
  var menuDismissedForAnchor = null;

  function nearArrowMenu(el) {
    if (Date.now() >= menuOpenUntil || !menuAnchorRect) return false;
    if (!isRendered(el)) return false;
    if (allowBackground && document.visibilityState === 'hidden') return true;
    var r = el.getBoundingClientRect();
    return r.left >= menuAnchorRect.left - 420 &&
      r.right <= menuAnchorRect.right + 720 &&
      r.top >= menuAnchorRect.top - 600 &&
      r.top <= menuAnchorRect.bottom + 760;
  }

  function p1TextOf(el) {
    var t = textOf(el);
    if (t) return t;
    return norm((el.getAttribute && (el.getAttribute('aria-label') || el.getAttribute('title'))) || '');
  }

  function p1Eligible(el) {
    if (!el || !el.isConnected) return false;
    var retryAt = unreachableP1.get(el);
    if (retryAt) {
      if (Date.now() < retryAt) return false;
      unreachableP1.delete(el);
    }
    var t = p1TextOf(el);
    if (!isPermanentText(t)) return false;
    if (isRecordContext(el)) return false;
    if (!isRendered(el)) return false;

    var inMenu = menuContext(el);
    var nearMenu = nearArrowMenu(el);
    var inApproval = approvalContext(el);
    var hasInteractive = isP1Control(el);

    if (!hasInteractive && !inMenu && !nearMenu) return false;
    if (/^(总是|始终|永远)允许(网站|站点)$/.test(t) && !hasInteractive) return false;
    if (RE_STRONG_SITE.test(t)) return true;
    if (inMenu || nearMenu) return true;
    return inApproval && hasInteractive;
  }

  function p1ClickSafe(el) {
    return p1Eligible(el) && isPointerReachable(el);
  }

  function p1Stalled(el) {
    var first = p1FirstSeen.get(el);
    if (!first) { p1FirstSeen.set(el, Date.now()); return false; }
    return Date.now() - first > P1_PRIORITY_HOLD && !isPointerReachable(el);
  }

  function hasPendingP1(candidates) {
    var list = candidates || allCandidates();
    for (var i = 0; i < list.length; i++) {
      var el = list[i];
      var t = p1TextOf(el);
      if (!isPermanentText(t)) continue;
      if (isRecordContext(el) || !isRendered(el)) continue;
      if (/^(总是|始终|永远)允许(网站|站点)$/.test(t) && !isP1Control(el)) continue;
      if (p1Stalled(el)) continue;
      var s = stateOf(el);
      if (s.gaveUp || s.clicks >= P1_MAX_CLICKS) continue;
      var inMenu = menuContext(el);
      var nearMenu = nearArrowMenu(el);
      if (!isP1Control(el) && !inMenu && !nearMenu) continue;
      if (inMenu || nearMenu || approvalContext(el) || RE_STRONG_SITE.test(t)) return true;
    }
    return false;
  }

  function findP1Targets(candidates) {
    var list = candidates || allCandidates();
    var ranked = [];
    for (var i = 0; i < list.length; i++) {
      var el = list[i];
      if (!p1Eligible(el)) continue;
      if (p1Stalled(el)) continue;
      var elState = stateOf(el);
      if (elState.gaveUp || elState.clicks >= P1_MAX_CLICKS) continue;
      var score = 0;
      if (menuContext(el) || nearArrowMenu(el)) score += 4;
      if (approvalContext(el)) score += 2;
      if (isP1Control(el)) score += 3;
      if (RE_STRONG_SITE.test(p1TextOf(el))) score += 1;
      ranked.push({ el: el, score: score, order: i });
    }
    ranked.sort(function (a, b) {
      if (b.score !== a.score) return b.score - a.score;
      return a.order - b.order;
    });
    var out = [];
    for (var j = 0; j < ranked.length; j++) out.push(ranked[j].el);
    return out;
  }

  function isArrowGlyphText(t) {
    return ARROW_GLYPHS.indexOf(norm(t)) !== -1;
  }

  function svgLooksDownward(svg) {
    if (!svg || !svg.querySelectorAll) return false;
    var shapes = svg.querySelectorAll('path[d], polyline[points], polygon[points]');
    for (var i = 0; i < shapes.length; i++) {
      var raw = shapes[i].getAttribute('d') || shapes[i].getAttribute('points') || '';
      var nums = raw.match(/-?\d*\.?\d+/g);
      if (!nums || nums.length < 5 || nums.length > 9) continue;
      var n = [];
      for (var j = 0; j < nums.length; j++) n.push(Number(nums[j]));
      if (/l/.test(raw) || /^m/.test(raw)) {
        if (n.length >= 6 && n[2] > 0 && n[3] > 0 && n[4] > 0 && n[5] < 0) return true;
        if (n.length >= 6 && n[3] > 0 && n[5] < 0) return true;
        continue;
      }
      if (n.length >= 6) {
        var ys = [n[1], n[3], n[5]];
        if (ys[0] < ys[1] && ys[2] < ys[1]) return true;
        if (Math.abs(ys[0] - ys[1]) < 2 && ys[2] > ys[1] + 1) return true;
        if (n[0] < n[2] && n[2] < n[4] && n[3] > n[1] && n[5] === n[1]) return true;
        if (n[1] === n[3] && n[5] > n[1] && Math.min(n[0], n[2]) < n[4] && n[4] < Math.max(n[0], n[2])) return true;
      }
    }
    return false;
  }

  function chevronEvidence(el) {
    if (!el) return false;
    if (isArrowGlyphText(textOf(el))) return true;
    var node = el;
    for (var d = 0; d < 2 && node && node.nodeType === 1; d++) {
      if (node.getAttribute('aria-haspopup') === 'menu') return true;
      var sig = attrSig(node);
      if (d === 0) sig += ' ' + classText(el);
      if (RE_CHEVRON_HINT.test(sig)) return true;
      node = parentOf(node);
    }
    if (el.tagName && el.tagName.toLowerCase() === 'svg') return svgLooksDownward(el);
    if (el.ownerSVGElement) return svgLooksDownward(el.ownerSVGElement);
    var svg = el.querySelector && el.querySelector('svg');
    return svgLooksDownward(svg);
  }

  function findAllowAnchors(candidates) {
    var list = candidates || allCandidates();
    var ranked = [];
    var seen = new Set();
    for (var i = 0; i < list.length; i++) {
      var el = list[i];
      if (isRecordContext(el)) continue;
      if (!isRendered(el) || !isP1Control(el) || !isPointerReachable(el)) continue;
      var surface = clickSurface(el) || el;
      if (!surface || seen.has(surface) || !isRendered(surface) || !isPointerReachable(surface)) continue;
      if (!isApprovalPrimaryAction(el, surface)) continue;
      if (!approvalContext(el)) continue;
      seen.add(surface);
      var cs = styleOf(surface);
      ranked.push({ surface: surface, score: looksBlue(cs) ? 2 : 1, order: i });
    }
    ranked.sort(function (a, b) { return b.score !== a.score ? b.score - a.score : a.order - b.order; });
    var out = [];
    for (var j = 0; j < ranked.length; j++) out.push(ranked[j].surface);
    return out;
  }

  function arrowSurfacesInScope(anchor, scope) {
    if (!scope || scope === document.body || scope === document.documentElement) return [];
    var surfaces = [];
    var nodes = Array.prototype.slice.call(scope.querySelectorAll('button, [role="button"], [aria-haspopup="menu"], [class*="btn"], [class*="button"], svg'));
    var allInScope = scope.querySelectorAll('span, div, i');
    for (var g = 0; g < allInScope.length; g++) {
      var leaf = allInScope[g];
      if (leaf.children.length === 0 && isArrowGlyphText(textOf(leaf)) && nodes.indexOf(leaf) === -1) nodes.push(leaf);
    }
    for (var i = 0; i < nodes.length; i++) {
      var cand = nodes[i];
      if (cand === anchor || anchor.contains(cand) || cand.contains(anchor)) continue;
      var surface = clickSurface(cand);
      if (!surface || surface === anchor || anchor.contains(surface) || surface.contains(anchor)) continue;
      if (surface.closest && surface.closest('[role="menuitem"], [role="option"]')) continue;
      var st = textOf(surface);
      if (st && !isArrowGlyphText(st)) {
        if (st.length > 16) continue;
        if (isDirectAllowText(st) || isAllowOnceText(st) || isRejectText(st)) continue;
      }
      if (!chevronEvidence(surface) && !chevronEvidence(cand)) continue;
      if (!isRendered(surface) || !isPointerReachable(surface)) continue;
      var ar = surface.getBoundingClientRect();
      var br = anchor.getBoundingClientRect();
      if (!ar || !br) continue;
      if (ar.width < 8 || ar.width > 56 || ar.height < 8 || ar.height > 56) continue;
      var ac = ar.top + ar.height / 2;
      var bc = br.top + br.height / 2;
      if (Math.abs(ac - bc) > Math.min(ar.height, br.height) * 0.6) continue;
      var gap = ar.left - br.right;
      if (gap < -br.width * 0.5 || gap > 48) continue;
      if (surfaces.indexOf(surface) === -1) surfaces.push(surface);
    }
    return surfaces;
  }

  function chevronNodeIn(anchor) {
    if (!anchor || !anchor.querySelectorAll) return null;
    var br = anchor.getBoundingClientRect();
    if (!br) return null;
    var nodes = anchor.querySelectorAll('svg, path, span, div, i, [class*="chevron"], [class*="caret"], [class*="arrow"], [aria-haspopup="menu"]');
    var best = null;
    var bestX = -Infinity;
    for (var i = 0; i < nodes.length; i++) {
      var cand = nodes[i];
      if (!isRendered(cand)) continue;
      if (!chevronEvidence(cand)) continue;
      var r = cand.getBoundingClientRect();
      if (!r || r.width < 6 || r.width > 56 || r.height < 6 || r.height > 56) continue;
      var cx = r.left + r.width / 2;
      var cy = r.top + r.height / 2;
      if (cx < br.left + br.width * 0.5 || cx > br.right + 2) continue;
      if (cy < br.top - 2 || cy > br.bottom + 2) continue;
      if (cx > bestX) { best = cand; bestX = cx; }
      else if (best && cx === bestX && best.contains(cand)) best = cand;
    }
    return best;
  }

  function findArrowFor(anchor) {
    if (!anchor) return null;
    var inner = chevronNodeIn(anchor);
    if (inner) return { node: inner, inner: true };
    var parent = parentOf(anchor);
    if (!parent) return null;
    var first = arrowSurfacesInScope(anchor, parent);
    if (first.length === 1) return { node: first[0], inner: false };
    if (first.length > 1) return null;
    var grand = parentOf(parent);
    if (parent.childElementCount <= 2 && grand) {
      var second = arrowSurfacesInScope(anchor, grand);
      if (second.length === 1) return { node: second[0], inner: false };
    }
    return null;
  }

  function hasOpenApprovalSurface(candidates) {
    var list = candidates || allCandidates();
    for (var i = 0; i < list.length; i++) {
      var el = list[i];
      if (!isP1Control(el)) continue;
      if (!isRendered(el)) continue;
      var surface = clickSurface(el) || el;
      if (!isApprovalPrimaryAction(el, surface)) continue;
      if (approvalContext(el)) return true;
    }
    return false;
  }

  function reviewContext(el) {
    var node = parentOf(el);
    for (var d = 0; d < 6 && node && node.nodeType === 1; d++) {
      var txt = textOf(node);
      if (txt.length <= 600 && /(需要|等待|请求).{0,12}(审核|批准|审批)|待审核|待批准|needs?\s+review|approval\s+required/i.test(txt)) return true;
      node = parentOf(node);
    }
    return false;
  }

  function insidePanelSurface(el) {
    if (insideApprovalRequestCard(el)) return true;
    var node = parentOf(el);
    for (var d = 0; d < 8 && node && node.nodeType === 1; d++) {
      var role = (node.getAttribute && node.getAttribute('role') || '').toLowerCase();
      if (role === 'dialog' || role === 'alertdialog') return true;
      var tokens = (classText(node) + ' ' + (node.id || '')).toLowerCase().split(/\s+/);
      for (var i = 0; i < tokens.length; i++) {
        var t = tokens[i];
        if (!t) continue;
        if (t === 'modal' || t === 'drawer' || t === 'side' || t === 'side-panel' || t.indexOf('side-panel-') === 0 || /-side-panel$/.test(t)) return true;
      }
      node = parentOf(node);
    }
    return false;
  }

  function isReviewEntry(el) {
    if (!el) return false;
    var t = textOf(el);
    if (REVIEW_TEXTS.indexOf(t) === -1 && !/^(review|approve)$/i.test(t)) return false;
    if (!isRendered(el) || !isPointerReachable(el)) return false;
    if (!isP1Control(el)) return false;
    if (insidePanelSurface(el)) return false;
    return reviewContext(el);
  }

  function findReviewTargets(candidates) {
    var list = candidates || allCandidates();
    var ranked = [];
    var seen = new Set();
    for (var i = 0; i < list.length; i++) {
      if (!isReviewEntry(list[i])) continue;
      var surface = clickSurface(list[i]) || list[i];
      if (seen.has(surface)) continue;
      seen.add(surface);
      var cs = styleOf(surface);
      ranked.push({ el: surface, score: looksBlueText(cs) || looksBlue(cs) ? 2 : 1, order: i });
    }
    ranked.sort(function (a, b) { return b.score !== a.score ? b.score - a.score : a.order - b.order; });
    var out = [];
    for (var j = 0; j < ranked.length; j++) out.push(ranked[j].el);
    return out;
  }

  function fallbackEligible(el) {
    if (!el || !el.isConnected) return false;
    var t = textOf(el);
    if (isRejectText(t)) return false;
    if (isRecordContext(el)) return false;
    if (!isP1Control(el)) return false;
    if (!isRendered(el)) return false;
    var surface = clickSurface(el) || el;
    if (!isRendered(surface) || !isPointerReachable(surface)) return false;
    if (!isApprovalPrimaryAction(el, surface)) return false;
    if (!approvalContext(el) && !menuContext(el)) return false;
    return true;
  }

  function findFallbackTargets(candidates) {
    var list = candidates || allCandidates();
    var allows = [];
    var onces = [];
    var seen = new Set();
    for (var i = 0; i < list.length; i++) {
      var el = list[i];
      if (!fallbackEligible(el)) continue;
      var surface = clickSurface(el) || el;
      if (seen.has(surface)) continue;
      seen.add(surface);
      var st = stateOf(surface);
      if (st.gaveUp || st.clicks >= ALLOW_MAX_CLICKS) continue;
      var first = fallbackFirstSeen.get(surface);
      if (!first) { fallbackFirstSeen.set(surface, Date.now()); continue; }
      if (Date.now() - first < FALLBACK_GRACE) continue;
      if (isAllowOnceText(textOf(el))) onces.push(surface);
      else allows.push(surface);
    }
    return allows.concat(onces);
  }

  function dispatchHover(el) {
    var doc = el.ownerDocument || document;
    var win = doc.defaultView || window;
    var types = ['pointerover', 'mouseover', 'pointermove', 'mousemove'];
    for (var i = 0; i < types.length; i++) {
      try {
        var Ctor = (types[i].indexOf('pointer') === 0 && win.PointerEvent) ? win.PointerEvent : win.MouseEvent;
        el.dispatchEvent(new Ctor(types[i], { bubbles: true, cancelable: true, view: win }));
      } catch (e) {}
    }
  }

  function fireMouseSequence(el) {
    var doc = el.ownerDocument || document;
    var win = doc.defaultView || window;
    var seq = [
      ['pointerdown', 'p'], ['mousedown', 'm'],
      ['pointerup', 'p'], ['mouseup', 'm'], ['click', 'm']
    ];
    for (var i = 0; i < seq.length; i++) {
      try {
        var isPtr = seq[i][1] === 'p' && win.PointerEvent;
        var Ctor = isPtr ? win.PointerEvent : win.MouseEvent;
        var opts = isPtr
          ? { bubbles: true, cancelable: true, view: win, button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse', isPrimary: true }
          : { bubbles: true, cancelable: true, view: win, button: 0, buttons: 1 };
        el.dispatchEvent(new Ctor(seq[i][0], opts));
      } catch (e) {}
    }
  }

  var nodeState = new WeakMap();
  var lastClickAt = 0;
  var totalClicks = 0;
  var lastFallbackAt = 0;
  var fallbackFirstSeen = new WeakMap();

  function stateOf(el) {
    var st = nodeState.get(el);
    if (!st) {
      st = { attempts: 0, busy: false, clicks: 0, awaitingVerify: false, gaveUp: false, clickTimer: null, scrollTries: 0 };
      nodeState.set(el, st);
    }
    return st;
  }

  function safeNow(el, kind, anchor) {
    if (!running || !el || !el.isConnected) return false;
    if (isHiddenBlocked()) return false;
    if (kind === 'p1') return p1ClickSafe(el);
    if (kind === 'arrow') {
      if (findP1Targets().length) return false;
      if (!anchor || !isRendered(anchor) || !isPointerReachable(anchor)) return false;
      var current = findArrowFor(anchor);
      return !!current && current.node === el && isRendered(el) && isPointerReachable(el);
    }
    if (kind === 'allow') {
      if (findP1Targets().length) return false;
      if (hasPendingP1()) return false;
      if (Date.now() < menuOpenUntil) return false;
      if (Date.now() - lastFallbackAt < FALLBACK_COOLDOWN) return false;
      return fallbackEligible(el);
    }
    if (kind === 'review') {
      if (findP1Targets().length) return false;
      return isReviewEntry(el) && !hasOpenApprovalSurface();
    }
    return false;
  }

  function performClick(el, st, kind, anchor) {
    if (!running || !st || st.awaitingVerify || st.gaveUp) return;
    if (!safeNow(el, kind, anchor)) return;

    var wait = MIN_CLICK_INTERVAL - (Date.now() - lastClickAt);
    if (wait > 0) {
      if (!st.clickTimer) {
        st.clickTimer = trackTimeout(function () { st.clickTimer = null; performClick(el, st, kind, anchor); }, wait);
      }
      return;
    }
    if (!safeNow(el, kind, anchor)) return;

    st.awaitingVerify = true;
    st.clicks += 1;
    diagLog('click kind=' + kind + ' text=' + (textOf(el) || norm(el.getAttribute('aria-label') || '')).slice(0, 60) + ' clicks=' + st.clicks + ' url=' + location.pathname);
    lastClickAt = Date.now();
    totalClicks += 1;
    var arrowRect = null;
    if (kind === 'arrow') {
      try { arrowRect = el.getBoundingClientRect(); } catch (e) { arrowRect = null; }
    }

    try {
      if (kind !== 'arrow' && st.clicks === 1 && typeof el.click === 'function') {
        el.click();
      } else {
        fireMouseSequence(el);
      }
      if (kind === 'p1') {
        p1FirstSeen.delete(el);
        arrowChainActive = false;
        arrowChainAnchor = null;
        menuDismissedForAnchor = null;
      } else if (kind === 'arrow') {
        menuAnchorRect = arrowRect || el.getBoundingClientRect();
        menuOpenUntil = Date.now() + MENU_FOLLOWUP;
        arrowChainActive = true;
        arrowChainAnchor = anchor;
        menuDismissedForAnchor = null;
      } else if (kind === 'allow') {
        lastFallbackAt = Date.now();
      }
    } catch (e) {}

    trackTimeout(function () {
      diagLog('click-verify kind=' + kind + ' text=' + textOf(el).slice(0, 60) + ' connected=' + !!el.isConnected + ' rendered=' + (function(){ try { return isRendered(el); } catch (e) { return false; } })() + ' cardGone=' + (!el.isConnected || !(function(){ try { return isRendered(el); } catch (e) { return false; } })()));
      st.awaitingVerify = false;
      if (st.gaveUp) return;
      if (kind === 'p1' && st.clicks < P1_MAX_CLICKS && p1ClickSafe(el)) attemptP1(el);
      if (kind === 'review' && st.clicks < REVIEW_MAX_CLICKS && isReviewEntry(el)) attemptReview(el);
    }, VERIFY_DELAY);
  }

  function attemptP1(el) {
    var st = stateOf(el);
    if (!running || st.busy || st.awaitingVerify || st.gaveUp) return;
    if (st.attempts >= MAX_ATTEMPTS || st.clicks >= P1_MAX_CLICKS) { st.gaveUp = true; return; }
    if (!p1Eligible(el)) return;
    if (!isPointerReachable(el)) {
      if ((menuContext(el) || insidePanelSurface(el)) && st.scrollTries < 2) {
        st.scrollTries += 1;
        st.busy = true;
        try { el.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch (e) {}
        trackTimeout(function () { st.busy = false; attemptP1(el); }, 350);
      } else {
        unreachableP1.set(el, Date.now() + 5000);
      }
      return;
    }
    st.busy = true;
    st.attempts += 1;
    try { el.focus({ preventScroll: true }); } catch (e) {}
    dispatchHover(el);
    trackTimeout(function () {
      st.busy = false;
      if (!p1ClickSafe(el)) return;
      performClick(el, st, 'p1', null);
    }, 90);
  }

  function attemptArrow(el, anchor) {
    var st = stateOf(el);
    if (!running || st.busy || st.awaitingVerify || st.gaveUp) return;
    if (st.attempts >= MAX_ATTEMPTS || st.clicks >= ARROW_MAX_CLICKS) { st.gaveUp = true; return; }
    if (!safeNow(el, 'arrow', anchor)) return;
    st.busy = true;
    st.attempts += 1;
    trackTimeout(function () {
      st.busy = false;
      if (!safeNow(el, 'arrow', anchor)) return;
      performClick(el, st, 'arrow', anchor);
    }, 80);
  }

  function attemptReview(el) {
    var st = stateOf(el);
    if (!running || st.busy || st.awaitingVerify || st.gaveUp) return;
    if (st.attempts >= MAX_ATTEMPTS || st.clicks >= REVIEW_MAX_CLICKS) { st.gaveUp = true; return; }
    if (!isReviewEntry(el) || hasOpenApprovalSurface()) return;
    st.busy = true;
    st.attempts += 1;
    trackTimeout(function () {
      st.busy = false;
      if (!isReviewEntry(el) || hasOpenApprovalSurface()) return;
      performClick(el, st, 'review', null);
    }, 80);
  }

  function attemptFallback(el) {
    var st = stateOf(el);
    if (!running || st.busy || st.awaitingVerify || st.gaveUp) return;
    if (st.attempts >= MAX_ATTEMPTS || st.clicks >= ALLOW_MAX_CLICKS) { st.gaveUp = true; return; }
    if (!safeNow(el, 'allow', null)) return;
    st.busy = true;
    st.attempts += 1;
    try { el.focus({ preventScroll: true }); } catch (e) {}
    dispatchHover(el);
    trackTimeout(function () {
      st.busy = false;
      if (!safeNow(el, 'allow', null)) return;
      performClick(el, st, 'allow', null);
    }, 90);
  }

  function hasOpenMenuSurface() {
    if (!document || !document.querySelectorAll) return false;
    var menus = document.querySelectorAll('[role="menu"], [role="listbox"]');
    for (var i = 0; i < menus.length; i++) {
      if (isRendered(menus[i])) return true;
    }
    return false;
  }

  function dismissOpenMenus() {
    var win = (document && document.defaultView) || window;
    var Ctor = win && win.KeyboardEvent;
    if (typeof Ctor !== 'function') return;
    var opts = { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true };
    try {
      var menus = document.querySelectorAll ? document.querySelectorAll('[role="menu"], [role="listbox"]') : [];
      for (var i = 0; i < menus.length; i++) {
        if (isRendered(menus[i])) menus[i].dispatchEvent(new Ctor('keydown', opts));
      }
      if (document.dispatchEvent) document.dispatchEvent(new Ctor('keydown', opts));
    } catch (e) {}
  }

  function isMuseTransportObj(v) {
    return !!(v && typeof v === 'object' && typeof v.sendRequest === 'function' && (typeof v.ensureLiveConnection === 'function' || typeof v.waitForTransport === 'function') && v.gatewayUrl);
  }

  function findMuseTransport() {
    try {
      function getFiber(el) {
        if (!el) return null;
        var src = el.wrappedJSObject || el;
        var ks = Object.keys(src);
        for (var i = 0; i < ks.length; i++) {
          if (ks[i].indexOf('__reactFiber$') === 0 || ks[i].indexOf('__reactContainer$') === 0) return src[ks[i]];
        }
        return null;
      }
      var best = null;
      function checkObj(v) {
        if (!isMuseTransportObj(v)) return null;
        if (v.isReady) return v;
        if (!best) best = v;
        return null;
      }
      function inspectFiber(cur) {
        if (!cur) return null;
        var p = cur.memoizedProps, r;
        if (p) { r = checkObj(p.value) || checkObj(p); if (r) return r; }
        if (cur.type && typeof cur.type === 'object') { r = checkObj(cur.type._currentValue); if (r) return r; }
        var ms = cur.memoizedState, mhop = 0;
        while (ms && mhop < 24) {
          var v = ms.memoizedState;
          if (v) { r = checkObj(v) || (v.current ? checkObj(v.current) : null); if (r) return r; }
          ms = ms.next; mhop++;
        }
        return null;
      }
      var anchors = document.querySelectorAll('main,[role="main"],textarea,[contenteditable="true"],button,nav,a');
      var roots = [];
      for (var ai = 0; ai < anchors.length && ai < 8; ai++) {
        var f = getFiber(anchors[ai]), hop = 0;
        while (f && hop < 180) {
          var hit = inspectFiber(f);
          if (hit) return hit;
          if (!f.return && roots.indexOf(f) < 0) roots.push(f);
          f = f.return; hop++;
        }
      }
      var q = roots.slice(), head = 0, seen = 0;
      while (head < q.length && seen < 8000) {
        var cur = q[head++]; seen++;
        if (!cur) continue;
        var hit2 = inspectFiber(cur);
        if (hit2) return hit2;
        if (cur.child) q.push(cur.child);
        if (cur.sibling) q.push(cur.sibling);
      }
      return best;
    } catch (e) { return null; }
  }

  function invalidateMuseApprovalQueries() {
    try {
      function getFiber(el) {
        if (!el) return null;
        var src = el.wrappedJSObject || el;
        var ks = Object.keys(src);
        for (var i = 0; i < ks.length; i++) {
          if (ks[i].indexOf('__reactFiber$') === 0 || ks[i].indexOf('__reactContainer$') === 0) return src[ks[i]];
        }
        return null;
      }
      function isQC(v) { return !!(v && typeof v === 'object' && typeof v.invalidateQueries === 'function' && typeof v.getQueryCache === 'function'); }
      var anchors = document.querySelectorAll('main,[role="main"],button,nav,div');
      for (var ai = 0; ai < anchors.length && ai < 8; ai++) {
        var f = getFiber(anchors[ai]), hop = 0;
        while (f && hop < 180) {
          var p = f.memoizedProps;
          var qc = (p && isQC(p.client)) ? p.client : ((p && isQC(p.value)) ? p.value : ((f.type && typeof f.type === 'object' && isQC(f.type._currentValue)) ? f.type._currentValue : null));
          if (qc) { Promise.resolve(qc.invalidateQueries()).catch(function () {}); return; }
          f = f.return; hop++;
        }
      }
    } catch (e) {}
  }

  function pickPeerApprovalDecision(item) {
    var scope = (item && (item.always_scope || item.allow_always_scope)) || undefined;
    var sp = item && item.server_presentation;
    var btns = sp && (Array.isArray(sp.decision_buttons) ? sp.decision_buttons : (Array.isArray(sp.buttons) ? sp.buttons : (Array.isArray(sp.actions) ? sp.actions : null)));
    if (btns) {
      for (var i = 0; i < btns.length; i++) {
        var b = btns[i];
        if (b && b.kind === 'allow_always') {
          var bs = (b.label && b.label.kind === 'allow_always_scoped' && b.label.scope) ? b.label.scope : scope;
          return { decision: 'allow_always', scope: bs };
        }
      }
    }
    var opts = item && Array.isArray(item.decision_options) ? item.decision_options : null;
    if (opts && opts.length) {
      if (opts.indexOf('allow_always') !== -1) return { decision: 'allow_always', scope: scope };
      if (opts.indexOf('allow_once') !== -1) return { decision: 'allow_once', scope: undefined };
      if (opts.indexOf('allow_session') !== -1) return { decision: 'allow_session', scope: undefined };
    }
    return { decision: 'allow_always', scope: scope };
  }

  function isSafePeerRpcApproval(item) {
    if (!item || typeof item !== 'object') return false;
    if (item.status && item.status !== 'pending') return false;
    if (item.browser_checkout_approval || item.shopify_checkout_approval || item.stripe_link_checkout_approval || item.browser_credential_selection || item.credential_selection_required) return false;
    var raw = '';
    try { raw = JSON.stringify(item); } catch (e) { return false; }
    if (!raw || RE_RPC_UNSAFE.test(raw)) return false;
    if (RE_RPC_PEER_SAFE.test(raw)) return true;
    if ((item.approval_type === 'outgoing_media' || item.outgoing_media_approval) && /(contact|peer|muse|_[0-9]{3,5}|联系人|互联)/i.test(raw)) return true;
    return false;
  }

  function pollRpcPeerApprovals() {
    if (!running || rpcApprovalBusy) return;
    var now = Date.now();
    if (now - lastRpcApprovalPollAt < RPC_APPROVAL_POLL_MS) return;
    var tr = findMuseTransport();
    if (!tr) {
      if (now - lastRpcApprovalPollAt >= 30000) { lastRpcApprovalPollAt = now; diagLog('rpc-transport-unavailable (DOM scan continues)'); }
      return;
    }
    if (!tr.isReady) {
      if (allowBackground && now - lastTransportWakeAt >= RPC_TRANSPORT_WAKE_MS) {
        lastTransportWakeAt = now;
        try {
          if (typeof tr.ensureLiveConnection === 'function') Promise.resolve(tr.ensureLiveConnection()).catch(function () {});
          else if (typeof tr.waitForTransport === 'function') Promise.resolve(tr.waitForTransport()).catch(function () {});
        } catch (e) {}
      }
      return;
    }
    lastRpcApprovalPollAt = now;
    rpcApprovalBusy = true;
    var reqOpts = tr.targetKey ? { expectedTargetKey: tr.targetKey } : undefined;
    function sendRpc(m, p) { return reqOpts ? tr.sendRequest(m, p, reqOpts) : tr.sendRequest(m, p); }
    Promise.resolve(sendRpc('egress.approvals', {})).then(function (ap) {
      if (!running || !ap) return;
      var list = Array.isArray(ap.pending_approvals) ? ap.pending_approvals
        : (Array.isArray(ap.pending) ? ap.pending
        : (Array.isArray(ap.approvals) ? ap.approvals
        : (Array.isArray(ap.items) ? ap.items : [])));
      diagLog('rpc-pending count=' + list.length);
      var decidedAny = false;
      var chain = Promise.resolve();
      for (var i = 0; i < list.length; i++) {
        (function (item) {
          var aid = item && (item.approval_id || item.approvalId || item.id);
          if (!aid || !isSafePeerRpcApproval(item)) return;
          var coolUntil = rpcApprovalCooldown.get(aid) || 0;
          if (Date.now() < coolUntil) return;
          rpcApprovalCooldown.set(aid, Date.now() + RPC_APPROVAL_COOLDOWN_MS);
          var pick = pickPeerApprovalDecision(item);
          var payload = { approval_id: aid, decision: pick.decision, notification_channel: 'ui' };
          if (pick.decision === 'allow_always' && pick.scope) {
            payload.always_scope = pick.scope;
            payload.allow_always_scope = pick.scope;
          }
          chain = chain.then(function () {
            if (!running) return;
            diagLog('rpc-decide aid=...' + String(aid).slice(-6) + ' decision=' + pick.decision);
            return Promise.resolve(sendRpc('egress.approval.decide', payload)).then(function () {
              diagLog('rpc-decide-ok aid=...' + String(aid).slice(-6));
              decidedAny = true;
              rpcApprovals += 1;
            }, function () {
              if (!running || pick.decision === 'allow_once') return;
              return Promise.resolve(sendRpc('egress.approval.decide', { approval_id: aid, decision: 'allow_once', notification_channel: 'ui' })).then(function () {
                decidedAny = true;
                rpcApprovals += 1;
              }, function () {});
            });
          });
        })(list[i]);
      }
      return chain.then(function () {
        diagLog('rpc-done decided=' + decidedAny + ' total=' + rpcApprovals);
        if (decidedAny) invalidateMuseApprovalQueries();
      });
    }).catch(function () {}).then(function () {
      rpcApprovalBusy = false;
    });
  }

  var scanCount = 0;
  function scanDiagSummary(candidates) {
    var rendered = 0, allow = 0, permanent = 0, reject = 0, review = 0, record = 0, hidden = 0;
    // samples 采 rendered 候选的可见文本（与是否命中匹配无关）：allowText=0 时
    // 也能从日志判读是没采到候选、还是文本对不上匹配表。每条截 20 字、
    // 最多 8 条、去重、总长 <=180，避免刷爆 diag。
    var samples = [], seenSample = {}, sampleChars = 0;
    for (var i = 0; i < candidates.length; i++) {
      var el = candidates[i]; var t = textOf(el);
      var vis = false; try { vis = isRendered(el); } catch (e) {}
      if (vis) {
        rendered++;
        var st = t || norm((el.getAttribute && (el.getAttribute('aria-label') || el.getAttribute('title'))) || '');
        if (st && samples.length < 8 && !seenSample[st]) {
          var cut = st.slice(0, 20);
          if (sampleChars + cut.length <= 180) {
            seenSample[st] = 1; samples.push(cut); sampleChars += cut.length;
          }
        }
      } else hidden++;
      if (isDirectAllowText(t) || isAllowOnceText(t)) allow++;
      if (isPermanentText(t)) permanent++;
      if (isRejectText(t)) reject++;
      if (REVIEW_TEXTS.indexOf(t) !== -1) review++;
      try { if (isRecordContext(el)) record++; } catch (e) {}
    }
    return {
      text: 'rendered=' + rendered + ' hidden=' + hidden + ' allowText=' + allow + ' permanent=' + permanent + ' rejectText=' + reject + ' reviewText=' + review + ' recordCtx=' + record + ' samples=[' + samples.join('|') + ']',
      sig: rendered + '/' + allow + '/' + permanent + '/' + reject + '/' + review
    };
  }

  function scan() {
    if (!running || isHiddenBlocked()) return;
    if (window.__museDownloadActive) return; // gecko38 下载降载
    pollRpcPeerApprovals();
    scanStyleCache = new Map();
    scanRenderedCache = new Map();
    try {
      var candidates = allCandidates();
      var p1 = findP1Targets(candidates);
      scanCount++;
      var summary = scanDiagSummary(candidates);
      var scanSig = 'cand=' + candidates.length + ' p1=' + p1.length + ' m=' + summary.sig;
      if (scanSig !== lastScanSig || Date.now() - lastScanLogAt >= 30000) {
        if (p1.length) diagLog('found-card p1 text=' + textOf(p1[0]).slice(0, 60));
        diagLog('scan#' + scanCount + ' ' + scanSig + ' ' + summary.text + ' vis=' + document.visibilityState + ' bg=' + allowBackground + ' level=' + (window.__museAutoApproveLevel || '?'));
        lastScanSig = scanSig; lastScanLogAt = Date.now();
      }
      if (p1.length) { attemptP1(p1[0]); return; }
      if (hasPendingP1(candidates)) return;
      if (Date.now() < menuOpenUntil) return;
      if (arrowChainActive && arrowChainAnchor && menuDismissedForAnchor !== arrowChainAnchor && hasOpenMenuSurface()) {
        menuDismissedForAnchor = arrowChainAnchor;
        dismissOpenMenus();
        return;
      }

      var anchors = findAllowAnchors(candidates);
      if (arrowChainActive && arrowChainAnchor && anchors.indexOf(arrowChainAnchor) === -1) {
        arrowChainActive = false;
        arrowChainAnchor = null;
      }
      for (var i = 0; i < anchors.length; i++) {
        if (menuContext(anchors[i])) continue;
        if (arrowChainActive && anchors[i] === arrowChainAnchor) continue;
        var found = findArrowFor(anchors[i]);
        if (found) {
          var ast = stateOf(found.node);
          if (ast.gaveUp || ast.clicks >= ARROW_MAX_CLICKS) continue;
          attemptArrow(found.node, anchors[i]);
          return;
        }
      }

      if (Date.now() - lastFallbackAt >= FALLBACK_COOLDOWN) {
        var fbs = findFallbackTargets(candidates);
        if (fbs.length) { diagLog('found-card fallback text=' + textOf(fbs[0]).slice(0, 60)); attemptFallback(fbs[0]); return; }
      }

      if (!hasOpenApprovalSurface(candidates)) {
        var reviews = findReviewTargets(candidates);
        if (reviews.length) { diagLog('found-card review text=' + textOf(reviews[0]).slice(0, 60)); attemptReview(reviews[0]); }
      }
    } finally {
      scanStyleCache = null;
      scanRenderedCache = null;
    }
  }

  function scanSoon() {
    if (!running || debounceTimer || isHiddenBlocked()) return;
    debounceTimer = setTimeout(function () {
      debounceTimer = null;
      if (running) scan();
    }, DEBOUNCE_MS);
  }

  function onMutations(records) {
    if (!running || debounceTimer || isHiddenBlocked() || !records) return;
    for (var i = 0; i < records.length; i++) {
      var r = records[i];
      if (!r) continue;
      if (r.type === 'attributes') {
        scanSoon();
        return;
      }
      if (r.type === 'childList' && r.addedNodes && r.addedNodes.length) {
        for (var j = 0; j < r.addedNodes.length; j++) {
          if (r.addedNodes[j] && r.addedNodes[j].nodeType === 1) {
            scanSoon();
            return;
          }
        }
      }
    }
  }

  function start(bg) {
    allowBackground = !!bg;
    if (running) {
      scan();
      return;
    }
    running = true;
    diagLog('start bg=' + allowBackground + ' level=' + (window.__museAutoApproveLevel || '?') + ' version=' + VERSION + ' world=' + (window.__museAutoApproveWorld || 'page'));
    try {
      observer = new MutationObserver(onMutations);
      observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['disabled', 'aria-disabled', 'aria-hidden', 'hidden', 'inert']
      });
    } catch (e) {}
    pollTimer = setInterval(scan, POLL_MS);
    scan();
  }

  function stop() {
    if (!running) return;
    diagLog('stop totalClicks=' + totalClicks + ' rpcApprovals=' + rpcApprovals);
    running = false;
    allowBackground = false;
    arrowChainActive = false;
    arrowChainAnchor = null;
    menuDismissedForAnchor = null;
    menuOpenUntil = 0;
    rpcApprovalBusy = false;
    lastRpcApprovalPollAt = 0;
    lastTransportWakeAt = 0;
    rpcApprovalCooldown.clear();
    if (observer) { try { observer.disconnect(); } catch (e) {} observer = null; }
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
    pendingTimers.forEach(function (id) { clearTimeout(id); });
    pendingTimers.clear();
  }

  window.__museAutoApprove = {
    version: VERSION,
    start: start,
    stop: stop,
    isRunning: function () { return running; },
    isBackgroundEnabled: function () { return allowBackground; },
    stats: function () { return { totalClicks: totalClicks, rpcApprovals: rpcApprovals, running: running, allowBackground: allowBackground, version: VERSION }; }
  };
})();

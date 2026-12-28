package com.seekstars.muselauncher;

import android.os.SystemClock;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * gecko42: 每个窗口（账号会话）的网络健康自动监控。
 *
 * 完全被动：复用页面/内容脚本已有的 diag 事件（ws connect/open/error/close、
 * ws-stat 每秒流量、fetch 状态），不额外发任何探测请求、不新开线程；
 * 每个账号只维护一个几十字节的计数对象，MainActivity 用一个 5 秒的
 * 主线程 Handler tick 做状态迁移判断并刷新账号卡片上的小字。
 */
public final class WindowNetMonitor {
    public static final int UNKNOWN = 0;      // 还没有 ws/fetch 数据（未建链 / 普通关闭）
    public static final int OK = 1;           // 在线：有 open 的 ws 或近 20s 内有真实收包
    public static final int RECONNECTING = 2; // 重连中：正在握手或只异常断开过 1 次
    public static final int OFFLINE = 3;      // 连接异常：连续 >=2 次异常断开/握手失败
    public static final int STUCK = 4;        // 发送卡住：页面出现「仍在发送中/未确认送达」且任务长时间未完成

    public interface Listener {
        void onNetStatusChanged(long accountId, int status, String detail);
    }

    private static final class State {
        int openSockets;
        int pendingConnects;
        int consecFail;
        int lastCode;
        long lastConnectAt;
        long lastOpenAt;
        long lastCloseAt;
        long lastErrorAt;
        long lastRxAt;
        long lastApiOkAt;
        long lastApiFailAt;
        int apiFailCount;
        boolean sendStuck;
        long sendStuckAt;
        String sendStuckTitle = "";
        int status = UNKNOWN;
        String detail = "";
    }

    private static final Object LOCK = new Object();
    private static final Map<Long, State> STATES = new LinkedHashMap<>();
    private static final List<Listener> LISTENERS = new ArrayList<>();
    private static final long RECONNECT_GRACE_MS = 30000L;

    private WindowNetMonitor() {}

    public static void addListener(Listener l) {
        if (l == null) return;
        synchronized (LOCK) {
            if (!LISTENERS.contains(l)) LISTENERS.add(l);
        }
    }

    public static void removeListener(Listener l) {
        synchronized (LOCK) {
            LISTENERS.remove(l);
        }
    }

    public static int statusOf(long accountId) {
        synchronized (LOCK) {
            State s = STATES.get(accountId);
            return s == null ? UNKNOWN : s.status;
        }
    }

    /** gecko44: 该账号当前发送卡住已持续多久（elapsedRealtime 时间戳），未卡住返回 -1。 */
    public static long stuckSince(long accountId) {
        synchronized (LOCK) {
            State s = STATES.get(accountId);
            if (s == null || s.status != STUCK || !s.sendStuck) return -1L;
            return s.sendStuckAt;
        }
    }

    /** gecko44: WS 通道是否完全没有打开的连接（重连失败/断链状态）。 */
    public static boolean channelDown(long accountId) {
        synchronized (LOCK) {
            State s = STATES.get(accountId);
            return s == null || s.openSockets <= 0;
        }
    }

    /** gecko43: 当前处于「发送卡住」的账号快照（MainActivity 用来做自动恢复）。 */
    public static List<Long> stuckAccounts() {
        synchronized (LOCK) {
            List<Long> out = null;
            for (Map.Entry<Long, State> e : STATES.entrySet()) {
                if (e.getValue().status == STUCK) {
                    if (out == null) out = new ArrayList<>();
                    out.add(e.getKey());
                }
            }
            return out == null ? new ArrayList<Long>() : out;
        }
    }

    public static String statusName(int status) {
        switch (status) {
            case OK: return "ok";
            case RECONNECTING: return "reconnecting";
            case OFFLINE: return "offline";
            case STUCK: return "stuck";
            default: return "unknown";
        }
    }

    /**
     * Gecko 诊断 diag 事件入口（GeckoEngine 线程调用，只更新计数，不做 UI/日志）。
     * kind/text 与 content.js 页面世界 emit 的 kind/text 一致。
     */
    public static void onDiag(long accountId, String kind, String text) {
        if (accountId < 0 || kind == null || text == null) return;
        long now = SystemClock.elapsedRealtime();
        synchronized (LOCK) {
            State s = STATES.get(accountId);
            if ("ws".equals(kind)) {
                if (text.startsWith("connect ")) {
                    // 只盯主聊天通道 hatch；其它域名的 ws（ASR 等）不参与判断
                    if (!text.contains("hatch.metaaivm.com")) return;
                    if (s == null) { s = new State(); STATES.put(accountId, s); }
                    s.lastConnectAt = now;
                    s.pendingConnects = Math.min(9, s.pendingConnects + 1);
                } else if (text.startsWith("open ")) {
                    if (!text.contains("hatch.metaaivm.com")) return;
                    if (s == null) { s = new State(); STATES.put(accountId, s); }
                    if (s.pendingConnects > 0) s.pendingConnects--;
                    s.openSockets = Math.min(9, s.openSockets + 1);
                    s.lastOpenAt = now;
                    s.consecFail = 0;
                } else if (text.startsWith("error ")) {
                    if (!text.contains("hatch.metaaivm.com")) return;
                    if (s == null) { s = new State(); STATES.put(accountId, s); }
                    s.lastErrorAt = now;
                } else if (text.startsWith("close")) {
                    if (!text.contains("hatch.metaaivm.com")) return;
                    if (s == null) { s = new State(); STATES.put(accountId, s); }
                    int code = parseCloseCode(text);
                    boolean normal = (code == 1000 || code == 1001);
                    // gecko43: 修复计数错位。close 可能来自「还没 open 过的握手失败」，
                    // 这种只能扣 pending，不能去扣已有 open 连接数（否则旧连接仍在收包
                    // 却被算成 0，监控状态和真实连接对不上）。
                    if (s.pendingConnects > 0) {
                        s.pendingConnects--;
                    } else if (s.openSockets > 0) {
                        s.openSockets--;
                    }
                    if (normal) {
                        s.consecFail = 0;
                    } else {
                        // 1006=握手/链路异常断开，4002/4008=服务端踢线，都算异常
                        s.consecFail = Math.min(9, s.consecFail + 1);
                    }
                    s.lastCode = code;
                    s.lastCloseAt = now;
                }
            } else if ("ws-stat".equals(kind)) {
                if (!text.contains("hatch.metaaivm.com")) return;
                long rxBytes = parseRxBytes(text);
                if (rxBytes <= 0) return;
                if (s == null) { s = new State(); STATES.put(accountId, s); }
                s.lastRxAt = now;
            } else if ("fetch".equals(kind)) {
                if (!text.contains("/api/session")) return;
                if (s == null) { s = new State(); STATES.put(accountId, s); }
                if (text.contains("FAILED")) {
                    s.lastApiFailAt = now;
                    s.apiFailCount = Math.min(99, s.apiFailCount + 1);
                } else if (text.contains(" 200 ")) {
                    s.lastApiOkAt = now;
                    s.apiFailCount = 0;
                }
            } else if ("taskboard".equals(kind)) {
                // gecko43: 上行卡住信号。taskprobe 在页面看到「仍在发送中/未确认送达」
                // 持续超过阈值时补一条 stage=send-stuck；标记消失或任务完成补 send-clear。
                if (text.contains("stage=send-stuck")) {
                    if (s == null) { s = new State(); STATES.put(accountId, s); }
                    if (!s.sendStuck) {
                        s.sendStuckAt = now;
                        s.sendStuckTitle = parseTaskTitle(text);
                    }
                    s.sendStuck = true;
                } else if (text.contains("stage=send-clear")
                        || text.contains("stage=emit type=completed")
                        || text.contains("stage=emit type=failed")) {
                    if (s != null) s.sendStuck = false;
                }
            }
        }
    }

    private static String parseTaskTitle(String text) {
        try {
            int i = text.indexOf("title=");
            if (i < 0) return "";
            int j = i + 6;
            int end = text.indexOf(' ', j);
            String t = end > j ? text.substring(j, end) : text.substring(j);
            return t.length() > 48 ? t.substring(0, 48) : t;
        } catch (Exception e) {
            return "";
        }
    }

    private static int parseCloseCode(String text) {
        // 形如 "close code=1006 wss://..."
        try {
            int i = text.indexOf("code=");
            if (i < 0) return 0;
            int j = i + 5;
            int end = j;
            while (end < text.length() && Character.isDigit(text.charAt(end))) end++;
            return end > j ? Integer.parseInt(text.substring(j, end)) : 0;
        } catch (Exception e) {
            return 0;
        }
    }

    private static long parseRxBytes(String text) {
        // 形如 "wss://hatch.metaaivm.com/v1/noise rx=10/164240B tx=0/0B ..."
        try {
            int i = text.indexOf("rx=");
            if (i < 0) return 0;
            int slash = text.indexOf('/', i);
            if (slash < 0) return 0;
            int j = slash + 1;
            int end = j;
            while (end < text.length() && Character.isDigit(text.charAt(end))) end++;
            if (end <= j) return 0;
            return Long.parseLong(text.substring(j, end));
        } catch (Exception e) {
            return 0;
        }
    }

    private static int evaluate(State s, long now) {
        if (s.sendStuck) return STUCK;
        boolean rxAlive = s.lastRxAt > 0 && now - s.lastRxAt < 20000L;
        if (s.openSockets > 0 || rxAlive) return OK;
        if (s.consecFail >= 2) return OFFLINE;
        if (s.pendingConnects > 0) return RECONNECTING;
        if (s.consecFail == 1 && now - Math.max(s.lastCloseAt, s.lastErrorAt) < RECONNECT_GRACE_MS) {
            return RECONNECTING;
        }
        return UNKNOWN;
    }

    /** 由 MainActivity 的主线程 Handler 每 5 秒调用一次；只在状态变化时打日志并通知 UI。 */
    public static void tick() {
        long now = SystemClock.elapsedRealtime();
        List<Long> changedIds = null;
        List<Integer> changedStatus = null;
        List<String> changedDetail = null;
        List<Listener> listeners;
        synchronized (LOCK) {
            for (Map.Entry<Long, State> e : STATES.entrySet()) {
                State s = e.getValue();
                int next = evaluate(s, now);
                if (next == s.status) continue;
                String oldName = statusName(s.status);
                String newName = statusName(next);
                String detail = "open=" + s.openSockets + " pending=" + s.pendingConnects
                        + " fail=" + s.consecFail + " lastCode=" + s.lastCode
                        + (s.lastRxAt > 0 ? " rxAgeMs=" + (now - s.lastRxAt) : "")
                        + " apiAbort=" + s.apiFailCount
                        + (s.sendStuck ? " sendStuck=1 title=" + s.sendStuckTitle
                        + " stuckAgeMs=" + (now - s.sendStuckAt) : "");
                s.status = next;
                s.detail = detail;
                DiagLog.log("[netmon]", "acct=" + e.getKey()
                        + " status=" + oldName + "->" + newName + " " + detail);
                if (changedIds == null) {
                    changedIds = new ArrayList<>();
                    changedStatus = new ArrayList<>();
                    changedDetail = new ArrayList<>();
                }
                changedIds.add(e.getKey());
                changedStatus.add(next);
                changedDetail.add(detail);
            }
            listeners = new ArrayList<>(LISTENERS);
        }
        if (changedIds != null) {
            for (int i = 0; i < changedIds.size(); i++) {
                for (Listener l : listeners) {
                    try { l.onNetStatusChanged(changedIds.get(i), changedStatus.get(i), changedDetail.get(i)); }
                    catch (Exception ignored) {}
                }
            }
        }
    }
}
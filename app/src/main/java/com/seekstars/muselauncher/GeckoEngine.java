package com.seekstars.muselauncher;

import android.app.Activity;
import android.content.ClipData;
import android.content.ContentResolver;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.util.Base64;
import android.provider.OpenableColumns;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.view.ViewGroup;
import android.webkit.ValueCallback;
import android.widget.FrameLayout;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;

import org.json.JSONArray;
import org.json.JSONObject;
import org.mozilla.geckoview.AllowOrDeny;
import org.mozilla.geckoview.GeckoResult;
import org.mozilla.geckoview.GeckoRuntime;
import org.mozilla.geckoview.GeckoRuntimeSettings;
import org.mozilla.geckoview.GeckoSession;
import org.mozilla.geckoview.GeckoSessionSettings;
import org.mozilla.geckoview.GeckoView;
import org.mozilla.geckoview.StorageController;
import org.mozilla.geckoview.WebExtension;
import org.mozilla.geckoview.WebRequestError;
import org.mozilla.geckoview.WebResponse;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.BiConsumer;
import java.util.function.Consumer;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * GeckoView 引擎层（全功能适配）。
 *
 * 结构：单 GeckoRuntime + 每账号一个 GeckoSession（contextId=acct-<id> 分区
 * cookie/storage，LRU 池化沿用 {@link LruAccountRegistry} 语义）+ 每账号弹窗栈
 * 插件沙箱保留 WebView 混合方案（见下）。
 *
 * JS 通道（JsBridge）：内置扩展 diag-ext content script（document_start,
 * all_frames）注入页面世界 hook 与桥 shim（MuseTask/MuseNotify/MuseDownload/
 * MusePool/MuseFuelNative），native 经 per-session Port 下发 eval 脚本
 * （AutoApprove/探针/燃料/池/互联等原 evaluateJavascript 脚本原样执行），
 * 页面事件经 Port 回 native 分发到原有桥类。background script 负责
 * proxy.onRequest（指向 LocalProxyRelay 中继）、webRequest 记录、
 * downloads 事件、cookies API 命令。
 *
 * 降级标注：
 * - 代理为 runtime 全局（扩展 proxy.onRequest 无 per-context 路由），沿用
 *   现 ProxyController 语义：切账号切中继上游+断连接，后台账号请求可能
 *   短暂走当前上游（与 WebView 版同病）。
 * - 插件虚拟 origin 文件供给无 shouldInterceptRequest 等价物：插件沙箱
 *   保留 WebView 混合方案（MainActivity 原路径不变，插件燃料仍借账号
 *   session 的 eval 桥）。后续 loopback 方案需改 origin，未启用。
 * - cookie：contextId 对应扩展 storeId=firefox-container-<contextId>
 *   （background 枚举 getAllCookieStores 匹配后带 storeId 查询；不带
 *   storeId 只查默认 store，隔离账号必然查不到 hatch_sess）。
 */
public final class GeckoEngine {

    public static final int REQ_GECKO_FILE = 10021;
    private static final int REQ_GECKO_ANDROID_PERM = 10022;
    private static final String EXT_ID = "diag@muse-launcher.local";
    private static final String EXT_URI = "resource://android/assets/diag-ext/";
    private static final String NATIVE_APP = "muse_diag";
    private static final long EVAL_TIMEOUT_MS = 15000L;

    public interface Host {
        void onGeckoProgress(long accountId, int progress);

        void onGeckoTitle(long accountId, @Nullable String title);

        void onGeckoUrl(long accountId, @Nullable String url);

        void onGeckoFullScreen(boolean fullScreen);

        void onGeckoPageStop(long accountId, boolean success);

        /** 页面桥事件（MuseTask/MuseNotify/MuseDownload/MusePool/MuseFuelNative）。 */
        void onBridgeEvent(long accountId, String name, String method, JSONArray args);

        /** 扩展 downloads.onCreated / onExternalResponse 触发的下载。 */
        void onDownload(long accountId, String url, @Nullable String filename,
                        @Nullable String mime, @Nullable String referrer);

        /** 官方路径：onExternalResponse 的 WebResponse.body 单请求流
         *  直接落盘（GeckoView v82 起设计目的即消除二次请求）。 */
        void onExternalDownload(long accountId, String url, @Nullable String filename,
                                @Nullable String mime, long length,
                                @Nullable java.io.InputStream body);

        /** session 内容进程崩溃/被杀，宿主决定是否重建。 */
        void onSessionCrash(long accountId);
    }

    private static GeckoRuntime runtime;
    private static WebExtension extension;

    private final Activity activity;
    private final Host host;
    private final GeckoView view;
    private final FrameLayout container;
    // gecko22: 隐藏 GeckoView 轮换抓帧永久禁用（抢 session display 所有权
    // 致窗口跳变/点哪个都是最后挂的账号）。后台只 captureTab；失败由
    // content 生成明确标注的 DOM 预览，再失败才静态帧+角标。
    // onOk 第二参 source=capturePixels|captureTab|dom-fallback，供 UI 角标。
    private static final class PendingCapture {
        final long accountId; final BiConsumer<Bitmap, String> onOk;
        final Consumer<String> onFail; boolean done;
        PendingCapture(long a, BiConsumer<Bitmap, String> ok,
                       Consumer<String> fail) {
            accountId = a; onOk = ok; onFail = fail;
        }
    }
    private final Map<Long, PendingCapture> pendingCaptures =
            new ConcurrentHashMap<>();
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final ExecutorService ioExecutor = Executors.newCachedThreadPool();

    private final LruAccountRegistry<GeckoSession> sessions;
    private final Map<GeckoSession, Long> sessionAccount = new ConcurrentHashMap<>();
    private final Map<Long, List<GeckoSession>> popups = new HashMap<>();
    private final Map<Long, String> urls = new ConcurrentHashMap<>();
    private final Map<Long, String> titles = new ConcurrentHashMap<>();
    private final Map<GeckoSession, WebExtension.Port> contentPorts = new ConcurrentHashMap<>();
    // gecko23 真窗口：session -> 左栏 GeckoView 挂载表。一个 session 只能挂
    // 一个 display：showSession/close 前必须先从真窗口摘下，严防双挂抢
    // display（gecko20 隐藏 view 轮换跳窗同源风险）。
    private final Map<GeckoSession, GeckoView> trueWindowMounts = new ConcurrentHashMap<>();
    private final Map<Long, Long> sessionCreatedAtMs = new ConcurrentHashMap<>();
    private final Map<Long, Boolean> sessionActiveState = new ConcurrentHashMap<>();
    private WebExtension.Port backgroundPort;
    private long currentAccountId = -1L;
    private int maxAliveSessions;
    private int autoApproveLevel = -1;
    private boolean keepAllAlive;
    /** 池桥 seed 脚本下发的 fetchSubscription Next-Action 缓存（按账号），
     *  quota-control 下发时带给隔离世界探针，避免每轮重新发现。 */
    private final Map<Long, String> quotaCachedActionIds = new ConcurrentHashMap<>();
    private static final Pattern QUOTA_CACHED_ACT_RE =
            Pattern.compile("CACHED_SUB_ACT='([0-9a-fA-F]{32,64})'");
    private static final Pattern QUOTA_SEED_ACT_RE =
            Pattern.compile("__museSubActionId='([0-9a-fA-F]{32,64})'");
    private boolean canGoBack;
    private boolean canGoForward;

    private final AtomicLong evalSeq = new AtomicLong(1L);
    private final Map<Long, ValueCallback<String>> pendingEvals = new ConcurrentHashMap<>();
    private final Map<Long, Consumer<JSONObject>> pendingCommands = new ConcurrentHashMap<>();
    // gecko46: 页面重载/真窗口重挂期间 content port 会短暂断开；记录每账号
    // 最新目标主题，port 回来(content-hello)立即补发，不再静默丢弃。
    private final Map<Long, Boolean> desiredThemeByAccount = new ConcurrentHashMap<>();

    private GeckoResult<GeckoSession.PromptDelegate.PromptResponse> pendingFileResult;
    private GeckoSession.PromptDelegate.FilePrompt pendingFilePrompt;
    private GeckoSession.PermissionDelegate.Callback pendingAndroidPermCallback;
    private GeckoSession.PermissionDelegate.MediaCallback pendingMediaCallback;
    private GeckoSession.PermissionDelegate.MediaSource[] pendingMediaVideo;
    private GeckoSession.PermissionDelegate.MediaSource[] pendingMediaAudio;
    private static final int REQ_GECKO_MEDIA_PERM = 10023;

    // 最近一次代理设置（background port 重连后重发）
    private JSONObject lastProxyMessage;

    public GeckoEngine(@NonNull Activity activity, @NonNull FrameLayout container,
                       @NonNull Host host, int maxAliveSessions) {
        this.activity = activity;
        this.host = host;
        this.maxAliveSessions = Math.max(1, maxAliveSessions);
        this.sessions = new LruAccountRegistry<>(this.maxAliveSessions);
        this.container = container;
        this.view = new GeckoView(activity);
        view.setLayoutParams(new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        container.addView(view);
    }

    public static String contextIdForAccount(long accountId) {
        return accountId > 0 ? "acct-" + accountId : "acct-default";
    }

    private static synchronized GeckoRuntime runtime(@NonNull Activity activity) {
        if (runtime == null) {
            GeckoRuntimeSettings settings = new GeckoRuntimeSettings.Builder()
                    .javaScriptEnabled(true)
                    .build();
            runtime = GeckoRuntime.create(activity.getApplicationContext(), settings);
            DiagLog.log("[gecko]", "runtime created");
        }
        return runtime;
    }

    /** 确保 runtime + 扩展就绪（幂等）。 */
    public void ensureStarted() {
        GeckoRuntime rt = runtime(activity);
        if (extension == null) {
            installExtension(rt);
        } else {
            // Activity 重建后新 engine 必须重绑 delegate，否则桥事件
            // 仍归旧 engine/host，eval 全丢。
            extension.setMessageDelegate(messageDelegate, NATIVE_APP);
            for (GeckoSession sess : sessionAccount.keySet()) {
                sess.getWebExtensionController()
                        .setMessageDelegate(extension, messageDelegate, NATIVE_APP);
            }
            DiagLog.log("[chain]", "diag-ext delegate rebound sessions=" + sessionAccount.size());
        }
    }

    private void installExtension(@NonNull GeckoRuntime rt) {
        try {
            rt.getWebExtensionController().ensureBuiltIn(EXT_URI, EXT_ID).accept(
                    ext -> {
                        if (ext == null) {
                            DiagLog.log("[gecko]", "diag-ext ensureBuiltIn null");
                            return;
                        }
                        extension = ext;
                        ext.setMessageDelegate(messageDelegate, NATIVE_APP);
                        for (GeckoSession s : sessionAccount.keySet()) {
                            s.getWebExtensionController()
                                    .setMessageDelegate(ext, messageDelegate, NATIVE_APP);
                        }
                        DiagLog.log("[chain]", "diag-ext installed id=" + ext.id + " sessions=" + sessionAccount.size());
                        List<Runnable> loads;
                        synchronized (pendingExtensionLoads) {
                            loads = new ArrayList<>(pendingExtensionLoads);
                            pendingExtensionLoads.clear();
                        }
                        for (Runnable r : loads) r.run();
                        if (lastProxyMessage != null) sendBackground(lastProxyMessage);
                    },
                    error -> DiagLog.log("[chain]", "diag-ext install FAILED "
                            + (error != null ? error.getClass().getSimpleName() + ":"
                            + DiagLog.sanitize(String.valueOf(error.getMessage())) : "null")));
        } catch (Exception e) {
            DiagLog.log("[chain]", "diag-ext install exception " + e.getClass().getSimpleName());
        }
    }

    private final List<Runnable> pendingExtensionLoads = new ArrayList<>();

    /** 扩展未装好前不 loadUri，否则首屏错过 content script 注入；3s 兜底。 */
    private void loadWhenExtensionReady(@NonNull GeckoSession s, @NonNull String url) {
        if (extension != null) {
            s.loadUri(url);
            return;
        }
        final boolean[] done = {false};
        Runnable load = () -> {
            if (done[0]) return;
            done[0] = true;
            try {
                s.loadUri(url);
            } catch (Exception ignored) {
            }
        };
        synchronized (pendingExtensionLoads) {
            pendingExtensionLoads.add(load);
        }
        mainHandler.postDelayed(load, 3000L);
        DiagLog.log("[chain]", "load queued until diag-ext ready " + DiagLog.safeUrl(url));
    }

    private GeckoSession newSession(@NonNull String contextId, long accountId) {
        GeckoSessionSettings settings = new GeckoSessionSettings.Builder()
                .contextId(contextId)
                .usePrivateMode(false)
                .allowJavascript(true)
                .userAgentMode(GeckoSessionSettings.USER_AGENT_MODE_MOBILE)
                .build();
        GeckoSession s = new GeckoSession(settings);
        s.setNavigationDelegate(navigationDelegate);
        s.setContentDelegate(contentDelegate);
        s.setProgressDelegate(progressDelegate);
        s.setPromptDelegate(promptDelegate);
        s.setPermissionDelegate(permissionDelegate);
        sessionAccount.put(s, accountId);
        sessionCreatedAtMs.put(accountId, System.currentTimeMillis());
        sessionActiveState.put(accountId, true);
        if (extension != null) {
            s.getWebExtensionController().setMessageDelegate(extension, messageDelegate, NATIVE_APP);
        }
        return s;
    }

    /**
     * 激活账号 session：不存在则创建并加载 startUrl，存在则切显示（不重载）。
     * 返回是否新建。protectedIds 为 LRU 驱逐保护集。
     */
    public boolean activateAccount(long accountId, @NonNull String startUrl,
                                   @Nullable Set<Long> protectedIds) {
        return activateAccount(accountId, startUrl, protectedIds, true);
    }

    /**
     * show=false 为后台激活（燃料/池预热/旁聊）：建 session 并加载，
     * 但不抢 GeckoView 显示、不改 currentAccountId。旧版无条件
     * showSession，后台预热会把前台画面顶掉且账号归属脱钩。
     */
    public boolean activateAccount(long accountId, @NonNull String startUrl,
                                   @Nullable Set<Long> protectedIds, boolean show) {
        ensureStarted();
        GeckoSession existing = sessions.get(accountId);
        long previousAccountId = currentAccountId;
        if (show) currentAccountId = accountId;
        if (existing != null) {
            existing.setActive(true);
            sessionActiveState.put(accountId, true);
            if (show) {
                List<GeckoSession> stack = popups.get(accountId);
                showSession(stack != null && !stack.isEmpty()
                        ? stack.get(stack.size() - 1) : existing);
            }
            DiagLog.log("[switch]", "reuse acct=" + accountId + " from=" + previousAccountId
                    + " show=" + show + " loadUri=no reload=no sessions=" + sessions.size()
                    + "/" + maxAliveSessions + " url=" + DiagLog.safeUrl(urls.get(accountId)));
            return false;
        }
        GeckoSession s = newSession(contextIdForAccount(accountId), accountId);
        s.open(runtime(activity));
        sessions.put(accountId, s);
        if (show) showSession(s);
        // touchAndEvict 已把驱逐项移出注册表，先 snapshot 拿旧 session 才能真正 close
        if (keepAllAlive) {
            sessions.touchAndEvict(accountId, s, allSessionIdsProtected());
            DiagLog.log("[keepalive]", "intercept lru-evict acct=" + accountId
                    + " sessions=" + sessions.size() + "/" + maxAliveSessions);
        } else {
        Map<Long, GeckoSession> beforeEvict = sessions.snapshot();
        for (long evictedId : sessions.touchAndEvict(accountId, s, protectedIds)) {
            GeckoSession old = beforeEvict.get(evictedId);
            DiagLog.log("[switch]", "lru-evict acct=" + evictedId + " closed=" + (old != null)
                    + " capacity=" + maxAliveSessions);
            if (old != null) closeSessionTree(evictedId, old);
        }
        }
        DiagLog.log("[switch]", "new acct=" + accountId + " from=" + previousAccountId
                + " show=" + show + " loadUri=yes sessions=" + sessions.size()
                + "/" + maxAliveSessions + " load=" + DiagLog.safeUrl(startUrl));
        loadWhenExtensionReady(s, startUrl);
        return true;
    }

    /** gecko23: 把后台账号 session 挂到左栏真窗口 GeckoView 实时渲染。
     *  当前账号拒绝（已在主区 display，双挂必抢）；有 popup 栈拒绝
     *  （popup 是前台语义）。挂载不改 currentAccountId、不抢焦点。 */
    public boolean mountTrueWindow(long accountId, @NonNull GeckoView v) {
        GeckoSession s = sessions.get(accountId);
        if (s == null || accountId == currentAccountId) return false;
        List<GeckoSession> stack = popups.get(accountId);
        if (stack != null && !stack.isEmpty()) return false;
        if (v.getSession() == s) {
            trueWindowMounts.put(s, v);
            return true;
        }
        GeckoView prev = trueWindowMounts.get(s);
        if (prev != null && prev != v) {
            try { prev.releaseSession(); } catch (Exception ignored) {}
            DiagLog.log("[truewindow]", "unmount acct=" + accountId
                    + " reason=remount-other-view current=" + currentAccountId);
        }
        if (v.getSession() != null) {
            try { v.releaseSession(); } catch (Exception ignored) {}
        }
        v.setFocusable(false);
        v.setFocusableInTouchMode(false);
        v.setSession(s);
        s.setActive(true);
        sessionActiveState.put(accountId, true);
        trueWindowMounts.put(s, v);
        DiagLog.log("[truewindow]", "mount acct=" + accountId
                + " current=" + currentAccountId + " sessions=" + sessions.size()
                + "/" + maxAliveSessions + " focusChanged=no loadUri=no");
        return true;
    }

    /** gecko23: 从真窗口摘下 session（切主区/关实时/竖屏/删除前）。 */
    public void unmountTrueWindow(long accountId, @Nullable GeckoView v, String reason) {
        GeckoSession s = sessions.get(accountId);
        GeckoView mounted = s != null ? trueWindowMounts.remove(s) : null;
        boolean released = false;
        if (mounted != null) {
            try { mounted.releaseSession(); released = true; } catch (Exception ignored) {}
        }
        if (v != null && v != mounted && v.getSession() != null) {
            try { v.releaseSession(); released = true; } catch (Exception ignored) {}
        }
        if (released) {
            DiagLog.log("[truewindow]", "unmount acct=" + accountId
                    + " reason=" + reason + " current=" + currentAccountId
                    + " sessions=" + sessions.size() + "/" + maxAliveSessions);
        }
    }

    public boolean isTrueWindowMounted(long accountId) {
        GeckoSession s = sessions.get(accountId);
        return s != null && trueWindowMounts.containsKey(s);
    }

    public long sessionCreatedAtMs(long accountId) {
        Long t = sessionCreatedAtMs.get(accountId);
        return t != null ? t : 0L;
    }

    public boolean isSessionActive(long accountId) {
        return Boolean.TRUE.equals(sessionActiveState.get(accountId));
    }

    public int popupCount(long accountId) {
        List<GeckoSession> stack = popups.get(accountId);
        return stack != null ? stack.size() : 0;
    }

    private void showSession(@NonNull GeckoSession s) {
        // gecko23: session 若挂在左栏真窗口，先摘下再上主区，单 display 转移
        GeckoView tw = trueWindowMounts.remove(s);
        if (tw != null) {
            try { tw.releaseSession(); } catch (Exception ignored) {}
            DiagLog.log("[truewindow]", "unmount acct=" + accountOf(s)
                    + " reason=switch-to-main current=" + currentAccountId);
        }
        DiagLog.log("[switch]", "showSession acct=" + accountOf(s)
                + " sameAsCurrent=" + (view.getSession() == s)
                + " current=" + currentAccountId + " source=activate");
        DiagLog.log("[focus]", "showSession acct=" + accountOf(s)
                + " focusBefore=" + view.hasFocus() + " source=activate");
        view.setSession(s);
        canGoBack = false;
        canGoForward = false;
        view.bringToFront();
        view.requestFocus();
    }

    public boolean hasSession(long accountId) {
        return sessions.get(accountId) != null;
    }

    @Nullable
    public GeckoSession sessionFor(long accountId) {
        return sessions.get(accountId);
    }

    public long currentAccountId() {
        return currentAccountId;
    }

    @Nullable
    public String urlFor(long accountId) {
        return urls.get(accountId);
    }

    @Nullable
    public String titleFor(long accountId) {
        return titles.get(accountId);
    }

    /** 关闭账号 session（保留 contextId 数据，登录态可恢复）。 */
    public void closeAccount(long accountId) {
        GeckoSession s = sessions.remove(accountId);
        DiagLog.log("[switch]", "close acct=" + accountId + " source=closeAccount"
                + " hadSession=" + (s != null)
                + " sessions=" + sessions.size() + "/" + maxAliveSessions);
        if (s != null) closeSessionTree(accountId, s);
        if (currentAccountId == accountId) currentAccountId = -1L;
    }

    /** 删除账号：关 session + 清 contextId 全部数据（cookie/storage）。 */
    public void deleteAccountData(long accountId) {
        closeAccount(accountId);
        try {
            runtime(activity).getStorageController().clearDataForSessionContext(contextIdForAccount(accountId));
            DiagLog.log("[gecko]", "clearDataForSessionContext acct=" + accountId);
        } catch (Exception e) {
            DiagLog.log("[gecko]", "clearData FAILED acct=" + accountId + " " + e.getClass().getSimpleName());
        }
        urls.remove(accountId);
        titles.remove(accountId);
    }

    private void closeSessionTree(long accountId, @NonNull GeckoSession main) {
        List<GeckoSession> stack = popups.remove(accountId);
        if (stack != null) {
            for (GeckoSession popup : stack) {
                contentPorts.remove(popup);
                sessionAccount.remove(popup);
                closeQuietly(popup);
            }
        }
        contentPorts.remove(main);
        sessionAccount.remove(main);
        GeckoView tw = trueWindowMounts.remove(main);
        if (tw != null) {
            try { tw.releaseSession(); } catch (Exception ignored) {}
            DiagLog.log("[truewindow]", "unmount acct=" + accountId
                    + " reason=close-session current=" + currentAccountId);
        }
        sessionCreatedAtMs.remove(accountId);
        sessionActiveState.remove(accountId);
        closeQuietly(main);
    }

    private void closeQuietly(@NonNull GeckoSession s) {
        try {
            s.close();
        } catch (Exception ignored) {
        }
    }

    private GeckoSession activeSession() {
        List<GeckoSession> stack = popups.get(currentAccountId);
        if (stack != null && !stack.isEmpty()) return stack.get(stack.size() - 1);
        return sessions.get(currentAccountId);
    }

    private long accountOf(@Nullable GeckoSession s) {
        if (s == null) return -1L;
        Long id = sessionAccount.get(s);
        return id != null ? id : -1L;
    }

    // ---------- JsBridge ----------

    /**
     * 在账号页面世界执行脚本（原 evaluateJavascript 等价物）。
     * callback 收到 JSON 编码结果字符串（与 WebView ValueCallback 语义一致，
     * 字符串结果带引号），失败/超时收到 "null"。
     */
    /** MainActivity 同步当前自动审批等级，供 control 下发与日志标注。 */
    public void setAutoApproveLevel(int level) {
        autoApproveLevel = level;
        DiagLog.log("[autoapprove]", "level-set L" + level);
    }

    public int autoApproveLevel() {
        return autoApproveLevel;
    }

    public void eval(long accountId, @NonNull String script,
                     @Nullable ValueCallback<String> callback) {
        // AutoApprove 不再走页面 eval（CSP 可拦内联注入致静默失效）：
        // 拦截 start/stop 脚本，改下发 control 到 content script 隔离世界
        // 执行 autoapprove.js。原 evaluateJavascript 调用点零改动全覆盖。
        if (script.contains("__museAutoApprove.start(")) {
            boolean bg = script.contains("__museAutoApprove.start(true)");
            autoApproveControl(accountId, "start", bg, callback);
            return;
        }
        if (script.contains("__museAutoApprove.stop")) {
            autoApproveControl(accountId, "stop", false, callback);
            return;
        }
        // 额度探针同样不再走页面 eval：standalone 脚本依赖页面变量
        // __next_f 与 wrap 页面 fetch，CSP 拦注入或 eval 降级隔离世界时
        // 两者皆不可见，额度静默消失。拦截后改下发 quota-control，
        // 由 quota.js 在隔离世界主动 POST 探测（wrappedJSObject 读
        // __next_f），原 evaluateJavascript 调用点零改动。
        if (script.contains("__museStandaloneQuotaHooked")) {
            Matcher m = QUOTA_CACHED_ACT_RE.matcher(script);
            String cached = m.find() ? m.group(1) : "";
            if (!cached.isEmpty()) quotaCachedActionIds.put(accountId, cached);
            quotaControl(accountId, "standalone", cached, true, callback);
            return;
        }
        if (script.contains("__musePoolBridge.probeQuota")) {
            quotaControl(accountId, "pool",
                    quotaCachedActionIds.getOrDefault(accountId, ""),
                    script.contains("probeQuota(true)"), callback);
            return;
        }
        if (script.contains("__museSubActionId='")) {
            // 池桥 seed：只缓存 Next-Action ID 供 quota-control 使用
            Matcher m = QUOTA_SEED_ACT_RE.matcher(script);
            if (m.find()) {
                quotaCachedActionIds.put(accountId, m.group(1));
                DiagLog.log("[quota]", "stage=req seed-cached acct=" + accountId
                        + " act=" + m.group(1).substring(0, 6));
            }
            if (callback != null) callback.onReceiveValue("null");
            return;
        }
        // 任务探针同样不再走页面 eval：拦截 start/stop 改下发
        // taskprobe-control，由 taskprobe.js 在隔离世界 DOM 探测，
        // 回传走隔离桥 MuseTask.onTaskEvent，调用点零改动。
        if (script.contains("__museTaskProbe.start()")) {
            taskProbeControl(accountId, "start", callback);
            return;
        }
        if (script.contains("__museTaskProbe.stop()")) {
            taskProbeControl(accountId, "stop", callback);
            return;
        }
        // 头像同步同样不再走页面 eval：原提取脚本依赖页面 MusePool，
        // CSP 拦注入时静默失效。拦截后改下发 profilesync-control，
        // 由 profilesync.js 在隔离世界提取并经隔离桥回传。
        if (script.contains("findCompanionMedia")) {
            profileSyncControl(accountId, "eval-intercept", callback);
            return;
        }
        evalRetry(accountId, script, callback, 0);
    }

    private void autoApproveControl(long accountId, @NonNull String action, boolean bg,
                                    @Nullable ValueCallback<String> callback) {
        autoApproveControlRetry(accountId, action, bg, callback, 0);
    }

    private void autoApproveControlRetry(long accountId, @NonNull String action, boolean bg,
                                         @Nullable ValueCallback<String> callback, int attempt) {
        GeckoSession s = sessions.get(accountId);
        WebExtension.Port port = s != null ? contentPorts.get(s) : null;
        if (port != null) {
            try {
                JSONObject msg = new JSONObject();
                msg.put("type", "autoapprove-control");
                msg.put("action", action);
                msg.put("allowBackground", bg);
                msg.put("level", autoApproveLevel);
                port.postMessage(msg);
                DiagLog.log("[autoapprove]", "control-dispatched acct=" + accountId
                        + " action=" + action + " level=L" + autoApproveLevel + " bg=" + bg
                        + " attempt=" + attempt);
            } catch (Exception e) {
                DiagLog.log("[autoapprove]", "control-dispatch FAILED acct=" + accountId
                        + " action=" + action + " " + e.getClass().getSimpleName());
            }
            if (callback != null) callback.onReceiveValue("null");
            return;
        }
        if (attempt >= 5) {
            DiagLog.log("[autoapprove]", "control-dropped (no top port) acct=" + accountId
                    + " action=" + action + " level=L" + autoApproveLevel
                    + " hasSession=" + (s != null));
            if (callback != null) callback.onReceiveValue("null");
            return;
        }
        mainHandler.postDelayed(
                () -> autoApproveControlRetry(accountId, action, bg, callback, attempt + 1), 1200L);
    }

    private void quotaControl(long accountId, @NonNull String mode,
                              @NonNull String cachedActionId, boolean force,
                              @Nullable ValueCallback<String> callback) {
        quotaControlRetry(accountId, mode, cachedActionId, force, callback, 0);
    }

    private void quotaControlRetry(long accountId, @NonNull String mode,
                                   @NonNull String cachedActionId, boolean force,
                                   @Nullable ValueCallback<String> callback, int attempt) {
        GeckoSession s = sessions.get(accountId);
        WebExtension.Port port = s != null ? contentPorts.get(s) : null;
        if (port != null) {
            try {
                JSONObject msg = new JSONObject();
                msg.put("type", "quota-control");
                msg.put("mode", mode);
                msg.put("cachedActionId", cachedActionId);
                msg.put("accountId", accountId);
            msg.put("lang", java.util.Locale.getDefault().getLanguage());
                msg.put("force", force);
                msg.put("source", "native-eval-intercept");
                port.postMessage(msg);
                DiagLog.log("[quota]", "stage=req control-dispatched acct=" + accountId
                        + " mode=" + mode + " force=" + force
                        + " cachedAct=" + (cachedActionId.length() >= 6
                                ? cachedActionId.substring(0, 6) : "none")
                        + " attempt=" + attempt);
            } catch (Exception e) {
                DiagLog.log("[quota]", "stage=req control-dispatch FAILED acct=" + accountId
                        + " mode=" + mode + " " + e.getClass().getSimpleName());
            }
            if (callback != null) callback.onReceiveValue("null");
            return;
        }
        if (attempt >= 5) {
            DiagLog.log("[quota]", "stage=req control-dropped (no top port) acct=" + accountId
                    + " mode=" + mode + " hasSession=" + (s != null));
            if (callback != null) callback.onReceiveValue("null");
            return;
        }
        mainHandler.postDelayed(() -> quotaControlRetry(
                accountId, mode, cachedActionId, force, callback, attempt + 1), 1200L);
    }

    private void taskProbeControl(long accountId, @NonNull String action,
                                  @Nullable ValueCallback<String> callback) {
        taskProbeControlRetry(accountId, action, callback, 0);
    }

    private void taskProbeControlRetry(long accountId, @NonNull String action,
                                       @Nullable ValueCallback<String> callback, int attempt) {
        GeckoSession s = sessions.get(accountId);
        WebExtension.Port port = s != null ? contentPorts.get(s) : null;
        if (port != null) {
            try {
                JSONObject msg = new JSONObject();
                msg.put("type", "taskprobe-control");
                msg.put("action", action);
                port.postMessage(msg);
                DiagLog.log("[taskboard]", "stage=control-dispatched acct=" + accountId
                        + " action=" + action + " attempt=" + attempt);
            } catch (Exception e) {
                DiagLog.log("[taskboard]", "stage=control-dispatch FAILED acct=" + accountId
                        + " action=" + action + " " + e.getClass().getSimpleName());
            }
            if (callback != null) callback.onReceiveValue("null");
            return;
        }
        if (attempt >= 5) {
            DiagLog.log("[taskboard]", "stage=control-dropped (no top port) acct=" + accountId
                    + " action=" + action + " hasSession=" + (s != null));
            if (callback != null) callback.onReceiveValue("null");
            return;
        }
        mainHandler.postDelayed(
                () -> taskProbeControlRetry(accountId, action, callback, attempt + 1), 1200L);
    }

    /** 头像+名称同步：下发 profilesync-control 到目标账号顶层 content port，
     *  profilesync.js 隔离世界提取后经 MusePool.onProfileSync 回传。 */
    public void profileSyncControl(long accountId, @NonNull String source,
                                   @Nullable ValueCallback<String> callback) {
        profileSyncControlRetry(accountId, source, callback, 0);
    }

    private void profileSyncControlRetry(long accountId, @NonNull String source,
                                         @Nullable ValueCallback<String> callback, int attempt) {
        GeckoSession s = sessions.get(accountId);
        WebExtension.Port port = s != null ? contentPorts.get(s) : null;
        if (port != null) {
            try {
                JSONObject msg = new JSONObject();
                msg.put("type", "profilesync-control");
                msg.put("accountId", accountId);
                msg.put("source", source);
                port.postMessage(msg);
                DiagLog.log("[profilesync]", "stage=send control-dispatched acct=" + accountId
                        + " source=" + source + " attempt=" + attempt);
            } catch (Exception e) {
                DiagLog.log("[profilesync]", "stage=fail control-dispatch acct=" + accountId
                        + " " + e.getClass().getSimpleName());
            }
            if (callback != null) callback.onReceiveValue("null");
            return;
        }
        if (attempt >= 8) {
            DiagLog.log("[profilesync]", "stage=fail control-dropped (no top port) acct="
                    + accountId + " hasSession=" + (s != null));
            if (callback != null) callback.onReceiveValue("null");
            return;
        }
        mainHandler.postDelayed(
                () -> profileSyncControlRetry(accountId, source, callback, attempt + 1), 1200L);
    }

    private void evalRetry(long accountId, @NonNull String script,
                           @Nullable ValueCallback<String> callback, int attempt) {
        GeckoSession s = sessions.get(accountId);
        WebExtension.Port port = s != null ? contentPorts.get(s) : null;
        if (port != null) {
            evalViaPort(port, script, callback);
            return;
        }
        // gecko39: 缓存等待 port 连上顺序重试约 18s，超时丢弃记日志。
        if (attempt >= 15) {
            DiagLog.log("[gecko]", "eval dropped (no top port) acct=" + accountId
                    + " script=" + DiagLog.sanitize(script.substring(0, Math.min(80, script.length()))));
            if (callback != null) callback.onReceiveValue("null");
            return;
        }
        mainHandler.postDelayed(() -> evalRetry(accountId, script, callback, attempt + 1), 1200L);
    }

    private void evalViaPort(@NonNull WebExtension.Port port, @NonNull String script,
                             @Nullable ValueCallback<String> callback) {
        long id = evalSeq.getAndIncrement();
        if (callback != null) {
            pendingEvals.put(id, callback);
            mainHandler.postDelayed(() -> {
                ValueCallback<String> cb = pendingEvals.remove(id);
                if (cb != null) cb.onReceiveValue("null");
            }, EVAL_TIMEOUT_MS);
        }
        try {
            JSONObject msg = new JSONObject();
            msg.put("type", "eval");
            msg.put("id", id);
            msg.put("script", script);
            port.postMessage(msg);
        } catch (Exception e) {
            pendingEvals.remove(id);
            if (callback != null) callback.onReceiveValue("null");
        }
    }

    /** 向 background 下发命令并等响应（cookies 等）。 */
    private void backgroundCommand(@NonNull JSONObject msg,
                                   @Nullable Consumer<JSONObject> callback) {
        long id = evalSeq.getAndIncrement();
        try {
            msg.put("id", id);
        } catch (Exception ignored) {
        }
        if (callback != null) {
            pendingCommands.put(id, callback);
            mainHandler.postDelayed(() -> {
                Consumer<JSONObject> cb = pendingCommands.remove(id);
                if (cb != null) cb.accept(null);
            }, EVAL_TIMEOUT_MS);
        }
        sendBackground(msg);
    }

    private final List<JSONObject> pendingBackground = new ArrayList<>();

    private void sendBackground(@NonNull JSONObject msg) {
        WebExtension.Port port = backgroundPort;
        if (port == null) {
            // background 未连接时排队（登录探测常在页面完成时抢跑），
            // 连接后 flush；旧版直接丢弃导致探测回调超时判未登录。
            synchronized (pendingBackground) {
                if (pendingBackground.size() < 50) pendingBackground.add(msg);
            }
            DiagLog.log("[gecko]", "background queued type=" + msg.optString("type"));
            return;
        }
        try {
            port.postMessage(msg);
        } catch (Exception e) {
            DiagLog.log("[gecko]", "background post FAILED " + e.getClass().getSimpleName());
        }
    }

    // ---------- 代理 ----------

    /** 账号切换代理：切中继上游 + 通知扩展 proxy.onRequest 指向中继。 */
    public void applyProxy(long accountId, @Nullable String proxy, boolean force) {
        int port = ProxyHelper.applyForGecko(accountId, proxy, force);
        try {
            JSONObject msg = new JSONObject();
            msg.put("type", "proxy-set");
            // port<0：代理已配置但中继失败 -> 指向黑洞端口 fail-closed，
            // 绝不因失败变直连（IP 泄漏）。port=0 才是用户直连。
            msg.put("enabled", port != 0);
            msg.put("host", "127.0.0.1");
            msg.put("port", port > 0 ? port : (port < 0 ? 9 : 0));
            msg.put("accountId", accountId);
            lastProxyMessage = msg;
            sendBackground(msg);
        } catch (Exception ignored) {
        }
        DiagLog.log("[proxy-gecko]", "acct=" + accountId + " state=" + (port > 0 ? "relay" : port < 0 ? "failed-blackhole" : "direct") + " relayPort=" + port);
    }

    // ---------- Cookie（扩展 cookies API） ----------

    /** Cookie 备份导出（按账号 contextId 对应 store，异步，失败回 null）。 */
    public void exportCookies(long accountId, String url, Consumer<org.json.JSONArray> callback) {
        try {
            JSONObject msg = new JSONObject();
            msg.put("type", "cookies-get");
            msg.put("url", url);
            msg.put("contextId", contextIdForAccount(accountId));
            msg.put("accountId", accountId);
            backgroundCommand(msg, resp -> {
                org.json.JSONArray arr = resp != null && resp.optBoolean("ok")
                        ? resp.optJSONArray("cookies") : null;
                if (callback != null) callback.accept(arr);
            });
        } catch (Exception e) {
            if (callback != null) callback.accept(null);
        }
    }

    /** Cookie 备份导入：写回该账号 contextId 对应 store。 */
    public void importCookies(long accountId, String url, org.json.JSONArray cookies,
                              Consumer<Boolean> callback) {
        importCookiesDetailed(accountId, url, cookies, resp -> {
            if (callback != null) {
                callback.accept(resp != null && resp.optBoolean("ok"));
            }
        });
    }

    /** gecko20: 带详细结果的 cookie 写入（error/store/domain/attempts），
     *  theme cookie 全部 ok=false 时真机能看到失败原因，不再只有一个 false。 */
    public void importCookiesDetailed(long accountId, String url,
                                      org.json.JSONArray cookies,
                                      Consumer<JSONObject> callback) {
        try {
            JSONObject msg = new JSONObject();
            msg.put("type", "cookies-set");
            msg.put("url", url);
            msg.put("contextId", contextIdForAccount(accountId));
            msg.put("accountId", accountId);
            msg.put("cookies", cookies != null ? cookies : new org.json.JSONArray());
            backgroundCommand(msg, resp -> {
                DiagLog.log("[theme]", "cookie-set resp acct=" + accountId
                        + " ok=" + (resp != null && resp.optBoolean("ok"))
                        + " store=" + (resp != null ? resp.optString("storeIdUsed", "?") : "timeout")
                        + " domain=" + (resp != null ? resp.optString("domainUsed", "?") : "?")
                        + " attempts=" + (resp != null ? resp.optInt("attempts", -1) : -1)
                        + " error=" + (resp != null
                                ? DiagLog.sanitize(resp.optString("error", "")) : "timeout"));
                if (callback != null) callback.accept(resp);
            });
        } catch (Exception e) {
            DiagLog.log("[theme]", "cookie-set dispatch FAILED acct=" + accountId
                    + " " + e.getClass().getSimpleName());
            if (callback != null) callback.accept(null);
        }
    }

    /** 通知页面下载已取消：优先 content port 直达隔离世界（download.js
     *  的 isCancelled 读隔离集合），eval 页面世界兜底。旧版只 eval，
     *  CSP 拦注入时隔离 fetch 不知取消、继续分块回传。 */
    public void notifyDownloadCancelled(long accountId, String token) {
        if (token == null) return;
        GeckoSession s = sessions.get(accountId);
        WebExtension.Port port = s != null ? contentPorts.get(s) : null;
        boolean sent = false;
        if (port != null) {
            try {
                JSONObject msg = new JSONObject();
                msg.put("type", "download-cancel");
                msg.put("token", token);
                port.postMessage(msg);
                sent = true;
            } catch (Exception ignored) {
            }
        }
        DiagLog.log("[download]", "stage=cancel-notify acct=" + accountId
                + " via=" + (sent ? "content-port" : "eval-only"));
        eval(accountId, "window.__museCancelDownload&&window.__museCancelDownload("
                + JSONObject.quote(token) + ")", null);
    }

    /** gecko35: chunk 已落盘 ack 回隔离世界，JS 背压窗口据此放行
     *  下一块（大文件 blob 不再瞬间灌满 earlyChunks 溢出）。 */
    public void notifyDownloadAck(long accountId, String token, long writtenBytes) {
        if (token == null) return;
        GeckoSession s = sessions.get(accountId);
        WebExtension.Port port = s != null ? contentPorts.get(s) : null;
        if (port == null) return;
        try {
            JSONObject msg = new JSONObject();
            msg.put("type", "download-ack-chunk");
            msg.put("token", token);
            msg.put("bytes", writtenBytes);
            port.postMessage(msg);
        } catch (Exception ignored) {
        }
    }

    /** 下载 fetch 下发到隔离世界 download.js（cookie/代理与页面一致，
     *  不受 CSP 影响）。port 未就绪重试；最终失败回调 dispatched=false，
     *  宿主走原生重下/报错终态，绝不让进度卡永久挂着。 */
    public void downloadControl(long accountId, @NonNull String token,
                                @NonNull String url, @Nullable String filename,
                                @Nullable Consumer<Boolean> dispatched) {
        downloadControlRetry(accountId, token, url, filename, dispatched, 0);
    }

    private void downloadControlRetry(long accountId, @NonNull String token,
                                      @NonNull String url, @Nullable String filename,
                                      @Nullable Consumer<Boolean> dispatched, int attempt) {
        GeckoSession s = sessions.get(accountId);
        WebExtension.Port port = s != null ? contentPorts.get(s) : null;
        if (port != null) {
            try {
                JSONObject msg = new JSONObject();
                msg.put("type", "download-control");
                msg.put("accountId", accountId);
                msg.put("token", token);
                msg.put("url", url);
                msg.put("filename", filename != null ? filename : "");
                port.postMessage(msg);
                DiagLog.log("[download]", "stage=send control-dispatched acct=" + accountId
                        + " scheme=" + schemeOf(url) + " attempt=" + attempt
                        + " url=" + DiagLog.safeUrl(url));
                if (dispatched != null) dispatched.accept(true);
            } catch (Exception e) {
                DiagLog.log("[download]", "stage=fail control-dispatch acct=" + accountId
                        + " " + e.getClass().getSimpleName());
                if (dispatched != null) dispatched.accept(false);
            }
            return;
        }
        if (attempt >= 5) {
            DiagLog.log("[download]", "stage=fail control-dropped (no top port) acct="
                    + accountId + " scheme=" + schemeOf(url)
                    + " hasSession=" + (s != null));
            if (dispatched != null) dispatched.accept(false);
            return;
        }
        mainHandler.postDelayed(() -> downloadControlRetry(
                accountId, token, url, filename, dispatched, attempt + 1), 1200L);
    }

    private static String schemeOf(@Nullable String url) {
        if (url == null) return "?";
        int i = url.indexOf(':');
        return i > 0 ? url.substring(0, i).toLowerCase(java.util.Locale.ROOT) : "?";
    }

    /**
     * 读取账号 cookie 头（name=value; ...）。必须按账号 contextId 对应
     * storeId=firefox-container-<contextId> 查询：不带 storeId 只查默认
     * store，contextId 隔离账号的 hatch_sess 永远查不到（全显示未登录根因）。
     * 日志只记 cookie 名与 store，不记值。
     */
    public void cookiesHeader(long accountId, @NonNull String url,
                              @NonNull Consumer<String> callback) {
        try {
            JSONObject msg = new JSONObject();
            msg.put("type", "cookies-get");
            msg.put("url", url);
            msg.put("contextId", contextIdForAccount(accountId));
            msg.put("accountId", accountId);
            backgroundCommand(msg, resp -> {
                StringBuilder sb = new StringBuilder();
                StringBuilder names = new StringBuilder();
                if (resp != null && resp.optBoolean("ok")) {
                    JSONArray cookies = resp.optJSONArray("cookies");
                    if (cookies != null) {
                        for (int i = 0; i < cookies.length(); i++) {
                            JSONObject c = cookies.optJSONObject(i);
                            if (c == null) continue;
                            if (sb.length() > 0) sb.append("; ");
                            sb.append(c.optString("name")).append("=").append(c.optString("value"));
                            if (names.length() > 0) names.append(",");
                            names.append(c.optString("name"));
                        }
                    }
                }
                DiagLog.log("[login-probe]", "acct=" + accountId
                        + " store=" + (resp != null ? resp.optString("storeIdUsed", "?") : "timeout")
                        + " stores=" + (resp != null ? resp.optString("stores", "?") : "?")
                        + " names=[" + names + "]"
                        + " logged=" + sb.toString().contains("hatch_sess="));
                callback.accept(sb.toString());
            });
        } catch (Exception e) {
            DiagLog.log("[login-probe]", "acct=" + accountId + " FAILED " + e.getClass().getSimpleName());
            callback.accept("");
        }
    }

    /** 登录探测：该账号 cookie 中是否含 hatch_sess。 */
    public void probeLoggedIn(long accountId, @NonNull Consumer<Boolean> callback) {
        cookiesHeader(accountId, "https://muse.ai/",
                header -> callback.accept(header.contains("hatch_sess=")));
    }

    /** gecko18: 设置 theme cookie（替代 CookieManager.setCookie）。
     *  原版先经 CookieManager 写 Domain=.muse.ai cookie 再同步 DOM；
     *  Gecko 此前只跑 DOM 脚本靠 document.cookie，页面 React 按旧
     *  cookie 状态回滚 class，表现为左栏已切日间、主区仍深色。
     *  现在按账号 store 经扩展 cookies API 写 cookie（保留已有字段），
     *  写完再 DOM 同步；DOM 脚本同时兜底 document.cookie。 */
    /** gecko24 官方机制：GeckoRuntimeSettings.setPreferredColorScheme
     *  （COLOR_SCHEME_LIGHT/DARK）覆盖 web content 的
     *  prefers-color-scheme，页面感知应用主题；写后读回日志验证。 */
    public void applyPreferredColorScheme(boolean dark) {
        try {
            GeckoRuntime rt = runtime(activity);
            int scheme = dark ? GeckoRuntimeSettings.COLOR_SCHEME_DARK
                    : GeckoRuntimeSettings.COLOR_SCHEME_LIGHT;
            rt.getSettings().setPreferredColorScheme(scheme);
            DiagLog.log("[theme]", "preferred-color-scheme dark=" + dark
                    + " set=" + scheme + " readback=" + rt.getSettings().getPreferredColorScheme()
                    + " ok=" + (rt.getSettings().getPreferredColorScheme() == scheme));
        } catch (Exception e) {
            DiagLog.log("[theme]", "preferred-color-scheme FAILED " + e.getClass().getSimpleName());
        }
    }

    public java.util.List<Long> sessionAccountIds() {
        return new java.util.ArrayList<>(sessionAccount.values());
    }

    public void setThemeCookie(long accountId, boolean dark) {
        cookiesHeader(accountId, "https://muse.ai/", header -> {
            try {
                org.json.JSONObject c = new org.json.JSONObject();
                c.put("name", ThemeCookieHelper.THEME_COOKIE_NAME);
                c.put("value", ThemeCookieHelper.buildThemeCookieValue(header, dark));
                c.put("domain", ".muse.ai");
                c.put("path", "/");
                c.put("secure", true);
                c.put("sameSite", "lax");
                c.put("expirationDate", System.currentTimeMillis() / 1000L + 31536000L);
                org.json.JSONArray arr = new org.json.JSONArray();
                arr.put(c);
                importCookiesDetailed(accountId, "https://muse.ai/", arr, resp -> {
                    DiagLog.log("[theme]", "cookie-api acct=" + accountId
                            + " dark=" + dark
                            + " ok=" + (resp != null && resp.optBoolean("ok"))
                            + " store=" + (resp != null
                                    ? resp.optString("storeIdUsed", "?") : "timeout")
                            + " domain=" + (resp != null
                                    ? resp.optString("domainUsed", "?") : "?")
                            + " attempts=" + (resp != null
                                    ? resp.optInt("attempts", -1) : -1)
                            + " error=" + (resp != null
                                    ? DiagLog.sanitize(resp.optString("error", ""))
                                    : "timeout"));
                    // gecko45: eval 主题脚本在 Muse CSP 下会被拦（历史日志 page=null /
                    // eval-csp-blocked）。改为等 cookie 写入完成后下发 theme-control，
                    // 由 content.js 在隔离世界直接切 DOM class/localStorage/cookie。
                    themeControl(accountId, dark);
                });
            } catch (Exception e) {
                DiagLog.log("[theme]", "cookie-api acct=" + accountId
                        + " FAILED " + e.getClass().getSimpleName());
                themeControl(accountId, dark);
            }
        });
    }

    /** gecko45: 免 eval 读取页面当前主题 class（供切换后预览抓帧校验）。 */
    public void probeThemeClass(long accountId, ValueCallback<String> callback) {
        GeckoSession s = sessions.get(accountId);
        WebExtension.Port port = s != null ? contentPorts.get(s) : null;
        if (port == null) {
            if (callback != null) callback.onReceiveValue(null);
            return;
        }
        long id = evalSeq.getAndIncrement();
        if (callback != null) {
            pendingEvals.put(id, callback);
            mainHandler.postDelayed(() -> {
                ValueCallback<String> cb = pendingEvals.remove(id);
                if (cb != null) cb.onReceiveValue(null);
            }, EVAL_TIMEOUT_MS);
        }
        try {
            JSONObject msg = new JSONObject();
            msg.put("type", "theme-probe");
            msg.put("id", id);
            port.postMessage(msg);
        } catch (Exception e) {
            pendingEvals.remove(id);
            if (callback != null) callback.onReceiveValue(null);
        }
    }

    /** gecko45: 免 eval 主题同步（CSP 安全），content.js 直接操作 DOM。
     *  gecko46: 记录目标主题；port 暂不可用时排队，content-hello 时补发。 */
    public void themeControl(long accountId, boolean dark) {
        desiredThemeByAccount.put(accountId, dark);
        postThemeControl(accountId, dark, "theme-control");
    }

    private boolean postThemeControl(long accountId, boolean dark, String source) {
        GeckoSession s = sessions.get(accountId);
        WebExtension.Port port = s != null ? contentPorts.get(s) : null;
        if (port == null) {
            DiagLog.log("[theme]", "dom-sync queued acct=" + accountId
                    + " dark=" + dark + " reason=no-port source=" + source);
            return false;
        }
        try {
            JSONObject msg = new JSONObject();
            msg.put("type", "theme-control");
            msg.put("mode", dark ? "dark" : "light");
            port.postMessage(msg);
            DiagLog.log("[theme]", "dom-sync sent acct=" + accountId
                    + " dark=" + dark + " source=" + source);
            return true;
        } catch (Exception e) {
            DiagLog.log("[theme]", "dom-sync FAILED acct=" + accountId + " "
                    + e.getClass().getSimpleName() + " source=" + source);
            return false;
        }
    }

    // ---------- 消息分发 ----------

    private final WebExtension.MessageDelegate messageDelegate =
            new WebExtension.MessageDelegate() {
                @Nullable
                @Override
                public GeckoResult<Object> onMessage(@NonNull String nativeApp,
                                                     @NonNull Object message,
                                                     @NonNull WebExtension.MessageSender sender) {
                    if (message instanceof JSONObject) {
                        handleExtensionMessage((JSONObject) message, sender.session, null);
                    }
                    return GeckoResult.fromValue(null);
                }

                @Nullable
                @Override
                public void onConnect(@NonNull WebExtension.Port port) {
                    GeckoSession senderSession = port.sender.session;
                    if (senderSession == null) {
                        backgroundPort = port;
                        DiagLog.log("[chain]", "background port connected");
                        if (lastProxyMessage != null) sendBackground(lastProxyMessage);
                        List<JSONObject> queued;
                        synchronized (pendingBackground) {
                            queued = new ArrayList<>(pendingBackground);
                            pendingBackground.clear();
                        }
                        for (JSONObject q : queued) sendBackground(q);
                    } else {
                        // 不在此注册 eval port：all_frames 下 iframe 也会连接，
                        // 后连的 iframe 会覆盖顶层 port，探针/自动同意脚本
                        // 落进 iframe 失效。等 content-hello 确认顶层再注册。
                        DiagLog.log("[chain]", "content port connected acct="
                                + accountOf(senderSession) + " url="
                                + DiagLog.safeUrl(port.sender.url));
                    }
                    port.setDelegate(new WebExtension.PortDelegate() {
                        @Override
                        public void onPortMessage(@NonNull Object message,
                                                  @NonNull WebExtension.Port p) {
                            if (message instanceof JSONObject) {
                                handleExtensionMessage((JSONObject) message, p.sender.session, p);
                            }
                        }

                        @Override
                        public void onDisconnect(@NonNull WebExtension.Port p) {
                            DiagLog.log("[chain]", "port disconnected acct="
                                    + accountOf(p.sender.session)
                                    + " background=" + (p == backgroundPort));
                            if (p == backgroundPort) backgroundPort = null;
                            contentPorts.values().remove(p);
                        }
                    });
                }
            };

    /** gecko40: bridge 参数解码。新协议用单字符串 argsJson，旧协议 args 数组兜底。 */
    static JSONArray parseBridgeArgs(@Nullable JSONObject msg) {
        if (msg == null) return new JSONArray();
        String json = msg.optString("argsJson", "");
        if (json != null && !json.isEmpty()) {
            try {
                return new JSONArray(json);
            } catch (Exception e) {
                DiagLog.log("[gecko]", "bridge argsJson parse-fail err="
                        + e.getClass().getSimpleName() + " len=" + json.length()
                        + " method=" + DiagLog.sanitize(msg.optString("method")));
            }
        }
        JSONArray args = msg.optJSONArray("args");
        return args != null ? args : new JSONArray();
    }

    private void handleExtensionMessage(@NonNull JSONObject msg, @Nullable GeckoSession sender,
                                        @Nullable WebExtension.Port port) {
        String type = msg.optString("type");
        long accountId = accountOf(sender);
        switch (type) {
            case "content-hello": {
                boolean top = msg.optBoolean("top");
                if (top && sender != null && port != null) {
                    contentPorts.put(sender, port);
                    Boolean wantTheme = desiredThemeByAccount.get(accountId);
                    if (wantTheme != null) {
                        postThemeControl(accountId, wantTheme, "content-ready");
                    }
                }
                DiagLog.log("[chain]", "content-hello acct=" + accountId + " top=" + top
                        + " bridgeProto=" + msg.optInt("bridgeProto", 1)
                        + " hookInstalled=" + msg.optBoolean("hookInstalled")
                        + " autoapproveModule=" + msg.optBoolean("autoapproveModule")
                        + " quotaModule=" + msg.optBoolean("quotaModule")
                        + " taskprobeModule=" + msg.optBoolean("taskprobeModule")
                        + " downloadModule=" + msg.optBoolean("downloadModule")
                        + " readyState=" + msg.optString("readyState")
                        + " registered=" + (top && sender != null && port != null)
                        + " url=" + DiagLog.safeUrl(msg.optString("url")));
                break;
            }
            case "diag": {
                String kind = msg.optString("kind");
                String rawDiagText = msg.optString("text");
                // gecko42: 每窗口网络自动监控（被动，不额外请求/线程）
                WindowNetMonitor.onDiag(accountId, kind, rawDiagText);
                String text = kind + " " + DiagLog.sanitize(rawDiagText);
                if (text.length() > 700) text = text.substring(0, 700);
                String tag = "autoapprove".equals(kind) ? "[autoapprove]"
                        : "briefing".equals(kind) ? "[briefing]"
                        : "taskboard".equals(kind) ? "[taskboard]"
                        : "quota".equals(kind) ? "[quota]"
                        : "profilesync".equals(kind) ? "[profilesync]"
                        : "download".equals(kind) ? "[download]"
                        : "chain".equals(kind) ? "[chain]" : "[gecko-js]";
                DiagLog.log(tag, "acct=" + accountId + " " + text);
                break;
            }
            case "bridge": {
                // gecko40: 优先读 argsJson（JSON 字符串）；旧版 args 数组兜底。
                boolean hasJson = msg.has("argsJson") && !msg.isNull("argsJson")
                        && !msg.optString("argsJson").isEmpty();
                JSONArray args = parseBridgeArgs(msg);
                if (!"onChunk".equals(msg.optString("method"))
                        && !"onMediaChunk".equals(msg.optString("method"))
                        && !"onProfileDom".equals(msg.optString("method"))
                        && !"onProfileVideo".equals(msg.optString("method"))) {
                    DiagLog.log("[bridge]", "acct=" + accountId + " "
                            + msg.optString("name") + "." + msg.optString("method")
                            + " argc=" + args.length()
                            + " src=" + (hasJson ? "json" : "array"));
                }
                host.onBridgeEvent(accountId, msg.optString("name"),
                        msg.optString("method"), args);
                break;
            }
            case "eval-result": {
                long id = msg.optLong("id", -1L);
                ValueCallback<String> cb = pendingEvals.remove(id);
                String evalError = msg.isNull("error") ? null : msg.optString("error");
                if (evalError != null && !evalError.isEmpty()) {
                    DiagLog.log("[gecko]", "eval error acct=" + accountId + " "
                            + DiagLog.sanitize(evalError));
                }
                if (cb != null) {
                    String error = msg.isNull("error") ? null : msg.optString("error");
                    Object result = msg.opt("result");
                    String encoded;
                    if (error != null && !error.isEmpty()) {
                        DiagLog.log("[gecko]", "eval error acct=" + accountId + " "
                                + DiagLog.sanitize(error));
                        encoded = "null";
                    } else if (result == null || result == JSONObject.NULL) {
                        encoded = "null";
                    } else if ("number".equals(msg.optString("kind"))
                            || "boolean".equals(msg.optString("kind"))) {
                        encoded = String.valueOf(result);
                    } else {
                        encoded = JSONObject.quote(String.valueOf(result));
                    }
                    mainHandler.post(() -> cb.onReceiveValue(encoded));
                }
                break;
            }
            case "capture-preview-result": {
                long capId = msg.optLong("id", -1L);
                PendingCapture pc = pendingCaptures.remove(capId);
                boolean ok = msg.optBoolean("ok");
                String err = msg.optString("error", "");
                String source = msg.optString("source", ok ? "captureTab" : "static");
                if (!"captureTab".equals(source) && !"dom-fallback".equals(source)) {
                    source = ok ? "captureTab" : "static";
                }
                DiagLog.log("[realtime]", "capture result acct=" + accountId
                        + " id=" + capId + " ok=" + ok + " source=" + source
                        + " tab=" + msg.optInt("tabId", -1)
                        + " attempts=" + msg.optInt("attempts", 0)
                        + " current=" + currentAccountId
                        + " focus=" + view.hasFocus()
                        + (err.isEmpty() ? "" : " error=" + DiagLog.sanitize(err)));
                if (pc != null && !pc.done) {
                    pc.done = true;
                    Bitmap bmp = null;
                    if (accountId != pc.accountId) {
                        err = "sender-account-mismatch sender=" + accountId
                                + " expected=" + pc.accountId;
                        ok = false;
                    } else if (ok) {
                        try {
                            bmp = decodeCaptureDataUrl(msg.optString("dataUrl", ""));
                            if (bmp == null) err = "decode-empty-or-invalid-dataUrl";
                        } catch (Exception e) {
                            err = "decode-" + e.getClass().getSimpleName();
                        }
                    }
                    if (bmp != null && bmp.getWidth() > 0 && bmp.getHeight() > 0) {
                        Bitmap fb = bmp;
                        String fbSource = source;
                        DiagLog.log("[realtime]", "capture decoded acct=" + pc.accountId
                                + " source=" + fbSource + " size=" + fb.getWidth()
                                + "x" + fb.getHeight() + " current=" + currentAccountId
                                + " sessionMounted=no focusChanged=no");
                        mainHandler.post(() -> pc.onOk.accept(fb, fbSource));
                    } else {
                        String reason = err.isEmpty() ? "capture-empty" : err;
                        DiagLog.log("[realtime]", "capture acct=" + pc.accountId
                                + " fail reason=" + DiagLog.sanitize(reason)
                                + " fallback=static current=" + currentAccountId
                                + " sessionMounted=no focusChanged=no");
                        mainHandler.post(() -> pc.onFail.accept(reason + "-static"));
                    }
                } else {
                    DiagLog.log("[realtime]", "capture late-result-discard acct=" + accountId
                            + " id=" + capId + " source=" + source);
                }
                break;
            }
            case "download-created": {
                String dlUrl = msg.optString("url");
                String dlVia = msg.optString("via");
                DiagLog.log("[download]", "stage=trigger via="
                        + (dlVia.isEmpty() ? "downloads-onCreated" : DiagLog.sanitize(dlVia))
                        + " acct="
                        + accountId + " scheme=" + schemeOf(dlUrl)
                        + " mime=" + msg.optString("mime")
                        + " fileSize=" + msg.optLong("fileSize", -1L)
                        + " url=" + DiagLog.safeUrl(dlUrl));
                if (isDuplicateDownload(accountId, dlUrl)) break;
                host.onDownload(accountId >= 0 ? accountId : currentAccountId,
                        msg.optString("url"), msg.optString("filename"),
                        msg.optString("mime"), msg.optString("referrer"));
                break;
            }
            case "cookies-result":
            case "cookies-set-result":
            case "cookies-clear-result": {
                Consumer<JSONObject> cb = pendingCommands.remove(msg.optLong("id", -1L));
                if (cb != null) mainHandler.post(() -> cb.accept(msg));
                break;
            }
            case "autoapprove-ack":
                DiagLog.log("[autoapprove]", "ack acct=" + accountId
                        + " action=" + msg.optString("action")
                        + " level=L" + msg.optInt("level", -1)
                        + " running=" + msg.optBoolean("running"));
                break;
            case "quota-ack":
                DiagLog.log("[quota]", "stage=req ack acct=" + accountId
                        + " mode=" + msg.optString("mode"));
                break;
            case "proxy-ack":
                DiagLog.log("[gecko]", "proxy ack enabled=" + msg.optBoolean("enabled")
                        + " port=" + msg.optInt("port"));
                break;
            case "pong":
            case "pong-bg":
                break;
            default:
                DiagLog.log("[gecko]", "ext msg type=" + DiagLog.sanitize(type));
                break;
        }
    }

    // ---------- Delegates ----------

    private final GeckoSession.NavigationDelegate navigationDelegate =
            new GeckoSession.NavigationDelegate() {
                @Override
                public void onCanGoBack(@NonNull GeckoSession s, boolean value) {
                    if (s == activeSession()) canGoBack = value;
                }

                @Override
                public void onCanGoForward(@NonNull GeckoSession s, boolean value) {
                    if (s == activeSession()) canGoForward = value;
                }

                @Override
                public void onLocationChange(@NonNull GeckoSession s, @Nullable String url,
                                             @NonNull List<GeckoSession.PermissionDelegate.ContentPermission> perms,
                                             @NonNull Boolean hasUserGesture) {
                    long accountId = accountOf(s);
                    if (accountId >= 0 && isMainSession(s)) urls.put(accountId, url != null ? url : "");
                    if (s == activeSession()) host.onGeckoUrl(accountId, url);
                    DiagLog.log("[gecko]", "location acct=" + accountId + " " + DiagLog.safeUrl(url));
                }

                @Nullable
                @Override
                public GeckoResult<AllowOrDeny> onLoadRequest(
                        @NonNull GeckoSession s,
                        @NonNull GeckoSession.NavigationDelegate.LoadRequest request) {
                    String uri = request.uri;
                    if (uri != null && !uri.startsWith("https://") && !uri.startsWith("http://")
                            && !uri.startsWith("about:") && !uri.startsWith("data:")
                            && !uri.startsWith("blob:") && !uri.startsWith("moz-extension:")) {
                        try {
                            Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(uri));
                            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                            activity.startActivity(intent);
                            DiagLog.log("[gecko]", "external scheme handed off " + DiagLog.safeUrl(uri));
                        } catch (Exception e) {
                            DiagLog.log("[gecko]", "external scheme FAILED " + DiagLog.safeUrl(uri));
                        }
                        return GeckoResult.fromValue(AllowOrDeny.DENY);
                    }
                    return null;
                }

                @Nullable
                @Override
                public GeckoResult<GeckoSession> onNewSession(@NonNull GeckoSession s,
                                                              @NonNull String uri) {
                    long accountId = accountOf(s);
                    if (uri != null && isDownloadUri(uri)) {
                        DiagLog.log("[download]", "stage=trigger via=popup-new-session acct="
                                + accountId + " scheme=" + schemeOf(uri)
                                + " url=" + DiagLog.safeUrl(uri));
                        if (!isDuplicateDownload(accountId, uri)) {
                            host.onDownload(accountId, uri, null, null, urls.get(accountId));
                        }
                        return null;
                    }
                    GeckoSession popup = newSession(contextIdForAccount(accountId), accountId);
                    popups.computeIfAbsent(accountId, k -> new ArrayList<>()).add(popup);
                    if (accountId == currentAccountId) showSession(popup);
                    DiagLog.log("[gecko]", "popup new-session acct=" + accountId
                            + " " + DiagLog.safeUrl(uri));
                    return GeckoResult.fromValue(popup);
                }

                @Nullable
                @Override
                public GeckoResult<String> onLoadError(@NonNull GeckoSession s,
                                                       @Nullable String uri,
                                                       @NonNull WebRequestError error) {
                    DiagLog.log("[gecko]", "load-error acct=" + accountOf(s) + " "
                            + DiagLog.safeUrl(uri) + " category=" + error.category
                            + " code=" + error.code);
                    return null;
                }
            };

    private final Map<String, Long> recentDownloads = new ConcurrentHashMap<>();

    /** external-response 与 downloads.onCreated 双路去重：仅 http(s)、
     *  按账号+URL、3s 窗口。旧版 URL 单键 10s 且命中也刷新时间戳，
     *  同链接合法重下被误杀且窗口被无限续命；blob/data 不去重
     *  （blob URL 唯一、data 合法重复、且 data 全文作键占内存）。 */
    /** blob/data/文件扩展名//download 路径：popup 目标命中即下载接管。 */
    private static boolean isDownloadUri(@NonNull String uri) {
        String scheme = schemeOf(uri);
        if ("blob".equals(scheme) || "data".equals(scheme)) return true;
        if (!"http".equals(scheme) && !"https".equals(scheme)) return false;
        String path = uri;
        int q = path.indexOf('?');
        if (q >= 0) path = path.substring(0, q);
        String lower = path.toLowerCase(java.util.Locale.ROOT);
        if (lower.contains("/download/") || lower.endsWith("/download")) return true;
        String[] exts = {".apk", ".zip", ".rar", ".7z", ".tar", ".gz", ".pdf",
                ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx", ".csv",
                ".txt", ".md", ".json", ".mp3", ".mp4", ".mov", ".mkv",
                ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".epub",
                ".dmg", ".exe", ".msi", ".iso", ".bin"};
        for (String ext : exts) if (lower.endsWith(ext)) return true;
        return false;
    }

    private boolean isDuplicateDownload(long accountId, @Nullable String url) {
        if (url == null || url.isEmpty()) return false;
        String scheme = schemeOf(url);
        if (!"http".equals(scheme) && !"https".equals(scheme)) return false;
        String key = accountId + "|" + url;
        long now = System.currentTimeMillis();
        Long prev = recentDownloads.get(key);
        boolean dup = prev != null && now - prev < 3000L;
        if (!dup) recentDownloads.put(key, now);
        if (dup) {
            DiagLog.log("[download]", "stage=dedup-hit acct=" + accountId
                    + " ageMs=" + (now - prev) + " url=" + DiagLog.safeUrl(url));
        }
        if (recentDownloads.size() > 64) {
            recentDownloads.entrySet().removeIf(e -> now - e.getValue() > 60000L);
        }
        return dup;
    }

    private static String headerCi(@Nullable Map<String, String> headers, String name) {
        if (headers == null) return null;
        String v = headers.get(name);
        if (v != null) return v;
        for (Map.Entry<String, String> e : headers.entrySet()) {
            if (e.getKey() != null && e.getKey().equalsIgnoreCase(name)) return e.getValue();
        }
        return null;
    }

    private boolean isMainSession(@NonNull GeckoSession s) {
        long accountId = accountOf(s);
        return accountId >= 0 && sessions.get(accountId) == s;
    }

    private final GeckoSession.ContentDelegate contentDelegate =
            new GeckoSession.ContentDelegate() {
                @Override
                public void onTitleChange(@NonNull GeckoSession s, @Nullable String title) {
                    long accountId = accountOf(s);
                    if (accountId >= 0 && isMainSession(s)) {
                        titles.put(accountId, title != null ? title : "");
                    }
                    if (s == activeSession()) host.onGeckoTitle(accountId, title);
                }

                @Override
                public void onFullScreen(@NonNull GeckoSession s, boolean fullScreen) {
                    DiagLog.log("[gecko]", "fullscreen acct=" + accountOf(s) + " on=" + fullScreen);
                    if (accountOf(s) == currentAccountId) host.onGeckoFullScreen(fullScreen);
                }

                @Override
                public void onCloseRequest(@NonNull GeckoSession s) {
                    closePopup(s);
                }

                @Override
                public void onCrash(@NonNull GeckoSession s) {
                    long accountId = accountOf(s);
                    DiagLog.log("[gecko]", "session CRASH acct=" + accountId);
                    host.onSessionCrash(accountId);
                }

                @Override
                public void onKill(@NonNull GeckoSession s) {
                    long accountId = accountOf(s);
                    DiagLog.log("[gecko]", "session KILLED acct=" + accountId);
                    host.onSessionCrash(accountId);
                }

                @Override
                public void onFirstComposite(@NonNull GeckoSession s) {
                    DiagLog.log("[gecko]", "first-composite acct=" + accountOf(s)
                            + " url=" + DiagLog.safeUrl(urls.get(accountOf(s))));
                }

                @Override
                public void onExternalResponse(@NonNull GeckoSession s,
                                               @NonNull WebResponse response) {
                    // 官方推荐路径（GeckoView ContentDelegate 文档/changelog
                    // v82）：onExternalResponse 在 Gecko 无法处理响应
                    // （如下载）时触发，WebResponse.body 即该次请求的
                    // 响应流，直接消费落盘，避免二次请求（重下会丢
                    // 一次性 URL/cookie/POST 语义）。旧版关流重下违背
                    // 此设计，115MB 文件经 WS/一次性链接时必然失败。
                    String uri = response.uri;
                    Map<String, String> headers = response.headers;
                    String cd = headerCi(headers, "content-disposition");
                    String mime = headerCi(headers, "content-type");
                    long length = -1L;
                    try {
                        String cl = headerCi(headers, "content-length");
                        if (cl != null) length = Long.parseLong(cl.trim());
                    } catch (Exception ignored) {
                    }
                    DiagLog.log("[download]", "stage=trigger via=external-response acct="
                            + accountOf(s) + " scheme=" + schemeOf(uri)
                            + " mime=" + mime + " cd=" + (cd != null && !cd.isEmpty())
                            + " length=" + length + " hasBody=" + (response.body != null)
                            + " url=" + DiagLog.safeUrl(uri));
                    if (uri != null && !isDuplicateDownload(accountOf(s), uri)) {
                        host.onExternalDownload(accountOf(s), uri, cd, mime,
                                length, response.body);
                    } else if (response.body != null) {
                        try { response.body.close(); } catch (Exception ignored) {
                        }
                    }
                }
            };

    private final GeckoSession.ProgressDelegate progressDelegate =
            new GeckoSession.ProgressDelegate() {
                @Override
                public void onPageStart(@NonNull GeckoSession s, @NonNull String url) {
                    if (s == activeSession()) host.onGeckoProgress(accountOf(s), 10);
                    DiagLog.log("[gecko]", "page-start acct=" + accountOf(s)
                            + " " + DiagLog.safeUrl(url));
                }

                @Override
                public void onPageStop(@NonNull GeckoSession s, boolean success) {
                    long accountId = accountOf(s);
                    if (s == activeSession()) host.onGeckoProgress(accountId, 100);
                    host.onGeckoPageStop(accountId, success);
                    DiagLog.log("[gecko]", "page-stop acct=" + accountId
                            + " success=" + success + " url=" + DiagLog.safeUrl(urls.get(accountId)));
                }

                @Override
                public void onProgressChange(@NonNull GeckoSession s, int progress) {
                    if (s == activeSession()) host.onGeckoProgress(accountOf(s), progress);
                }

                @Override
                public void onSecurityChange(@NonNull GeckoSession s,
                                             @NonNull GeckoSession.ProgressDelegate.SecurityInformation info) {
                    DiagLog.log("[gecko]", "security host=" + DiagLog.sanitize(info.host)
                            + " secure=" + info.isSecure + " mode=" + info.securityMode);
                }
            };

    private final GeckoSession.PromptDelegate promptDelegate =
            new GeckoSession.PromptDelegate() {
                @Nullable
                @Override
                public GeckoResult<GeckoSession.PromptDelegate.PromptResponse> onFilePrompt(
                        @NonNull GeckoSession s,
                        @NonNull GeckoSession.PromptDelegate.FilePrompt prompt) {
                    long accountId = accountOf(s);
                    String mime = FileChooserHelper.resolveChooserMimeType(prompt.mimeTypes);
                    DiagLog.log("[fileprompt]", "acct=" + accountId + " type=" + prompt.type
                            + " capture=" + prompt.capture + " mime=" + mime
                            + " accept=" + (prompt.mimeTypes != null
                            ? String.join(",", prompt.mimeTypes) : "null"));
                    if (pendingFileResult != null) {
                        DiagLog.log("[fileprompt]", "dismiss: previous prompt still pending");
                        return GeckoResult.fromValue(prompt.dismiss());
                    }
                    Intent intent;
                    if (prompt.type != GeckoSession.PromptDelegate.FilePrompt.Type.SINGLE
                            && prompt.type != GeckoSession.PromptDelegate.FilePrompt.Type.MULTIPLE) {
                        intent = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
                    } else {
                        // 与 WebView 版一致走 GET_CONTENT 聚合选择器。
                        // 切勿把 prompt.mimeTypes 原样塞 EXTRA_MIME_TYPES：
                        // accept 里常含 .pdf/.docx 等后缀而非 MIME，系统
                        // 选择器会把文件全置灰（图二无法添加根因之一）。
                        Intent content = new Intent(Intent.ACTION_GET_CONTENT);
                        content.addCategory(Intent.CATEGORY_OPENABLE);
                        content.setType(mime);
                        content.putExtra(Intent.EXTRA_ALLOW_MULTIPLE,
                                prompt.type == GeckoSession.PromptDelegate.FilePrompt.Type.MULTIPLE);
                        content.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                        intent = Intent.createChooser(content, "选择文件");
                    }
                    GeckoResult<GeckoSession.PromptDelegate.PromptResponse> result = new GeckoResult<>();
                    pendingFileResult = result;
                    pendingFilePrompt = prompt;
                    try {
                        activity.startActivityForResult(intent, REQ_GECKO_FILE);
                    } catch (Exception e) {
                        DiagLog.log("[fileprompt]", "chooser FAILED " + e.getClass().getSimpleName()
                                + ", fallback OPEN_DOCUMENT");
                        try {
                            Intent doc = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                            doc.addCategory(Intent.CATEGORY_OPENABLE);
                            doc.setType(mime);
                            doc.putExtra(Intent.EXTRA_ALLOW_MULTIPLE,
                                    prompt.type == GeckoSession.PromptDelegate.FilePrompt.Type.MULTIPLE);
                            doc.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                            activity.startActivityForResult(doc, REQ_GECKO_FILE);
                        } catch (Exception e2) {
                            pendingFileResult = null;
                            pendingFilePrompt = null;
                            DiagLog.log("[fileprompt]", "fallback FAILED " + e2.getClass().getSimpleName());
                            return GeckoResult.fromValue(prompt.dismiss());
                        }
                    }
                    return result;
                }

                @Nullable
                @Override
                public GeckoResult<GeckoSession.PromptDelegate.PromptResponse> onPopupPrompt(
                        @NonNull GeckoSession s,
                        @NonNull GeckoSession.PromptDelegate.PopupPrompt prompt) {
                    return GeckoResult.fromValue(prompt.confirm(AllowOrDeny.ALLOW));
                }
            };

    private final GeckoSession.PermissionDelegate permissionDelegate =
            new GeckoSession.PermissionDelegate() {
                @Override
                public void onAndroidPermissionsRequest(@NonNull GeckoSession s,
                                                        @Nullable String[] permissions,
                                                        @NonNull Callback callback) {
                    List<String> missing = new ArrayList<>();
                    if (permissions != null) {
                        for (String p : permissions) {
                            if (p != null && ContextCompat.checkSelfPermission(activity, p)
                                    != PackageManager.PERMISSION_GRANTED) {
                                missing.add(p);
                            }
                        }
                    }
                    if (missing.isEmpty()) {
                        callback.grant();
                        return;
                    }
                    pendingAndroidPermCallback = callback;
                    ActivityCompat.requestPermissions(activity,
                            missing.toArray(new String[0]), REQ_GECKO_ANDROID_PERM);
                    DiagLog.log("[gecko]", "android-perm request " + String.join(",", missing));
                }

                @Nullable
                @Override
                public GeckoResult<Integer> onContentPermissionRequest(
                        @NonNull GeckoSession s, @NonNull ContentPermission perm) {
                    boolean allow = perm.permission == PERMISSION_PERSISTENT_STORAGE
                            || perm.permission == PERMISSION_AUTOPLAY_INAUDIBLE
                            || perm.permission == PERMISSION_AUTOPLAY_AUDIBLE
                            || perm.permission == PERMISSION_STORAGE_ACCESS;
                    DiagLog.log("[gecko]", "content-perm type=" + perm.permission
                            + " allow=" + allow + " uri=" + DiagLog.safeUrl(perm.uri));
                    return GeckoResult.fromValue(allow
                            ? ContentPermission.VALUE_ALLOW : ContentPermission.VALUE_DENY);
                }

                @Override
                public void onMediaPermissionRequest(@NonNull GeckoSession s,
                                                     @NonNull String uri,
                                                     @Nullable MediaSource[] video,
                                                     @Nullable MediaSource[] audio,
                                                     @NonNull MediaCallback callback) {
                    boolean needVideo = video != null && video.length > 0;
                    boolean needAudio = audio != null && audio.length > 0;
                    boolean videoOk = !needVideo || ContextCompat.checkSelfPermission(
                            activity, android.Manifest.permission.CAMERA)
                            == PackageManager.PERMISSION_GRANTED;
                    boolean audioOk = !needAudio || ContextCompat.checkSelfPermission(
                            activity, android.Manifest.permission.RECORD_AUDIO)
                            == PackageManager.PERMISSION_GRANTED;
                    String hostName = "";
                    try { hostName = Uri.parse(uri).getHost(); } catch (Exception ignored) {}
                    boolean trusted = hostName != null && (hostName.equals("muse.ai")
                            || hostName.endsWith(".muse.ai") || hostName.equals("meta.ai")
                            || hostName.endsWith(".meta.ai"));
                    if (!trusted) {
                        DiagLog.log("[voice-gecko]", "page-media REJECT untrusted origin="
                                + DiagLog.safeUrl(uri));
                        callback.reject();
                        return;
                    }
                    DiagLog.log("[voice-gecko]", "page-media acct=" + accountOf(s)
                            + " video=" + needVideo + "/" + videoOk
                            + " audio=" + needAudio + "/" + audioOk
                            + " uri=" + DiagLog.safeUrl(uri));
                    if (!needVideo && !needAudio) {
                        callback.reject();
                        return;
                    }
                    if (videoOk && audioOk) {
                        callback.grant(needVideo ? video[0] : null, needAudio ? audio[0] : null);
                        return;
                    }
                    // 缺 Android 权限时先申请再 grant（旧版直接 reject，
                    // 首次通话必失败且不弹系统授权）。
                    if (pendingMediaCallback != null) {
                        callback.reject();
                        return;
                    }
                    pendingMediaCallback = callback;
                    pendingMediaVideo = video;
                    pendingMediaAudio = audio;
                    List<String> missing = new ArrayList<>();
                    if (!videoOk) missing.add(android.Manifest.permission.CAMERA);
                    if (!audioOk) missing.add(android.Manifest.permission.RECORD_AUDIO);
                    ActivityCompat.requestPermissions(activity,
                            missing.toArray(new String[0]), REQ_GECKO_MEDIA_PERM);
                    DiagLog.log("[voice-gecko]", "page-media requesting " + String.join(",", missing));
                }
            };

    private void closePopup(@NonNull GeckoSession s) {
        long accountId = accountOf(s);
        List<GeckoSession> stack = popups.get(accountId);
        if (stack == null || !stack.remove(s)) return;
        contentPorts.remove(s);
        sessionAccount.remove(s);
        closeQuietly(s);
        if (accountId == currentAccountId) {
            GeckoSession next = activeSession();
            if (next != null) showSession(next);
        }
        DiagLog.log("[gecko]", "popup closed acct=" + accountId + " depth=" + stack.size());
    }

    // ---------- 导航 ----------

    public boolean handleBack() {
        GeckoSession active = activeSession();
        if (active == null) return false;
        if (canGoBack) {
            active.goBack();
            return true;
        }
        List<GeckoSession> stack = popups.get(currentAccountId);
        if (stack != null && !stack.isEmpty()) {
            closePopup(active);
            return true;
        }
        return false;
    }

    public boolean canGoBack() {
        List<GeckoSession> stack = popups.get(currentAccountId);
        return canGoBack || (stack != null && !stack.isEmpty());
    }

    public boolean canGoForward() {
        return canGoForward;
    }

    public void goForward() {
        GeckoSession active = activeSession();
        if (active != null && canGoForward) active.goForward();
    }

    public void reload() {
        GeckoSession active = activeSession();
        if (active != null) active.reload();
    }

    public void loadUri(long accountId, @NonNull String url) {
        GeckoSession s = sessions.get(accountId);
        if (s != null) s.loadUri(url);
    }

    /** gecko44: 刷新指定账号窗口（保留其登录态/cookie，仅重建页面与连接）。 */
    public void reloadAccount(long accountId) {
        GeckoSession s = sessions.get(accountId);
        if (s == null) {
            DiagLog.log("[netmon]", "action=reload-window dropped acct=" + accountId + " reason=no-session");
            return;
        }
        try {
            s.reload();
            DiagLog.log("[netmon]", "action=reload-window sent acct=" + accountId);
        } catch (Exception e) {
            DiagLog.log("[netmon]", "action=reload-window FAILED acct=" + accountId + " "
                    + e.getClass().getSimpleName());
        }
    }

    /** gecko43: 让指定账号页面的页面世界关闭并重建所有 WebSocket（上行卡住自动恢复用）。 */
    public void netReset(long accountId, @NonNull String reason) {
        GeckoSession s = sessions.get(accountId);
        WebExtension.Port port = s != null ? contentPorts.get(s) : null;
        if (port == null) {
            DiagLog.log("[netmon]", "action=net-reset dropped acct=" + accountId + " reason=no-port");
            return;
        }
        try {
            JSONObject msg = new JSONObject();
            msg.put("type", "net-control");
            msg.put("action", "reset-ws");
            msg.put("reason", reason == null ? "" : reason);
            port.postMessage(msg);
            DiagLog.log("[netmon]", "action=net-reset sent acct=" + accountId + " reason=" + reason);
        } catch (Exception e) {
            DiagLog.log("[netmon]", "action=net-reset FAILED acct=" + accountId + " "
                    + e.getClass().getSimpleName());
        }
    }

    public void setActive(long accountId, boolean active) {
        if (keepAllAlive && !active) {
            DiagLog.log("[keepalive]", "intercept setActive=false acct=" + accountId
                    + " sessions=" + sessions.size());
            return;
        }
        GeckoSession s = sessions.get(accountId);
        if (s != null) {
            // gecko23: 真窗口挂载中的 session 保持 active 实时渲染，
            // 后台 onPause 的 setActive(false) 不得冻结左栏真窗口。
            if (!active && isTrueWindowMounted(accountId)) {
                DiagLog.log("[truewindow]", "keep-active acct=" + accountId
                        + " reason=truewindow-mounted current=" + currentAccountId);
                return;
            }
            s.setActive(active);
            sessionActiveState.put(accountId, active);
            DiagLog.log("[session]", "acct=" + accountId + " active=" + active
                    + " current=" + (accountId == currentAccountId)
                    + " sessions=" + sessions.size() + "/" + maxAliveSessions);
        }
    }

    /** 动态提高常驻上限（L3 保活时 MainActivity 调用），只升不降防误驱逐。 */
    public void ensureMaxAliveSessions(int minCapacity) {
        if (minCapacity > maxAliveSessions) {
            maxAliveSessions = minCapacity;
            sessions.setMaxAlive(minCapacity);
            DiagLog.log("[switch]", "capacity raised to " + maxAliveSessions);
        }
    }

    public int maxAliveSessions() {
        return maxAliveSessions;
    }

    public int sessionCount() {
        return sessions.size();
    }

    /** L3 全后台保活：全部存活 session 保持 active，定时器/扫描不被节流。 */
    public void keepAliveAllSessions(String reason) {
        int n = 0;
        for (Map.Entry<Long, GeckoSession> en : sessions.snapshot().entrySet()) {
            en.getValue().setActive(true);
            sessionActiveState.put(en.getKey(), true);
            n++;
        }
        DiagLog.log("[keepalive]", "keepAliveAll reason=" + reason + " sessions=" + n
                + " keepAllAlive=" + keepAllAlive);
        DiagLog.log("[session]", "keepAliveAll reason=" + reason + " sessions=" + n
                + "/" + maxAliveSessions + " current=" + currentAccountId
                + " level=L" + autoApproveLevel);
    }

    private Set<Long> allSessionIdsProtected() {
        return new java.util.HashSet<>(sessions.snapshot().keySet());
    }

    /** 强制保活开关：开则容量放开到账号数、全部 session active、不驱逐。 */
    public void setKeepAllAlive(boolean enabled, int accountCount) {
        keepAllAlive = enabled;
        if (enabled) {
            ensureMaxAliveSessions(Math.max(accountCount, sessions.size() + 1));
            keepAliveAllSessions("keepalive-on");
        }
        DiagLog.log("[keepalive]", "toggle enabled=" + enabled + " sessions=" + sessions.size()
                + "/" + maxAliveSessions + " accounts=" + accountCount);
    }

    public boolean isKeepAllAlive() {
        return keepAllAlive;
    }

    public GeckoView view() {
        return view;
    }

    /** dataUrl 解码：只收 jpeg/png base64，限长并按 bounds 降采样，
     *  避免异常大图在消息线程 OOM。captureTab 与 DOM 预览共用。 */
    private static Bitmap decodeCaptureDataUrl(String dataUrl) {
        if (dataUrl == null || dataUrl.length() > 10_000_000) return null;
        int comma = dataUrl.indexOf(',');
        if (comma <= 0) return null;
        String header = dataUrl.substring(0, comma).toLowerCase(java.util.Locale.ROOT);
        if (!header.startsWith("data:image/jpeg;base64")
                && !header.startsWith("data:image/jpg;base64")
                && !header.startsWith("data:image/png;base64")) return null;
        byte[] bytes = Base64.decode(dataUrl.substring(comma + 1), Base64.DEFAULT);
        if (bytes.length == 0 || bytes.length > 8_000_000) return null;
        BitmapFactory.Options bounds = new BitmapFactory.Options();
        bounds.inJustDecodeBounds = true;
        BitmapFactory.decodeByteArray(bytes, 0, bytes.length, bounds);
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null;
        BitmapFactory.Options opts = new BitmapFactory.Options();
        int sample = 1;
        while (bounds.outWidth / sample > 1600 || bounds.outHeight / sample > 1600) {
            sample *= 2;
        }
        opts.inSampleSize = sample;
        return BitmapFactory.decodeByteArray(bytes, 0, bytes.length, opts);
    }

    /**
     * 抓当前可见 session 一帧作账号小窗预览。官方 API GeckoView.capturePixels()
     * 只能抓当前显示 session；不 loadUri/不 setActive/不改 focus。
     */
    public void captureCurrentPreview(@NonNull BiConsumer<Bitmap, String> onOk,
                                      @NonNull Consumer<String> onFail) {
        long acct = currentAccountId;
        if (acct < 0 || sessions.get(acct) == null) {
            DiagLog.log("[preview]", "capture FAILED reason=no-current-session acct=" + acct);
            onFail.accept("no-current-session");
            return;
        }
        try {
            view.capturePixels().accept(
                    bmp -> {
                        if (bmp == null || bmp.getWidth() <= 0 || bmp.getHeight() <= 0) {
                            DiagLog.log("[preview]", "capture FAILED reason=empty-bitmap acct=" + acct);
                            onFail.accept("empty-bitmap");
                            return;
                        }
                        DiagLog.log("[realtime]", "capture ok acct=" + acct
                                + " source=capturePixels size=" + bmp.getWidth()
                                + "x" + bmp.getHeight() + " current=" + currentAccountId
                                + " sessionMounted=no focusChanged=no");
                        onOk.accept(bmp, "capturePixels");
                    },
                    err -> {
                        String reason = err != null ? err.getClass().getSimpleName() : "null";
                        DiagLog.log("[preview]", "capture FAILED reason=" + reason + " acct=" + acct);
                        onFail.accept(reason);
                    });
        } catch (Exception e) {
            DiagLog.log("[preview]", "capture FAILED reason=" + e.getClass().getSimpleName()
                    + " acct=" + acct);
            onFail.accept(e.getClass().getSimpleName());
        }
    }

    /**
     * gecko22: 抓任意已开账号一帧（全账号实时小窗）。
     * 当前账号走主 GeckoView.capturePixels；后台账号只经扩展
     * tabs.captureTab（content 请求 background 抓 sender.tab），
     * captureTab 全失败由 content 生成 DOM 预览卡，再失败静态帧。
     * 本路径绝不 setSession/releaseSession 后台 session，绝不改
     * currentAccountId/focus，绝不隐藏 view 轮换。
     */
    public void captureAccountPreview(long accountId,
                                      @NonNull BiConsumer<Bitmap, String> onOk,
                                      @NonNull Consumer<String> onFail) {
        if (accountId == currentAccountId) {
            captureCurrentPreview(onOk, onFail);
            return;
        }
        GeckoSession s = sessions.get(accountId);
        if (s == null) {
            DiagLog.log("[realtime]", "capture acct=" + accountId
                    + " fail reason=no-session current=" + currentAccountId
                    + " sessionMounted=no focusChanged=no");
            onFail.accept("no-session-static");
            return;
        }
        WebExtension.Port port = contentPorts.get(s);
        if (port == null) {
            DiagLog.log("[realtime]", "capture acct=" + accountId
                    + " captureTab skipped reason=no-content-port fallback=static"
                    + " current=" + currentAccountId
                    + " sessionMounted=no focusChanged=no");
            onFail.accept("no-content-port-static");
            return;
        }
        long id = evalSeq.getAndIncrement();
        PendingCapture pc = new PendingCapture(accountId, onOk, onFail);
        pendingCaptures.put(id, pc);
        // background 三级重试上限约 2.8s，content DOM 降级再留余量；
        // 旧 900ms 会在重试/DOM 完成前先判静态帧。
        mainHandler.postDelayed(() -> {
            PendingCapture p = pendingCaptures.remove(id);
            if (p != null && !p.done) {
                p.done = true;
                DiagLog.log("[realtime]", "capture timeout acct=" + accountId
                        + " id=" + id + " timeoutMs=4200 fallback=static current="
                        + currentAccountId + " sessionMounted=no focusChanged=no");
                onFail.accept("capture-timeout-static");
            }
        }, 4200L);
        try {
            JSONObject msg = new JSONObject();
            msg.put("type", "capture-preview");
            msg.put("id", id);
            msg.put("accountId", accountId);
            port.postMessage(msg);
            DiagLog.log("[realtime]", "captureTab req acct=" + accountId + " id=" + id
                    + " current=" + currentAccountId + " focus=" + view.hasFocus()
                    + " sessionMounted=no");
        } catch (Exception e) {
            pendingCaptures.remove(id);
            DiagLog.log("[realtime]", "captureTab dispatch FAILED acct=" + accountId
                    + " " + e.getClass().getSimpleName() + " fallback=static"
                    + " current=" + currentAccountId + " sessionMounted=no");
            onFail.accept("dispatch-static-" + e.getClass().getSimpleName());
        }
    }

    // ---------- Activity 转发 ----------

    public boolean onActivityResult(int requestCode, int resultCode, @Nullable Intent data) {
        if (requestCode != REQ_GECKO_FILE) return false;
        GeckoResult<GeckoSession.PromptDelegate.PromptResponse> result = pendingFileResult;
        GeckoSession.PromptDelegate.FilePrompt prompt = pendingFilePrompt;
        pendingFileResult = null;
        pendingFilePrompt = null;
        if (result == null || prompt == null) {
            DiagLog.log("[fileprompt]", "result with no pending prompt code=" + resultCode);
            return true;
        }
        List<Uri> uris = new ArrayList<>();
        if (resultCode == Activity.RESULT_OK && data != null) {
            if (data.getData() != null) uris.add(data.getData());
            ClipData clip = data.getClipData();
            if (clip != null) {
                for (int i = 0; i < clip.getItemCount(); i++) {
                    Uri u = clip.getItemAt(i).getUri();
                    if (u != null && !uris.contains(u)) uris.add(u);
                }
            }
        }
        DiagLog.log("[fileprompt]", "result code=" + resultCode + " count=" + uris.size());
        if (uris.isEmpty()) {
            if (!prompt.isComplete()) result.complete(prompt.dismiss());
            return true;
        }
        // Gecko 对 content://com.android.providers.* 等 Uri 支持不完整
        // （选了文件却添加不上），先复制到应用缓存再以 file:// confirm，
        // 保留原始文件名/后缀供页面识别类型。
        ioExecutor.execute(() -> {
            List<Uri> local = new ArrayList<>();
            for (Uri u : uris) {
                Uri copied = copyToUploadCache(u);
                local.add(copied != null ? copied : u);
            }
            mainHandler.post(() -> {
                if (prompt.isComplete()) {
                    DiagLog.log("[fileprompt]", "prompt already complete, skip confirm");
                    return;
                }
                try {
                    if (local.size() == 1) {
                        result.complete(prompt.confirm(activity.getApplicationContext(), local.get(0)));
                    } else {
                        result.complete(prompt.confirm(activity.getApplicationContext(),
                                local.toArray(new Uri[0])));
                    }
                    DiagLog.log("[fileprompt]", "confirm count=" + local.size()
                            + " scheme=" + local.get(0).getScheme());
                } catch (Exception e) {
                    DiagLog.log("[fileprompt]", "confirm FAILED " + e.getClass().getSimpleName()
                            + ": " + DiagLog.sanitize(String.valueOf(e.getMessage())));
                    try {
                        result.complete(prompt.dismiss());
                    } catch (Exception ignored) {
                    }
                }
            });
        });
        return true;
    }

    /** 把选择器 Uri 复制到 cache/gecko-upload，返回 file:// Uri；失败回 null。 */
    @Nullable
    private Uri copyToUploadCache(@NonNull Uri src) {
        if ("file".equals(src.getScheme())) return src;
        ContentResolver resolver = activity.getContentResolver();
        String name = null;
        try (Cursor c = resolver.query(src, null, null, null, null)) {
            if (c != null && c.moveToFirst()) {
                int idx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (idx >= 0) name = c.getString(idx);
            }
        } catch (Exception ignored) {
        }
        if (name == null || name.trim().isEmpty()) {
            name = src.getLastPathSegment();
        }
        if (name == null || name.trim().isEmpty()) name = "upload.bin";
        name = name.replaceAll("[\\\\/:*?\"<>|]", "_");
        try {
            File dir = new File(activity.getCacheDir(), "gecko-upload");
            if (!dir.exists() && !dir.mkdirs()) return null;
            File out = new File(dir, System.currentTimeMillis() + "-" + name);
            long total = 0L;
            try (InputStream in = resolver.openInputStream(src);
                 OutputStream os = new FileOutputStream(out)) {
                if (in == null) return null;
                byte[] buf = new byte[64 * 1024];
                int n;
                while ((n = in.read(buf)) > 0) {
                    os.write(buf, 0, n);
                    total += n;
                }
            }
            DiagLog.log("[fileprompt]", "copied name=" + name + " bytes=" + total);
            return Uri.fromFile(out);
        } catch (Exception e) {
            DiagLog.log("[fileprompt]", "copy FAILED name=" + name + " "
                    + e.getClass().getSimpleName());
            return null;
        }
    }

    public boolean onRequestPermissionsResult(int requestCode,
                                              @NonNull String[] permissions,
                                              @NonNull int[] grantResults) {
        if (requestCode == REQ_GECKO_MEDIA_PERM) {
            GeckoSession.PermissionDelegate.MediaCallback cb = pendingMediaCallback;
            GeckoSession.PermissionDelegate.MediaSource[] v = pendingMediaVideo;
            GeckoSession.PermissionDelegate.MediaSource[] a = pendingMediaAudio;
            pendingMediaCallback = null;
            pendingMediaVideo = null;
            pendingMediaAudio = null;
            if (cb == null) return true;
            boolean needVideo = v != null && v.length > 0;
            boolean needAudio = a != null && a.length > 0;
            boolean videoOk = !needVideo || ContextCompat.checkSelfPermission(
                    activity, android.Manifest.permission.CAMERA)
                    == PackageManager.PERMISSION_GRANTED;
            boolean audioOk = !needAudio || ContextCompat.checkSelfPermission(
                    activity, android.Manifest.permission.RECORD_AUDIO)
                    == PackageManager.PERMISSION_GRANTED;
            DiagLog.log("[voice-gecko]", "page-media perm result videoOk=" + videoOk
                    + " audioOk=" + audioOk);
            if (videoOk && audioOk) cb.grant(needVideo ? v[0] : null, needAudio ? a[0] : null);
            else cb.reject();
            return true;
        }
        if (requestCode != REQ_GECKO_ANDROID_PERM) return false;
        GeckoSession.PermissionDelegate.Callback callback = pendingAndroidPermCallback;
        pendingAndroidPermCallback = null;
        if (callback == null) return true;
        boolean allGranted = grantResults.length > 0;
        for (int r : grantResults) {
            if (r != PackageManager.PERMISSION_GRANTED) allGranted = false;
        }
        DiagLog.log("[gecko]", "android-perm result granted=" + allGranted);
        if (allGranted) callback.grant();
        else callback.reject();
        return true;
    }

    public void destroy() {
        for (Map.Entry<Long, GeckoSession> e : new LinkedHashMap<>(sessions.snapshot()).entrySet()) {
            closeSessionTree(e.getKey(), e.getValue());
            sessions.remove(e.getKey());
        }
        try {
            view.releaseSession();
        } catch (Exception ignored) {
        }
        if (pendingFileResult != null && pendingFilePrompt != null
                && !pendingFilePrompt.isComplete()) {
            pendingFileResult.complete(pendingFilePrompt.dismiss());
        }
        pendingFileResult = null;
        pendingFilePrompt = null;
        pendingAndroidPermCallback = null;
        ioExecutor.shutdownNow();
        DiagLog.log("[switch]", "engine-destroy source=activity-destroy sessions=0"
                + " current=" + currentAccountId);
        DiagLog.log("[gecko]", "engine destroyed (runtime kept)");
    }
}

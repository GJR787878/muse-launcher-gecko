package com.seekstars.muselauncher;

import android.app.Activity;
import android.app.ActivityManager;
import android.content.Context;
import android.content.pm.PackageInfo;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.ProxyInfo;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.os.StatFs;
import android.webkit.WebView;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.function.Consumer;
import java.util.regex.Pattern;

/**
 * 诊断日志（诊断版新增）：持续收集 WebView console / 错误 / 加载耗时 / 渲染崩溃等事件
 * 到应用私有目录 diag/diag.log（2MB 轮转），导出时附带设备/WebView/网络/内存快照与
 * 当前页面 JS 探针（WebGL、IndexedDB、Cache Storage、WebRTC ICE、跨站 iframe）。
 * 脱敏：不记录 Cookie、token、账号邮箱、页面正文；URL 只保留 scheme+host+path，
 * console 消息中的邮箱与 token/cookie/password 等键值会被打码。
 */
public final class DiagLog {

    private static final long MAX_BYTES = 2L * 1024 * 1024;
    private static final Pattern EMAIL =
            Pattern.compile("[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}");
    private static final Pattern SECRET_KV = Pattern.compile(
            "(?i)(token|cookie|authorization|password|passwd|secret|api[_-]?key|session)"
                    + "(\\s*[:=]\\s*|\\s+)(\\S+)");
    private static final Pattern BEARER =
            Pattern.compile("(?i)bearer\\s+[A-Za-z0-9._~+/=-]+");
    private static final Pattern URL_QUERY =
            Pattern.compile("(https?://[^\\s\"'<>]+?)[?#][^\\s\"'<>]*");

    private static File logFile;
    private static final SimpleDateFormat TS =
            new SimpleDateFormat("yyyy-MM-dd HH:mm:ss.SSS", Locale.US);

    private DiagLog() {
    }

    public static synchronized void init(Context ctx) {
        if (logFile != null) return;
        try {
            File dir = new File(ctx.getFilesDir(), "diag");
            //noinspection ResultOfMethodCallIgnored
            dir.mkdirs();
            logFile = new File(dir, "diag.log");
        } catch (Exception ignored) {
            logFile = null;
        }
    }

    /** 脱敏：打码邮箱、密钥键值、Bearer，并去掉 URL 的 query/fragment。 */
    public static String sanitize(String s) {
        if (s == null) return "";
        String out = URL_QUERY.matcher(s).replaceAll("$1");
        out = EMAIL.matcher(out).replaceAll("<email>");
        out = BEARER.matcher(out).replaceAll("Bearer <redacted>");
        out = SECRET_KV.matcher(out).replaceAll("$1$2<redacted>");
        if (out.length() > 2000) out = out.substring(0, 2000) + "…<truncated>";
        return out.replace('\n', ' ').replace('\r', ' ');
    }

    /** URL 只保留 scheme+host+path（去 query/fragment 与用户信息）。 */
    public static String safeUrl(String url) {
        if (url == null || url.isEmpty()) return "";
        try {
            Uri u = Uri.parse(url);
            String scheme = u.getScheme() == null ? "" : u.getScheme();
            if (!"http".equalsIgnoreCase(scheme) && !"https".equalsIgnoreCase(scheme)
                    && !"ws".equalsIgnoreCase(scheme) && !"wss".equalsIgnoreCase(scheme)) {
                return scheme + ":";
            }
            return scheme + "://" + u.getHost()
                    + (u.getPort() > 0 ? ":" + u.getPort() : "")
                    + (u.getPath() == null ? "" : u.getPath());
        } catch (Exception e) {
            return sanitize(url);
        }
    }

    public static void log(String tag, String msg) {
        File f = logFile;
        if (f == null) return;
        String line = TS.format(new Date()) + " [" + tag + "] " + sanitize(msg) + "\n";
        synchronized (DiagLog.class) {
            try {
                if (f.exists() && f.length() > MAX_BYTES) {
                    File old = new File(f.getParentFile(), "diag.log.1");
                    //noinspection ResultOfMethodCallIgnored
                    old.delete();
                    //noinspection ResultOfMethodCallIgnored
                    f.renameTo(old);
                }
                try (FileOutputStream os = new FileOutputStream(f, true)) {
                    os.write(line.getBytes(StandardCharsets.UTF_8));
                }
            } catch (Exception ignored) {
            }
        }
    }

    /** 设备 / WebView / 网络 / 内存快照（不含账号与凭据信息）。 */
    public static String snapshot(Context ctx, String extra) {
        StringBuilder sb = new StringBuilder();
        sb.append("=== Muse Launcher 诊断日志 ===\n");
        sb.append("exported_at=").append(TS.format(new Date())).append('\n');
        try {
            PackageInfo pi = ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0);
            sb.append("app=").append(ctx.getPackageName())
                    .append(" version=").append(pi.versionName)
                    .append(" (").append(pi.getLongVersionCode()).append(")\n");
        } catch (Exception ignored) {
        }
        sb.append("device=").append(Build.MANUFACTURER).append(' ').append(Build.MODEL)
                .append(" brand=").append(Build.BRAND)
                .append(" device_codename=").append(Build.DEVICE).append('\n');
        sb.append("android=").append(Build.VERSION.RELEASE)
                .append(" sdk=").append(Build.VERSION.SDK_INT)
                .append(" build=").append(Build.DISPLAY).append('\n');
        try {
            PackageInfo wv = WebView.getCurrentWebViewPackage();
            if (wv != null) {
                sb.append("webview_package=").append(wv.packageName)
                        .append(" webview_version=").append(wv.versionName).append('\n');
            } else {
                sb.append("webview_package=unknown\n");
            }
        } catch (Exception e) {
            sb.append("webview_package=error:").append(e.getClass().getSimpleName()).append('\n');
        }
        try {
            ActivityManager am = (ActivityManager) ctx.getSystemService(Context.ACTIVITY_SERVICE);
            ActivityManager.MemoryInfo mi = new ActivityManager.MemoryInfo();
            am.getMemoryInfo(mi);
            Runtime rt = Runtime.getRuntime();
            sb.append("memory_total_mb=").append(mi.totalMem / 1048576)
                    .append(" avail_mb=").append(mi.availMem / 1048576)
                    .append(" low=").append(mi.lowMemory)
                    .append(" heap_max_mb=").append(rt.maxMemory() / 1048576)
                    .append(" heap_used_mb=")
                    .append((rt.totalMemory() - rt.freeMemory()) / 1048576).append('\n');
            sb.append("memory_class_mb=").append(am.getMemoryClass())
                    .append(" large_memory_class_mb=").append(am.getLargeMemoryClass())
                    .append(" low_ram_device=").append(am.isLowRamDevice()).append('\n');
        } catch (Exception ignored) {
        }
        try {
            StatFs fs = new StatFs(Environment.getDataDirectory().getPath());
            sb.append("storage_data_avail_mb=").append(fs.getAvailableBytes() / 1048576)
                    .append(" total_mb=").append(fs.getTotalBytes() / 1048576).append('\n');
        } catch (Exception ignored) {
        }
        sb.append(networkSummary(ctx));
        if (extra != null && !extra.isEmpty()) sb.append(extra).append('\n');
        return sb.toString();
    }

    private static String networkSummary(Context ctx) {
        StringBuilder sb = new StringBuilder();
        try {
            ConnectivityManager cm =
                    (ConnectivityManager) ctx.getSystemService(Context.CONNECTIVITY_SERVICE);
            Network net = cm.getActiveNetwork();
            NetworkCapabilities caps = net != null ? cm.getNetworkCapabilities(net) : null;
            if (caps == null) {
                sb.append("network=none\n");
            } else {
                sb.append("network transports=");
                if (caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) sb.append("wifi ");
                if (caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)) sb.append("cellular ");
                if (caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) sb.append("vpn ");
                if (caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)) sb.append("ethernet ");
                sb.append("internet=").append(caps.hasCapability(
                                NetworkCapabilities.NET_CAPABILITY_INTERNET))
                        .append(" validated=").append(caps.hasCapability(
                                NetworkCapabilities.NET_CAPABILITY_VALIDATED))
                        .append(" metered=").append(!caps.hasCapability(
                                NetworkCapabilities.NET_CAPABILITY_NOT_METERED))
                        .append(" down_kbps=").append(caps.getLinkDownstreamBandwidthKbps())
                        .append(" up_kbps=").append(caps.getLinkUpstreamBandwidthKbps())
                        .append('\n');
            }
            ProxyInfo proxy = cm.getDefaultProxy();
            sb.append("system_proxy=").append(proxy == null ? "none"
                    : "present(port=" + proxy.getPort() + ")").append('\n');
        } catch (Exception e) {
            sb.append("network=error:").append(e.getClass().getSimpleName()).append('\n');
        }
        sb.append("all_files_access=").append(Environment.isExternalStorageManager()).append('\n');
        return sb.toString();
    }

    /**
     * JS 探针：WebGL / IndexedDB / Cache Storage / WebRTC ICE / iframe 构成。
     * 结果写到 window.__diagProbe，native 侧轮询读取（evaluateJavascript 不等待 Promise）。
     * 只回传能力与状态，不回传页面正文、Cookie 或存储内容。
     */
    static final String PROBE_SCRIPT =
            "(function(){try{"
            + "var R={startedAt:Date.now()};window.__diagProbe=null;"
            + "R.ua=navigator.userAgent;R.platform=navigator.platform||'';"
            + "R.online=navigator.onLine;R.lang=navigator.language||'';"
            + "R.cores=navigator.hardwareConcurrency||0;"
            + "R.deviceMemory=navigator.deviceMemory||0;"
            + "R.origin=location.origin;R.visibility=document.visibilityState;"
            + "try{var c=navigator.connection;if(c)R.net={type:c.type||'',effective:c.effectiveType||'',downlink:c.downlink||0,rtt:c.rtt||0,saveData:!!c.saveData};}catch(e){}"
            + "try{R.swController=!!(navigator.serviceWorker&&navigator.serviceWorker.controller);}catch(e){R.swController='err';}"
            + "try{var fr=[].slice.call(document.querySelectorAll('iframe'));R.iframes=fr.length;"
            + "R.iframeHosts=fr.slice(0,20).map(function(f){try{var u=new URL(f.src||'about:blank',location.href);return u.protocol+'//'+u.host;}catch(e){return 'invalid';}});"
            + "R.crossOriginIframes=fr.filter(function(f){try{return new URL(f.src,location.href).origin!==location.origin;}catch(e){return false;}}).length;"
            + "}catch(e){R.iframes='err:'+e.message;}"
            + "function glInfo(kind){try{var cv=document.createElement('canvas');"
            + "var gl=cv.getContext(kind);if(!gl)return{ok:false};"
            + "var ext=gl.getExtension('WEBGL_debug_renderer_info');"
            + "var out={ok:true,version:gl.getParameter(gl.VERSION),"
            + "renderer:ext?gl.getParameter(ext.UNMASKED_RENDERER_WEBGL):gl.getParameter(gl.RENDERER),"
            + "vendor:ext?gl.getParameter(ext.UNMASKED_VENDOR_WEBGL):gl.getParameter(gl.VENDOR),"
            + "maxTexture:gl.getParameter(gl.MAX_TEXTURE_SIZE)};"
            + "var le=gl.getExtension('WEBGL_lose_context');if(le)le.loseContext();return out;"
            + "}catch(e){return{ok:false,err:String(e&&e.message||e)};}}"
            + "R.webgl1=glInfo('webgl');R.webgl2=glInfo('webgl2');"
            + "var jobs=[];"
            + "jobs.push(new Promise(function(res){try{"
            + "if(!window.indexedDB){R.indexedDB={ok:false,err:'missing'};return res();}"
            + "var rq=indexedDB.open('__diag_probe__',1);"
            + "rq.onupgradeneeded=function(){rq.result.createObjectStore('s');};"
            + "rq.onerror=function(){R.indexedDB={ok:false,err:String(rq.error&&rq.error.name||'error')};res();};"
            + "rq.onsuccess=function(){try{var db=rq.result;"
            + "var tx=db.transaction('s','readwrite');tx.objectStore('s').put('1','k');"
            + "tx.oncomplete=function(){R.indexedDB={ok:true,write:true};db.close();"
            + "indexedDB.deleteDatabase('__diag_probe__');res();};"
            + "tx.onerror=function(){R.indexedDB={ok:false,err:String(tx.error&&tx.error.name||'tx')};db.close();res();};"
            + "}catch(e){R.indexedDB={ok:false,err:String(e&&e.message||e)};res();}};"
            + "}catch(e){R.indexedDB={ok:false,err:String(e&&e.message||e)};res();}}));"
            + "jobs.push(new Promise(function(res){try{"
            + "if(!window.caches){R.cacheStorage={ok:false,err:'missing'};return res();}"
            + "caches.open('__diag_probe__').then(function(cache){"
            + "return cache.put('/__diag_probe__',new Response('1')).then(function(){"
            + "return caches.delete('__diag_probe__');}).then(function(){"
            + "R.cacheStorage={ok:true,write:true};res();});"
            + "}).catch(function(e){R.cacheStorage={ok:false,err:String(e&&e.name||e)};res();});"
            + "}catch(e){R.cacheStorage={ok:false,err:String(e&&e.message||e)};res();}}));"
            + "jobs.push(new Promise(function(res){try{"
            + "if(!(navigator.storage&&navigator.storage.estimate)){R.storageEstimate='missing';return res();}"
            + "navigator.storage.estimate().then(function(e){"
            + "R.storageEstimate={quota:e.quota||0,usage:e.usage||0};res();"
            + "}).catch(function(e){R.storageEstimate='err:'+String(e&&e.name||e);res();});"
            + "}catch(e){R.storageEstimate='err';res();}}));"
            + "jobs.push(new Promise(function(res){try{"
            + "var PC=window.RTCPeerConnection||window.webkitRTCPeerConnection;"
            + "if(!PC){R.webrtc={ok:false,err:'missing'};return res();}"
            + "var pc=new PC({iceServers:[{urls:'stun:stun.l.google.com:19302'}]});"
            + "var types={},protos={},count=0,done=false;"
            + "function finish(state){if(done)return;done=true;"
            + "R.webrtc={ok:true,iceState:pc.iceConnectionState,gathering:state,"
            + "candidateCount:count,candidateTypes:types,protocols:protos};"
            + "try{pc.close();}catch(e){}res();}"
            + "pc.onicecandidate=function(ev){if(!ev.candidate){finish('complete');return;}"
            + "count++;var m=/ typ (\\w+)/.exec(ev.candidate.candidate||'');"
            + "var t=m?m[1]:'unknown';types[t]=(types[t]||0)+1;"
            + "var p=(ev.candidate.protocol||'unknown').toLowerCase();protos[p]=(protos[p]||0)+1;};"
            + "pc.onicegatheringstatechange=function(){"
            + "if(pc.iceGatheringState==='complete')finish('complete');};"
            + "pc.createDataChannel('diag');"
            + "pc.createOffer().then(function(o){return pc.setLocalDescription(o);})"
            + ".catch(function(e){R.webrtc={ok:false,err:String(e&&e.name||e)};res();});"
            + "setTimeout(function(){finish(pc.iceGatheringState||'timeout');},4000);"
            + "}catch(e){R.webrtc={ok:false,err:String(e&&e.message||e)};res();}}));"
            // diag6: Worker/WebCodecs/OffscreenCanvas 能力探针
            + "R.worker=typeof Worker;R.sharedWorker=typeof SharedWorker;"
            + "R.offscreenCanvas=typeof OffscreenCanvas;"
            + "R.sharedArrayBuffer=typeof SharedArrayBuffer;"
            + "R.crossOriginIsolated=!!window.crossOriginIsolated;"
            + "R.atomics=typeof Atomics;"
            + "R.videoDecoder=typeof VideoDecoder;R.audioDecoder=typeof AudioDecoder;"
            + "R.videoEncoder=typeof VideoEncoder;R.encodedVideoChunk=typeof EncodedVideoChunk;"
            + "jobs.push(new Promise(function(res){try{"
            + "if(typeof VideoDecoder==='undefined'||!VideoDecoder.isConfigSupported){"
            + "R.webcodecs={ok:false,err:'missing'};return res();}"
            + "var codecs=['avc1.640028','avc1.42E01E','vp8','vp9','av01.0.04M.08'];"
            + "var out={};var pending=codecs.length;"
            + "codecs.forEach(function(c){try{"
            + "VideoDecoder.isConfigSupported({codec:c,codedWidth:1280,codedHeight:720})"
            + ".then(function(r){out[c]=!!(r&&r.supported);if(--pending===0){R.webcodecs=out;res();}})"
            + ".catch(function(e){out[c]='err:'+String(e&&e.name||e);"
            + "if(--pending===0){R.webcodecs=out;res();}});"
            + "}catch(e){out[c]='err';if(--pending===0){R.webcodecs=out;res();}}});"
            + "setTimeout(function(){if(!R.webcodecs){R.webcodecs=out;res();}},3000);"
            + "}catch(e){R.webcodecs={ok:false,err:String(e&&e.message||e)};res();}}));"
            + "Promise.all(jobs).then(function(){R.finishedAt=Date.now();"
            + "window.__diagProbe=JSON.stringify(R);});"
            + "return 'started';}catch(e){window.__diagProbe=JSON.stringify({fatal:String(e&&e.message||e)});return 'fatal';}})()";


    /** Permissions-Policy 等刷屏警告：不落盘（native 侧过滤，JS hook 展开后同样适用）。 */
    public static boolean isNoiseConsole(String msg) {
        if (msg == null) return false;
        String m = msg.toLowerCase(Locale.US);
        return m.contains("permissions-policy")
                || m.contains("permissions policy violation")
                || m.contains("unrecognized feature:");
    }

    private static final java.util.concurrent.atomic.AtomicLong noiseSuppressed =
            new java.util.concurrent.atomic.AtomicLong();

    /** 刷屏警告计数：每抑制 100 条落一条汇总，其余静默。 */
    public static void logNoiseSuppressed() {
        long n = noiseSuppressed.incrementAndGet();
        if (n % 100 == 0) log("console-noise", "suppressed_permissions_policy=" + n);
    }

    // ---- shouldInterceptRequest 请求记录（diag3）----
    // 跨站 iframe（cvm-frame）内的请求 JS hook 抓不到，native 拦截是唯一可见面。
    // 只记 method+host+path（去 query），不记 header/body。重点域名（metaaivm/
    // usercontent/cvm）每次都记（上限内），其余同 host+path 去重计数、每 50 次汇总。
    // 本方法在 WebView 后台线程调用，只做内存计数+异步落盘判断，不阻塞请求。

    private static final int REQ_INTERESTING_CAP = 1000;
    private static final int REQ_DEDUP_MAP_CAP = 2000;
    private static final java.util.Map<String, Integer> reqCounts =
            new java.util.HashMap<>();
    private static int reqInterestingLogged;
    private static long reqTotal;

    /** 云控相关域名：metaaivm / usercontent / cvm。 */
    public static boolean isInterestingRequest(String host, String path) {
        String h = host == null ? "" : host.toLowerCase(Locale.US);
        String p = path == null ? "" : path.toLowerCase(Locale.US);
        return h.contains("metaaivm") || h.contains("usercontent")
                || h.contains("cvm") || p.contains("cvm");
    }

    static String requestKey(String method, String safeUrl) {
        return (method == null ? "?" : method) + " " + safeUrl;
    }

    public static void logRequest(long acct, String method, String url,
                                  boolean mainFrame, boolean redirect) {
        try {
            Uri u = url == null ? null : Uri.parse(url);
            String scheme = u != null && u.getScheme() != null ? u.getScheme() : "";
            if (!"http".equalsIgnoreCase(scheme) && !"https".equalsIgnoreCase(scheme)) {
                return; // data/blob/about 等不记，避免刷屏
            }
            String safe = safeUrl(url);
            boolean interesting = isInterestingRequest(u.getHost(), u.getPath());
            String key = requestKey(method, safe);
            String line = null;
            synchronized (reqCounts) {
                reqTotal++;
                int count = reqCounts.getOrDefault(key, 0) + 1;
                if (reqCounts.size() > REQ_DEDUP_MAP_CAP && !reqCounts.containsKey(key)) {
                    line = "dedup_map_full total=" + reqTotal + " clearing";
                    reqCounts.clear();
                }
                reqCounts.put(key, count);
                if (interesting) {
                    if (reqInterestingLogged < REQ_INTERESTING_CAP) {
                        reqInterestingLogged++;
                        line = "acct=" + acct + " " + key + " main=" + mainFrame
                                + " redirect=" + redirect + " seen=" + count + " *";
                    } else if (count % 50 == 0) {
                        line = "acct=" + acct + " " + key + " seen=" + count
                                + " (interesting cap reached)";
                    }
                } else if (count == 1) {
                    line = "acct=" + acct + " " + key + " main=" + mainFrame
                            + " redirect=" + redirect;
                } else if (count % 50 == 0) {
                    line = "acct=" + acct + " " + key + " seen=" + count;
                }
            }
            if (line != null) log("request", line);
        } catch (Exception ignored) {
        }
    }

    /**
     * JS hook（diag2）：WebSocket / fetch / XHR / console 对象展开。
     * 回传走 console 前缀 __DIAG__（native onConsoleMessage 识别后以 diag-js 落盘），
     * 不新增 JavascriptInterface 暴露面。幂等：window.__diagHookInstalled 防重复注入；
     * onPageStarted 与 onPageFinished 各注入一次，SPA 内导航后 hook 持续有效。
     * 脱敏在 JS 侧先行：URL 只取 protocol+host+path（去 query/token），不记 body/header；
     * console 对象安全 JSON 化（防循环、深度/长度截断、敏感键打码），native sanitize 再兜底。
     * 网络事件限流：每页成功事件最多 300 条，超限后只记失败/4xx/5xx，避免日志被刷爆。
     */
    static final String HOOK_SCRIPT =
            "(function(){try{"
            + "if(window.__diagHookInstalled)return 'already';window.__diagHookInstalled=true;"
            + "var budget={ok:300};"
            + "function safe(u){try{var x=new URL(String(u),location.href);"
            + "return x.protocol+'//'+x.host+x.pathname;}catch(e){return 'invalid-url';}}"
            + "function emit(kind,msg){try{console.info('__DIAG__ '+kind+' '+msg);}catch(e){}}"
            + "function redact(v){return String(v)"
            + ".replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}/g,'<email>')"
            + ".replace(/(token|cookie|authorization|password|passwd|secret|api[_-]?key|session)(\\s*[:=]\\s*|\\s+)\\S+/gi,'$1$2<redacted>')"
            + ".replace(/bearer\\s+[A-Za-z0-9._~+\\/=\\-]+/gi,'Bearer <redacted>')"
            + ".replace(/((?:https?|wss?):\\/\\/[^\\s\"'<>]+?)[?#][^\\s\"'<>]*/g,'$1');}"
            // console 对象展开
            + "function fmt(v,depth,seen){try{"
            + "if(v===null)return 'null';if(v===undefined)return 'undefined';"
            + "var t=typeof v;"
            + "if(t==='string')return v.length>500?v.slice(0,500)+'…':v;"
            + "if(t==='number'||t==='boolean'||t==='bigint')return String(v);"
            + "if(t==='function')return '[function '+(v.name||'anon')+']';"
            + "if(v instanceof Error)return v.name+': '+v.message;"
            + "if(depth>=3)return Array.isArray(v)?'[array len='+v.length+']':'[object]';"
            + "if(seen.indexOf(v)>=0)return '[circular]';seen.push(v);"
            + "var out;"
            + "if(Array.isArray(v)){out='['+v.slice(0,20).map(function(x){return fmt(x,depth+1,seen);}).join(',')"
            + "+(v.length>20?',…len='+v.length:'')+']';}"
            + "else{var ks=[];try{ks=Object.keys(v);}catch(e){}"
            + "out='{'+ks.slice(0,30).map(function(k){"
            + "if(/token|cookie|authorization|password|passwd|secret|api[_-]?key|session|email/i.test(k))"
            + "return JSON.stringify(k)+':\"<redacted>\"';"
            + "var val;try{val=v[k];}catch(e){val='[getter-err]';}"
            + "return JSON.stringify(k)+':'+fmt(val,depth+1,seen);}).join(',')"
            + "+(ks.length>30?',…keys='+ks.length:'')+'}';}"
            + "seen.pop();"
            + "return out.length>1500?out.slice(0,1500)+'…<truncated>':out;"
            + "}catch(e){try{return String(v);}catch(x){return '[unprintable]';}}}"
            + "['log','info','warn','error','debug'].forEach(function(level){try{"
            + "var orig=console[level];if(typeof orig!=='function'||orig.__diagWrapped)return;"
            + "var wrapped=function(){try{"
            + "var a=[].slice.call(arguments);"
            + "if(a.length===1&&typeof a[0]==='string'&&a[0].indexOf('__DIAG__ ')===0){"
            + "return orig.apply(console,a);}"
            + "var msg=a.map(function(x){return fmt(x,0,[]);}).join(' ');"
            + "return orig.call(console,redact(msg));"
            + "}catch(e){return orig.apply(console,arguments);}};"
            + "wrapped.__diagWrapped=true;console[level]=wrapped;"
            + "}catch(e){}});"
            // WebSocket
            + "try{var OrigWS=window.WebSocket;"
            + "if(typeof OrigWS==='function'&&!OrigWS.__diagWrapped){"
            + "var WrappedWS=function(url,protocols){"
            + "var ws=(arguments.length>1)?new OrigWS(url,protocols):new OrigWS(url);"
            + "var target=safe(url);var t0=Date.now();"
            + "emit('ws','connect '+target);"
            + "var stats={rxN:0,rxB:0,rxText:0,rxBin:0,txN:0,txB:0,txText:0,txBin:0,maxRx:0,maxTx:0};"
            + "var statTimer=setInterval(function(){try{"
            + "if(stats.rxN||stats.txN)emit('ws-stat',target"
            + "+' rx_n='+stats.rxN+' rx_bytes='+stats.rxB+' rx_text='+stats.rxText"
            + "+' rx_bin='+stats.rxBin+' rx_max='+stats.maxRx"
            + "+' tx_n='+stats.txN+' tx_bytes='+stats.txB+' tx_text='+stats.txText"
            + "+' tx_bin='+stats.txBin+' tx_max='+stats.maxTx);"
            + "stats={rxN:0,rxB:0,rxText:0,rxBin:0,txN:0,txB:0,txText:0,txBin:0,maxRx:0,maxTx:0};"
            + "if(ws.readyState===3)clearInterval(statTimer);"
            + "}catch(e){clearInterval(statTimer);}},1000);"
            + "function msgSize(d){try{"
            + "if(typeof d==='string')return [d.length,'text'];"
            + "if(d&&typeof d.byteLength==='number')return [d.byteLength,'binary'];"
            + "if(d&&typeof d.size==='number')return [d.size,'binary'];"
            + "return [0,'other'];}catch(e){return [0,'other'];}}"
            + "try{var origSend=ws.send.bind(ws);"
            + "ws.send=function(data){try{var ms=msgSize(data);"
            + "stats.txN++;stats.txB+=ms[0];"
            + "if(ms[1]==='text')stats.txText++;else if(ms[1]==='binary')stats.txBin++;"
            + "if(ms[0]>stats.maxTx)stats.maxTx=ms[0];}catch(e){}"
            + "return origSend(data);};"
            + "ws.addEventListener('message',function(ev){try{var ms=msgSize(ev&&ev.data);"
            + "stats.rxN++;stats.rxB+=ms[0];"
            + "if(ms[1]==='text')stats.rxText++;else if(ms[1]==='binary')stats.rxBin++;"
            + "if(ms[0]>stats.maxRx)stats.maxRx=ms[0];}catch(e){}});"
            + "}catch(e){}"
            + "try{ws.addEventListener('open',function(){"
            + "emit('ws','open '+target+' cost_ms='+(Date.now()-t0));});"
            + "ws.addEventListener('error',function(){"
            + "emit('ws','error '+target+' ready_state='+ws.readyState"
            + "+' cost_ms='+(Date.now()-t0));});"
            + "ws.addEventListener('close',function(ev){"
            + "emit('ws','close '+target+' code='+(ev&&ev.code)"
            + "+' clean='+(ev&&ev.wasClean)"
            + "+' reason='+redact(ev&&ev.reason?String(ev.reason).slice(0,200):'')"
            + "+' alive_ms='+(Date.now()-t0));});"
            + "}catch(e){}"
            + "return ws;};"
            + "WrappedWS.prototype=OrigWS.prototype;"
            + "WrappedWS.CONNECTING=OrigWS.CONNECTING;WrappedWS.OPEN=OrigWS.OPEN;"
            + "WrappedWS.CLOSING=OrigWS.CLOSING;WrappedWS.CLOSED=OrigWS.CLOSED;"
            + "WrappedWS.__diagWrapped=true;window.WebSocket=WrappedWS;}"
            + "}catch(e){emit('hook','ws-wrap-failed '+redact(e&&e.message||e));}"
            // fetch
            + "try{if(typeof window.fetch==='function'&&!window.fetch.__diagWrapped){"
            + "var origFetch=window.fetch;"
            + "var wrappedFetch=function(input,init){"
            + "var method='GET',url='';"
            + "try{method=((init&&init.method)||(input&&input.method)||'GET').toUpperCase();"
            + "url=typeof input==='string'?input:(input&&input.url)||'';}catch(e){}"
            + "var target=safe(url);var t0=Date.now();"
            + "var p=origFetch.apply(this,arguments);"
            + "try{p.then(function(r){"
            + "if(r.status>=400||budget.ok>0){if(r.status<400)budget.ok--;"
            + "emit('fetch',method+' '+target+' status='+r.status"
            + "+' type='+(r.type||'')+' cost_ms='+(Date.now()-t0));}"
            + "},function(err){"
            + "emit('fetch',method+' '+target+' FAILED '"
            + "+redact(err&&err.name?err.name+': '+(err.message||''):String(err))"
            + "+' cost_ms='+(Date.now()-t0));});}catch(e){}"
            + "return p;};"
            + "wrappedFetch.__diagWrapped=true;window.fetch=wrappedFetch;}"
            + "}catch(e){emit('hook','fetch-wrap-failed '+redact(e&&e.message||e));}"
            // XHR
            + "try{var XHR=window.XMLHttpRequest;"
            + "if(XHR&&XHR.prototype&&!XHR.prototype.__diagWrapped){"
            + "var origOpen=XHR.prototype.open,origSend=XHR.prototype.send;"
            + "XHR.prototype.open=function(method,url){try{"
            + "this.__diagMethod=String(method||'GET').toUpperCase();"
            + "this.__diagTarget=safe(url);}catch(e){}"
            + "return origOpen.apply(this,arguments);};"
            + "XHR.prototype.send=function(){var xhr=this;var t0=Date.now();"
            + "try{xhr.addEventListener('loadend',function(){try{"
            + "var st=xhr.status;"
            + "if(st>=400||st===0||budget.ok>0){if(st>0&&st<400)budget.ok--;"
            + "emit('xhr',(xhr.__diagMethod||'?')+' '+(xhr.__diagTarget||'?')"
            + "+' status='+st+' cost_ms='+(Date.now()-t0));}"
            + "}catch(e){}});}catch(e){}"
            + "return origSend.apply(this,arguments);};"
            + "XHR.prototype.__diagWrapped=true;}"
            + "}catch(e){emit('hook','xhr-wrap-failed '+redact(e&&e.message||e));}"
            // iframe 新增/src 变化（diag3）：云控画面在跨站 iframe 里，只记 host+path
            + "try{var seenFrames={};"
            + "function frameInfo(f,how){try{var src=f.getAttribute&&f.getAttribute('src')||f.src||'';"
            + "var target=src?safe(src):'(no-src)';"
            + "var key=how+' '+target;if(seenFrames[key])return;seenFrames[key]=1;"
            + "var cross='?';try{cross=new URL(src,location.href).origin!==location.origin;}catch(e){}"
            + "emit('iframe',how+' '+target+' cross_origin='+cross"
            + "+' id='+(f.id||'')+' name='+(f.name||''));"
            + "}catch(e){}}"
            + "function scanFrames(root,how){try{"
            + "if(root&&root.tagName==='IFRAME')frameInfo(root,how);"
            + "if(root&&root.querySelectorAll){"
            + "var list=root.querySelectorAll('iframe');"
            + "for(var i=0;i<list.length&&i<30;i++)frameInfo(list[i],how);}"
            + "}catch(e){}}"
            + "scanFrames(document,'existing');"
            + "if(typeof MutationObserver==='function'){"
            + "var mo=new MutationObserver(function(muts){try{"
            + "muts.forEach(function(m){"
            + "if(m.type==='attributes'&&m.target&&m.target.tagName==='IFRAME')"
            + "frameInfo(m.target,'src-change');"
            + "if(m.addedNodes)for(var i=0;i<m.addedNodes.length;i++)"
            + "scanFrames(m.addedNodes[i],'added');"
            + "if(m.removedNodes)for(var j=0;j<m.removedNodes.length;j++){"
            + "var rn=m.removedNodes[j];"
            + "if(rn&&rn.tagName==='IFRAME')emit('iframe','removed '"
            + "+safe(rn.getAttribute&&rn.getAttribute('src')||rn.src||''));}"
            + "});}catch(e){}});"
            + "var observe=function(){try{mo.observe(document.documentElement,"
            + "{childList:true,subtree:true,attributes:true,attributeFilter:['src']});"
            + "}catch(e){}};"
            + "if(document.documentElement)observe();"
            + "else document.addEventListener('DOMContentLoaded',observe);}"
            + "}catch(e){emit('hook','iframe-observe-failed '+redact(e&&e.message||e));}"
            // RTCPeerConnection（diag3）：状态变化 + candidate 类型（不记 IP）+ track/stats 摘要
            + "try{var OrigPC=window.RTCPeerConnection||window.webkitRTCPeerConnection;"
            + "if(typeof OrigPC==='function'&&!OrigPC.__diagWrapped){"
            + "var pcSeq=0;"
            + "function candInfo(c){try{var s=String(c&&c.candidate||'');"
            + "var typ=/ typ (\\w+)/.exec(s);var parts=s.split(' ');"
            + "return 'typ='+(typ?typ[1]:'unknown')"
            + "+' proto='+String(parts[2]||(c&&c.protocol)||'unknown').toLowerCase();"
            + "}catch(e){return 'typ=unknown';}}"
            + "var WrappedPC=function(cfg){"
            + "var pc=new OrigPC(cfg);var id=++pcSeq;var t0=Date.now();"
            + "var iceServers='';try{iceServers=((cfg&&cfg.iceServers)||[])"
            + ".map(function(s){return [].concat(s.urls||[]).map(function(u){"
            + "return String(u).split('?')[0].replace(/:\\d+$/,'');}).join(',');})"
            + ".join(' ');}catch(e){}"
            + "emit('rtc','#'+id+' created ice_servers='+redact(iceServers));"
            + "try{"
            + "pc.addEventListener('iceconnectionstatechange',function(){"
            + "emit('rtc','#'+id+' ice_state='+pc.iceConnectionState"
            + "+' conn='+pc.connectionState+' elapsed_ms='+(Date.now()-t0));"
            + "if(pc.iceConnectionState==='connected'"
            + "||pc.iceConnectionState==='failed'"
            + "||pc.iceConnectionState==='disconnected')statsSummary(pc,id);});"
            + "pc.addEventListener('connectionstatechange',function(){"
            + "emit('rtc','#'+id+' conn_state='+pc.connectionState"
            + "+' ice='+pc.iceConnectionState+' elapsed_ms='+(Date.now()-t0));});"
            + "pc.addEventListener('signalingstatechange',function(){"
            + "emit('rtc','#'+id+' signaling='+pc.signalingState);});"
            + "pc.addEventListener('icegatheringstatechange',function(){"
            + "emit('rtc','#'+id+' gathering='+pc.iceGatheringState);});"
            + "pc.addEventListener('icecandidate',function(ev){"
            + "if(ev.candidate)emit('rtc','#'+id+' local_candidate '+candInfo(ev.candidate));"
            + "else emit('rtc','#'+id+' local_candidate end');});"
            + "pc.addEventListener('icecandidateerror',function(ev){"
            + "emit('rtc','#'+id+' ice_error code='+(ev&&ev.errorCode)"
            + "+' text='+redact(ev&&ev.errorText?String(ev.errorText).slice(0,200):''));});"
            + "pc.addEventListener('track',function(ev){try{"
            + "var tr=ev.track||{};"
            + "emit('rtc','#'+id+' track kind='+(tr.kind||'?')"
            + "+' muted='+tr.muted+' ready='+(tr.readyState||'?')"
            + "+' streams='+((ev.streams||[]).length));"
            + "tr.addEventListener&&tr.addEventListener('mute',function(){"
            + "emit('rtc','#'+id+' track_mute kind='+(tr.kind||'?'));});"
            + "tr.addEventListener&&tr.addEventListener('unmute',function(){"
            + "emit('rtc','#'+id+' track_unmute kind='+(tr.kind||'?'));});"
            + "tr.addEventListener&&tr.addEventListener('ended',function(){"
            + "emit('rtc','#'+id+' track_ended kind='+(tr.kind||'?'));});"
            + "}catch(e){}});"
            + "pc.addEventListener('datachannel',function(ev){"
            + "emit('rtc','#'+id+' datachannel label='"
            + "+redact(ev&&ev.channel?String(ev.channel.label||'').slice(0,80):''));});"
            + "var origAddIce=pc.addIceCandidate.bind(pc);"
            + "pc.addIceCandidate=function(cand){"
            + "var info=cand?candInfo(cand):'end';"
            + "var p=origAddIce(cand);"
            + "try{if(p&&p.then)p.then(function(){"
            + "emit('rtc','#'+id+' remote_candidate_ok '+info);},function(err){"
            + "emit('rtc','#'+id+' remote_candidate_FAILED '+info+' '"
            + "+redact(err&&err.name?err.name+': '+(err.message||''):String(err)));});}"
            + "catch(e){}return p;};"
            + "['setLocalDescription','setRemoteDescription'].forEach(function(name){"
            + "var orig=pc[name].bind(pc);"
            + "pc[name]=function(desc){var type=desc&&desc.type||'?';"
            + "var p=orig(desc);"
            + "try{if(p&&p.then)p.then(function(){"
            + "emit('rtc','#'+id+' '+name+' ok type='+type);},function(err){"
            + "emit('rtc','#'+id+' '+name+' FAILED type='+type+' '"
            + "+redact(err&&err.name?err.name+': '+(err.message||''):String(err)));});}"
            + "catch(e){}return p;};});"
            + "}catch(e){emit('rtc','#'+id+' hook-failed '+redact(e&&e.message||e));}"
            + "return pc;};"
            + "function statsSummary(pc,id){try{"
            + "if(!pc.getStats)return;"
            + "pc.getStats().then(function(report){try{"
            + "var pairs=[],inbound=[];"
            + "report.forEach(function(s){"
            + "if(s.type==='candidate-pair'&&(s.nominated||s.state==='succeeded'))"
            + "pairs.push('pair state='+s.state+' nominated='+!!s.nominated"
            + "+' bytes_sent='+(s.bytesSent||0)+' bytes_recv='+(s.bytesReceived||0)"
            + "+' rtt='+(s.currentRoundTripTime||''));"
            + "if(s.type==='inbound-rtp')"
            + "inbound.push('inbound kind='+(s.kind||s.mediaType||'?')"
            + "+' bytes='+(s.bytesReceived||0)+' packets='+(s.packetsReceived||0)"
            + "+' lost='+(s.packetsLost||0)"
            + "+' frames_decoded='+(s.framesDecoded==null?'':s.framesDecoded)"
            + "+' frames_dropped='+(s.framesDropped==null?'':s.framesDropped)"
            + "+' size='+((s.frameWidth||'')+'x'+(s.frameHeight||'')));});"
            + "emit('rtc','#'+id+' stats '+(pairs.join(' | ')||'no-pair')"
            + "+' || '+(inbound.join(' | ')||'no-inbound'));}"
            + "catch(e){}}).catch(function(e){"
            + "emit('rtc','#'+id+' stats FAILED '+redact(e&&e.name||e));});"
            + "}catch(e){}}"
            + "WrappedPC.prototype=OrigPC.prototype;"
            + "WrappedPC.__diagWrapped=true;"
            + "window.RTCPeerConnection=WrappedPC;"
            + "if(window.webkitRTCPeerConnection)window.webkitRTCPeerConnection=WrappedPC;}"
            + "}catch(e){emit('hook','rtc-wrap-failed '+redact(e&&e.message||e));}"
// canvas/video 新增与尺寸（diag4）：画面可能走 noise WS 传帧 canvas 渲染
            + "try{var seenMedia={};"
            + "function mediaInfo(el,how){try{"
            + "var tag=el.tagName;var key=how+' '+tag+' '+(el.id||'')+' '"
            + "+(el.width||0)+'x'+(el.height||0);"
            + "if(seenMedia[key])return;seenMedia[key]=1;"
            + "var msg=how+' '+tag.toLowerCase()+' id='+(el.id||'')"
            + "+' class='+String(el.className||'').slice(0,60).split(' ')[0]"
            + "+' size='+(el.width||0)+'x'+(el.height||0)"
            + "+' client='+(el.clientWidth||0)+'x'+(el.clientHeight||0);"
            + "if(tag==='VIDEO')msg+=' ready_state='+el.readyState"
            + "+' video_size='+(el.videoWidth||0)+'x'+(el.videoHeight||0)"
            + "+' paused='+el.paused+' src='+(el.currentSrc?safe(el.currentSrc):'');"
            + "if(tag==='CANVAS'&&el.__diagCtx)msg+=' ctx='+el.__diagCtx;"
            + "emit('media',msg);"
            + "if(tag==='VIDEO'&&!el.__diagWatched){el.__diagWatched=true;"
            + "['loadedmetadata','canplay','playing','waiting','error','resize']"
            + ".forEach(function(ev){try{el.addEventListener(ev,function(){"
            + "emit('media','video-event '+ev+' id='+(el.id||'')"
            + "+' ready_state='+el.readyState"
            + "+' video_size='+(el.videoWidth||0)+'x'+(el.videoHeight||0)"
            + "+' paused='+el.paused);});}catch(e){}});}"
            + "}catch(e){}}"
            + "function scanMedia(root,how){try{"
            + "if(root&&(root.tagName==='CANVAS'||root.tagName==='VIDEO'))"
            + "mediaInfo(root,how);"
            + "if(root&&root.querySelectorAll){"
            + "var list=root.querySelectorAll('canvas,video');"
            + "for(var i=0;i<list.length&&i<30;i++)mediaInfo(list[i],how);}"
            + "}catch(e){}}"
            + "try{if(window.HTMLCanvasElement&&HTMLCanvasElement.prototype"
            + "&&!HTMLCanvasElement.prototype.__diagWrapped){"
            + "var origGetCtx=HTMLCanvasElement.prototype.getContext;"
            + "HTMLCanvasElement.prototype.getContext=function(type){"
            + "var ctx=origGetCtx.apply(this,arguments);"
            + "try{this.__diagCtx=String(type||'');"
            + "emit('media','canvas-getcontext type='+this.__diagCtx"
            + "+' ok='+!!ctx+' id='+(this.id||'')"
            + "+' size='+(this.width||0)+'x'+(this.height||0)"
            + "+' client='+(this.clientWidth||0)+'x'+(this.clientHeight||0));}"
            + "catch(e){}return ctx;};"
            + "HTMLCanvasElement.prototype.__diagWrapped=true;}}catch(e){}"
            + "scanMedia(document,'existing');"
            + "if(typeof MutationObserver==='function'){"
            + "var mmo=new MutationObserver(function(muts){try{"
            + "muts.forEach(function(m){"
            + "if(m.addedNodes)for(var i=0;i<m.addedNodes.length;i++)"
            + "scanMedia(m.addedNodes[i],'added');"
            + "if(m.removedNodes)for(var j=0;j<m.removedNodes.length;j++){"
            + "var rn=m.removedNodes[j];"
            + "if(rn&&(rn.tagName==='CANVAS'||rn.tagName==='VIDEO'))"
            + "emit('media','removed '+rn.tagName.toLowerCase()"
            + "+' id='+(rn.id||''));}"
            + "});}catch(e){}});"
            + "var mObserve=function(){try{mmo.observe(document.documentElement,"
            + "{childList:true,subtree:true});}catch(e){}};"
            + "if(document.documentElement)mObserve();"
            + "else document.addEventListener('DOMContentLoaded',mObserve);}"
            + "}catch(e){emit('hook','media-observe-failed '+redact(e&&e.message||e));}"
            // window error / unhandledrejection 全栈（diag4，脱敏截断）
            + "try{var errBudget=100;"
            + "function stackOf(e){try{var st=e&&e.stack?String(e.stack):'';"
            + "return redact(st.slice(0,2000)).replace(/\\n/g,' | ');}"
            + "catch(x){return '';}}"
            + "window.addEventListener('error',function(ev){try{"
            + "if(errBudget--<=0)return;"
            + "var t=ev&&ev.target;"
            + "if(t&&t!==window&&t.tagName){"
            + "emit('window-error','resource tag='+t.tagName"
            + "+' src='+safe(t.src||t.href||''));return;}"
            + "emit('window-error','message='+redact(String(ev&&ev.message||'').slice(0,500))"
            + "+' file='+safe(ev&&ev.filename||'')"
            + "+' line='+(ev&&ev.lineno)+' col='+(ev&&ev.colno)"
            + "+' stack='+stackOf(ev&&ev.error));}catch(e){}},true);"
            + "window.addEventListener('unhandledrejection',function(ev){try{"
            + "if(errBudget--<=0)return;var r=ev&&ev.reason;"
            + "emit('unhandledrejection','reason='+redact(fmt(r,0,[]).slice(0,500))"
            + "+' stack='+stackOf(r));}catch(e){}});"
            + "}catch(e){emit('hook','error-hook-failed '+redact(e&&e.message||e));}"
            // 点击事件（diag4）：确认接管按钮点击是否到达页面，不记文本
            + "try{var clickBudget=200;"
            + "document.addEventListener('click',function(ev){try{"
            + "if(clickBudget--<=0)return;var t=ev&&ev.target;"
            + "if(!t||!t.tagName)return;"
            + "var path=[];var n=t;"
            + "for(var i=0;i<4&&n&&n.tagName;i++){"
            + "path.push(n.tagName.toLowerCase()"
            + "+(n.id?'#'+n.id:'')"
            + "+(n.className&&typeof n.className==='string'"
            + "&&n.className.trim()?'.'+n.className.trim().split(/\\s+/)[0]:''));"
            + "n=n.parentElement;}"
            + "emit('click','target='+path.join('<')"
            + "+' x='+(ev.clientX|0)+' y='+(ev.clientY|0)"
            + "+' trusted='+!!ev.isTrusted);"
            + "}catch(e){}},true);"
            + "}catch(e){emit('hook','click-hook-failed '+redact(e&&e.message||e));}"
            // Worker/SharedWorker（diag6）：解码可能在 worker 里跑
            + "try{function scriptInfo(u){try{var str=String(u);"
            + "if(str.indexOf('blob:')===0)return 'blob:';"
            + "if(str.indexOf('data:')===0)return 'data:';"
            + "return safe(str);}catch(e){return 'invalid';}}"
            + "['Worker','SharedWorker'].forEach(function(name){try{"
            + "var Orig=window[name];"
            + "if(typeof Orig!=='function'||Orig.__diagWrapped)return;"
            + "var Wrapped=function(url,opts){"
            + "var w;try{w=new Orig(url,opts);}catch(e){"
            + "emit('worker',name+' create FAILED '+scriptInfo(url)+' '"
            + "+redact(e&&e.name?e.name+': '+(e.message||''):String(e)));throw e;}"
            + "emit('worker',name+' created '+scriptInfo(url)"
            + "+' type='+((opts&&opts.type)||'classic')"
            + "+' name='+redact(opts&&opts.name?String(opts.name).slice(0,60):''));"
            + "try{var tgt=(name==='SharedWorker'&&w.port)?w.port:w;"
            + "tgt.addEventListener&&tgt.addEventListener('error',function(ev){"
            + "emit('worker',name+' error '+scriptInfo(url)"
            + "+' message='+redact(String(ev&&ev.message||'').slice(0,300))"
            + "+' file='+safe(ev&&ev.filename||'')"
            + "+' line='+(ev&&ev.lineno));});"
            + "tgt.addEventListener&&tgt.addEventListener('messageerror',function(){"
            + "emit('worker',name+' messageerror '+scriptInfo(url));});"
            + "if(w.terminate){var origTerm=w.terminate.bind(w);"
            + "w.terminate=function(){emit('worker',name+' terminate '+scriptInfo(url));"
            + "return origTerm();};}}catch(e){}"
            + "return w;};"
            + "Wrapped.prototype=Orig.prototype;Wrapped.__diagWrapped=true;"
            + "window[name]=Wrapped;}catch(e){"
            + "emit('hook',name+'-wrap-failed '+redact(e&&e.message||e));}});"
            + "}catch(e){emit('hook','worker-wrap-failed '+redact(e&&e.message||e));}"
            // WebCodecs（diag6）：VideoDecoder/AudioDecoder/VideoEncoder
            + "try{['VideoDecoder','AudioDecoder','VideoEncoder','AudioEncoder']"
            + ".forEach(function(name){try{"
            + "var Orig=window[name];"
            + "if(typeof Orig!=='function'||Orig.__diagWrapped)return;"
            + "var seq=0;"
            + "var Wrapped=function(init){"
            + "var id=++seq;var userOutput=init&&init.output;"
            + "var userError=init&&init.error;var outN=0,decN=0;"
            + "var wrappedInit={output:function(frame){outN++;"
            + "if(outN===1||outN%300===0)emit('codec',name+' #'+id+' output_n='+outN"
            + "+' size='+((frame&&(frame.displayWidth||frame.codedWidth))||'')"
            + "+'x'+((frame&&(frame.displayHeight||frame.codedHeight))||''));"
            + "if(userOutput)return userOutput(frame);},"
            + "error:function(e){emit('codec',name+' #'+id+' error '"
            + "+redact(e&&e.name?e.name+': '+(e.message||''):String(e)));"
            + "if(userError)return userError(e);}};"
            + "var dec;try{dec=new Orig(wrappedInit);}catch(e){"
            + "emit('codec',name+' #'+id+' create FAILED '"
            + "+redact(e&&e.name?e.name+': '+(e.message||''):String(e)));throw e;}"
            + "emit('codec',name+' #'+id+' created state='+(dec.state||'?'));"
            + "try{['configure','decode','encode','flush','reset','close']"
            + ".forEach(function(m){try{if(typeof dec[m]!=='function')return;"
            + "var orig=dec[m].bind(dec);"
            + "dec[m]=function(arg){try{"
            + "if(m==='configure')emit('codec',name+' #'+id+' configure codec='"
            + "+redact(arg&&arg.codec?String(arg.codec):'?')"
            + "+' size='+((arg&&(arg.codedWidth||arg.width))||'')"
            + "+'x'+((arg&&(arg.codedHeight||arg.height))||'')"
            + "+' hw='+((arg&&arg.hardwareAcceleration)||''));"
            + "else if(m==='decode'||m==='encode'){decN++;"
            + "if(decN===1||decN%300===0)emit('codec',name+' #'+id+' '+m+'_n='+decN"
            + "+' queue='+(dec.decodeQueueSize==null?'':dec.decodeQueueSize)"
            + "+' state='+(dec.state||'?'));}"
            + "else emit('codec',name+' #'+id+' '+m+' state='+(dec.state||'?')"
            + "+' decode_n='+decN+' output_n='+outN);"
            + "}catch(e){}"
            + "var r;try{r=orig(arg);}catch(e){"
            + "emit('codec',name+' #'+id+' '+m+' THREW '"
            + "+redact(e&&e.name?e.name+': '+(e.message||''):String(e)));throw e;}"
            + "try{if(r&&r.catch)r.catch(function(e){"
            + "emit('codec',name+' #'+id+' '+m+' FAILED '"
            + "+redact(e&&e.name?e.name+': '+(e.message||''):String(e)));});}catch(e){}"
            + "return r;};}catch(e){}});}catch(e){}"
            + "return dec;};"
            + "Wrapped.prototype=Orig.prototype;"
            + "if(Orig.isConfigSupported)Wrapped.isConfigSupported="
            + "Orig.isConfigSupported.bind(Orig);"
            + "Wrapped.__diagWrapped=true;window[name]=Wrapped;"
            + "}catch(e){emit('hook',name+'-wrap-failed '+redact(e&&e.message||e));}});"
            + "}catch(e){emit('hook','codec-wrap-failed '+redact(e&&e.message||e));}"
            // OffscreenCanvas / transferControlToOffscreen / createImageBitmap（diag6）
            + "try{var bmpN=0;"
            + "if(typeof window.OffscreenCanvas==='function'"
            + "&&!window.OffscreenCanvas.__diagWrapped){"
            + "var OrigOC=window.OffscreenCanvas;"
            + "var WrappedOC=function(w,h){var oc=new OrigOC(w,h);"
            + "emit('offscreen','created size='+(w||0)+'x'+(h||0));return oc;};"
            + "WrappedOC.prototype=OrigOC.prototype;WrappedOC.__diagWrapped=true;"
            + "window.OffscreenCanvas=WrappedOC;}"
            + "if(window.HTMLCanvasElement&&HTMLCanvasElement.prototype"
            + ".transferControlToOffscreen"
            + "&&!HTMLCanvasElement.prototype.__diagTransferWrapped){"
            + "var origTransfer=HTMLCanvasElement.prototype.transferControlToOffscreen;"
            + "HTMLCanvasElement.prototype.transferControlToOffscreen=function(){"
            + "try{var oc=origTransfer.apply(this,arguments);"
            + "emit('offscreen','transferControlToOffscreen ok id='+(this.id||'')"
            + "+' size='+(this.width||0)+'x'+(this.height||0));return oc;}"
            + "catch(e){emit('offscreen','transferControlToOffscreen FAILED '"
            + "+redact(e&&e.name?e.name+': '+(e.message||''):String(e)));throw e;}};"
            + "HTMLCanvasElement.prototype.__diagTransferWrapped=true;}"
            + "if(typeof window.createImageBitmap==='function'"
            + "&&!window.createImageBitmap.__diagWrapped){"
            + "var origBitmap=window.createImageBitmap;"
            + "var wrappedBitmap=function(){bmpN++;var n=bmpN;"
            + "var p=origBitmap.apply(this,arguments);"
            + "try{if(p&&p.then)p.then(function(b){"
            + "if(n===1||n%100===0)emit('offscreen','createImageBitmap ok n='+n"
            + "+' size='+((b&&b.width)||'')+'x'+((b&&b.height)||''));},"
            + "function(e){emit('offscreen','createImageBitmap FAILED n='+n+' '"
            + "+redact(e&&e.name?e.name+': '+(e.message||''):String(e)));});}"
            + "catch(e){}return p;};"
            + "wrappedBitmap.__diagWrapped=true;window.createImageBitmap=wrappedBitmap;}"
            + "}catch(e){emit('hook','offscreen-wrap-failed '+redact(e&&e.message||e));}"
            + "emit('hook','installed url='+safe(location.href));"
            + "return 'installed';}catch(e){return 'fatal:'+(e&&e.message||e);}})()";

    /**
     * 组装完整报告：快照 + JS 探针（当前 WebView，超时 6 秒）+ 事件日志全文。
     * 回调在主线程执行。
     */
    public static void buildReport(Activity activity, WebView current, String extra,
                                   Consumer<String> done) {
        Handler main = new Handler(Looper.getMainLooper());
        StringBuilder head = new StringBuilder(snapshot(activity, extra));
        if (current == null) {
            head.append("probe=skipped(no current webview)\n");
            done.accept(head + readLogs());
            return;
        }
        head.append("probe_url=").append(safeUrl(current.getUrl())).append('\n');
        try {
            current.evaluateJavascript(PROBE_SCRIPT, null);
        } catch (Exception e) {
            head.append("probe=error:").append(e.getClass().getSimpleName()).append('\n');
            done.accept(head + readLogs());
            return;
        }
        long deadline = System.currentTimeMillis() + 6000;
        Runnable[] poll = new Runnable[1];
        poll[0] = () -> {
            if (activity.isFinishing() || activity.isDestroyed()) return;
            try {
                current.evaluateJavascript(
                        "window.__diagProbe?String(window.__diagProbe):''", value -> {
                            String probe = unquoteJs(value);
                            if (probe != null && !probe.isEmpty()) {
                                head.append("probe=").append(sanitize(probe)).append('\n');
                                done.accept(head + readLogs());
                            } else if (System.currentTimeMillis() > deadline) {
                                head.append("probe=timeout(6s)\n");
                                done.accept(head + readLogs());
                            } else {
                                main.postDelayed(poll[0], 400);
                            }
                        });
            } catch (Exception e) {
                head.append("probe=error:").append(e.getClass().getSimpleName()).append('\n');
                done.accept(head + readLogs());
            }
        };
        main.postDelayed(poll[0], 500);
    }

    private static String unquoteJs(String value) {
        if (value == null || "null".equals(value)) return null;
        String v = value.trim();
        if (v.length() >= 2 && v.startsWith("\"") && v.endsWith("\"")) {
            try {
                return new org.json.JSONTokener(v).nextValue().toString();
            } catch (Exception e) {
                return v.substring(1, v.length() - 1);
            }
        }
        return v;
    }

    private static String readLogs() {
        StringBuilder sb = new StringBuilder("\n=== 事件日志（旧→新）===\n");
        File f = logFile;
        if (f == null) return sb.append("(日志未初始化)\n").toString();
        appendFile(sb, new File(f.getParentFile(), "diag.log.1"));
        appendFile(sb, f);
        File pageDump = new File(f.getParentFile(), "page-dump.log");
        if (pageDump.exists()) {
            sb.append("\n=== 页面 DOM 快照（最新一次，含头像固定容器与完整 HTML）===\n");
            appendFile(sb, pageDump);
        }
        return sb.toString();
    }

    /**
     * 保存最近一次头像同步时的页面 DOM 取证快照。单独落盘，避免 2MB 日志轮转
     * 把它挤掉；导出诊断日志时作为附加章节拼进导出文件。
     */
    public static synchronized void saveProfileDomDump(long accountId, String metaJson,
                                                        String html) {
        File f = logFile;
        if (f == null) return;
        File dir = f.getParentFile();
        if (dir == null) return;
        StringBuilder sb = new StringBuilder();
        sb.append("=== PAGE DOM DUMP ===\n");
        sb.append("account=").append(accountId).append('\n');
        sb.append("captured_at=").append(TS.format(new Date())).append('\n');
        sb.append("--- META ---\n");
        if (metaJson != null) sb.append(metaJson);
        sb.append("\n--- FULL HTML ---\n");
        if (html != null) sb.append(html);
        sb.append("\n=== END PAGE DOM DUMP ===\n");
        String content = sb.toString();
        if (content.length() > 1600000) {
            content = content.substring(0, 1600000)
                    + "\n<truncated totalChars=" + content.length() + ">\n=== END PAGE DOM DUMP ===\n";
        }
        File out = new File(dir, "page-dump.log");
        File tmp = new File(dir, "page-dump.log.tmp");
        try {
            try (FileOutputStream os = new FileOutputStream(tmp, false)) {
                os.write(content.getBytes(StandardCharsets.UTF_8));
            }
            //noinspection ResultOfMethodCallIgnored
            out.delete();
            if (!tmp.renameTo(out)) {
                try (FileOutputStream os = new FileOutputStream(out, false)) {
                    os.write(content.getBytes(StandardCharsets.UTF_8));
                }
                //noinspection ResultOfMethodCallIgnored
                tmp.delete();
            }
        } catch (Exception ignored) {
        }
    }

    private static void appendFile(StringBuilder sb, File f) {
        if (f == null || !f.exists()) return;
        try (FileInputStream in = new FileInputStream(f)) {
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) > 0) {
                sb.append(new String(buf, 0, n, StandardCharsets.UTF_8));
            }
        } catch (Exception e) {
            sb.append("(读取失败 ").append(f.getName()).append(")\n");
        }
    }

    public static String exportFileName() {
        return "muse-diag-" + new SimpleDateFormat("yyyyMMdd-HHmmss", Locale.US)
                .format(new Date()) + ".log";
    }

    /** 直接写 /storage/emulated/0/11/（需所有文件访问权限）；成功返回绝对路径，失败返回 null。 */
    public static String writeToShared11(String content) {
        try {
            File dir = new File(Environment.getExternalStorageDirectory(), "11");
            if (!dir.exists() && !dir.mkdirs()) return null;
            File out = new File(dir, exportFileName());
            try (FileOutputStream os = new FileOutputStream(out)) {
                os.write(content.getBytes(StandardCharsets.UTF_8));
            }
            return out.getAbsolutePath();
        } catch (Exception e) {
            return null;
        }
    }

    /** SAF 兜底：写到用户在系统文件选择器里选定的 Uri。 */
    public static boolean writeToUri(Context ctx, Uri uri, String content) {
        try (OutputStream os = ctx.getContentResolver().openOutputStream(uri, "wt")) {
            if (os == null) return false;
            os.write(content.getBytes(StandardCharsets.UTF_8));
            return true;
        } catch (Exception e) {
            return false;
        }
    }
}

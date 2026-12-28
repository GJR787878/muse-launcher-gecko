# Muse Launcher（GeckoView 版）· Muse 多账号启动器

<p align="center">
  <a href="#简体中文">简体中文</a> · <a href="#english">English</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Release-v1.8.0--gecko26-blue" alt="Release v1.8.0-gecko26">
  <img src="https://img.shields.io/badge/Android-10%2B%20(arm64)-green" alt="Android 10+ arm64">
  <img src="https://img.shields.io/badge/Kernel-GeckoView%20(Firefox)-orange" alt="GeckoView Firefox kernel">
  <img src="https://img.shields.io/badge/Language-%E4%B8%AD%E6%96%87%20%7C%20English-purple" alt="Bilingual">
</p>

<p align="center">
  <img src="docs/screenshots/ui-4.png" width="720" alt="Muse Launcher 真窗口实时多账号界面 / Live multi-account true-window UI">
</p>

---

<a id="简体中文"></a>
## 简体中文

**Muse Launcher（GeckoView 版）** 是 [muse.ai](https://muse.ai) 的 Android 多账号启动器：每个 Muse 账号一个完全隔离的运行环境，左栏小窗实时运行、点击切换不重载，额度、任务、代理一目了然。

### 🔥 核心：内置 Firefox 内核 GeckoView，告别系统 WebView 不兼容

本版本最大的变化是**内核移植**：不再依赖手机自带的系统 WebView（Chromium），而是**内置 Mozilla Firefox 内核 GeckoView**，所有账号窗口都跑在同一套火狐内核上。

这解决了系统 WebView 版的一系列不兼容问题：

- **接管屏黑屏**：部分设备（如某些 Android 17 机型）系统 Chromium 内核打开 muse.ai 接管屏直接黑屏，换任何 WebView 版本都无效；内置 GeckoView 打开即正常渲染。
- **WebView 版本碎片化**：不同手机、不同 ROM 的系统 WebView 版本差异巨大，页面打不开、功能失效、渲染异常层出不穷；内置内核后所有设备行为一致。
- **功能完整性**：自动审批、额度看板、跨账号简报、文件选择、下载等全部功能在 GeckoView 内核下均已跑通并实机验证，运行正常。

一句话：**装上就能用，不挑手机、不挑 ROM、不挑系统 WebView 版本。**

#### GeckoView 版 vs 系统 WebView 版

| 对比项 | 本版（内置 GeckoView / Firefox 内核） | 系统 WebView 版 |
|---|---|---|
| 渲染内核 | 内置火狐内核，所有设备一致 | 依赖手机自带 Chromium WebView |
| 黑屏 / 打不开 | 已解决，接管屏正常渲染 | 部分设备黑屏、页面打不开 |
| 兼容性 | 不挑机型、ROM、WebView 版本 | 受系统 WebView 版本制约 |
| 账号隔离 | 每账号独立 contextId 隔离 | 每账号独立 Profile 隔离 |
| 小窗预览 | 真窗口实时渲染，等比完整显示 | 截图帧预览 |
| 安装包体积 | 较大（内置完整内核） | 较小 |

### ✨ 功能一览

| 功能 | 说明 |
|---|---|
| 🦊 内置 Firefox 内核 | GeckoView 渲染，不依赖系统 WebView，解决黑屏与不兼容，全部功能正常运行 |
| 🔐 多账号完全隔离 | 每账号独立 contextId，Cookie / 存储 / 登录态互不相通，像一台手机开了 N 个分身 |
| 🪟 左栏真窗口实时渲染 | 非当前账号在左栏小窗中**真窗口实时运行**（不是截图），整页等比完整显示不裁剪，点击切换不重载、不丢滚动位置与输入 |
| 🌐 每账号独立代理 | 支持 http / https / socks5（带账密），内置代理中继，切换账号即时生效 |
| 🤖 自动审批 L0–L3 | 四档自动审批助手，含多账号同步与全后台保活，优先永久允许 |
| 📋 跨账号任务面板 / 简报 | 实时汇总各账号进行中 / 已完成 / 待审核任务，点击直达对应会话 |
| 📊 额度看板 | 账号列表直接显示周额百分比、刷新日期、剩余词元，登录状态一目了然 |
| ⚡ 保活开关 | 一键强制全部窗口不休眠，防止切号重载 |
| 🔗 合并会话 / 联合工作组 | 多个隔离账号合并为统一工作组协作 |
| 🌍 中英文双语 | 界面文案完整中英文切换 |
| 🌙 强制夜间深色 | 全局深色主题，启动器与网页同步 |
| ⬇️ 下载管理 | 流式下载、自定义下载目录、下载完整性校验 |
| 📎 文件选择 / 本地共享区 | 附件上传、本地共享区聚合与投喂 |
| 🧩 扩展插件 | 支持扩展插件接入 |
| 💾 账号备份 | 账号配置导入 / 导出备份 |
| 🩺 诊断日志导出 | 一键导出诊断日志（含每窗口占用采样），便于定位问题 |

### 📈 性能实测

4 个账号真窗口同时实时运行（平板横屏）：

- 进程内存：平均约 **442 MB**（峰值约 579 MB），每窗口约 90–100 MB
- CPU 占用：平均约 **2.9%**（峰值约 12.6%）
- 帧率：平均约 68 fps，稳态 **100+ fps**

真窗口实时渲染的占用完全可控，日常多账号并行无压力。

### 🖼️ 界面预览

| 真窗口实时（中文） | 账号列表（中文） |
|:---:|:---:|
| <img src="docs/screenshots/ui-4.png" width="420"> | <img src="docs/screenshots/ui-3.png" width="420"> |
| 真窗口实时（English） | 账号列表（English） |
| <img src="docs/screenshots/ui-1.png" width="420"> | <img src="docs/screenshots/ui-2.png" width="420"> |

### 📦 安装

1. 前往 [**Releases**](../../releases) 页面下载最新版 APK（当前 v1.8.0-gecko26）。
2. 系统要求：**Android 10+（minSdk 29），arm64** 设备。
3. 直接安装；后续版本同签名，可**覆盖安装**升级，账号与登录态保留。
4. 首次打开添加 Muse 账号并登录即可，每个账号环境互相隔离。

> 因内置完整 Firefox 内核，安装包体积较大（约 115 MB），属正常现象。

### 🙏 致谢

本项目基于原项目 [seekstars306/muse-launcher](https://github.com/seekstars306/muse-launcher) 移植开发：原项目为系统 WebView 版 Muse 多账号启动器，本仓库将其内核整体移植到 **GeckoView（Firefox 内核）**，并在此基础上实现了真窗口实时渲染、额度看板、跨账号简报等功能。感谢原作者的开源工作。

### 🔍 关键词

Muse 多账号、muse.ai、Muse 启动器、Android 启动器、GeckoView、Firefox 内核、火狐内核、多账号隔离、真窗口实时、自动审批、multi-account launcher

---

<a id="english"></a>
## English

**Muse Launcher (GeckoView Edition)** is an Android multi-account launcher for [muse.ai](https://muse.ai): every Muse account runs in a fully isolated environment, side-rail mini windows stay live in real time, switching accounts never reloads, and quota, tasks and proxies are visible at a glance.

### 🔥 Core: Built-in Firefox Kernel (GeckoView) — No More System WebView Incompatibility

The defining change in this edition is the **kernel port**: instead of relying on the phone's built-in system WebView (Chromium), it **bundles the Mozilla Firefox kernel, GeckoView**, and every account window runs on the same Firefox engine.

This fixes a whole class of system-WebView incompatibility problems:

- **Black takeover screen**: on some devices (e.g. certain Android 17 models) the system Chromium kernel renders the muse.ai takeover screen completely black, and no WebView version fixes it; with built-in GeckoView it renders instantly and correctly.
- **WebView version fragmentation**: system WebView versions vary wildly across phones and ROMs, causing pages that won't open, broken features and rendering glitches; a bundled kernel makes behavior identical on every device.
- **Full feature support**: auto-approval, quota dashboard, cross-account briefing, file picking, downloads and everything else have been ported to GeckoView and verified on real devices — all features work normally.

In short: **install and it just works — any phone, any ROM, any system WebView version.**

#### GeckoView Edition vs System WebView Edition

| Aspect | This edition (built-in GeckoView / Firefox) | System WebView edition |
|---|---|---|
| Rendering kernel | Bundled Firefox kernel, identical everywhere | Phone's built-in Chromium WebView |
| Black screen / won't open | Fixed, takeover screen renders normally | Black screen / broken pages on some devices |
| Compatibility | Independent of device, ROM, WebView version | Constrained by system WebView version |
| Account isolation | Per-account contextId isolation | Per-account Profile isolation |
| Mini-window preview | Live true-window rendering, full page, aspect-fit | Captured-frame preview |
| Package size | Larger (full kernel bundled) | Smaller |

### ✨ Features

| Feature | Description |
|---|---|
| 🦊 Built-in Firefox kernel | GeckoView rendering, no system WebView dependency, fixes black screen & incompatibility, all features work |
| 🔐 Fully isolated accounts | Per-account contextId; cookies / storage / login state never leak between accounts |
| 🪟 Live true-window rail | Non-active accounts run as **real live windows** in the side rail (not screenshots), full page aspect-fit with no cropping; tap to switch with no reload, scroll position and input preserved |
| 🌐 Per-account proxy | http / https / socks5 with credentials, built-in proxy relay, applies instantly on switch |
| 🤖 Auto-approval L0–L3 | Four-level auto-approval assistant with multi-account sync and full background keep-alive, prefers permanent allow |
| 📋 Cross-account task panel / briefing | Live summary of running / completed / pending-review tasks across accounts, tap to jump to the conversation |
| 📊 Quota dashboard | Weekly quota %, reset date and remaining tokens shown right in the account list, with login state |
| ⚡ Keep-alive switch | Force all windows to stay awake, preventing reload on account switch |
| 🔗 Merged sessions / joint workspace | Combine isolated accounts into one collaborative workspace |
| 🌍 Bilingual UI | Full Chinese / English interface switching |
| 🌙 Forced dark theme | Global dark mode, launcher and web pages in sync |
| ⬇️ Download manager | Streaming downloads, custom download directory, integrity checks |
| 📎 File picking / local share zone | Attachment uploads, local share-zone aggregation and feeding |
| 🧩 Extension plugins | Extension plugin support |
| 💾 Account backup | Import / export account configuration backups |
| 🩺 Diagnostic log export | One-tap diagnostic logs (including per-window resource sampling) for troubleshooting |

### 📈 Measured Performance

Four accounts running as live true windows simultaneously (tablet, landscape):

- Process memory: ~**442 MB** average (~579 MB peak), ~90–100 MB per window
- CPU usage: ~**2.9%** average (~12.6% peak)
- Frame rate: ~68 fps average, **100+ fps** steady state

Live true-window rendering is well within budget for everyday multi-account use.

### 🖼️ Screenshots

| Live true windows (中文) | Account list (中文) |
|:---:|:---:|
| <img src="docs/screenshots/ui-4.png" width="420"> | <img src="docs/screenshots/ui-3.png" width="420"> |
| Live true windows (English) | Account list (English) |
| <img src="docs/screenshots/ui-1.png" width="420"> | <img src="docs/screenshots/ui-2.png" width="420"> |

### 📦 Installation

1. Download the latest APK from the [**Releases**](../../releases) page (currently v1.8.0-gecko26).
2. Requirements: **Android 10+ (minSdk 29), arm64** device.
3. Install directly; future versions share the same signature and can be **installed over** the old one, keeping accounts and login state.
4. Add a Muse account and sign in on first launch; each account environment is fully isolated.

> The APK is large (~115 MB) because it bundles the complete Firefox kernel — this is expected.

### 🙏 Credits

This project is a port of the original [seekstars306/muse-launcher](https://github.com/seekstars306/muse-launcher), a system-WebView-based Muse multi-account launcher. This repository ports its kernel wholesale to **GeckoView (Firefox kernel)** and builds live true-window rendering, the quota dashboard, cross-account briefing and more on top. Thanks to the original author for the open-source work.

### 🔍 Keywords

Muse multi-account, muse.ai, Muse launcher, Android launcher, GeckoView, Firefox kernel, multi-account isolation, live true windows, auto-approval, multi-account launcher

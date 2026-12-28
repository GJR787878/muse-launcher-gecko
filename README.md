# Muse Launcher · GeckoView 版

<p align="center">
  <b>简体中文</b> · <a href="#english">English</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Release-v1.0-blue" alt="Release v1.0">
  <img src="https://img.shields.io/badge/Android-10%2B%20(arm64)-green" alt="Android 10+ arm64">
  <img src="https://img.shields.io/badge/Kernel-GeckoView%20(Firefox)-orange" alt="GeckoView Firefox kernel">
  <img src="https://img.shields.io/badge/Language-%E4%B8%AD%E6%96%87%20%7C%20English-purple" alt="Bilingual">
  <img src="https://img.shields.io/badge/License-MIT-lightgrey" alt="MIT License">
</p>

<p align="center">
  <img src="docs/screenshots/ui-4.png" width="720" alt="Muse Launcher 真窗口实时多账号界面 / Live multi-account true-window UI">
</p>

**Muse Launcher（GeckoView 版）** 是 [muse.ai](https://muse.ai) 的 Android 多账号启动器：每个 Muse 账号运行在独立隔离的环境中，左栏小窗实时显示真实页面，切换账号不重载，额度、任务、代理状态集中可见。

> 本仓库是 [seekstars306/muse-launcher](https://github.com/seekstars306/muse-launcher) 的 GeckoView 移植版：不再依赖手机系统 WebView，而是内置 Mozilla Firefox 内核，解决系统 WebView 版本碎片化和部分设备黑屏问题。

---

<a id="简体中文"></a>
## 简体中文

### ✨ 项目亮点

- **内置 Firefox 内核 GeckoView**：所有账号共用同一套内置内核，不依赖系统 WebView，不受机型和 ROM 的 WebView 版本限制。
- **真正的多账号隔离**：每账号独立 `contextId`，Cookie、本地存储和登录态互不串用。
- **左栏真窗口实时预览**：非当前账号在左栏小窗中实时运行真实页面（不是静态截图），点击切换不重载，保留滚动位置和输入状态。
- **围绕多账号工作的完整工具**：独立代理、自动审批、跨账号任务简报、额度看板、保活、合并工作组、备份与扩展插件。

### 🦊 为什么使用 GeckoView 版

| 对比项 | 本版（内置 GeckoView / Firefox） | 系统 WebView 版 |
|---|---|---|
| 渲染内核 | 内置火狐内核，设备间行为一致 | 依赖手机自带 Chromium WebView |
| 黑屏 / 打不开 | 已针对接管屏等问题适配 | 部分设备黑屏或页面打不开 |
| 兼容性 | 不挑机型、ROM、系统 WebView 版本 | 受系统 WebView 版本制约 |
| 账号隔离 | 每账号独立 `contextId` | 每账号独立 Profile |
| 小窗预览 | 真窗口实时渲染，等比完整显示 | 截图帧预览 |
| 安装包体积 | 较大（内置完整内核，约 94 MB） | 较小 |

### 📦 发布包说明

当前版本：[**v1.0 Release**](https://github.com/GJR787878/muse-launcher-gecko/releases/tag/v1.0)

| 文件 | 版本信息 | 说明 |
|---|---|---|
| `MuseLauncher-1.0.apk` | `versionCode 68` / `1.0` | **标准版**：隐藏导出诊断日志按钮，适合日常使用 |
| `MuseLauncher-1.0-log.apk` | `versionCode 67` / `1.8.0-gecko48` | **日志诊断版**：保留下载诊断日志按钮，便于排查网页、头像同步和内核问题 |

两个包使用相同的包名与签名；日常使用建议安装 `MuseLauncher-1.0.apk`，需要收集诊断日志时再使用 `MuseLauncher-1.0-log.apk`。

### 🧩 功能一览

| 功能 | 说明 |
|---|---|
| 🦊 内置 Firefox 内核 | GeckoView 渲染，不依赖系统 WebView，适配接管屏与页面兼容问题 |
| 🔐 多账号完全隔离 | 每账号独立 `contextId`，Cookie / 存储 / 登录态互相隔离 |
| 🪟 左栏真窗口实时渲染 | 非当前账号在左栏小窗中实时运行真实页面，整页等比显示，切换不重载 |
| 🌐 每账号独立代理 | 支持 http / https / socks5（带账密），内置代理中继，切换账号即时生效 |
| 🤖 自动审批 L0–L3 | 四档自动审批助手，支持多账号同步与后台保活，优先永久允许 |
| 📋 跨账号任务面板 / 简报 | 实时汇总进行中 / 已完成 / 待审核任务，点击直达对应会话 |
| 📊 额度看板 | 账号列表直接显示周额百分比、刷新日期和剩余词元 |
| ⚡ 保活开关 | 强制保持窗口活跃，减少切号时的重载 |
| 🔗 合并会话 / 联合工作组 | 将多个隔离账号组合为统一协作工作组 |
| 🌍 中英双语界面 | 完整中文 / English 界面切换 |
| 🌙 日间 / 夜间主题 | 启动器与网页主题联动 |
| ⬇️ 下载管理 | 流式下载、自定义下载目录、完整性校验 |
| 📎 文件选择 / 本地共享区 | 附件上传、本地共享区聚合与投喂 |
| 🧩 扩展插件 | 支持扩展插件接入 |
| 💾 账号备份 | 账号配置导入 / 导出备份 |
| 🖼️ 头像与名称同步 | 从页面固定头像容器读取视频帧并由原生解码；解码失败时自动用页面截图裁剪兜底 |
| 🩺 诊断日志导出 | 一键导出诊断日志；**仅 `MuseLauncher-1.0-log.apk` 显示按钮** |

### 📈 性能实测

在平板横屏、4 个账号真窗口同时实时运行的测试条件下：

- 进程内存：平均约 **442 MB**（峰值约 579 MB），每窗口约 90–100 MB
- CPU 占用：平均约 **2.9%**（峰值约 12.6%）
- 帧率：平均约 68 fps，稳态 **100+ fps**

### 🖼️ 界面预览

| 真窗口实时（中文） | 账号列表（中文） |
|:---:|:---:|
| <img src="docs/screenshots/ui-4.png" width="420" alt="真窗口实时中文界面"> | <img src="docs/screenshots/ui-3.png" width="420" alt="中文账号列表"> |
| 真窗口实时（English） | 账号列表（English） |
| <img src="docs/screenshots/ui-1.png" width="420" alt="Live true windows English UI"> | <img src="docs/screenshots/ui-2.png" width="420" alt="English account list"> |

### 📥 安装

1. 前往 [**Releases**](https://github.com/GJR787878/muse-launcher-gecko/releases) 下载当前版本（`v1.0`）的 APK。
2. 需要 **Android 10+（minSdk 29）、arm64** 设备。
3. 直接安装即可；同签名版本支持覆盖安装，账号与登录态保留。
4. 首次启动后添加 Muse 账号并登录，每个账号会自动进入独立隔离环境。

> 因内置完整的 Firefox 内核，APK 体积约 94 MB，属于正常情况。

### 🛠️ 从源码构建

环境要求：JDK 17、Android SDK（`compileSdk 37`）。项目只包含 `arm64-v8a` 原生库。

```bash
./gradlew assembleRelease
```

如需正式签名，请设置 `KEYSTORE_PATH`、`KEYSTORE_PASSWORD`、`KEY_ALIAS`、`KEY_PASSWORD`；未设置时默认使用仓库内的调试签名配置。

### 🙏 致谢与许可

本项目基于原作者 [seekstars306/muse-launcher](https://github.com/seekstars306/muse-launcher) 的代码移植开发，并将其内核整体迁移到 **GeckoView（Firefox 内核）**。感谢原作者的开源工作。

本项目采用 [MIT License](LICENSE) 开源。

### 🔍 关键词

Muse 多账号、muse.ai、Muse 启动器、Android 启动器、GeckoView、Firefox 内核、火狐内核、多账号隔离、真窗口实时预览、自动审批、额度看板、多账号启动器

---

<a id="english"></a>
## English

**Muse Launcher (GeckoView Edition)** is an Android multi-account launcher for [muse.ai](https://muse.ai). Every Muse account runs in an isolated environment, the side rail shows live mini windows, switching accounts doesn't reload the page, and quota, tasks, and proxy status stay visible at a glance.

> This repository is a GeckoView port of [seekstars306/muse-launcher](https://github.com/seekstars306/muse-launcher). Instead of relying on the device's system WebView, it bundles the Mozilla Firefox engine (GeckoView) to avoid system WebView fragmentation and black-screen issues on some devices.

### ✨ Highlights

- **Built-in Firefox engine (GeckoView)**: every account runs on the same bundled engine, independent of device, ROM, and system WebView version.
- **True multi-account isolation**: a separate `contextId` per account keeps cookies, local storage, and login state apart.
- **Live true-window rail**: inactive accounts run real pages in side-rail mini windows (not static screenshots); tapping switches accounts without reloading and preserves scroll position and input state.
- **A complete multi-account toolkit**: per-account proxies, auto-approval, cross-account task briefing, quota dashboard, keep-alive, merged workspaces, backups, and extension plugins.

### 🦊 Why GeckoView Edition?

| Aspect | This edition (bundled GeckoView / Firefox) | System WebView edition |
|---|---|---|
| Rendering engine | Bundled Firefox engine, consistent across devices | Phone's built-in Chromium WebView |
| Black screen / won't open | Addresses takeover-screen and compatibility issues | Black screen or broken pages on some devices |
| Compatibility | Independent of device, ROM, and system WebView version | Limited by the system WebView version |
| Account isolation | Per-account `contextId` | Per-account Profile |
| Mini-window preview | Live true-window rendering, aspect-fit full page | Captured-frame preview |
| APK size | Larger (bundled engine, about 94 MB) | Smaller |

### 📦 Release Packages

Current version: [**v1.0 Release**](https://github.com/GJR787878/muse-launcher-gecko/releases/tag/v1.0)

| File | Version | Description |
|---|---|---|
| `MuseLauncher-1.0.apk` | `versionCode 68` / `1.0` | **Standard edition**: hides the diagnostic log export button; recommended for daily use |
| `MuseLauncher-1.0-log.apk` | `versionCode 67` / `1.8.0-gecko48` | **Diagnostic edition**: keeps the diagnostic log export button for troubleshooting pages, avatar sync, and engine issues |

Both packages share the same application ID and signing key. Use `MuseLauncher-1.0.apk` for normal use, and switch to `MuseLauncher-1.0-log.apk` when diagnostic logs are needed.

### 🧩 Features

| Feature | Description |
|---|---|
| 🦊 Built-in Firefox engine | GeckoView rendering without system WebView dependency, with takeover-screen and compatibility fixes |
| 🔐 Fully isolated accounts | Per-account `contextId`; cookies, storage, and login sessions never leak between accounts |
| 🪟 Live true-window rail | Inactive accounts run real pages live in the side rail, aspect-fit and fully visible; switching doesn't reload |
| 🌐 Per-account proxy | HTTP / HTTPS / SOCKS5 with credentials, built-in proxy relay, applied immediately when switching accounts |
| 🤖 Auto-approval L0–L3 | Four-level auto-approval assistant with multi-account sync and background keep-alive; prefers permanent allow |
| 📋 Cross-account tasks / briefing | Live summary of running, completed, and pending-review tasks; tap to jump to the conversation |
| 📊 Quota dashboard | Weekly quota percentage, reset date, and remaining tokens shown directly in the account list |
| ⚡ Keep-alive | Keeps windows active to reduce reloads when switching accounts |
| 🔗 Merged sessions / workspace | Combines isolated accounts into one collaborative workspace |
| 🌍 Bilingual UI | Complete Chinese / English interface switching |
| 🌙 Light / dark themes | Launcher and web page themes stay in sync |
| ⬇️ Download manager | Streaming downloads, custom download directory, and integrity checks |
| 📎 File picking / local share zone | Attachment uploads and local share-zone aggregation and feeding |
| 🧩 Extension plugins | Extension plugin support |
| 💾 Account backup | Import / export account configuration backups |
| 🖼️ Avatar & name sync | Reads the video frame from the fixed avatar container and decodes it natively; falls back to a cropped page screenshot if decoding fails |
| 🩺 Diagnostic log export | One-tap diagnostic logs; the button is **only shown in `MuseLauncher-1.0-log.apk`** |

### 📈 Performance

Measured on a tablet in landscape mode with 4 accounts running live true windows simultaneously:

- Process memory: ~**442 MB** average (~579 MB peak), ~90–100 MB per window
- CPU usage: ~**2.9%** average (~12.6% peak)
- Frame rate: ~68 fps average, **100+ fps** steady state

### 🖼️ Screenshots

| Live true windows (中文) | Account list (中文) |
|:---:|:---:|
| <img src="docs/screenshots/ui-4.png" width="420" alt="Live true windows Chinese UI"> | <img src="docs/screenshots/ui-3.png" width="420" alt="Chinese account list"> |
| Live true windows (English) | Account list (English) |
| <img src="docs/screenshots/ui-1.png" width="420" alt="Live true windows English UI"> | <img src="docs/screenshots/ui-2.png" width="420" alt="English account list"> |

### 📥 Installation

1. Download the current (`v1.0`) APK from [**Releases**](https://github.com/GJR787878/muse-launcher-gecko/releases).
2. Requires **Android 10+ (minSdk 29), arm64**.
3. Install directly; builds with the same signing key can be installed over older versions while keeping accounts and login state.
4. Add a Muse account and sign in on first launch; each account gets its own isolated environment.

> The APK is about 94 MB because it bundles the complete Firefox engine; this is expected.

### 🛠️ Build from Source

Requirements: JDK 17 and Android SDK (`compileSdk 37`). The project includes `arm64-v8a` native libraries only.

```bash
./gradlew assembleRelease
```

For a production signing key, set `KEYSTORE_PATH`, `KEYSTORE_PASSWORD`, `KEY_ALIAS`, and `KEY_PASSWORD`. If unset, the in-repo debug signing configuration is used.

### 🙏 Credits & License

This project is based on [seekstars306/muse-launcher](https://github.com/seekstars306/muse-launcher) and ports its browser engine to **GeckoView (Firefox engine)**. Thanks to the original author for the open-source work.

Licensed under the [MIT License](LICENSE).

### 🔍 Keywords

Muse multi-account, muse.ai, Muse launcher, Android launcher, GeckoView, Firefox engine, multi-account isolation, live true windows, auto-approval, quota dashboard, multi-account launcher
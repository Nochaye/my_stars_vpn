# 星斗篷减速器（XingDouPeng）· 项目总览与双端打包手册

> 基于开源代理内核 **mihomo** 打造的极轻、免费、零门槛卡通客户端（作者：Nochaye）

## 1. 整体架构

- **云端后端 (`backend/`)**：已部署至 Cloudflare Workers + KV，自定义域名 `https://connect.362777.xyz`（管理后台 `/admin`）。支持热切换上游机场、签发/封禁好友邀请码、服务端代拉订阅并用 `AES-256-GCM` 加密下发。
- **双端极轻客户端 (`stars-app/`)**：
  - `stars-app/ui/`：**Windows & Android 100% 共用的纯静态卡通前端**（`#e8e8e8 ↔ #212121` 日夜画布、Uiverse 太阳月亮开关、星斗篷小猫圆圈开关、动态进度条上传/下载双卡、离线浏览与预选节点、整组并发测速、4 个 `.wav` 音效、`!` 免费声明）。
  - `stars-app/src-tauri/`：**Windows 超薄 Rust 壳（Tauri v2 + WebView2）**，托管 `mihomo.exe`、Windows 注册表系统代理 + `wininet.dll` 刷新、系统托盘防呆、20 分钟自动巡检更新与封禁。
  - `stars-app/android/`：**Android 超薄原生 Kotlin 壳 + Go `starscore.aar`（`with_gvisor,cmfa` 非 Root 模式）**，使用 `VpnService` 虚拟网卡 + `protect()` 防回环 + 兼容 JS 桥复用同一份 `ui/` + Android 15 安全区适配。

## 2. 一键打包正式版（安全注入 `STARS_PAYLOAD_SECRET`）

密钥绝不写入源码，仅在打包终端临时注入：

```powershell
$env:STARS_PAYLOAD_SECRET = "你的真实PAYLOAD_SECRET"

# 1. 打 Windows 正式版（产出 stars-app\dist\星斗篷减速器.exe 与 XingDouPeng-Windows-x64.zip）
powershell -ExecutionPolicy Bypass -File d:\damn_my_code\project\my_stars_vpn\stars-app\build-release.ps1

# 2. 打 Android 正式版（复用 starscore.aar，产出 stars-app\XingDouPeng-Android-arm64.apk）
powershell -ExecutionPolicy Bypass -File d:\damn_my_code\project\my_stars_vpn\stars-app\build-android.ps1
```

## 3. 实验与参考目录（保留供学习）

- `stars-cli/`：纯 Go 零依赖命令行实验版（约 5.4 MB），含完整基础逻辑与官方 `bin/mihomo.exe`、`runtime/GeoSite.dat`、`runtime/geoip.metadb`。
- `clashtui/` & `clashtui-demo/`：Rust 开源终端客户端体验与兼容学习环境。
- `client/`：早期基于 FlClash (Flutter) 的重型改造方案归档。
- `releases/`：最新双端成品发布归档目录。

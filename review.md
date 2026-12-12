# 星斗篷减速器（XingDouPeng）代码审查报告

> 审查方式：只读审查，没有修改任何源代码。审查日期：2026-12-09

## 审查范围与项目实际形态

先说明一点：这个项目**不是自研隧道协议的 VPN**。数据面（加密隧道、TCP/UDP 转发、分片、TUN 协议栈）全部交给开源内核 **mihomo** 处理。自研代码负责的是"控制面 + 系统接管"：

| 模块 | 职责 | 是否审查 |
|---|---|---|
| `backend/src/*` | Cloudflare Worker：邀请码鉴权、代拉机场订阅、AES-256-GCM 下发 | ✅ 全部 |
| `stars-app/src-tauri/src/*` | Windows 客户端：拉配置/解密、托管 `mihomo.exe`、写注册表系统代理 | ✅ 全部 |
| `stars-app/android/**`（Kotlin + `go-core/starscore.go`） | Android：`VpnService` TUN、gVisor 栈、JS 桥 | ✅ 全部 |
| `stars-app/ui/app.js` | 双端共用前端 | ✅ 重点看 DOM 注入、并发防抖 |
| `stars-cli/*` | 实验版 CLI（README 定位为"实验/参考"） | ✅ 只在问题相同时一并列出 |
| `clashtui/`、`client/`（FlClash 归档）、构建产物、`.wrangler/`、`runtime/`、锁文件 | 第三方代码或归档 | ❌ 跳过 |

因此，"TCP 粘包 / UDP 乱序 / Nonce 复用 / MTU 越界"这类数据面问题**不在自研代码里**。自研代码中下发配置用的 AES-GCM 实现本身没问题：每次随机生成 96-bit IV、带认证标签，Rust 端还校验了 IV 长度。下面列出的都是实际能触发的问题。

---

## P0（致命安全 / 崩溃 / 断网）

### [P0-1] 所有客户端共用一个写死在安装包里的解密密钥，节点凭据又以明文落盘，"加密下发 + 邀请码封禁"这套安全模型实际上不成立

- **位置**：
  - `backend/src/crypto.ts:30-36`：所有客户端共用 `SHA-256(PAYLOAD_SECRET)` 这一把静态密钥
  - `backend/src/index.ts:91-97`：完整 YAML（含所有节点的 server/password/uuid）整包加密下发
  - `stars-app/src-tauri/src/sync.rs:47-51`：`option_env!("STARS_PAYLOAD_SECRET")`，密钥以明文字符串编译进 exe
  - `stars-app/android/app/build.gradle.kts:7,24-25,30`：密钥写进 `BuildConfig`，并且 `isMinifyEnabled = false`
  - `stars-app/src-tauri/src/sync.rs:235-237`、`StarsSync.kt:193`、`stars-cli/sync.go:117-118`：解密后的 YAML **以明文写进** `config.yaml` / `runtime.yaml`
  - `backend/src/upstream.ts:75`：后端明确接受只有 `proxy-providers:` 的订阅
- **触发条件 / 复现路径**：
  1. 拿到 `releases/` 里任意一个 exe 或 APK，跑一下 `strings`（exe）或用 jadx 打开 `BuildConfig`（APK），就能直接读出 `PAYLOAD_SECRET`。
  2. 更简单的办法：拿任意一个有效邀请码激活一次，然后直接打开 `%LOCALAPPDATA%\XingDouPeng\runtime\config.yaml`，所有节点的明文凭据都在里面。
  3. 如果机场订阅用了 `proxy-providers` / `rule-providers`，它们的 URL 里通常带着机场 token，也会原样下发给客户端。
- **后果**：
  - 任何拿过邀请码的人都能**永久**保留并转发全部节点凭据。管理员封禁或删除邀请码后，这些凭据依然有效。所谓"封禁"只能阻止对方以后**同步新配置**，挡不住他继续用已经拿到的节点。
  - 走 `proxy-providers` 的订阅会直接泄露真实机场订阅 token，这和设计目标"真实订阅链接绝不暴露"正面冲突。
  - 在已经有 HTTPS 的前提下，AES-GCM 这一层对客户端持有者来说没有额外防护作用，容易让人误以为配置是安全的。
- **最小修复建议**：
  1. 先接受一个事实：**客户端要用节点，就一定拿得到节点凭据**。不要把 `PAYLOAD_SECRET` 当作秘密，也不要依赖它做访问控制。
  2. 想让封禁真正生效，需要在你和机场之间加一层**自建中转**（比如一台 VPS 上跑 sing-box / mihomo 入站），给每个邀请码分配独立的 UUID 或密码。下发的只是中转凭据，封禁时在中转端删掉对应用户即可。
  3. 短期止血：后端下发前在服务端解析 YAML，把 `proxy-providers` 展开成内联的 `proxies`、删除带 token 的 provider URL；每次封禁用户后，到机场后台重置订阅 token。

### [P0-2] Windows：程序崩溃 / 被强杀 / 内核意外退出时，系统代理会残留，导致整机断网，而且下次启动也不会自动恢复

- **位置**：
  - `stars-app/src-tauri/src/lib.rs:219-227`：开启系统代理后没有任何存活监控
  - `stars-app/src-tauri/src/lib.rs:40-52`：`shutdown_all` 只在托盘退出、关窗、`RunEvent::Exit` 这些正常路径上执行
  - `stars-app/src-tauri/src/lib.rs:368-380`：`run()` 启动时没有检查和清理上次残留的代理
  - `stars-app/src-tauri/src/sysproxy.rs:12-25`
  - `stars-cli/main.go:49-69`：只处理了 SIGINT/SIGTERM，进程被强杀时同样会残留
- **触发条件 / 复现路径**：
  1. 已连接状态下，用任务管理器结束进程，或者遇到 Rust panic（代码里大量 `.lock().unwrap()`）、蓝屏、断电。
  2. 已连接状态下，`mihomo.exe` 自己崩溃，或者被杀毒软件拦截删除（Defender 误报 mihomo 很常见）。此时主程序还活着，但没人察觉内核已经没了。
- **后果**：
  - 注册表里 `HKCU\...\Internet Settings` 仍然是 `ProxyEnable=1`、`ProxyServer=127.0.0.1:17890`，但这个端口已经没有程序在监听。Edge、Chrome 以及所有走 WinINet 的程序都会断网，**重启电脑后依然断网**。
  - 再次打开 App，界面显示"未连接"，也不会修复这个状态。普通用户基本不知道要去手动关代理。
  - 第 2 种情况下，界面还一直显示"星光守护中"；点右上角关闭只会缩到托盘（`lib.rs:494-496`）。
- **最小修复建议**：
  1. 在 `run()` 启动时检查：如果 `ProxyEnable==1` 且 `ProxyServer=="127.0.0.1:17890"`，而当前没有自己的内核在运行，就调用 `disable_system_proxy()`。CLI 也一样处理。
  2. 在 `connect` 成功后启动一个看门狗任务，每 2 秒检查一次 `mihomo.is_running()`。一旦发现内核退出，就关闭系统代理、把 `connected` 设为 false，并 `emit("stars://state", false)`（也可以选择自动重启内核）。
  3. 注册 `std::panic::set_hook`，在 panic 时尽量先关闭系统代理。

---

## P1（逻辑错误 / 并发 / 资源泄漏）

### [P1-1] 后端用旧快照回写邀请码记录，封禁或删除会被悄悄撤销

- **位置**：`backend/src/index.ts:79-100`、`backend/src/storage.ts:154-161`
- **触发条件 / 复现路径**：
  1. 客户端调用 `/api/client/config`，`getInvite` 读到的是 `enabled: true` 的快照。
  2. 刚好缓存未命中，后端要去机场拉订阅，最长要等 15 秒（`upstream.ts:49`）。管理员在这段时间里点了"封禁"或"删除"。
  3. 请求结束时，`waitUntil(touchInviteUsage(...))` 把整条旧记录 `{...record, useCount+1}` 写回 KV，`enabled` 又变回 `true`，被删除的记录也重新出现。
  4. Cloudflare KV 是最终一致的，读缓存最长约 60 秒。封禁后 60 秒内，任何一个边缘节点读到旧值并完成一次同步，都会把封禁覆盖掉，这让窗口比第 2 步描述的还要大。
- **后果**：被封禁的用户实际上一直有效，管理员后台也会重新显示"启用"。对邀请码访问控制来说，这是一个能稳定复现的绕过。
- **最小修复建议**：使用次数和最后使用时间单独存到 `usage:<code>` 这个 key（或者用 D1 / Analytics Engine），客户端请求路径**永远不要整条回写** `invite:<code>`。如果需要强一致的封禁，改用 D1 或 Durable Object 存邀请码状态。

### [P1-2] Windows 系统代理直接覆盖用户原有设置，断开后也不恢复；用户配置了 PAC 时代理还会不生效

- **位置**：`stars-app/src-tauri/src/sysproxy.rs:12-36`、`stars-cli/sysproxy_win.go:19-45`
- **触发条件 / 复现路径**：
  - 用户原来就配置了公司代理（`ProxyServer` / `ProxyOverride`），或者其他代理工具的设置。点"连接"会被直接覆盖；点"断开"只是把 `ProxyEnable` 设为 0。
  - 用户配置了 PAC（`AutoConfigURL`）或开启了"自动检测设置"。WinINet 中这两项优先级高于手动代理。
- **后果**：
  - 断开以后，用户原来的代理配置就没了，内网或公司网络访问不了。
  - 在 PAC 环境下，界面提示"系统代理已开启"，但流量其实根本没有经过 mihomo，属于功能静默失效。
- **最小修复建议**：开启代理前，把 `ProxyEnable`、`ProxyServer`、`ProxyOverride`、`AutoConfigURL` 的原值保存到 `prefs.json`，开启时临时清空 `AutoConfigURL`，断开时按原值恢复。更稳妥的做法是改用 `InternetSetOptionW(INTERNET_OPTION_PER_CONNECTION_OPTION)` 按连接设置，这样拨号或 VPN 连接也能覆盖到。

### [P1-3] Windows：主程序被强杀后 mihomo 成为孤儿进程，固定端口被占住，之后一直无法连接

- **位置**：
  - `stars-app/src-tauri/src/mihomo.rs:184-190`：直接 `spawn`，没有使用 Job Object
  - `stars-app/src-tauri/src/mihomo.rs:193-208`
  - `stars-app/src-tauri/src/sync.rs:9-10`：端口固定为 `17890` / `19090`
  - `stars-app/src-tauri/src/lib.rs:372`：每次启动重新生成随机 `ctrl_secret`
- **触发条件 / 复现路径**：
  1. 已连接时 Tauri 进程被强杀或崩溃。Windows 不会连带结束子进程，所以 `mihomo.exe` 继续占着这两个端口。
  2. 重新打开 App 并点击连接：新启动的 mihomo 绑定端口失败（mihomo 只记日志，不会退出）；`get_version()` 实际连到的是旧进程，因为密钥不一致一直返回 401。
  3. 轮询 60 秒后，提示"等待 mihomo 内核就绪超时"。
- **后果**：用户必须自己去任务管理器结束 `mihomo.exe` 才能恢复。在此之前，旧进程一直用旧配置提供代理，客户端的吊销逻辑（`revoke_and_wipe`）对它完全没有作用。
- **最小修复建议**：创建子进程后，把它加入一个设置了 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` 的 Job Object，主进程一退出子进程就会被结束。另外可以把 PID 写到 `runtime/mihomo.pid`，启动前先清理同一路径下的残留进程；或者在启动前检测端口占用并给出明确提示。

### [P1-4] Android：VPN 只接管了 IPv4，IPv6 流量会绕过隧道直接出去

- **位置**：`stars-app/android/app/src/main/java/xyz/stars362777/xingdoupeng/StarsVpnService.kt:91-97`、`stars-app/android/go-core/starscore.go:82-93`
- **触发条件 / 复现路径**：手机所在网络支持 IPv6（国内三大运营商的移动网络默认都是双栈），并且出现以下任一情况：机场 YAML 里设置了 `ipv6: true` 或 DNS 返回了 AAAA 记录；某个 App 直接连 IPv6 地址；某个 App 自带 DoH 解析出 IPv6 地址。`VpnService.Builder` 只调用了 `addRoute("0.0.0.0", 0)`，没有添加任何 IPv6 地址和路由。
- **后果**：所有 IPv6 连接都从物理网卡直接出去，会**泄露真实 IP**、绕开分流规则，访问被墙的 IPv6 站点也会失败。
- **最小修复建议**：在 Builder 上补 `addAddress("fdfe:dcba:9876::1", 126)` 和 `addRoute("::", 0)`，同时在 `LC.Tun` 里填写 `Inet6Address`。如果暂时不打算支持 IPv6，也至少要把 `::/0` 路由进 TUN（相当于丢弃，防止泄漏），并在 `patchMihomoYaml` 里强制写入 `ipv6: false`。

### [P1-5] Android：连接超时后再次点击，会并发执行 `startVpnInternal`，导致 TUN fd 泄漏、状态错乱

- **位置**：
  - `MainActivity.kt:190-199`：25 秒超时
  - `StarsVpnService.kt:69-72`：每个 START 都开一个新协程，没有互斥
  - `StarsVpnService.kt:60, 100-111, 148-154`：`vpnInterface` 没有任何同步保护
- **触发条件 / 复现路径**：第一次启动比较慢。例如订阅使用 `proxy-providers`，`hub.Parse` 需要先联网拉取 provider；或者设备性能差、配置很大；而服务自身的就绪轮询最坏情况远超 25 秒。这时 UI 超时、`busy` 状态被复位，用户再点一次，第二个 `ACTION_START` 就会在 `Dispatchers.IO` 上和第一个**并发**执行。
- **后果**：第二个协程的 `stopCoreOnly()` 可能关掉第一个协程刚建立、正准备交给 `Starscore.start` 的 fd；也可能两个协程都对 `vpnInterface` 赋值，导致其中一个 `ParcelFileDescriptor` 永远不会被关闭（fd 泄漏）。最终可能出现"显示已连接但没有流量"，或者后完成的失败路径执行 `stopVpnInternal()`，把另一个已经成功的会话停掉。
- **最小修复建议**：在 Service 里用 `kotlinx.coroutines.sync.Mutex`（或单线程 dispatcher）把 start/stop 串行化，同时保存启动用的 `Job`：新的 START 到来时，要么忽略，要么先取消旧的 Job。UI 侧的超时时间要不小于服务端最长等待时间。

---

## P2（明显性能瓶颈 / 高风险可维护性隐患）

### [P2-1] 管理后台接口没有频率限制和锁定，可以被在线爆破密码

- **位置**：`backend/src/admin.ts:23-34`
- **触发条件 / 复现路径**：`https://connect.362777.xyz/api/admin/*` 直接暴露在公网，攻击者可以无限次尝试 `X-Admin-Password`。
- **后果**：一旦密码强度不够，攻击者就能拿到真实机场订阅链接、生成邀请码、甚至把上游换成恶意配置。上游一旦被换，所有客户端都会自动同步并加载攻击者控制的节点和规则，等于全员中间人。
- **最小修复建议**：在 `/admin` 和 `/api/admin/*` 前面加上 Cloudflare Access（零代码改动），或者配置 Cloudflare Rate Limiting 规则；也可以用 KV 按 IP 计数，连续失败后锁定一段时间。

### [P2-2] 机场 YAML 只按顶层行前缀做过滤，`listeners` / `external-controller-tls` / `dns.listen` / Windows 端的 `tun` 都没有剥离

- **位置**：`stars-app/src-tauri/src/sync.rs:248-282`、`StarsSync.kt:233-263`、`stars-cli/sync.go:126-163`
- **触发条件 / 复现路径**：上游订阅（第三方机场，或管理员切换后的新机场）包含以下内容之一：`listeners: [{listen: 0.0.0.0, ...}]`、`external-controller-tls: 0.0.0.0:9443`、`dns: {listen: 0.0.0.0:53}`，或者 Windows 端的 `tun: {enable: true}`（只有 Android 端剥离了 `tun`）；也可能是带 BOM 或 flow-style 的写法，前缀匹配直接失效。
- **后果**：可能在公共 Wi-Fi 上向局域网开放一个无鉴权的代理入站，别人可以白嫖机场流量；控制口或 DNS 端口也会对外暴露；如果用户以管理员身份运行，`tun` 还会接管 Windows 路由，而 `disconnect` 逻辑完全不知道它的存在。
- **最小修复建议**：Tauri 端已经依赖了 `serde_yml`，改成真正解析 YAML，只保留白名单字段（`proxies`、`proxy-groups`、`rules`、`rule-providers`、`proxy-providers`、`dns`，其中 `dns.listen` 强制清空），然后再注入本地参数。桌面端强制 `tun.enable=false`。

### [P2-3] Android：本地 `mixed-port 17890` 没有鉴权，同一台设备上的任意 App 都能访问

- **位置**：`StarsSync.kt:252-259`
- **触发条件 / 复现路径**：VPN 开启期间，任何 App 都可以连接 `127.0.0.1:17890`，不需要任何权限。
- **后果**：其他 App 可以借此探测到正在使用代理，并通过这个端口拿到出口 IP，也能直接蹭用机场流量。而 TUN 模式本身根本用不到这个端口。
- **最小修复建议**：Android 端把 `mixed-port` 设为 0 或直接不写；如果确实需要，就加上 `authentication`。

### [P2-4] 配置文件写入不是原子的，热重载失败也被忽略，可能把可用配置变成坏配置

- **位置**：`stars-app/src-tauri/src/sync.rs:235-237`、`lib.rs:181-183`、`lib.rs:476-478`、`StarsSync.kt:193`、`MainActivity.kt:165`
- **触发条件 / 复现路径**：
  1. 写入 `config.yaml` 的过程中发生崩溃或断电，文件被截断。
  2. 新下发的 YAML 本地 mihomo 版本解析不了。`reload_config` 返回的错误被 `let _` 丢弃，界面照样提示"同步完成 vX"，`prefs.version` 也已经更新。
- **后果**：当前连接还在用旧配置，但磁盘上已经是坏文件；下次连接直接失败。而且版本号已经更新，后台巡检不会再去重新拉取。
- **最小修复建议**：先写到 `config.yaml.tmp`，执行 `mihomo -t -f tmp` 校验通过后再 rename 覆盖。只有在热重载成功后才更新 `prefs.version`，失败时保留上一份可用配置。

---

## 总体评估

**目前不建议对外发布。** 作为几个熟人之间共享机场的工具，功能链路是通的：前端统一做了 `escapeHtml`、有 `busy` 防抖，Android 用 `addDisallowedApplication` 加 `protect()` 双重防回环，本地控制口使用随机密钥，Rust 端校验了 IV 长度，这些地方都做得比较认真。问题在于两点：一是**安全模型本身不成立**，封禁管不住已经拿到节点的人（P0-1、P1-1）；二是 **Windows 端缺少异常恢复**，一旦崩溃就会让用户断网（P0-2、P1-3）。

另外请注意：Windows 端使用的是"系统代理"模式，不是 TUN。不走 WinINet 代理的程序（大部分游戏、命令行工具、UDP 流量）都会直接连接。如果对用户宣传的是"VPN / 全局加速"，需要讲清楚这一点。

**建议修复顺序**：

1. **P0-2 加 P1-3**：Windows 端增加启动自愈、内核看门狗和 Job Object。改动小，解决的是断网这种最直接的用户投诉。
2. **P1-1**：把邀请码使用统计拆到独立的 key，大约十行代码，就能堵住"封禁被撤销"。
3. **P0-1**：至少先在服务端展开 `proxy-providers`、封禁后重置机场 token。长期方案是加自建中转，给每个用户分配独立凭据。
4. **P1-4**：Android 接管 IPv6，堵住泄漏。
5. 其余 P1 / P2 按需处理。其中 P2-1（给后台套上 Cloudflare Access）成本几乎为零，建议顺手做掉。

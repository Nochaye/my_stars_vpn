package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
)

func main() {
	reader := bufio.NewReader(os.Stdin)

	fmt.Println("==========================================")
	fmt.Println("   星斗篷减速器 · 极简纯命令行实验版 (CLI)")
	fmt.Println("   后端: " + defaultServerURL)
	fmt.Printf("   本地代理: 127.0.0.1:%d | 控制口: %s\n", localProxyPort, localCtrlAddr)
	fmt.Println("==========================================")

	if RecoverStaleProxy(localProxyPort) {
		fmt.Println("[自愈] 检测到上次异常退出残留的系统代理，已自动关闭恢复网络")
	}

	// 1. 准备路径与随机本地控制口密钥
	workDir, _ := os.Getwd()
	runtimeDir := filepath.Join(workDir, "runtime")
	binPath := filepath.Join(workDir, "bin", "mihomo.exe")
	ctrlSecret := randomHex(12)

	// 2. 读取 PAYLOAD_SECRET 和邀请码（优先环境变量，方便调试，绝不硬编码进代码）
	secret := strings.TrimSpace(os.Getenv("STARS_PAYLOAD_SECRET"))
	if secret == "" {
		secret = prompt(reader, "请输入后端 PAYLOAD_SECRET 密钥: ")
	}
	inviteCode := strings.TrimSpace(os.Getenv("STARS_INVITE_CODE"))
	if inviteCode == "" {
		inviteCode = prompt(reader, "请输入邀请码 (如 STARS-XXXX-XXXX): ")
	}

	stars := NewStarsClient(defaultServerURL, secret, inviteCode)
	mihomo := NewMihomoController(binPath, runtimeDir, localCtrlAddr, ctrlSecret)

	configPath := filepath.Join(runtimeDir, "runtime.yaml")
	proxyEnabled := false

	// 退出清理函数：无论正常退出还是 Ctrl+C，保证停掉 mihomo 并还原系统代理
	cleanup := func() {
		if proxyEnabled {
			fmt.Println("\n[清理] 正在关闭 Windows 系统代理...")
			_ = DisableSystemProxy()
			proxyEnabled = false
		}
		if mihomo.IsRunning() {
			fmt.Println("[清理] 正在停止 mihomo 内核...")
			_ = mihomo.Stop()
		}
	}
	defer cleanup()

	// 监听 Ctrl+C 信号
	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, os.Interrupt, syscall.SIGTERM)
	go func() {
		<-sigCh
		cleanup()
		os.Exit(0)
	}()

	// 主交互循环
	for {
		fmt.Println("\n------------------------------------------")
		fmt.Printf("状态: 内核[%s] | 系统代理[%s]\n",
			boolText(mihomo.IsRunning(), "运行中", "未启动"),
			boolText(proxyEnabled, "已开启", "未开启"),
		)
		fmt.Println("  1. 拉取并解密最新配置 (Cloudflare -> runtime.yaml)")
		fmt.Println("  2. 启动 mihomo 内核")
		fmt.Println("  3. 开启 / 关闭 Windows 系统代理")
		fmt.Println("  4. 查看节点列表 & 切换节点")
		fmt.Println("  5. 测试当前节点延迟")
		fmt.Println("  6. 查看实时上传 / 下载速度")
		fmt.Println("  7. 检查邀请码状态 & 云端版本号")
		fmt.Println("  8. 停止 mihomo 内核（同时关系统代理）")
		fmt.Println("  0. 退出")
		choice := prompt(reader, "请选择操作 [0-8]: ")

		switch choice {
		case "1":
			fmt.Println("[同步] 正在请求 Cloudflare 后端并 AES-256-GCM 解密...")
			ver, count, savedPath, err := stars.FetchAndSaveConfig(runtimeDir, ctrlSecret)
			if err != nil {
				fmt.Println("  ❌ 失败:", err)
			} else {
				configPath = savedPath
				fmt.Printf("  ✅ 同步成功！版本 v%d，共 %d 个节点\n", ver, count)
				fmt.Printf("  📄 已生成本地配置: %s\n", savedPath)
			}

		case "2":
			if _, err := os.Stat(configPath); err != nil {
				fmt.Println("  ⚠️ 还没有配置文件，请先执行 [1] 拉取并解密配置")
				continue
			}
			fmt.Println("[启动] 正在拉起 mihomo.exe...")
			if err := mihomo.Start(configPath); err != nil {
				fmt.Println("  ❌ 启动失败:", err)
			} else {
				fmt.Printf("  ✅ mihomo 已启动！代理端口 127.0.0.1:%d\n", localProxyPort)
			}

		case "3":
			if !proxyEnabled {
				if !mihomo.IsRunning() {
					fmt.Println("  ⚠️ 请先执行 [2] 启动 mihomo，再开系统代理（否则会断网）")
					continue
				}
				if err := EnableSystemProxy(localProxyPort); err != nil {
					fmt.Println("  ❌ 开启失败:", err)
				} else {
					proxyEnabled = true
					fmt.Printf("  ✅ 已开启 Windows 系统代理 -> 127.0.0.1:%d\n", localProxyPort)
				}
			} else {
				if err := DisableSystemProxy(); err != nil {
					fmt.Println("  ❌ 关闭失败:", err)
				} else {
					proxyEnabled = false
					fmt.Println("  ✅ 已关闭 Windows 系统代理")
				}
			}

		case "4":
			if !mihomo.IsRunning() {
				fmt.Println("  ⚠️ 请先启动 mihomo")
				continue
			}
			groups, err := mihomo.GetSelectorGroups()
			if err != nil || len(groups) == 0 {
				fmt.Println("  ❌ 获取节点组失败:", err)
				continue
			}
			g := groups[0]
			fmt.Printf("\n主策略组: [%s] | 当前选中: %s\n", g.Name, g.Now)
			for i, name := range g.All {
				mark := "  "
				if name == g.Now {
					mark = "👉"
				}
				fmt.Printf("  %s [%2d] %s\n", mark, i+1, name)
			}
			idxStr := prompt(reader, "输入序号切换节点（直接回车返回）: ")
			if idxStr == "" {
				continue
			}
			idx, err := strconv.Atoi(idxStr)
			if err != nil || idx < 1 || idx > len(g.All) {
				fmt.Println("  ⚠️ 无效序号")
				continue
			}
			target := g.All[idx-1]
			if err := mihomo.SelectProxy(g.Name, target); err != nil {
				fmt.Println("  ❌ 切换失败:", err)
			} else {
				fmt.Printf("  ✅ 已切换至: %s\n", target)
			}

		case "5":
			if !mihomo.IsRunning() {
				fmt.Println("  ⚠️ 请先启动 mihomo")
				continue
			}
			groups, err := mihomo.GetSelectorGroups()
			if err != nil || len(groups) == 0 {
				fmt.Println("  ❌ 获取节点失败:", err)
				continue
			}
			current := groups[0].Now
			fmt.Printf("[测速] 正在测试 [%s] 的延迟...\n", current)
			delay, err := mihomo.TestDelay(current)
			if err != nil {
				fmt.Println("  ❌", err)
			} else {
				fmt.Printf("  ⚡ 延迟: %d ms\n", delay)
			}

		case "6":
			if !mihomo.IsRunning() {
				fmt.Println("  ⚠️ 请先启动 mihomo")
				continue
			}
			fmt.Println("[网速] 正在订阅 mihomo /traffic 实时流量（按回车返回菜单）...")
			ctx, cancel := context.WithCancel(context.Background())
			go func() {
				_, _ = reader.ReadString('\n')
				cancel()
			}()
			_ = mihomo.WatchTraffic(ctx, func(up, down int64) {
				fmt.Printf("\r  ↑ 上传: %-12s | ↓ 下载: %-12s   ", formatSpeed(up), formatSpeed(down))
			})
			fmt.Println()

		case "7":
			res, code, err := stars.Check()
			if err != nil {
				fmt.Println("  ❌ 请求失败:", err)
			} else if !res.OK {
				fmt.Printf("  🚫 不可用 (HTTP %d): %s\n", code, res.Error)
			} else {
				fmt.Printf("  ✅ 邀请码有效！备注: %s | 云端版本: v%d | 更新时间: %s\n",
					res.Label, res.Version, res.UpdatedAt)
			}

		case "8":
			if proxyEnabled {
				_ = DisableSystemProxy()
				proxyEnabled = false
				fmt.Println("  ✅ 已关闭系统代理")
			}
			if mihomo.IsRunning() {
				_ = mihomo.Stop()
				fmt.Println("  ✅ 已停止 mihomo 内核")
			} else {
				fmt.Println("  ℹ️ mihomo 当前未运行")
			}

		case "0":
			fmt.Println("拜拜喵～")
			return

		default:
			fmt.Println("  ⚠️ 请输入 0 到 8 之间的数字")
		}
	}
}

func prompt(r *bufio.Reader, label string) string {
	fmt.Print(label)
	s, _ := r.ReadString('\n')
	return strings.TrimSpace(s)
}

func randomHex(nBytes int) string {
	b := make([]byte, nBytes)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func boolText(v bool, yes, no string) string {
	if v {
		return yes
	}
	return no
}

func formatSpeed(bytesPerSec int64) string {
	const (
		KB = 1024
		MB = 1024 * KB
	)
	switch {
	case bytesPerSec >= MB:
		return fmt.Sprintf("%.2f MB/s", float64(bytesPerSec)/float64(MB))
	case bytesPerSec >= KB:
		return fmt.Sprintf("%.1f KB/s", float64(bytesPerSec)/float64(KB))
	default:
		return fmt.Sprintf("%d B/s", bytesPerSec)
	}
}

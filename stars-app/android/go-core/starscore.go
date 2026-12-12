package starscore

import (
	"fmt"
	"net/netip"
	"os"
	"runtime/debug"
	"sync"
	"syscall"

	"github.com/metacubex/mihomo/component/dialer"
	"github.com/metacubex/mihomo/component/resolver"
	"github.com/metacubex/mihomo/config"
	"github.com/metacubex/mihomo/constant"
	"github.com/metacubex/mihomo/hub"
	"github.com/metacubex/mihomo/hub/executor"
	LC "github.com/metacubex/mihomo/listener/config"
	"github.com/metacubex/mihomo/listener/sing_tun"
	"github.com/metacubex/mihomo/tunnel"
)

// SocketProtector 由 Android Kotlin 端的 VpnService 实现，用来保护外发 socket 不回环进 TUN
type SocketProtector interface {
	Protect(fd int32) bool
}

var (
	mu          sync.Mutex
	tunListener *sing_tun.Listener
	protectorMu sync.RWMutex
	protector   SocketProtector
)

func init() {
	// 关键防回环钩子：mihomo 建立的每一个对外 TCP/UDP socket 都会先经 VpnService.protect(fd)
	dialer.DefaultSocketHook = func(network, address string, conn syscall.RawConn) error {
		protectorMu.RLock()
		p := protector
		protectorMu.RUnlock()
		if p == nil {
			return nil
		}
		_ = conn.Control(func(fd uintptr) {
			_ = p.Protect(int32(fd))
		})
		return nil
	}
}

// ValidateConfig [P2-4 修复] 静默校验 YAML 配置能否被 mihomo 正确解析，不干扰当前运行中的隧道
func ValidateConfig(homeDir, configPath string) error {
	constant.SetHomeDir(homeDir)
	rawBytes, err := os.ReadFile(configPath)
	if err != nil {
		return fmt.Errorf("读取待校验配置失败: %w", err)
	}
	rawCfg, err := config.UnmarshalRawConfig(rawBytes)
	if err != nil {
		return fmt.Errorf("YAML 语法校验失败: %w", err)
	}
	if _, err := config.ParseRawConfig(rawCfg); err != nil {
		return fmt.Errorf("mihomo 配置校验失败: %w", err)
	}
	return nil
}

// Start 启动 mihomo 核心并将 Android VpnService 的 tunFd 接入 TUN 引擎（双栈 IPv4 + IPv6 防泄漏）
func Start(homeDir, configPath string, tunFd int32, p SocketProtector) error {
	mu.Lock()
	defer mu.Unlock()

	stopLocked()

	protectorMu.Lock()
	protector = p
	protectorMu.Unlock()

	constant.SetHomeDir(homeDir)
	constant.SetConfig(configPath)

	// 1. 读取并解析 mihomo 配置（同时拉起 config.yaml 里指定的 external-controller 127.0.0.1:19090）
	rawCfg, err := os.ReadFile(configPath)
	if err != nil {
		clearProtector()
		return fmt.Errorf("读取配置文件失败: %w", err)
	}
	if err := hub.Parse(rawCfg); err != nil {
		clearProtector()
		return fmt.Errorf("加载 mihomo 配置失败: %w", err)
	}

	// 2. 复制 tunFd 并交给 sing_tun 接管整机 IPv4 + IPv6 流量
	dupFd, err := syscall.Dup(int(tunFd))
	if err != nil {
		executor.Shutdown()
		clearProtector()
		return fmt.Errorf("复制 tunFd 失败: %w", err)
	}

	// [P1-4 修复] 同时配置 IPv4 与 IPv6 地址，接管双栈移动网络的全部 IPv6 流量，防止真实 IP 泄漏
	prefix4 := netip.MustParsePrefix("172.19.0.1/30")
	prefix6 := netip.MustParsePrefix("fdfe:dcba:9876::1/126")
	opts := LC.Tun{
		Enable:              true,
		Device:              "XingDouPeng",
		Stack:               constant.TunGvisor,
		DNSHijack:           []string{"172.19.0.2:53", "[fdfe:dcba:9876::2]:53", "any:53"},
		AutoRoute:           false,
		AutoDetectInterface: false,
		Inet4Address:        []netip.Prefix{prefix4},
		Inet6Address:        []netip.Prefix{prefix6},
		MTU:                 9000,
		FileDescriptor:      dupFd,
	}

	l, err := sing_tun.New(opts, tunnel.Tunnel)
	if err != nil {
		_ = syscall.Close(dupFd)
		executor.Shutdown()
		clearProtector()
		return fmt.Errorf("启动 TUN 监听失败: %w", err)
	}
	tunListener = l
	resolver.ResetConnection()
	return nil
}

// Stop 关闭 TUN、停止 mihomo 并释放内存
func Stop() {
	mu.Lock()
	defer mu.Unlock()
	stopLocked()
}

func stopLocked() {
	if tunListener != nil {
		_ = tunListener.Close()
		tunListener = nil
	}
	executor.Shutdown()
	clearProtector()
	debug.FreeOSMemory()
}

func clearProtector() {
	protectorMu.Lock()
	protector = nil
	protectorMu.Unlock()
}

// IsRunning 返回 TUN 内核是否正在运行
func IsRunning() bool {
	mu.Lock()
	defer mu.Unlock()
	return tunListener != nil
}

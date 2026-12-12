//go:build windows

package main

import (
	"fmt"
	"os/exec"
	"strings"
	"syscall"
)

const (
	internetSettingsKey      = `HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings`
	internetOptionRefresh    = 37
	internetOptionSettingChg = 39
	defaultProxyBypass       = `localhost;127.*;10.*;172.16.*;172.17.*;172.18.*;172.19.*;172.20.*;172.21.*;172.22.*;172.23.*;172.24.*;172.25.*;172.26.*;172.27.*;172.28.*;172.29.*;172.30.*;172.31.*;192.168.*;<local>`
)

// EnableSystemProxy 开启 Windows 系统代理并立即通知浏览器/系统刷新
func EnableSystemProxy(port int) error {
	server := fmt.Sprintf("127.0.0.1:%d", port)
	cmds := [][]string{
		{"add", internetSettingsKey, "/v", "ProxyEnable", "/t", "REG_DWORD", "/d", "1", "/f"},
		{"add", internetSettingsKey, "/v", "ProxyServer", "/t", "REG_SZ", "/d", server, "/f"},
		{"add", internetSettingsKey, "/v", "ProxyOverride", "/t", "REG_SZ", "/d", defaultProxyBypass, "/f"},
	}
	for _, args := range cmds {
		if out, err := exec.Command("reg.exe", args...).CombinedOutput(); err != nil {
			return fmt.Errorf("写注册表失败: %w (%s)", err, string(out))
		}
	}
	notifyProxyChanged()
	return nil
}

// DisableSystemProxy 关闭 Windows 系统代理并通知刷新
func DisableSystemProxy() error {
	out, err := exec.Command("reg.exe", "add", internetSettingsKey,
		"/v", "ProxyEnable", "/t", "REG_DWORD", "/d", "0", "/f",
	).CombinedOutput()
	if err != nil {
		return fmt.Errorf("关闭系统代理失败: %w (%s)", err, string(out))
	}
	notifyProxyChanged()
	return nil
}

// RecoverStaleProxy 启动自愈：如果上次强杀残留了指向本程序端口的系统代理，自动关闭恢复网络
func RecoverStaleProxy(port int) bool {
	enOut, err1 := exec.Command("reg.exe", "query", internetSettingsKey, "/v", "ProxyEnable").CombinedOutput()
	srvOut, err2 := exec.Command("reg.exe", "query", internetSettingsKey, "/v", "ProxyServer").CombinedOutput()
	if err1 != nil || err2 != nil {
		return false
	}
	expected := fmt.Sprintf("127.0.0.1:%d", port)
	if strings.Contains(string(enOut), "0x1") && strings.Contains(string(srvOut), expected) {
		_ = DisableSystemProxy()
		return true
	}
	return false
}

// notifyProxyChanged 调用 Win32 wininet.dll 的 InternetSetOptionW
// 如果不调它，改完注册表后 Chrome/Edge 可能要重启才生效；调了之后立刻生效！
func notifyProxyChanged() {
	wininet := syscall.NewLazyDLL("wininet.dll")
	proc := wininet.NewProc("InternetSetOptionW")
	_, _, _ = proc.Call(0, internetOptionSettingChg, 0, 0)
	_, _, _ = proc.Call(0, internetOptionRefresh, 0, 0)
}

package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const (
	defaultServerURL = "https://connect.362777.xyz"
	localProxyPort   = 17890 // 本地代理端口（避开常见 7890/7897 防冲突）
	localCtrlAddr    = "127.0.0.1:19090"
)

type checkResponse struct {
	OK        bool   `json:"ok"`
	Error     string `json:"error"`
	Label     string `json:"label"`
	Version   int    `json:"version"`
	UpdatedAt string `json:"updatedAt"`
	Ready     bool   `json:"ready"`
}

type configResponse struct {
	OK         bool             `json:"ok"`
	Error      string           `json:"error"`
	Version    int              `json:"version"`
	UpdatedAt  string           `json:"updatedAt"`
	ProxyCount int              `json:"proxyCount"`
	FromCache  bool             `json:"fromCache"`
	Payload    EncryptedPayload `json:"payload"`
}

type decryptedBundle struct {
	Version   int    `json:"version"`
	FetchedAt string `json:"fetchedAt"`
	YAML      string `json:"yaml"`
}

// StarsClient 负责与 Cloudflare Workers 后端通信
type StarsClient struct {
	ServerURL  string
	Secret     string
	InviteCode string
	HTTP       *http.Client
}

func NewStarsClient(serverURL, secret, inviteCode string) *StarsClient {
	return &StarsClient{
		ServerURL:  strings.TrimRight(serverURL, "/"),
		Secret:     secret,
		InviteCode: strings.TrimSpace(inviteCode),
		HTTP:       &http.Client{Timeout: 20 * time.Second},
	}
}

// Check 轻量检查邀请码是否有效、是否被封禁、服务端最新版本号是多少
func (c *StarsClient) Check() (*checkResponse, int, error) {
	body, _ := json.Marshal(map[string]string{"inviteCode": c.InviteCode})
	resp, err := c.HTTP.Post(c.ServerURL+"/api/client/check", "application/json", bytes.NewReader(body))
	if err != nil {
		return nil, 0, err
	}
	defer resp.Body.Close()

	raw, _ := io.ReadAll(resp.Body)
	var out checkResponse
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, resp.StatusCode, fmt.Errorf("解析响应失败 (HTTP %d): %s", resp.StatusCode, string(raw))
	}
	return &out, resp.StatusCode, nil
}

// FetchAndSaveConfig 拉取加密订阅 -> AES-GCM 解密 -> 注入本地端口与控制 API -> 写入 runtime.yaml
func (c *StarsClient) FetchAndSaveConfig(runtimeDir, ctrlSecret string) (version int, proxyCount int, configPath string, err error) {
	body, _ := json.Marshal(map[string]string{"inviteCode": c.InviteCode})
	resp, err := c.HTTP.Post(c.ServerURL+"/api/client/config", "application/json", bytes.NewReader(body))
	if err != nil {
		return 0, 0, "", err
	}
	defer resp.Body.Close()

	raw, _ := io.ReadAll(resp.Body)
	var out configResponse
	if err := json.Unmarshal(raw, &out); err != nil {
		return 0, 0, "", fmt.Errorf("解析响应失败 (HTTP %d): %s", resp.StatusCode, string(raw))
	}
	if resp.StatusCode == 401 || resp.StatusCode == 403 {
		return 0, 0, "", fmt.Errorf("访问被拒绝 (HTTP %d): %s", resp.StatusCode, out.Error)
	}
	if !out.OK {
		return 0, 0, "", fmt.Errorf("后端返回错误: %s", out.Error)
	}

	// 解密密文
	plain, err := decryptPayload(c.Secret, out.Payload)
	if err != nil {
		return 0, 0, "", err
	}
	var bundle decryptedBundle
	if err := json.Unmarshal(plain, &bundle); err != nil {
		return 0, 0, "", fmt.Errorf("解析解密后的 JSON 失败: %w", err)
	}

	// 重写顶层端口与控制口配置，确保 mihomo 按我们的约定监听
	finalYAML := patchMihomoYAML(bundle.YAML, localProxyPort, localCtrlAddr, ctrlSecret)

	if err := os.MkdirAll(runtimeDir, 0o755); err != nil {
		return 0, 0, "", err
	}
	configPath = filepath.Join(runtimeDir, "runtime.yaml")
	if err := os.WriteFile(configPath, []byte(finalYAML), 0o600); err != nil {
		return 0, 0, "", err
	}
	return out.Version, out.ProxyCount, configPath, nil
}

// patchMihomoYAML 去掉机场 YAML 里自带的顶层端口/控制器字段，统一换成我们自己的配置
// 这样不需要引入重量级 YAML 解析库，也不会破坏机场原来的 proxies / rules
func patchMihomoYAML(rawYAML string, mixedPort int, ctrlAddr, ctrlSecret string) string {
	stripPrefixes := []string{
		"port:", "socks-port:", "redir-port:", "tproxy-port:", "mixed-port:",
		"allow-lan:", "external-controller:", "secret:", "external-ui:",
		"mode:", "log-level:",
	}

	lines := strings.Split(strings.ReplaceAll(rawYAML, "\r\n", "\n"), "\n")
	kept := make([]string, 0, len(lines)+8)
	for _, line := range lines {
		// 只过滤顶层字段（不以空格或 Tab 开头）
		if len(line) > 0 && line[0] != ' ' && line[0] != '\t' {
			skip := false
			for _, p := range stripPrefixes {
				if strings.HasPrefix(line, p) {
					skip = true
					break
				}
			}
			if skip {
				continue
			}
		}
		kept = append(kept, line)
	}

	header := fmt.Sprintf(`# 由 stars-cli 自动注入的本地运行参数
mixed-port: %d
allow-lan: false
mode: rule
log-level: warning
external-controller: %s
secret: "%s"

`, mixedPort, ctrlAddr, ctrlSecret)

	return header + strings.Join(kept, "\n")
}

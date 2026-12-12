package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"sort"
	"sync"
	"time"
)

// MihomoController 负责管理 mihomo.exe 子进程，以及调用它的本地控制 API
type MihomoController struct {
	BinPath    string // mihomo.exe 路径
	RuntimeDir string // mihomo 工作目录（存放 runtime.yaml、Geo 数据库等）
	CtrlAddr   string // 控制口地址，如 127.0.0.1:19090
	CtrlSecret string // 控制口 Bearer 密钥

	mu   sync.Mutex
	cmd  *exec.Cmd
	http *http.Client
}

func NewMihomoController(binPath, runtimeDir, ctrlAddr, ctrlSecret string) *MihomoController {
	return &MihomoController{
		BinPath:    binPath,
		RuntimeDir: runtimeDir,
		CtrlAddr:   ctrlAddr,
		CtrlSecret: ctrlSecret,
		// 注意：调本地 127.0.0.1 控制口绝不能走系统代理，所以显式禁用 Proxy
		http: &http.Client{
			Timeout:   8 * time.Second,
			Transport: &http.Transport{Proxy: nil},
		},
	}
}

func (m *MihomoController) IsRunning() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.cmd != nil && m.cmd.Process != nil
}

// Start 启动 mihomo 子进程，并等待本地控制 API 就绪
func (m *MihomoController) Start(configPath string) error {
	m.mu.Lock()
	if m.cmd != nil && m.cmd.Process != nil {
		m.mu.Unlock()
		return fmt.Errorf("mihomo 已经在运行中")
	}
	if _, err := os.Stat(m.BinPath); err != nil {
		m.mu.Unlock()
		return fmt.Errorf("找不到 mihomo 内核文件 %s，请先放置 mihomo.exe", m.BinPath)
	}

	// 启动命令：mihomo.exe -d <工作目录> -f <配置文件>
	cmd := exec.Command(m.BinPath, "-d", m.RuntimeDir, "-f", configPath)
	// 把 mihomo 的错误输出写到日志文件，方便排查问题又不污染交互命令行
	logFile, _ := os.OpenFile(m.RuntimeDir+"/mihomo.log", os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
	if logFile != nil {
		cmd.Stdout = logFile
		cmd.Stderr = logFile
	}

	if err := cmd.Start(); err != nil {
		if logFile != nil {
			logFile.Close()
		}
		m.mu.Unlock()
		return fmt.Errorf("启动 mihomo 失败: %w", err)
	}
	m.cmd = cmd
	m.mu.Unlock()

	// 后台监听进程退出，防止僵尸进程并清理状态
	go func() {
		_ = cmd.Wait()
		if logFile != nil {
			logFile.Close()
		}
		m.mu.Lock()
		if m.cmd == cmd {
			m.cmd = nil
		}
		m.mu.Unlock()
	}()

	// 轮询 /version，最多等 60 秒（首次启动如果缺 GeoIP/GeoSite 数据库会自动下载，可能需 20~30 秒）
	startTime := time.Now()
	deadline := startTime.Add(60 * time.Second)
	lastHint := startTime
	for time.Now().Before(deadline) {
		if ver, err := m.GetVersion(); err == nil {
			fmt.Printf("  [mihomo] 内核就绪，版本: %s (耗时 %.1fs)\n", ver, time.Since(startTime).Seconds())
			return nil
		}
		if !m.IsRunning() {
			return fmt.Errorf("mihomo 启动后立刻退出了，请查看 %s/mihomo.log", m.RuntimeDir)
		}
		if time.Since(lastHint) >= 3*time.Second {
			fmt.Printf("  [mihomo] 正在初始化/加载地理规则库... (已等待 %.0fs)\n", time.Since(startTime).Seconds())
			lastHint = time.Now()
		}
		time.Sleep(250 * time.Millisecond)
	}
	_ = m.Stop()
	return fmt.Errorf("等待 mihomo 控制口超时，请查看 %s/mihomo.log", m.RuntimeDir)
}

// Stop 强制结束 mihomo 子进程
func (m *MihomoController) Stop() error {
	m.mu.Lock()
	cmd := m.cmd
	m.cmd = nil
	m.mu.Unlock()

	if cmd == nil || cmd.Process == nil {
		return nil
	}
	return cmd.Process.Kill()
}

// doAPI 统一封装带 Authorization 头的本地 API 请求
func (m *MihomoController) doAPI(method, path string, body any) ([]byte, int, error) {
	var reader io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		reader = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, "http://"+m.CtrlAddr+path, reader)
	if err != nil {
		return nil, 0, err
	}
	if m.CtrlSecret != "" {
		req.Header.Set("Authorization", "Bearer "+m.CtrlSecret)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := m.http.Do(req)
	if err != nil {
		return nil, 0, err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	return raw, resp.StatusCode, nil
}

// GetVersion 调用 GET /version 确认内核存活
func (m *MihomoController) GetVersion() (string, error) {
	raw, code, err := m.doAPI("GET", "/version", nil)
	if err != nil {
		return "", err
	}
	if code != 200 {
		return "", fmt.Errorf("HTTP %d: %s", code, string(raw))
	}
	var res struct {
		Version string `json:"version"`
	}
	_ = json.Unmarshal(raw, &res)
	return res.Version, nil
}

// ProxyGroup 表示一个可选择的策略组（例如：节点选择 / PROXY）
type ProxyGroup struct {
	Name string   `json:"name"`
	Type string   `json:"type"`
	Now  string   `json:"now"`
	All  []string `json:"all"`
}

// GetSelectorGroups 调用 GET /proxies，挑出所有允许手动切换节点的 Selector 策略组
func (m *MihomoController) GetSelectorGroups() ([]ProxyGroup, error) {
	raw, code, err := m.doAPI("GET", "/proxies", nil)
	if err != nil {
		return nil, err
	}
	if code != 200 {
		return nil, fmt.Errorf("获取节点失败 (HTTP %d): %s", code, string(raw))
	}
	var res struct {
		Proxies map[string]ProxyGroup `json:"proxies"`
	}
	if err := json.Unmarshal(raw, &res); err != nil {
		return nil, err
	}

	var groups []ProxyGroup
	for _, g := range res.Proxies {
		if g.Type == "Selector" && g.Name != "GLOBAL" && len(g.All) > 0 {
			groups = append(groups, g)
		}
	}
	// 节点最多的主策略组排在最前面
	sort.Slice(groups, func(i, j int) bool {
		return len(groups[i].All) > len(groups[j].All)
	})
	return groups, nil
}

// SelectProxy 调用 PUT /proxies/{group} 切换节点
func (m *MihomoController) SelectProxy(groupName, nodeName string) error {
	path := "/proxies/" + url.PathEscape(groupName)
	raw, code, err := m.doAPI("PUT", path, map[string]string{"name": nodeName})
	if err != nil {
		return err
	}
	if code != 204 && code != 200 {
		return fmt.Errorf("切换节点失败 (HTTP %d): %s", code, string(raw))
	}
	return nil
}

// TestDelay 调用 GET /proxies/{node}/delay 测量某个节点的真实延迟（毫秒）
func (m *MihomoController) TestDelay(nodeName string) (int, error) {
	path := fmt.Sprintf("/proxies/%s/delay?timeout=5000&url=%s",
		url.PathEscape(nodeName),
		url.QueryEscape("http://www.gstatic.com/generate_204"),
	)
	raw, code, err := m.doAPI("GET", path, nil)
	if err != nil {
		return 0, err
	}
	if code != 200 {
		return 0, fmt.Errorf("测速超时或不可达 (HTTP %d): %s", code, string(raw))
	}
	var res struct {
		Delay int `json:"delay"`
	}
	if err := json.Unmarshal(raw, &res); err != nil {
		return 0, err
	}
	return res.Delay, nil
}

// WatchTraffic 订阅 GET /traffic 实时网速流（mihomo 每秒吐一行 JSON），直到 ctx 取消
func (m *MihomoController) WatchTraffic(ctx context.Context, onSample func(up, down int64)) error {
	req, err := http.NewRequestWithContext(ctx, "GET", "http://"+m.CtrlAddr+"/traffic", nil)
	if err != nil {
		return err
	}
	if m.CtrlSecret != "" {
		req.Header.Set("Authorization", "Bearer "+m.CtrlSecret)
	}
	client := &http.Client{Transport: &http.Transport{Proxy: nil}}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	scanner := bufio.NewScanner(resp.Body)
	for scanner.Scan() {
		var sample struct {
			Up   int64 `json:"up"`
			Down int64 `json:"down"`
		}
		if err := json.Unmarshal(scanner.Bytes(), &sample); err == nil {
			onSample(sample.Up, sample.Down)
		}
	}
	return scanner.Err()
}

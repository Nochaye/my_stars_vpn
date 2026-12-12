use crate::sync::LOCAL_CTRL_ADDR;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[cfg(windows)]
use std::os::windows::io::AsRawHandle;
#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

/// [P1-3 修复] Windows Job Object RAII 封装：
/// 设置 JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE，主进程无论崩溃、断电前强杀还是正常退出，
/// Windows 内核都会自动连带销毁绑定的 mihomo.exe 子进程，彻底杜绝孤儿进程占端口。
#[cfg(windows)]
struct WindowsJob {
    handle: windows_sys::Win32::Foundation::HANDLE,
}

#[cfg(windows)]
unsafe impl Send for WindowsJob {}
#[cfg(windows)]
unsafe impl Sync for WindowsJob {}

#[cfg(windows)]
impl WindowsJob {
    fn new_kill_on_close() -> Option<Self> {
        use std::mem::{size_of, zeroed};
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::JobObjects::{
            CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };

        unsafe {
            let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if job.is_null() {
                return None;
            }
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = zeroed();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let ok = SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const _,
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            );
            if ok == 0 {
                CloseHandle(job);
                return None;
            }
            Some(Self { handle: job })
        }
    }

    fn assign_child(&self, child: &Child) {
        use windows_sys::Win32::System::JobObjects::AssignProcessToJobObject;
        unsafe {
            let proc_handle = child.as_raw_handle();
            let _ = AssignProcessToJobObject(self.handle, proc_handle as _);
        }
    }
}

#[cfg(windows)]
impl Drop for WindowsJob {
    fn drop(&mut self) {
        use windows_sys::Win32::Foundation::CloseHandle;
        unsafe {
            if !self.handle.is_null() {
                CloseHandle(self.handle);
            }
        }
    }
}

/// 若上次强杀遗留了 mihomo.pid，校验该 PID 对应可执行文件确实是 mihomo.exe 后安全结束它
#[cfg(windows)]
fn kill_orphan_mihomo_by_pid(pid: u32) {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, TerminateProcess, PROCESS_QUERY_LIMITED_INFORMATION,
        PROCESS_TERMINATE,
    };

    unsafe {
        let handle = OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE,
            0,
            pid,
        );
        if handle.is_null() {
            return;
        }
        let mut buf = [0u16; 512];
        let mut len = buf.len() as u32;
        if QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut len) != 0 {
            let path_str = String::from_utf16_lossy(&buf[..len as usize]).to_lowercase();
            if path_str.ends_with("mihomo.exe") {
                let _ = TerminateProcess(handle, 1);
            }
        }
        CloseHandle(handle);
    }
}

#[cfg(not(windows))]
fn kill_orphan_mihomo_by_pid(_pid: u32) {}

#[derive(Debug, Clone, Serialize)]
pub struct NodeItem {
    pub name: String,
    pub delay: Option<u64>,
    pub node_type: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct NodesSnapshot {
    pub group: String,
    pub now: String,
    pub nodes: Vec<NodeItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TrafficSample {
    pub up: u64,
    pub down: u64,
}

pub struct MihomoManager {
    pub runtime_dir: PathBuf,
    pub ctrl_secret: String,
    child: Mutex<Option<Child>>,
    #[cfg(windows)]
    job: Option<WindowsJob>,
    client: reqwest::Client,
}

impl MihomoManager {
    pub fn new(runtime_dir: PathBuf, ctrl_secret: String) -> Self {
        // 关键：强制 no_proxy()，彻底杜绝访问本地 127.0.0.1 控制口时被旧环境变量 HTTP_PROXY 劫持导致 10061！
        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(8))
            .build()
            .expect("failed to build local reqwest client");

        Self {
            runtime_dir,
            ctrl_secret,
            child: Mutex::new(None),
            #[cfg(windows)]
            job: WindowsJob::new_kill_on_close(),
            client,
        }
    }

    fn pid_file(&self) -> PathBuf {
        self.runtime_dir.join("mihomo.pid")
    }

    /// 清理上次异常退出可能遗留的 mihomo.exe 孤儿进程
    pub fn cleanup_orphan_process(&self) {
        let pid_path = self.pid_file();
        if let Ok(raw) = fs::read_to_string(&pid_path) {
            if let Ok(pid) = raw.trim().parse::<u32>() {
                if pid > 0 {
                    kill_orphan_mihomo_by_pid(pid);
                }
            }
            let _ = fs::remove_file(&pid_path);
        }
    }

    /// 查找 mihomo.exe（兼容打包发布版目录 & 本地开发目录）
    pub fn find_mihomo_bin(&self) -> Option<PathBuf> {
        let mut candidates = Vec::new();
        if let Ok(exe) = std::env::current_exe() {
            if let Some(dir) = exe.parent() {
                candidates.push(dir.join("bin").join("mihomo.exe"));
                candidates.push(dir.join("mihomo.exe"));
                candidates.push(dir.join("resources").join("mihomo.exe"));
                // 开发模式：target/debug/ -> 回到项目根查找
                if let Some(p3) = dir.parent().and_then(|p| p.parent()).and_then(|p| p.parent()) {
                    candidates.push(p3.join("bin").join("mihomo.exe"));
                    if let Some(ws) = p3.parent() {
                        candidates.push(ws.join("stars-cli").join("bin").join("mihomo.exe"));
                    }
                }
            }
        }
        if let Ok(cwd) = std::env::current_dir() {
            candidates.push(cwd.join("bin").join("mihomo.exe"));
            candidates.push(cwd.join("..").join("stars-cli").join("bin").join("mihomo.exe"));
        }
        candidates.into_iter().find(|p| p.is_file())
    }

    /// 如果运行目录缺少 GeoSite.dat / geoip.metadb，尝试从预置资产目录复制过来，实现首次 0.3s 秒连
    pub fn ensure_geo_files(&self) {
        let mut search_dirs = Vec::new();
        if let Ok(exe) = std::env::current_exe() {
            if let Some(dir) = exe.parent() {
                search_dirs.push(dir.join("geo"));
                search_dirs.push(dir.join("bin"));
                if let Some(ws) = dir
                    .parent()
                    .and_then(|p| p.parent())
                    .and_then(|p| p.parent())
                    .and_then(|p| p.parent())
                {
                    search_dirs.push(ws.join("stars-cli").join("runtime"));
                }
            }
        }
        for fname in ["GeoSite.dat", "geoip.metadb"] {
            let dst = self.runtime_dir.join(fname);
            if dst.is_file() {
                continue;
            }
            for src_dir in &search_dirs {
                let src = src_dir.join(fname);
                if src.is_file() {
                    let _ = fs::copy(&src, &dst);
                    break;
                }
            }
        }
    }

    /// [P2-4 修复] 在正式覆盖 config.yaml 前，使用 `mihomo -t -f <tmp>` 校验配置可被内核正常加载
    pub async fn validate_config(&self, config_path: &Path) -> Result<(), String> {
        let bin = match self.find_mihomo_bin() {
            Some(b) => b,
            None => return Err("找不到内核文件 bin/mihomo.exe，无法校验配置".to_string()),
        };
        let _ = fs::create_dir_all(&self.runtime_dir);
        self.ensure_geo_files();

        let runtime_dir = self.runtime_dir.clone();
        let cfg = config_path.to_path_buf();

        let handle = tokio::task::spawn_blocking(move || {
            let mut cmd = Command::new(&bin);
            cmd.args([
                "-t",
                "-d",
                &runtime_dir.to_string_lossy(),
                "-f",
                &cfg.to_string_lossy(),
            ])
            .env_remove("HTTP_PROXY")
            .env_remove("HTTPS_PROXY")
            .env_remove("ALL_PROXY")
            .env_remove("http_proxy")
            .env_remove("https_proxy")
            .env_remove("all_proxy")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

            #[cfg(windows)]
            cmd.creation_flags(CREATE_NO_WINDOW);

            let output = cmd
                .output()
                .map_err(|e| format!("执行 mihomo 配置校验失败: {e}"))?;
            if output.status.success() {
                Ok(())
            } else {
                let stdout = String::from_utf8_lossy(&output.stdout);
                let stderr = String::from_utf8_lossy(&output.stderr);
                let detail = format!("{} {}", stderr.trim(), stdout.trim());
                let brief: String = detail.trim().chars().take(240).collect();
                Err(format!("新配置未通过 mihomo 校验：{brief}"))
            }
        });

        match tokio::time::timeout(Duration::from_secs(20), handle).await {
            Ok(Ok(res)) => res,
            Ok(Err(e)) => Err(format!("配置校验任务异常: {e}")),
            Err(_) => Err("配置校验超时（20s）".to_string()),
        }
    }

    pub fn is_running(&self) -> bool {
        let mut guard = self.child.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(ref mut c) = *guard {
            match c.try_wait() {
                Ok(None) => return true,
                _ => {
                    *guard = None;
                }
            }
        }
        false
    }

    /// 静默启动 mihomo.exe，绑定 Windows Job Object，并轮询 /version 等待就绪
    pub async fn start(&self, config_path: &Path) -> Result<String, String> {
        if self.is_running() {
            if let Ok(ver) = self.get_version().await {
                return Ok(ver);
            }
        }
        if !config_path.is_file() {
            return Err("找不到本地配置文件，请先同步配置".to_string());
        }
        let bin = self
            .find_mihomo_bin()
            .ok_or_else(|| "找不到内核文件 bin/mihomo.exe，请确认内核已放在程序目录".to_string())?;

        // 启动前先清理可能残留的孤儿 mihomo 进程，避免端口被占死
        self.cleanup_orphan_process();

        fs::create_dir_all(&self.runtime_dir).map_err(|e| format!("创建运行目录失败: {e}"))?;
        self.ensure_geo_files();

        let log_path = self.runtime_dir.join("mihomo.log");
        let log_out = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&log_path)
            .ok();
        let log_err = log_out.as_ref().and_then(|f| f.try_clone().ok());

        let mut cmd = Command::new(&bin);
        cmd.args([
            "-d",
            &self.runtime_dir.to_string_lossy(),
            "-f",
            &config_path.to_string_lossy(),
        ])
        .env_remove("HTTP_PROXY")
        .env_remove("HTTPS_PROXY")
        .env_remove("ALL_PROXY")
        .env_remove("http_proxy")
        .env_remove("https_proxy")
        .env_remove("all_proxy")
        .stdin(Stdio::null());

        if let Some(f) = log_out {
            cmd.stdout(Stdio::from(f));
        } else {
            cmd.stdout(Stdio::null());
        }
        if let Some(f) = log_err {
            cmd.stderr(Stdio::from(f));
        } else {
            cmd.stderr(Stdio::null());
        }

        #[cfg(windows)]
        cmd.creation_flags(CREATE_NO_WINDOW);

        let child = cmd
            .spawn()
            .map_err(|e| format!("启动 mihomo 内核失败: {e}"))?;

        #[cfg(windows)]
        if let Some(ref job) = self.job {
            job.assign_child(&child);
        }

        let _ = fs::write(self.pid_file(), child.id().to_string());

        {
            let mut guard = self.child.lock().unwrap_or_else(|e| e.into_inner());
            *guard = Some(child);
        }

        // 轮询等待控制口就绪（最多 60s，兼容首次缺少 GeoDB 时联网下载）
        let deadline = Instant::now() + Duration::from_secs(60);
        while Instant::now() < deadline {
            if let Ok(ver) = self.get_version().await {
                return Ok(ver);
            }
            if !self.is_running() {
                let _ = fs::remove_file(self.pid_file());
                return Err(format!(
                    "mihomo 启动后意外退出，请检查日志 {}",
                    log_path.display()
                ));
            }
            tokio::time::sleep(Duration::from_millis(220)).await;
        }

        self.stop();
        Err("等待 mihomo 内核就绪超时（请检查 17890/19090 端口是否被其他程序占用）".to_string())
    }

    pub fn stop(&self) {
        let mut guard = self.child.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(mut child) = guard.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        let _ = fs::remove_file(self.pid_file());
    }

    fn auth_header(&self) -> String {
        format!("Bearer {}", self.ctrl_secret)
    }

    pub async fn get_version(&self) -> Result<String, String> {
        let resp = self
            .client
            .get(format!("http://{LOCAL_CTRL_ADDR}/version"))
            .header("Authorization", self.auth_header())
            .send()
            .await
            .map_err(|e| e.to_string())?;
        if !resp.status().is_success() {
            return Err(format!("HTTP {}", resp.status()));
        }
        let v: serde_json::Value = resp.json().await.map_err(|e| e.to_string())?;
        Ok(v.get("version")
            .and_then(|s| s.as_str())
            .unwrap_or("unknown")
            .to_string())
    }

    /// 热重载新配置（不断网直接生效）
    pub async fn reload_config(&self, config_path: &Path) -> Result<(), String> {
        let resp = self
            .client
            .put(format!("http://{LOCAL_CTRL_ADDR}/configs?force=true"))
            .header("Authorization", self.auth_header())
            .json(&serde_json::json!({
                "path": config_path.to_string_lossy(),
                "payload": ""
            }))
            .send()
            .await
            .map_err(|e| format!("热重载配置请求失败: {e}"))?;
        if !resp.status().is_success() {
            let status = resp.status();
            let body = resp.text().await.unwrap_or_default();
            return Err(format!("热重载失败 (HTTP {status}): {body}"));
        }
        Ok(())
    }

    /// 读取主 Selector 策略组及其节点列表与最新延迟
    pub async fn get_nodes(&self) -> Result<NodesSnapshot, String> {
        let resp = self
            .client
            .get(format!("http://{LOCAL_CTRL_ADDR}/proxies"))
            .header("Authorization", self.auth_header())
            .send()
            .await
            .map_err(|e| format!("获取节点失败: {e}"))?;
        if !resp.status().is_success() {
            return Err(format!("获取节点失败: HTTP {}", resp.status()));
        }

        let body: serde_json::Value = resp.json().await.map_err(|e| e.to_string())?;
        let proxies = body
            .get("proxies")
            .and_then(|v| v.as_object())
            .ok_or_else(|| "mihomo 返回节点数据为空".to_string())?;

        // 选出节点数最多的非 GLOBAL 的 Selector 主组
        let mut best_group: Option<(&String, &serde_json::Value, usize)> = None;
        for (name, obj) in proxies {
            let ptype = obj.get("type").and_then(|v| v.as_str()).unwrap_or("");
            if ptype == "Selector" && name != "GLOBAL" {
                let len = obj
                    .get("all")
                    .and_then(|v| v.as_array())
                    .map(|a| a.len())
                    .unwrap_or(0);
                if len > 0 && best_group.map(|b| len > b.2).unwrap_or(true) {
                    best_group = Some((name, obj, len));
                }
            }
        }

        let (group_name, group_obj, _) =
            best_group.ok_or_else(|| "当前配置中没有可手动切换的策略组".to_string())?;

        let now = group_obj
            .get("now")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();

        let mut nodes = Vec::new();
        if let Some(all) = group_obj.get("all").and_then(|v| v.as_array()) {
            for item in all {
                if let Some(node_name) = item.as_str() {
                    let detail = proxies.get(node_name);
                    let node_type = detail
                        .and_then(|d| d.get("type"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    let delay = detail
                        .and_then(|d| d.get("history"))
                        .and_then(|h| h.as_array())
                        .and_then(|arr| arr.last())
                        .and_then(|entry| entry.get("delay"))
                        .and_then(|d| d.as_u64())
                        .filter(|&d| d > 0);
                    nodes.push(NodeItem {
                        name: node_name.to_string(),
                        delay,
                        node_type,
                    });
                }
            }
        }

        Ok(NodesSnapshot {
            group: group_name.clone(),
            now,
            nodes,
        })
    }

    pub async fn select_node(&self, group: &str, node: &str) -> Result<(), String> {
        let encoded_group = urlencoding::encode(group);
        let resp = self
            .client
            .put(format!("http://{LOCAL_CTRL_ADDR}/proxies/{encoded_group}"))
            .header("Authorization", self.auth_header())
            .json(&serde_json::json!({ "name": node }))
            .send()
            .await
            .map_err(|e| format!("切换节点请求失败: {e}"))?;
        if !resp.status().is_success() {
            return Err(format!("切换节点失败: HTTP {}", resp.status()));
        }
        Ok(())
    }

    /// 调用 mihomo 原生整组并发测速接口 GET /group/{group}/delay
    pub async fn test_group_delay(&self, group: &str) -> Result<HashMap<String, u64>, String> {
        let encoded_group = urlencoding::encode(group);
        let url = format!(
            "http://{LOCAL_CTRL_ADDR}/group/{encoded_group}/delay?timeout=4500&url=http%3A%2F%2Fwww.gstatic.com%2Fgenerate_204"
        );
        let resp = self
            .client
            .get(url)
            .header("Authorization", self.auth_header())
            .timeout(Duration::from_secs(12))
            .send()
            .await
            .map_err(|e| format!("测速失败: {e}"))?;
        if !resp.status().is_success() {
            return Err(format!("测速失败: HTTP {}", resp.status()));
        }
        let map: HashMap<String, u64> = resp.json().await.unwrap_or_default();
        Ok(map)
    }

    /// 持续订阅 GET /traffic 流式实时网速，直到 stop 信号触发或连接断开
    pub async fn stream_traffic<F>(
        self: Arc<Self>,
        mut stop_rx: tokio::sync::watch::Receiver<bool>,
        mut on_sample: F,
    ) where
        F: FnMut(TrafficSample) + Send + 'static,
    {
        let stream_client = match reqwest::Client::builder().no_proxy().build() {
            Ok(c) => c,
            Err(_) => return,
        };

        let mut resp = match stream_client
            .get(format!("http://{LOCAL_CTRL_ADDR}/traffic"))
            .header("Authorization", self.auth_header())
            .send()
            .await
        {
            Ok(r) if r.status().is_success() => r,
            _ => return,
        };

        let mut buf = String::new();
        loop {
            tokio::select! {
                _ = stop_rx.changed() => {
                    if *stop_rx.borrow() {
                        break;
                    }
                }
                chunk = resp.chunk() => {
                    match chunk {
                        Ok(Some(bytes)) => {
                            if let Ok(text) = std::str::from_utf8(&bytes) {
                                buf.push_str(text);
                                while let Some(idx) = buf.find('\n') {
                                    let line = buf[..idx].trim().to_string();
                                    buf.drain(..=idx);
                                    if let Ok(sample) = serde_json::from_str::<TrafficSample>(&line) {
                                        on_sample(sample);
                                    }
                                }
                            }
                        }
                        _ => break,
                    }
                }
            }
        }
    }
}

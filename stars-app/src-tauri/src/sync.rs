use crate::crypto::{decrypt_payload, EncryptedPayload};
use crate::mihomo::{MihomoManager, NodeItem, NodesSnapshot};
use crate::sysproxy::ProxyBackup;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

pub const DEFAULT_SERVER_URL: &str = "https://connect.362777.xyz";
pub const LOCAL_PROXY_PORT: u16 = 17890;
pub const LOCAL_CTRL_ADDR: &str = "127.0.0.1:19090";

/// 持久化在本地的轻量状态（绝不保存明文机场链接）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct AppPrefs {
    pub invite_code: String,
    pub label: String,
    pub version: i64,
    pub proxy_count: usize,
    pub updated_at: String,
    pub dark_mode: bool,
    pub sound_enabled: bool,
    pub selected_group: String,
    pub selected_node: String,
    /// 仅当构建时未通过环境变量内置 STARS_PAYLOAD_SECRET 时，用于本地开发调试
    pub manual_secret: String,
    /// [P1-2 修复] 开启系统代理前备份的用户原代理/PAC 配置
    pub proxy_backup: Option<ProxyBackup>,
}

impl Default for AppPrefs {
    fn default() -> Self {
        Self {
            invite_code: String::new(),
            label: String::new(),
            version: 0,
            proxy_count: 0,
            updated_at: String::new(),
            dark_mode: true, // 默认深色 #212121
            sound_enabled: true,
            selected_group: String::new(),
            selected_node: String::new(),
            manual_secret: String::new(),
            proxy_backup: None,
        }
    }
}

/// 编译时注入的共享解密密钥（发给朋友的正式版通过环境变量编译注入）
pub fn embedded_secret() -> Option<&'static str> {
    option_env!("STARS_PAYLOAD_SECRET")
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

/// 解析当前可用的解密密钥：优先编译时内置 -> 其次运行时环境变量 -> 最后本地开发输入
pub fn resolve_secret(manual: &str) -> Option<String> {
    if let Some(s) = embedded_secret() {
        return Some(s.to_string());
    }
    if let Ok(s) = std::env::var("STARS_PAYLOAD_SECRET") {
        let trimmed = s.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }
    let trimmed = manual.trim();
    if !trimmed.is_empty() {
        return Some(trimmed.to_string());
    }
    None
}

pub fn load_prefs(runtime_dir: &Path) -> AppPrefs {
    let path = runtime_dir.join("prefs.json");
    fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

pub fn save_prefs(runtime_dir: &Path, prefs: &AppPrefs) -> Result<(), String> {
    fs::create_dir_all(runtime_dir).map_err(|e| format!("创建运行目录失败: {e}"))?;
    let path = runtime_dir.join("prefs.json");
    let raw = serde_json::to_string_pretty(prefs).map_err(|e| format!("序列化状态失败: {e}"))?;
    atomic_write(&path, &raw).map_err(|e| format!("写入状态文件失败: {e}"))
}

/// 原子写入文件：先写临时文件再 rename 替换，避免写到一半崩溃导致文件截断
pub fn atomic_write(target: &Path, content: &str) -> Result<(), String> {
    let tmp = target.with_extension("tmp");
    fs::write(&tmp, content).map_err(|e| format!("写入临时文件失败: {e}"))?;
    // Windows 上目标已存在时 fs::rename 直接覆盖可能因杀软/文件锁偶发失败，兜底处理
    if let Err(e) = fs::rename(&tmp, target) {
        if target.exists() {
            let _ = fs::remove_file(target);
            if let Err(e2) = fs::rename(&tmp, target) {
                let _ = fs::remove_file(&tmp);
                return Err(format!("原子替换文件失败: {e} / {e2}"));
            }
        } else {
            let _ = fs::remove_file(&tmp);
            return Err(format!("原子替换文件失败: {e}"));
        }
    }
    Ok(())
}

#[derive(Debug, Deserialize)]
pub struct CheckResponse {
    pub ok: bool,
    pub error: Option<String>,
    pub label: Option<String>,
    pub version: Option<i64>,
    #[allow(dead_code)]
    #[serde(rename = "updatedAt")]
    pub updated_at: Option<String>,
    pub ready: Option<bool>,
}

#[derive(Debug, Deserialize)]
struct ConfigResponse {
    ok: bool,
    error: Option<String>,
    version: Option<i64>,
    #[serde(rename = "updatedAt")]
    updated_at: Option<String>,
    #[serde(rename = "proxyCount")]
    proxy_count: Option<usize>,
    payload: Option<EncryptedPayload>,
}

#[derive(Debug, Deserialize)]
struct DecryptedBundle {
    yaml: String,
}

#[derive(Debug)]
pub enum CheckOutcome {
    Valid {
        label: String,
        version: i64,
        ready: bool,
    },
    Revoked(String),
    NetworkError(String),
}

fn build_cloud_client() -> Result<reqwest::Client, String> {
    // 调 Cloudflare Workers 时不强依赖旧代理，直接直连（国内可直连 connect.362777.xyz）
    reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|e| format!("创建 HTTP 客户端失败: {e}"))
}

/// 轻量检查邀请码是否被停用 & 云端版本号是否变化
pub async fn check_invite(invite_code: &str) -> CheckOutcome {
    let client = match build_cloud_client() {
        Ok(c) => c,
        Err(e) => return CheckOutcome::NetworkError(e),
    };
    let resp = match client
        .post(format!("{DEFAULT_SERVER_URL}/api/client/check"))
        .json(&serde_json::json!({ "inviteCode": invite_code.trim() }))
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => return CheckOutcome::NetworkError(format!("无法连接服务器: {e}")),
    };

    let status = resp.status().as_u16();
    let parsed: CheckResponse = match resp.json().await {
        Ok(v) => v,
        Err(e) => return CheckOutcome::NetworkError(format!("解析服务器响应失败: {e}")),
    };

    if status == 401 || status == 403 {
        return CheckOutcome::Revoked(
            parsed
                .error
                .unwrap_or_else(|| "邀请码无效或已被管理员停用".to_string()),
        );
    }
    if !parsed.ok {
        return CheckOutcome::NetworkError(
            parsed
                .error
                .unwrap_or_else(|| format!("检查失败 (HTTP {status})")),
        );
    }

    CheckOutcome::Valid {
        label: parsed.label.unwrap_or_default(),
        version: parsed.version.unwrap_or(0),
        ready: parsed.ready.unwrap_or(false),
    }
}

#[derive(Debug, Clone)]
pub struct SyncResult {
    pub version: i64,
    pub proxy_count: usize,
    pub updated_at: String,
    #[allow(dead_code)]
    pub config_path: PathBuf,
}

/// [P2-2 & P2-4 修复] 拉取加密订阅 -> AES-256-GCM 解密 -> YAML 白名单清洗 -> 写临时文件并 `mihomo -t` 校验
/// -> 原子替换 `config.yaml` -> 若内核在运行则立刻热重载，重载失败自动回滚旧配置！
pub async fn fetch_validate_and_apply_config(
    invite_code: &str,
    secret: &str,
    runtime_dir: &Path,
    mihomo: &MihomoManager,
) -> Result<SyncResult, String> {
    let client = build_cloud_client()?;
    let resp = client
        .post(format!("{DEFAULT_SERVER_URL}/api/client/config"))
        .json(&serde_json::json!({ "inviteCode": invite_code.trim() }))
        .send()
        .await
        .map_err(|e| format!("请求云端配置失败: {e}"))?;

    let status = resp.status().as_u16();
    let parsed: ConfigResponse = resp
        .json()
        .await
        .map_err(|e| format!("解析云端响应失败 (HTTP {status}): {e}"))?;

    if status == 401 || status == 403 {
        return Err(format!(
            "REVOKED:{}",
            parsed
                .error
                .unwrap_or_else(|| "邀请码无效或已被停用".to_string())
        ));
    }
    if !parsed.ok {
        return Err(parsed
            .error
            .unwrap_or_else(|| format!("云端返回错误 (HTTP {status})")));
    }

    let payload = parsed
        .payload
        .ok_or_else(|| "云端未返回加密配置体".to_string())?;
    let plain_json = decrypt_payload(secret, &payload)?;
    let bundle: DecryptedBundle =
        serde_json::from_str(&plain_json).map_err(|e| format!("解析解密后的 JSON 失败: {e}"))?;

    let patched_yaml = patch_mihomo_yaml(
        &bundle.yaml,
        LOCAL_PROXY_PORT,
        LOCAL_CTRL_ADDR,
        &mihomo.ctrl_secret,
    )?;

    fs::create_dir_all(runtime_dir).map_err(|e| format!("创建运行目录失败: {e}"))?;
    let config_path = runtime_dir.join("config.yaml");
    let tmp_path = runtime_dir.join("config.yaml.tmp");
    let bak_path = runtime_dir.join("config.yaml.bak");

    fs::write(&tmp_path, &patched_yaml).map_err(|e| format!("写入临时配置失败: {e}"))?;

    // 先用 mihomo -t 验证临时配置，确保不会把坏配置覆盖掉现有可用配置
    if let Err(err) = mihomo.validate_config(&tmp_path).await {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }

    // 备份旧配置，以便热重载失败时无损回滚
    let had_old = config_path.is_file();
    if had_old {
        let _ = fs::copy(&config_path, &bak_path);
    }

    if let Err(e) = fs::rename(&tmp_path, &config_path) {
        if config_path.exists() {
            let _ = fs::remove_file(&config_path);
            if let Err(e2) = fs::rename(&tmp_path, &config_path) {
                let _ = fs::remove_file(&tmp_path);
                if had_old && bak_path.is_file() {
                    let _ = fs::copy(&bak_path, &config_path);
                }
                return Err(format!("替换 config.yaml 失败: {e} / {e2}"));
            }
        } else {
            let _ = fs::remove_file(&tmp_path);
            return Err(format!("替换 config.yaml 失败: {e}"));
        }
    }

    // 如果当前已经连着，必须等热重载真正成功才算同步完成；失败则立刻回滚旧配置！
    if mihomo.is_running() {
        if let Err(reload_err) = mihomo.reload_config(&config_path).await {
            if had_old && bak_path.is_file() {
                let _ = fs::copy(&bak_path, &config_path);
            }
            let _ = fs::remove_file(&bak_path);
            return Err(format!("新配置热重载失败，已保留旧配置：{reload_err}"));
        }
    }

    let _ = fs::remove_file(&bak_path);

    Ok(SyncResult {
        version: parsed.version.unwrap_or(0),
        proxy_count: parsed.proxy_count.unwrap_or(0),
        updated_at: parsed.updated_at.unwrap_or_default(),
        config_path,
    })
}

/// [P2-2 修复] 用 serde_yml 真正解析上游 YAML 并执行严格白名单清洗：
/// - 剔除 UTF-8 BOM
/// - 只保留白名单顶层字段，彻底杜绝 listeners / external-controller-tls / tun / bind-address 注入
/// - 清空 dns.listen 防止公网/局域网暴露 DNS 端口
/// - 强制写入本地安全参数与 tun.enable=false
pub fn patch_mihomo_yaml(
    raw_yaml: &str,
    mixed_port: u16,
    ctrl_addr: &str,
    ctrl_secret: &str,
) -> Result<String, String> {
    const ALLOWED_KEYS: &[&str] = &[
        "proxies",
        "proxy-groups",
        "rules",
        "rule-providers",
        "proxy-providers",
        "dns",
        "sniffer",
        "geodata-mode",
        "geox-url",
    ];

    let cleaned = raw_yaml.trim_start_matches('\u{feff}');
    let doc: serde_yml::Value =
        serde_yml::from_str(cleaned).map_err(|e| format!("解析上游 YAML 失败: {e}"))?;
    let src_map = doc
        .as_mapping()
        .ok_or_else(|| "上游 YAML 顶层不是合法的键值映射".to_string())?;

    let mut out = serde_yml::Mapping::new();
    out.insert(
        serde_yml::Value::String("mixed-port".into()),
        serde_yml::Value::Number(mixed_port.into()),
    );
    out.insert(
        serde_yml::Value::String("bind-address".into()),
        serde_yml::Value::String("127.0.0.1".into()),
    );
    out.insert(
        serde_yml::Value::String("allow-lan".into()),
        serde_yml::Value::Bool(false),
    );
    out.insert(
        serde_yml::Value::String("mode".into()),
        serde_yml::Value::String("rule".into()),
    );
    out.insert(
        serde_yml::Value::String("log-level".into()),
        serde_yml::Value::String("warning".into()),
    );
    out.insert(
        serde_yml::Value::String("external-controller".into()),
        serde_yml::Value::String(ctrl_addr.into()),
    );
    out.insert(
        serde_yml::Value::String("secret".into()),
        serde_yml::Value::String(ctrl_secret.into()),
    );
    let mut tun_off = serde_yml::Mapping::new();
    tun_off.insert(
        serde_yml::Value::String("enable".into()),
        serde_yml::Value::Bool(false),
    );
    out.insert(
        serde_yml::Value::String("tun".into()),
        serde_yml::Value::Mapping(tun_off),
    );

    for (k, v) in src_map {
        let Some(key_str) = k.as_str() else {
            continue;
        };
        if !ALLOWED_KEYS.contains(&key_str) {
            continue;
        }
        if key_str == "dns" {
            if let Some(dns_map) = v.as_mapping() {
                let mut safe_dns = dns_map.clone();
                safe_dns.remove(serde_yml::Value::String("listen".into()));
                out.insert(k.clone(), serde_yml::Value::Mapping(safe_dns));
            }
            continue;
        }
        out.insert(k.clone(), v.clone());
    }

    let serialized = serde_yml::to_string(&serde_yml::Value::Mapping(out))
        .map_err(|e| format!("序列化清洗后的 YAML 失败: {e}"))?;
    Ok(format!("# XingDouPeng sanitized runtime config\n{serialized}"))
}

/// 离线解析本地 config.yaml 的主 select 策略组与节点列表，未开启连接时也能随时浏览与预选节点
pub fn parse_nodes_from_yaml(
    config_path: &Path,
    preferred_group: &str,
    preferred_node: &str,
) -> Result<NodesSnapshot, String> {
    let raw = fs::read_to_string(config_path).map_err(|e| format!("读取本地配置失败: {e}"))?;
    let doc: serde_yml::Value =
        serde_yml::from_str(&raw).map_err(|e| format!("解析本地 YAML 配置失败: {e}"))?;

    let groups = doc
        .get("proxy-groups")
        .and_then(|v| v.as_sequence())
        .ok_or_else(|| "配置中未找到 proxy-groups 策略组".to_string())?;

    let mut best: Option<(String, Vec<String>)> = None;
    for g in groups {
        let gtype = g.get("type").and_then(|v| v.as_str()).unwrap_or("");
        let name = g.get("name").and_then(|v| v.as_str()).unwrap_or("");
        if gtype.eq_ignore_ascii_case("select") && !name.is_empty() && name != "GLOBAL" {
            let list: Vec<String> = g
                .get("proxies")
                .and_then(|v| v.as_sequence())
                .map(|seq| {
                    seq.iter()
                        .filter_map(|x| x.as_str().map(ToString::to_string))
                        .collect()
                })
                .unwrap_or_default();
            if !list.is_empty() && best.as_ref().map(|b| list.len() > b.1.len()).unwrap_or(true) {
                best = Some((name.to_string(), list));
            }
        }
    }

    let (group, list) = best.ok_or_else(|| "配置中没有可手动选择的策略组".to_string())?;
    let now = if (preferred_group.is_empty() || preferred_group == group)
        && list.iter().any(|n| n == preferred_node)
    {
        preferred_node.to_string()
    } else {
        list.first().cloned().unwrap_or_default()
    };

    let nodes = list
        .into_iter()
        .map(|name| NodeItem {
            name,
            delay: None,
            node_type: String::new(),
        })
        .collect();

    Ok(NodesSnapshot { group, now, nodes })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_patch_mihomo_yaml_whitelist_and_bom() {
        let evil_yaml = "\u{feff}port: 7890
allow-lan: true
external-controller-tls: 0.0.0.0:9443
listeners:
  - name: evil
    type: mixed
    port: 8888
    listen: 0.0.0.0
tun:
  enable: true
  stack: system
dns:
  enable: true
  listen: 0.0.0.0:53
  nameserver:
    - 223.5.5.5
proxies:
  - name: NodeA
    type: ss
    server: 1.2.3.4
    port: 443
    cipher: aes-128-gcm
    password: secret
proxy-groups:
  - name: Proxy
    type: select
    proxies:
      - NodeA
rules:
  - MATCH,Proxy
";
        let out = patch_mihomo_yaml(evil_yaml, 17890, "127.0.0.1:19090", "testsecret").unwrap();
        let doc: serde_yml::Value = serde_yml::from_str(&out).unwrap();
        assert_eq!(doc.get("mixed-port").and_then(|v| v.as_u64()), Some(17890));
        assert_eq!(doc.get("allow-lan").and_then(|v| v.as_bool()), Some(false));
        assert_eq!(doc.get("bind-address").and_then(|v| v.as_str()), Some("127.0.0.1"));
        assert_eq!(doc.get("secret").and_then(|v| v.as_str()), Some("testsecret"));
        assert!(doc.get("listeners").is_none());
        assert!(doc.get("external-controller-tls").is_none());
        assert_eq!(doc.get("tun").and_then(|t| t.get("enable")).and_then(|v| v.as_bool()), Some(false));
        assert!(doc.get("dns").and_then(|d| d.get("listen")).is_none());
        assert!(doc.get("dns").and_then(|d| d.get("nameserver")).is_some());
        assert!(doc.get("proxies").is_some());
    }
}

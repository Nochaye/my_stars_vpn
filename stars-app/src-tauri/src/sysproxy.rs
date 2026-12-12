use serde::{Deserialize, Serialize};

/// [P1-2 修复] 保存用户原本的系统代理配置（含 PAC），断开或异常恢复时按原值完整还原
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ProxyBackup {
    pub enable: u32,
    pub server: Option<String>,
    pub override_list: Option<String>,
    pub auto_config_url: Option<String>,
}

#[cfg(windows)]
mod imp {
    use super::ProxyBackup;
    use windows_sys::Win32::Networking::WinInet::{
        InternetSetOptionW, INTERNET_OPTION_REFRESH, INTERNET_OPTION_SETTINGS_CHANGED,
    };
    use winreg::{enums::HKEY_CURRENT_USER, RegKey};

    const PROXY_REG_PATH: &str = r"Software\Microsoft\Windows\CurrentVersion\Internet Settings";
    const PROXY_BYPASS: &str =
        "localhost;127.*;10.*;172.16.*;172.17.*;172.18.*;172.19.*;172.20.*;172.21.*;172.22.*;172.23.*;172.24.*;172.25.*;172.26.*;172.27.*;172.28.*;172.29.*;172.30.*;172.31.*;192.168.*;<local>";

    fn read_snapshot(key: &RegKey) -> ProxyBackup {
        let enable: u32 = key.get_value("ProxyEnable").unwrap_or(0);
        let server: Option<String> = key.get_value("ProxyServer").ok();
        let override_list: Option<String> = key.get_value("ProxyOverride").ok();
        let auto_config_url: Option<String> = key.get_value("AutoConfigURL").ok();
        ProxyBackup {
            enable,
            server,
            override_list,
            auto_config_url,
        }
    }

    fn is_our_proxy(snap: &ProxyBackup, port: u16) -> bool {
        let expected = format!("127.0.0.1:{port}");
        snap.enable == 1
            && snap
                .server
                .as_deref()
                .map(|s| s.eq_ignore_ascii_case(&expected))
                .unwrap_or(false)
    }

    /// 开启系统代理：
    /// 1. 若尚未备份且当前非本程序代理，返回用户原有配置快照供持久化；
    /// 2. 临时清除 AutoConfigURL（避免 PAC 优先级压过手动代理导致静默失效）；
    /// 3. 写入本程序代理并刷新 WinINet。
    pub fn enable(port: u16, existing_backup: Option<&ProxyBackup>) -> Result<Option<ProxyBackup>, String> {
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let (key, _) = hkcu
            .create_subkey(PROXY_REG_PATH)
            .map_err(|e| format!("打开注册表失败: {e}"))?;

        let current = read_snapshot(&key);
        let new_backup = if existing_backup.is_none() && !is_our_proxy(&current, port) {
            Some(current)
        } else {
            None
        };

        // 临时清空 PAC，防止浏览器仍走旧 PAC 绕过星斗篷
        let _ = key.delete_value("AutoConfigURL");
        key.set_value("ProxyEnable", &1u32)
            .map_err(|e| format!("写入 ProxyEnable 失败: {e}"))?;
        key.set_value("ProxyServer", &format!("127.0.0.1:{port}"))
            .map_err(|e| format!("写入 ProxyServer 失败: {e}"))?;
        key.set_value("ProxyOverride", &PROXY_BYPASS)
            .map_err(|e| format!("写入 ProxyOverride 失败: {e}"))?;
        notify_changed();
        Ok(new_backup)
    }

    /// 按备份完整还原用户原有系统代理；无备份时将 ProxyEnable 置 0
    pub fn restore(backup: Option<&ProxyBackup>) -> Result<(), String> {
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let (key, _) = hkcu
            .create_subkey(PROXY_REG_PATH)
            .map_err(|e| format!("打开注册表失败: {e}"))?;

        if let Some(b) = backup {
            key.set_value("ProxyEnable", &b.enable)
                .map_err(|e| format!("恢复 ProxyEnable 失败: {e}"))?;
            match &b.server {
                Some(v) => {
                    let _ = key.set_value("ProxyServer", v);
                }
                None => {
                    let _ = key.delete_value("ProxyServer");
                }
            }
            match &b.override_list {
                Some(v) => {
                    let _ = key.set_value("ProxyOverride", v);
                }
                None => {
                    let _ = key.delete_value("ProxyOverride");
                }
            }
            match &b.auto_config_url {
                Some(v) => {
                    let _ = key.set_value("AutoConfigURL", v);
                }
                None => {
                    let _ = key.delete_value("AutoConfigURL");
                }
            }
        } else {
            key.set_value("ProxyEnable", &0u32)
                .map_err(|e| format!("关闭 ProxyEnable 失败: {e}"))?;
        }
        notify_changed();
        Ok(())
    }

    /// [P0-2 修复] 启动自愈：检测上次崩溃/强杀是否遗留了 127.0.0.1:{port} 死代理，若是则立刻还原
    pub fn recover_stale(port: u16, backup: Option<&ProxyBackup>) -> bool {
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let Ok(key) = hkcu.open_subkey(PROXY_REG_PATH) else {
            return false;
        };
        let current = read_snapshot(&key);
        if is_our_proxy(&current, port) {
            let _ = restore(backup);
            return true;
        }
        false
    }

    fn notify_changed() {
        unsafe {
            InternetSetOptionW(
                std::ptr::null_mut(),
                INTERNET_OPTION_SETTINGS_CHANGED,
                std::ptr::null_mut(),
                0,
            );
            InternetSetOptionW(
                std::ptr::null_mut(),
                INTERNET_OPTION_REFRESH,
                std::ptr::null_mut(),
                0,
            );
        }
    }
}

#[cfg(not(windows))]
mod imp {
    use super::ProxyBackup;

    pub fn enable(_port: u16, _existing_backup: Option<&ProxyBackup>) -> Result<Option<ProxyBackup>, String> {
        Ok(None)
    }
    pub fn restore(_backup: Option<&ProxyBackup>) -> Result<(), String> {
        Ok(())
    }
    pub fn recover_stale(_port: u16, _backup: Option<&ProxyBackup>) -> bool {
        false
    }
}

pub fn enable_system_proxy(
    port: u16,
    existing_backup: Option<&ProxyBackup>,
) -> Result<Option<ProxyBackup>, String> {
    imp::enable(port, existing_backup)
}

pub fn restore_system_proxy(backup: Option<&ProxyBackup>) -> Result<(), String> {
    imp::restore(backup)
}

pub fn recover_stale_proxy(port: u16, backup: Option<&ProxyBackup>) -> bool {
    imp::recover_stale(port, backup)
}

mod crypto;
mod mihomo;
mod sync;
mod sysproxy;

use mihomo::{MihomoManager, NodesSnapshot};
use rand::Rng;
use serde::Serialize;
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;
use sync::{
    atomic_write, check_invite, embedded_secret, fetch_validate_and_apply_config, load_prefs,
    parse_nodes_from_yaml, resolve_secret, save_prefs, AppPrefs, CheckOutcome, LOCAL_PROXY_PORT,
};
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, RunEvent, WindowEvent,
};
use tokio::sync::watch;

fn lock_unpoison<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

struct AppState {
    runtime_dir: PathBuf,
    mihomo: Arc<MihomoManager>,
    prefs: Mutex<AppPrefs>,
    connected: Mutex<bool>,
    traffic_stop: Mutex<Option<watch::Sender<bool>>>,
}

impl AppState {
    fn stop_watchers(&self) {
        if let Some(tx) = lock_unpoison(&self.traffic_stop).take() {
            let _ = tx.send(true);
        }
    }

    /// 恢复系统代理（按备份还原用户原本代理/PAC 设置，并清理备份标记）
    fn restore_proxy_and_clear_backup(&self) {
        let backup = {
            let mut p = lock_unpoison(&self.prefs);
            let b = p.proxy_backup.take();
            if b.is_some() {
                let _ = save_prefs(&self.runtime_dir, &p);
            }
            b
        };
        let _ = sysproxy::restore_system_proxy(backup.as_ref());
    }

    fn shutdown_all(&self) {
        self.stop_watchers();
        let was_connected = {
            let mut c = lock_unpoison(&self.connected);
            let prev = *c;
            *c = false;
            prev
        };
        if was_connected {
            self.restore_proxy_and_clear_backup();
        } else {
            // 即便标志位为 false，也做一次兜底自愈检查，绝不留死代理
            let backup = lock_unpoison(&self.prefs).proxy_backup.clone();
            if sysproxy::recover_stale_proxy(LOCAL_PROXY_PORT, backup.as_ref()) {
                let mut p = lock_unpoison(&self.prefs);
                p.proxy_backup = None;
                let _ = save_prefs(&self.runtime_dir, &p);
            }
        }
        self.mihomo.stop();
    }
}

#[derive(Serialize)]
struct BootstrapPayload {
    activated: bool,
    needs_manual_secret: bool,
    connected: bool,
    invite_code: String,
    label: String,
    version: i64,
    proxy_count: usize,
    dark_mode: bool,
    sound_enabled: bool,
}

#[derive(Serialize)]
struct SyncPayload {
    version: i64,
    proxy_count: usize,
    label: String,
}

#[tauri::command]
fn get_bootstrap(state: tauri::State<Arc<AppState>>) -> BootstrapPayload {
    let prefs = lock_unpoison(&state.prefs).clone();
    let config_exists = state.runtime_dir.join("config.yaml").is_file();
    let connected = *lock_unpoison(&state.connected) && state.mihomo.is_running();
    let needs_manual_secret =
        embedded_secret().is_none() && std::env::var("STARS_PAYLOAD_SECRET").is_err();

    BootstrapPayload {
        activated: !prefs.invite_code.is_empty() && config_exists,
        needs_manual_secret,
        connected,
        invite_code: prefs.invite_code,
        label: prefs.label,
        version: prefs.version,
        proxy_count: prefs.proxy_count,
        dark_mode: prefs.dark_mode,
        sound_enabled: prefs.sound_enabled,
    }
}

#[tauri::command]
async fn activate(
    invite_code: String,
    manual_secret: Option<String>,
    state: tauri::State<'_, Arc<AppState>>,
) -> Result<SyncPayload, String> {
    let code = invite_code.trim().to_string();
    if code.is_empty() {
        return Err("请输入邀请码".to_string());
    }

    let manual = manual_secret.unwrap_or_default().trim().to_string();
    let secret = resolve_secret(&manual)
        .ok_or_else(|| "当前为开发未内置密钥版本，请先填写服务端 PAYLOAD_SECRET 密钥".to_string())?;

    // 先检查邀请码有效性并拿备注名
    let label = match check_invite(&code).await {
        CheckOutcome::Valid { label, ready, .. } => {
            if !ready {
                return Err("管理员尚未在后台配置上游节点，请稍后再试".to_string());
            }
            label
        }
        CheckOutcome::Revoked(msg) => return Err(msg),
        CheckOutcome::NetworkError(msg) => return Err(msg),
    };

    let sync_res =
        fetch_validate_and_apply_config(&code, &secret, &state.runtime_dir, &state.mihomo).await?;

    {
        let mut prefs = lock_unpoison(&state.prefs);
        prefs.invite_code = code;
        prefs.label = label.clone();
        prefs.version = sync_res.version;
        prefs.proxy_count = sync_res.proxy_count;
        prefs.updated_at = sync_res.updated_at;
        if !manual.is_empty() {
            prefs.manual_secret = manual;
        }
        save_prefs(&state.runtime_dir, &prefs)?;
    }

    Ok(SyncPayload {
        version: sync_res.version,
        proxy_count: sync_res.proxy_count,
        label,
    })
}

#[tauri::command]
async fn sync_config(
    app: AppHandle,
    state: tauri::State<'_, Arc<AppState>>,
) -> Result<SyncPayload, String> {
    let (code, manual, label) = {
        let p = lock_unpoison(&state.prefs);
        (
            p.invite_code.clone(),
            p.manual_secret.clone(),
            p.label.clone(),
        )
    };
    if code.is_empty() {
        return Err("尚未激活邀请码".to_string());
    }
    let secret = resolve_secret(&manual)
        .ok_or_else(|| "缺少解密密钥 STARS_PAYLOAD_SECRET".to_string())?;

    match fetch_validate_and_apply_config(&code, &secret, &state.runtime_dir, &state.mihomo).await {
        Ok(res) => {
            // [P2-4 修复] 只有在 mihomo -t 校验和热重载都成功之后，才写入新版本号！
            {
                let mut prefs = lock_unpoison(&state.prefs);
                prefs.version = res.version;
                prefs.proxy_count = res.proxy_count;
                prefs.updated_at = res.updated_at;
                save_prefs(&state.runtime_dir, &prefs)?;
            }
            Ok(SyncPayload {
                version: res.version,
                proxy_count: res.proxy_count,
                label,
            })
        }
        Err(err) if err.starts_with("REVOKED:") => {
            let reason = err.trim_start_matches("REVOKED:").to_string();
            revoke_and_wipe(&state, &app, &reason);
            Err(reason)
        }
        Err(err) => Err(err),
    }
}

#[tauri::command]
async fn connect(app: AppHandle, state: tauri::State<'_, Arc<AppState>>) -> Result<String, String> {
    let config_path = state.runtime_dir.join("config.yaml");
    if !config_path.is_file() {
        return Err("尚未同步配置文件".to_string());
    }

    // 启动前如果配置里 secret 与本次随机 ctrl_secret 不一致（例如重启 App 后），原子更新顶部 secret
    let _ = refresh_config_secret(&config_path, &state.mihomo.ctrl_secret);

    let ver = state.mihomo.start(&config_path).await?;
    // 如果用户在开启开关前已经预选过节点，启动内核就绪后立刻自动切过去
    let (pref_group, pref_node, existing_backup) = {
        let p = lock_unpoison(&state.prefs);
        (
            p.selected_group.clone(),
            p.selected_node.clone(),
            p.proxy_backup.clone(),
        )
    };
    if !pref_group.is_empty() && !pref_node.is_empty() {
        let _ = state.mihomo.select_node(&pref_group, &pref_node).await;
    }

    // [P1-2 修复] 开启系统代理前自动快照备份用户原代理/PAC 设置，临时清掉 AutoConfigURL
    match sysproxy::enable_system_proxy(LOCAL_PROXY_PORT, existing_backup.as_ref()) {
        Ok(new_backup) => {
            if let Some(b) = new_backup {
                let mut p = lock_unpoison(&state.prefs);
                p.proxy_backup = Some(b);
                let _ = save_prefs(&state.runtime_dir, &p);
            }
        }
        Err(e) => {
            state.mihomo.stop();
            return Err(e);
        }
    }

    *lock_unpoison(&state.connected) = true;
    start_watchers(&state, app.clone());
    let _ = app.emit("stars://state", true);
    Ok(ver)
}

#[tauri::command]
async fn disconnect(app: AppHandle, state: tauri::State<'_, Arc<AppState>>) -> Result<(), String> {
    state.stop_watchers();
    *lock_unpoison(&state.connected) = false;
    state.restore_proxy_and_clear_backup();
    state.mihomo.stop();
    let _ = app.emit("stars://state", false);
    Ok(())
}

#[tauri::command]
async fn get_nodes(state: tauri::State<'_, Arc<AppState>>) -> Result<NodesSnapshot, String> {
    if state.mihomo.is_running() {
        return state.mihomo.get_nodes().await;
    }
    let config_path = state.runtime_dir.join("config.yaml");
    if !config_path.is_file() {
        return Err("尚未同步配置文件".to_string());
    }
    let (pref_group, pref_node) = {
        let p = lock_unpoison(&state.prefs);
        (p.selected_group.clone(), p.selected_node.clone())
    };
    parse_nodes_from_yaml(&config_path, &pref_group, &pref_node)
}

#[tauri::command]
async fn select_node(
    group: String,
    node: String,
    state: tauri::State<'_, Arc<AppState>>,
) -> Result<(), String> {
    {
        let mut prefs = lock_unpoison(&state.prefs);
        prefs.selected_group = group.clone();
        prefs.selected_node = node.clone();
        let _ = save_prefs(&state.runtime_dir, &prefs);
    }
    if state.mihomo.is_running() {
        state.mihomo.select_node(&group, &node).await?;
    }
    Ok(())
}

#[tauri::command]
async fn test_group_delay(
    group: String,
    state: tauri::State<'_, Arc<AppState>>,
) -> Result<HashMap<String, u64>, String> {
    if !state.mihomo.is_running() {
        return Err("请先点击圆圈开启连接，即可一键测速".to_string());
    }
    state.mihomo.test_group_delay(&group).await
}

#[tauri::command]
fn save_ui_prefs(
    dark_mode: bool,
    sound_enabled: bool,
    state: tauri::State<Arc<AppState>>,
) -> Result<(), String> {
    let mut prefs = lock_unpoison(&state.prefs);
    prefs.dark_mode = dark_mode;
    prefs.sound_enabled = sound_enabled;
    save_prefs(&state.runtime_dir, &prefs)
}

#[tauri::command]
fn logout(app: AppHandle, state: tauri::State<Arc<AppState>>) -> Result<(), String> {
    revoke_and_wipe(&state, &app, "已注销当前邀请码");
    Ok(())
}

fn revoke_and_wipe(state: &Arc<AppState>, app: &AppHandle, reason: &str) {
    state.shutdown_all();
    let _ = fs::remove_file(state.runtime_dir.join("config.yaml"));
    let _ = fs::remove_file(state.runtime_dir.join("config.yaml.bak"));
    {
        let mut prefs = lock_unpoison(&state.prefs);
        prefs.invite_code.clear();
        prefs.label.clear();
        prefs.version = 0;
        prefs.proxy_count = 0;
        let _ = save_prefs(&state.runtime_dir, &prefs);
    }
    let _ = app.emit("stars://state", false);
    let _ = app.emit("stars://revoked", reason.to_string());
}

fn refresh_config_secret(config_path: &PathBuf, ctrl_secret: &str) -> Result<(), String> {
    let raw = fs::read_to_string(config_path).map_err(|e| e.to_string())?;
    let mut replaced = false;
    let mut out = Vec::new();
    for line in raw.lines() {
        if line.starts_with("secret:") {
            out.push(format!("secret: \"{ctrl_secret}\""));
            replaced = true;
        } else {
            out.push(line.to_string());
        }
    }
    if !replaced {
        out.insert(0, format!("secret: \"{ctrl_secret}\""));
    }
    atomic_write(config_path, &(out.join("\n") + "\n"))
}

/// 启动实时流量监听 + [P0-2 修复] 2 秒内核存活看门狗
fn start_watchers(state: &Arc<AppState>, app: AppHandle) {
    state.stop_watchers();
    let (tx, rx_traffic) = watch::channel(false);
    let mut rx_watchdog = tx.subscribe();
    *lock_unpoison(&state.traffic_stop) = Some(tx);

    // 1. 实时网速流
    let mihomo = state.mihomo.clone();
    let app_traffic = app.clone();
    tauri::async_runtime::spawn(async move {
        mihomo
            .stream_traffic(rx_traffic, move |sample| {
                let _ = app_traffic.emit("stars://traffic", sample);
            })
            .await;
    });

    // 2. [P0-2 修复] 2 秒内核看门狗：mihomo 崩溃或被杀毒软件拦截时，立刻自动恢复系统网络并同步前端状态
    let st_watch = state.clone();
    tauri::async_runtime::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(2));
        interval.tick().await; // 跳过立即触发的第一次
        loop {
            tokio::select! {
                _ = rx_watchdog.changed() => {
                    if *rx_watchdog.borrow() {
                        break;
                    }
                }
                _ = interval.tick() => {
                    if !*lock_unpoison(&st_watch.connected) {
                        break;
                    }
                    if !st_watch.mihomo.is_running() {
                        *lock_unpoison(&st_watch.connected) = false;
                        st_watch.restore_proxy_and_clear_backup();
                        let _ = app.emit("stars://state", false);
                        let _ = app.emit(
                            "stars://error",
                            "加速内核意外退出（可能被安全软件拦截），已自动恢复系统网络设置",
                        );
                        break;
                    }
                }
            }
        }
    });
}

fn random_hex(len_bytes: usize) -> String {
    let mut rng = rand::thread_rng();
    (0..len_bytes)
        .map(|_| format!("{:02x}", rng.gen::<u8>()))
        .collect()
}

fn resolve_runtime_dir() -> PathBuf {
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        return PathBuf::from(local).join("XingDouPeng").join("runtime");
    }
    std::env::current_dir()
        .unwrap_or_else(|_| PathBuf::from("."))
        .join("runtime")
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let runtime_dir = resolve_runtime_dir();
    let _ = fs::create_dir_all(&runtime_dir);
    let mut prefs = load_prefs(&runtime_dir);
    let ctrl_secret = random_hex(12);

    let mihomo = Arc::new(MihomoManager::new(runtime_dir.clone(), ctrl_secret));

    // [P1-3 & P0-2 修复] 启动自愈：
    // 1. 清理上次崩溃/强杀遗留的 mihomo.exe 孤儿进程
    mihomo.cleanup_orphan_process();
    // 2. 若系统代理仍指着我们的 127.0.0.1:17890（死代理导致断网），立刻按备份还原！
    if sysproxy::recover_stale_proxy(LOCAL_PROXY_PORT, prefs.proxy_backup.as_ref()) {
        prefs.proxy_backup = None;
        let _ = save_prefs(&runtime_dir, &prefs);
    }

    // [P0-2 修复] 注册全局 panic hook：哪怕发生未预料崩溃，也先尽最大努力恢复系统代理不断网
    let panic_runtime_dir = runtime_dir.clone();
    let prev_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let p = load_prefs(&panic_runtime_dir);
        let _ = sysproxy::recover_stale_proxy(LOCAL_PROXY_PORT, p.proxy_backup.as_ref());
        prev_hook(info);
    }));

    let state = Arc::new(AppState {
        runtime_dir: runtime_dir.clone(),
        mihomo,
        prefs: Mutex::new(prefs),
        connected: Mutex::new(false),
        traffic_stop: Mutex::new(None),
    });
    let state_for_setup = state.clone();
    let state_for_exit = state.clone();

    let app = tauri::Builder::default()
        .manage(state)
        .invoke_handler(tauri::generate_handler![
            get_bootstrap,
            activate,
            sync_config,
            connect,
            disconnect,
            get_nodes,
            select_node,
            test_group_delay,
            save_ui_prefs,
            logout
        ])
        .setup(move |app| {
            // 1. 构建系统托盘菜单
            let show_i = MenuItem::with_id(app, "show", "打开星斗篷", true, None::<&str>)?;
            let quit_i = MenuItem::with_id(app, "quit", "彻底退出（自动恢复网络）", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_i, &quit_i])?;

            let mut tray_builder = TrayIconBuilder::new()
                .menu(&menu)
                .tooltip("星斗篷减速器")
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => {
                        if let Some(w) = app.get_webview_window("main") {
                            let _ = w.unminimize();
                            let _ = w.show();
                            let _ = w.set_focus();
                        }
                    }
                    "quit" => {
                        let st = app.state::<Arc<AppState>>();
                        st.shutdown_all();
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        if let Some(w) = tray.app_handle().get_webview_window("main") {
                            let _ = w.unminimize();
                            let _ = w.show();
                            let _ = w.set_focus();
                        }
                    }
                });

            if let Some(icon) = app.default_window_icon().cloned() {
                tray_builder = tray_builder.icon(icon);
            }
            let _ = tray_builder.build(app)?;

            // 2. 启动后台哨兵：每 20 分钟检查云端版本号更新 & 是否被管理员停用邀请码
            let handle = app.handle().clone();
            let st_bg = state_for_setup.clone();
            tauri::async_runtime::spawn(async move {
                loop {
                    tokio::time::sleep(Duration::from_secs(20 * 60)).await;
                    let (code, cur_ver, manual) = {
                        let p = lock_unpoison(&st_bg.prefs);
                        (p.invite_code.clone(), p.version, p.manual_secret.clone())
                    };
                    if code.is_empty() {
                        continue;
                    }
                    match check_invite(&code).await {
                        CheckOutcome::Revoked(msg) => {
                            revoke_and_wipe(&st_bg, &handle, &msg);
                        }
                        CheckOutcome::Valid { version, ready, .. } if ready && version > cur_ver => {
                            if let Some(secret) = resolve_secret(&manual) {
                                if let Ok(res) = fetch_validate_and_apply_config(
                                    &code,
                                    &secret,
                                    &st_bg.runtime_dir,
                                    &st_bg.mihomo,
                                )
                                .await
                                {
                                    {
                                        let mut p = lock_unpoison(&st_bg.prefs);
                                        p.version = res.version;
                                        p.proxy_count = res.proxy_count;
                                        p.updated_at = res.updated_at;
                                        let _ = save_prefs(&st_bg.runtime_dir, &p);
                                    }
                                    let _ = handle.emit("stars://updated", res.version);
                                }
                            }
                        }
                        _ => {}
                    }
                }
            });

            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                let st = window.state::<Arc<AppState>>();
                // 如果正在连接中，点右上角关闭自动缩到系统托盘不断网！未连接则直接退出。
                if *lock_unpoison(&st.connected) {
                    api.prevent_close();
                    let _ = window.hide();
                } else {
                    st.shutdown_all();
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building 星斗篷减速器");

    app.run(move |_app_handle, event| {
        if let RunEvent::Exit = event {
            state_for_exit.shutdown_all();
        }
    });
}

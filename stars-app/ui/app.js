// ==================== Android 原生同步桥接（避免 WebView onPageStarted 异步抢跑） ====================
if (!window.__TAURI__ && window.StarsAndroid) {
  let nextId = 1;
  const pending = new Map();
  const listeners = new Map();
  window.__starsResolve = function (id, ok, payloadJson) {
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    let val = payloadJson;
    try { val = JSON.parse(payloadJson); } catch (_) {}
    ok ? p.resolve(val) : p.reject(val);
  };
  window.__starsEmit = function (name, payloadJson) {
    let val = payloadJson;
    try { val = JSON.parse(payloadJson); } catch (_) {}
    const arr = listeners.get(name) || [];
    arr.forEach((fn) => { try { fn({ payload: val }); } catch (_) {} });
  };
  window.__TAURI__ = {
    core: {
      invoke: function (cmd, args) {
        return new Promise((resolve, reject) => {
          const id = nextId++;
          pending.set(id, { resolve, reject });
          window.StarsAndroid.invoke(id, cmd, JSON.stringify(args || {}));
        });
      },
    },
    event: {
      listen: function (name, cb) {
        if (!listeners.has(name)) listeners.set(name, []);
        listeners.get(name).push(cb);
        return Promise.resolve(() => {
          const arr = listeners.get(name) || [];
          const i = arr.indexOf(cb);
          if (i >= 0) arr.splice(i, 1);
        });
      },
    },
  };
}

// ==================== Tauri v2 桥接封装 ====================
const hasTauri = Boolean(window.__TAURI__ && window.__TAURI__.core);
const invoke = hasTauri
  ? window.__TAURI__.core.invoke
  : async () => { throw new Error('请在桌面应用中运行'); };
const listen = hasTauri
  ? window.__TAURI__.event.listen
  : async () => () => {};

// ==================== 矢量图标（零塑料系统 Emoji） ====================
const ICONS = {
  soundOn: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>`,
  soundOff: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>`,
  sync: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 0 0-15.5-6.3L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 15.5 6.3L21 16"/><path d="M16 16h5v5"/></svg>`,
  info: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16.5h.01"/></svg>`,
  up: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M5 12l7-7 7 7"/></svg>`,
  down: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M19 12l-7 7-7-7"/></svg>`,
  globe: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/></svg>`,
  chev: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>`,
};

const CAT_SVG = `
<svg class="mascot-svg" viewBox="0 0 140 140" fill="none" xmlns="http://www.w3.org/2000/svg">
  <g class="sparkles">
    <path d="M24 36 L27 28 L30 36 L38 39 L30 42 L27 50 L24 42 L16 39 Z" fill="#fec195" stroke="#181818" stroke-width="1.6"/>
    <path d="M112 30 L114 24 L116 30 L122 32 L116 34 L114 40 L112 34 L106 32 Z" fill="#fec195" stroke="#181818" stroke-width="1.6"/>
    <circle cx="118" cy="64" r="3.5" fill="#fec195"/>
    <circle cx="20" cy="72" r="3" fill="#fec195"/>
  </g>
  <g class="zzz" fill="#fec195" font-weight="800" font-size="13">
    <text x="98" y="38">z</text>
    <text x="109" y="28" font-size="16">Z</text>
  </g>
  <path d="M32 108 C34 76, 48 64, 70 64 C92 64, 106 76, 108 108 C96 116, 44 116, 32 108 Z"
        fill="#4E5D94" stroke="#181818" stroke-width="3.5" stroke-linejoin="round"/>
  <path d="M70 74 L73 81 L80 82 L75 87 L76 94 L70 90 L64 94 L65 87 L60 82 L67 81 Z"
        fill="#fec195" stroke="#181818" stroke-width="1.8" stroke-linejoin="round"/>
  <circle cx="48" cy="96" r="2.6" fill="#fec195"/>
  <circle cx="92" cy="95" r="2.2" fill="#fec195"/>
  <path d="M104 98 C118 96, 122 82, 114 76" stroke="#2D2B3E" stroke-width="6.5" stroke-linecap="round"/>
  <path d="M44 54 L41 29 L60 43 Z" fill="#2D2B3E" stroke="#181818" stroke-width="3" stroke-linejoin="round"/>
  <path d="M96 54 L99 29 L80 43 Z" fill="#2D2B3E" stroke="#181818" stroke-width="3" stroke-linejoin="round"/>
  <path d="M46 47 L45 36 L55 43 Z" fill="#FFA6B8"/>
  <path d="M94 47 L95 36 L85 43 Z" fill="#FFA6B8"/>
  <ellipse cx="70" cy="57" rx="28" ry="23" fill="#2D2B3E" stroke="#181818" stroke-width="3.2"/>
  <ellipse cx="52" cy="63" rx="4.5" ry="2.6" fill="#FF9EB5" opacity="0.8"/>
  <ellipse cx="88" cy="63" rx="4.5" ry="2.6" fill="#FF9EB5" opacity="0.8"/>
  <g class="eye-open">
    <circle cx="59" cy="56" r="4.8" fill="#fec195"/>
    <circle cx="81" cy="56" r="4.8" fill="#fec195"/>
    <circle cx="60.5" cy="54.3" r="1.8" fill="#FFFFFF"/>
    <circle cx="82.5" cy="54.3" r="1.8" fill="#FFFFFF"/>
  </g>
  <g class="eye-sleep" stroke="#F8E7B9" stroke-width="2.6" stroke-linecap="round">
    <path d="M54 57 Q59 61 64 57"/>
    <path d="M76 57 Q81 61 86 57"/>
  </g>
  <path d="M66 63 Q70 67 74 63" stroke="#FFD6E0" stroke-width="2.2" stroke-linecap="round"/>
  <ellipse cx="56" cy="111" rx="7" ry="4.5" fill="#2D2B3E" stroke="#181818" stroke-width="2.4"/>
  <ellipse cx="84" cy="111" rx="7" ry="4.5" fill="#2D2B3E" stroke="#181818" stroke-width="2.4"/>
</svg>`;

// ==================== 音效引擎（播放本地 WAV） ====================
const sounds = {
  click: new Audio('sounds/click.wav'),
  connect: new Audio('sounds/connect.wav'),
  disconnect: new Audio('sounds/disconnect.wav'),
  action: new Audio('sounds/action.wav'),
};
Object.values(sounds).forEach((a) => { a.preload = 'auto'; a.volume = 0.72; });

let state = {
  activated: false,
  connected: false,
  busy: false,
  darkMode: true,
  soundEnabled: true,
  version: 0,
  label: '',
  proxyCount: 0,
  nodesData: null, // { group, now, nodes: [{name, delay, node_type}] }
};

function playSfx(name) {
  if (!state.soundEnabled) return;
  const a = sounds[name];
  if (!a) return;
  try {
    a.currentTime = 0;
    a.play().catch(() => {});
  } catch (_) {}
}

let toastTimer = null;
function showToast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2400);
}

function formatSpeed(bps) {
  if (bps >= 1024 * 1024) return (bps / (1024 * 1024)).toFixed(2) + ' MB/s';
  if (bps >= 1024) return (bps / 1024).toFixed(1) + ' KB/s';
  return `${bps} B/s`;
}

function applyThemeAndSound() {
  document.body.classList.toggle('dark', state.darkMode);
  document.querySelectorAll('.theme-checkbox').forEach((cb) => {
    cb.checked = state.darkMode;
  });
  document.getElementById('soundBtn').innerHTML = state.soundEnabled ? ICONS.soundOn : ICONS.soundOff;
}

function applyConnectionVisual() {
  document.body.classList.toggle('connected', state.connected);
  document.body.classList.toggle('connecting', state.busy);

  const statusText = document.getElementById('statusText');
  if (state.busy) {
    statusText.textContent = state.connected ? '正在断开连接...' : '正在披上星斗篷...';
  } else if (state.connected) {
    const curNode = state.nodesData?.nodes?.find((n) => n.name === state.nodesData.now);
    const msPart = curNode?.delay ? ` · ${curNode.delay} ms` : '';
    statusText.textContent = `星光守护中${msPart}`;
  } else {
    statusText.textContent = '小猫打盹中 · 点击圆圈开启';
    resetTrafficUI();
    renderNodeBar();
  }
}

function resetTrafficUI() {
  document.getElementById('upVal').textContent = '0 B/s';
  document.getElementById('downVal').textContent = '0 B/s';
  document.getElementById('upPct').textContent = '0%';
  document.getElementById('downPct').textContent = '0%';
  document.getElementById('upFill').style.width = '0%';
  document.getElementById('downFill').style.width = '0%';
}

function updateTrafficUI(up, down) {
  if (!state.connected) return;
  // 对数映射让低速与高速都能在进度条上有舒适的视觉呼吸感
  const upPct = up === 0 ? 0 : Math.min(98, Math.max(6, Math.round((Math.log10(up + 1) / 6.3) * 100)));
  const downPct = down === 0 ? 0 : Math.min(98, Math.max(6, Math.round((Math.log10(down + 1) / 7.2) * 100)));

  document.getElementById('upVal').textContent = formatSpeed(up);
  document.getElementById('downVal').textContent = formatSpeed(down);
  document.getElementById('upPct').textContent = `${upPct}%`;
  document.getElementById('downPct').textContent = `${downPct}%`;
  document.getElementById('upFill').style.width = `${upPct}%`;
  document.getElementById('downFill').style.width = `${downPct}%`;
}

function showView(activated) {
  state.activated = activated;
  document.getElementById('gateView').style.display = activated ? 'none' : 'flex';
  document.getElementById('mainView').style.display = activated ? 'flex' : 'none';
  document.getElementById('verTag').textContent = state.version > 0 ? `v${state.version}` : 'v1';
  document.getElementById('infoAccountLine').textContent = state.label
    ? `当前通行证：${state.label}（配置 v${state.version}，共 ${state.proxyCount} 个节点）`
    : `当前配置版本：v${state.version}`;
}

async function refreshNodes() {
  if (!state.activated) return;
  try {
    const snap = await invoke('get_nodes');
    if (snap?.nodes?.some((n) => n.delay && n.delay > 0)) {
      snap.nodes.sort((a, b) => {
        const da = a.delay && a.delay > 0 ? a.delay : Number.POSITIVE_INFINITY;
        const db = b.delay && b.delay > 0 ? b.delay : Number.POSITIVE_INFINITY;
        return da - db;
      });
    }
    state.nodesData = snap;
    renderNodeBar();
    renderNodeList();
    applyConnectionVisual();
  } catch (e) {
    console.warn('refreshNodes:', e);
  }
}

function renderNodeBar() {
  if (!state.nodesData) {
    document.getElementById('currentNodeName').textContent = '选择加速节点';
    document.getElementById('currentNodeMs').textContent = '--';
    return;
  }
  const nowName = state.nodesData.now || '自动选择';
  const cur = state.nodesData.nodes.find((n) => n.name === nowName);
  document.getElementById('currentNodeName').textContent = nowName;
  if (state.connected) {
    document.getElementById('currentNodeMs').textContent = cur?.delay ? `${cur.delay} ms` : '已选';
  } else {
    document.getElementById('currentNodeMs').textContent = '已预选';
  }
}

function renderNodeList() {
  const list = document.getElementById('nodeList');
  if (!state.nodesData) {
    list.innerHTML = '<div style="text-align:center;opacity:0.6;padding:20px;font-size:13px;">暂无节点</div>';
    return;
  }
  document.getElementById('nodeGroupTitle').textContent = state.nodesData.group || '选择加速节点';
  list.innerHTML = state.nodesData.nodes
    .map((n) => {
      const selected = n.name === state.nodesData.now;
      let msHtml = '<span class="node-opt-ms" style="opacity:0.45;">--</span>';
      if (n.delay && n.delay > 0) {
        const cls = n.delay < 120 ? 'ms-good' : n.delay < 260 ? 'ms-mid' : 'ms-bad';
        msHtml = `<span class="node-opt-ms ${cls}">${n.delay} ms</span>`;
      }
      return `
        <div class="node-opt ${selected ? 'selected' : ''}" data-node="${escapeHtml(n.name)}">
          <span class="node-opt-name">${escapeHtml(n.name)}</span>
          ${msHtml}
        </div>
      `;
    })
    .join('');
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ==================== 静态图标挂载 ====================
document.getElementById('gateCatSlot').innerHTML = CAT_SVG;
document.getElementById('powerCircle').innerHTML = CAT_SVG;
document.getElementById('syncBtn').innerHTML = ICONS.sync;
document.getElementById('infoBtn').innerHTML = ICONS.info;
document.getElementById('upIconSlot').innerHTML = ICONS.up;
document.getElementById('downIconSlot').innerHTML = ICONS.down;
document.getElementById('globeIconSlot').innerHTML = ICONS.globe;
document.getElementById('chevIconSlot').innerHTML = ICONS.chev;

// ==================== 事件绑定 ====================
document.querySelectorAll('.theme-checkbox').forEach((cb) => {
  cb.addEventListener('change', (e) => {
    playSfx('click');
    state.darkMode = e.target.checked;
    applyThemeAndSound();
    invoke('save_ui_prefs', { darkMode: state.darkMode, soundEnabled: state.soundEnabled }).catch(() => {});
  });
});

document.getElementById('soundBtn').addEventListener('click', () => {
  state.soundEnabled = !state.soundEnabled;
  if (state.soundEnabled) playSfx('click');
  applyThemeAndSound();
  invoke('save_ui_prefs', { darkMode: state.darkMode, soundEnabled: state.soundEnabled }).catch(() => {});
  showToast(state.soundEnabled ? '已开启提示音效' : '已静音');
});

// 激活按钮
document.getElementById('activateBtn').addEventListener('click', async () => {
  playSfx('click');
  const code = document.getElementById('inviteInput').value.trim();
  const manualSecret = document.getElementById('secretInput').value.trim();
  const errEl = document.getElementById('gateError');
  const btn = document.getElementById('activateBtn');

  errEl.textContent = '';
  btn.disabled = true;
  btn.textContent = '正在校验并解密节点...';

  try {
    const res = await invoke('activate', {
      inviteCode: code,
      manualSecret: manualSecret || null,
    });
    state.version = res.version;
    state.proxyCount = res.proxy_count;
    state.label = res.label;
    playSfx('connect');
    showView(true);
    applyConnectionVisual();
    await refreshNodes();
    showToast(`激活成功！已载入 ${res.proxy_count} 个节点`);
  } catch (err) {
    errEl.textContent = String(err);
  } finally {
    btn.disabled = false;
    btn.textContent = '激活星斗篷';
  }
});

// 大圆圈一键连接 / 断开
document.getElementById('powerCircle').addEventListener('click', async () => {
  if (state.busy) return;
  state.busy = true;
  applyConnectionVisual();

  try {
    if (!state.connected) {
      await invoke('connect');
      state.connected = true;
      state.busy = false;
      playSfx('connect');
      applyConnectionVisual();
      await refreshNodes();
      showToast('已披上星斗篷，系统代理已开启');
    } else {
      await invoke('disconnect');
      state.connected = false;
      state.busy = false;
      playSfx('disconnect');
      applyConnectionVisual();
      await refreshNodes();
      showToast('已断开并关闭系统代理');
    }
  } catch (err) {
    state.busy = false;
    applyConnectionVisual();
    showToast(String(err));
  }
});

// 手动同步配置
document.getElementById('syncBtn').addEventListener('click', async () => {
  playSfx('action');
  const btn = document.getElementById('syncBtn');
  btn.classList.add('spinning');
  try {
    const res = await invoke('sync_config');
    state.version = res.version;
    state.proxyCount = res.proxy_count;
    showView(true);
    setTimeout(refreshNodes, state.connected ? 600 : 100);
    showToast(`同步完成：v${res.version}（${res.proxy_count} 个节点）`);
  } catch (err) {
    showToast(String(err));
  } finally {
    btn.classList.remove('spinning');
  }
});

// 节点抽屉（未连接时也能随时浏览与预选节点）
document.getElementById('nodeBar').addEventListener('click', async () => {
  playSfx('click');
  await refreshNodes();
  document.getElementById('nodeOverlay').classList.add('open');
});

document.getElementById('closeNodesBtn').addEventListener('click', () => {
  playSfx('click');
  document.getElementById('nodeOverlay').classList.remove('open');
});

document.getElementById('nodeOverlay').addEventListener('click', (e) => {
  if (e.target.id === 'nodeOverlay') {
    document.getElementById('nodeOverlay').classList.remove('open');
  }
});

document.getElementById('nodeList').addEventListener('click', async (e) => {
  const item = e.target.closest('.node-opt');
  if (!item || !state.nodesData) return;
  const nodeName = item.dataset.node;
  try {
    await invoke('select_node', { group: state.nodesData.group, node: nodeName });
    playSfx('action');
    state.nodesData.now = nodeName;
    renderNodeBar();
    renderNodeList();
    applyConnectionVisual();
    document.getElementById('nodeOverlay').classList.remove('open');
    showToast(state.connected ? `已切换节点：${nodeName}` : `已预选节点：${nodeName}（开启后生效）`);
  } catch (err) {
    showToast(String(err));
  }
});

document.getElementById('testDelayBtn').addEventListener('click', async () => {
  if (!state.nodesData) return;
  playSfx('action');
  const btn = document.getElementById('testDelayBtn');
  btn.disabled = true;
  btn.textContent = '测速中...';
  try {
    const delays = await invoke('test_group_delay', { group: state.nodesData.group });
    state.nodesData.nodes.forEach((n) => {
      n.delay = delays[n.name] || null;
    });
    // 测速完成后自动按延迟升序排序：最快的绿色节点置顶，超时/不可用的排到末尾
    state.nodesData.nodes.sort((a, b) => {
      const da = a.delay && a.delay > 0 ? a.delay : Number.POSITIVE_INFINITY;
      const db = b.delay && b.delay > 0 ? b.delay : Number.POSITIVE_INFINITY;
      return da - db;
    });
    renderNodeBar();
    renderNodeList();
    applyConnectionVisual();
    const listEl = document.getElementById('nodeList');
    if (listEl) listEl.scrollTop = 0;
    const fastest = state.nodesData.nodes.find((n) => n.delay && n.delay > 0);
    if (fastest) {
      showToast(`测速排序完成 · 最快：${fastest.name} (${fastest.delay} ms)`);
    } else {
      showToast('测速完成，暂未检测到可用延迟');
    }
  } catch (err) {
    showToast(String(err));
  } finally {
    btn.disabled = false;
    btn.textContent = '一键测速';
  }
});

// 关于弹窗 & 注销
document.getElementById('infoBtn').addEventListener('click', () => {
  playSfx('click');
  document.getElementById('infoOverlay').classList.add('open');
});
document.getElementById('closeInfoBtn').addEventListener('click', () => {
  playSfx('click');
  document.getElementById('infoOverlay').classList.remove('open');
});
document.getElementById('infoOverlay').addEventListener('click', (e) => {
  if (e.target.id === 'infoOverlay') {
    document.getElementById('infoOverlay').classList.remove('open');
  }
});
document.getElementById('logoutBtn').addEventListener('click', async () => {
  playSfx('disconnect');
  document.getElementById('infoOverlay').classList.remove('open');
  await invoke('logout');
});

// ==================== 后台事件监听 & 初始化 ====================
async function boot() {
  await listen('stars://traffic', (e) => {
    const p = e.payload;
    if (p) updateTrafficUI(p.up || 0, p.down || 0);
  });

  await listen('stars://state', (e) => {
    state.connected = Boolean(e.payload);
    state.busy = false;
    applyConnectionVisual();
    if (state.connected) refreshNodes();
  });

  await listen('stars://updated', (e) => {
    state.version = Number(e.payload) || state.version;
    showView(true);
    showToast(`后台已自动同步最新节点 v${state.version}`);
    if (state.connected) refreshNodes();
  });

  await listen('stars://revoked', (e) => {
    state.connected = false;
    state.busy = false;
    state.nodesData = null;
    showView(false);
    applyConnectionVisual();
    document.getElementById('gateError').textContent = String(e.payload || '邀请码已失效，请重新激活');
  });

  await listen('stars://error', (e) => {
    if (e.payload) showToast(String(e.payload));
  });

  try {
    const bootData = await invoke('get_bootstrap');
    state.darkMode = bootData.dark_mode;
    state.soundEnabled = bootData.sound_enabled;
    state.connected = bootData.connected;
    state.version = bootData.version;
    state.proxyCount = bootData.proxy_count;
    state.label = bootData.label;

    if (bootData.needs_manual_secret) {
      document.getElementById('secretInput').style.display = 'block';
    }
    if (bootData.invite_code) {
      document.getElementById('inviteInput').value = bootData.invite_code;
    }

    applyThemeAndSound();
    showView(bootData.activated);
    applyConnectionVisual();
    if (bootData.activated) {
      refreshNodes();
    }
  } catch (err) {
    // 浏览器直接预览兜底
    applyThemeAndSound();
    showView(true);
    applyConnectionVisual();
  }
}

boot();

// ============================================================
// 内嵌网页管理后台（单文件零外部 CDN 依赖，国内直连秒开）
// 访问路径：/admin
// ============================================================

export function renderAdminHtml(): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Stars Sync 中控后台</title>
  <style>
    :root {
      --bg: #0d1117;
      --card: #161b22;
      --border: #30363d;
      --text: #e6edf3;
      --muted: #8b949e;
      --accent: #58a6ff;
      --accent-hover: #79b8ff;
      --green: #3fb950;
      --red: #f85149;
      --yellow: #d29922;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
    }
    .container { max-width: 900px; margin: 32px auto; padding: 0 16px; }
    .card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 20px;
      margin-bottom: 20px;
    }
    h1 { font-size: 22px; margin: 0 0 6px; display: flex; align-items: center; gap: 8px; }
    h2 { font-size: 16px; margin: 0 0 14px; color: var(--text); }
    .muted { color: var(--muted); font-size: 13px; }
    .row { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; }
    .field { margin-bottom: 12px; flex: 1; min-width: 220px; }
    label { display: block; font-size: 13px; color: var(--muted); margin-bottom: 4px; }
    input {
      width: 100%;
      padding: 9px 12px;
      background: #0d1117;
      border: 1px solid var(--border);
      border-radius: 8px;
      color: var(--text);
      font-size: 14px;
    }
    input:focus { outline: none; border-color: var(--accent); }
    button {
      padding: 9px 16px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: #21262d;
      color: var(--text);
      font-size: 13px;
      cursor: pointer;
      transition: background 0.15s;
    }
    button:hover { background: #30363d; }
    button.primary { background: #238636; border-color: #2ea043; color: #fff; font-weight: 600; }
    button.primary:hover { background: #2ea043; }
    button.blue { background: #1f6feb; border-color: #388bfd; color: #fff; }
    button.blue:hover { background: #388bfd; }
    button.danger { color: var(--red); border-color: rgba(248, 81, 73, 0.4); }
    button.danger:hover { background: rgba(248, 81, 73, 0.15); }
    button:disabled { opacity: 0.5; cursor: not-allowed; }
    .badge {
      display: inline-block;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 600;
    }
    .badge.ok { background: rgba(63, 185, 80, 0.15); color: var(--green); }
    .badge.ban { background: rgba(248, 81, 73, 0.15); color: var(--red); }
    .badge.info { background: rgba(88, 166, 255, 0.15); color: var(--accent); }
    table { width: 100%; border-collapse: collapse; margin-top: 12px; font-size: 13px; }
    th, td { text-align: left; padding: 10px 8px; border-bottom: 1px solid var(--border); }
    th { color: var(--muted); font-weight: 500; }
    code {
      background: #0d1117;
      padding: 3px 6px;
      border-radius: 6px;
      font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
      color: var(--accent);
    }
    .toast {
      position: fixed;
      top: 18px;
      right: 18px;
      padding: 10px 16px;
      border-radius: 8px;
      background: #21262d;
      border: 1px solid var(--border);
      box-shadow: 0 8px 24px rgba(0,0,0,0.4);
      font-size: 13px;
      z-index: 999;
      display: none;
    }
    .toast.ok { border-color: var(--green); color: var(--green); }
    .toast.err { border-color: var(--red); color: var(--red); }
    .hidden { display: none !important; }
    .header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 20px; }
  </style>
</head>
<body>
  <div id="toast" class="toast"></div>
  <div class="container">
    <!-- 登录卡片 -->
    <div id="loginView" class="card" style="max-width: 420px; margin: 80px auto;">
      <h1>✨ Stars Sync 控制台</h1>
      <p class="muted">请输入管理员密码（配置在 Cloudflare Secrets 的 ADMIN_PASSWORD）</p>
      <div class="field" style="margin-top: 16px;">
        <label for="pwdInput">管理员密码</label>
        <input id="pwdInput" type="password" placeholder="输入密码..." />
      </div>
      <button id="loginBtn" class="primary" style="width: 100%;">登录控制台</button>
    </div>

    <!-- 主面板 -->
    <div id="mainView" class="hidden">
      <div class="header">
        <div>
          <h1>✨ Stars Sync 中控后台</h1>
          <div id="statusSummary" class="muted">加载中...</div>
        </div>
        <div class="row">
          <button id="refreshBtn">刷新状态</button>
          <button id="logoutBtn" class="danger">退出登录</button>
        </div>
      </div>

      <!-- 上游机场配置 -->
      <div class="card">
        <h2>🚀 上游机场订阅（改这里，所有客户端自动同步）</h2>
        <div class="field">
          <label for="upUrl">真实机场订阅链接（仅保存在云端 KV，客户端永不可见）</label>
          <div class="row">
            <input id="upUrl" type="password" placeholder="https://your-airport.com/api/v1/client/subscribe?token=..." style="flex: 1;" />
            <button id="toggleUrlBtn" type="button">显示</button>
          </div>
        </div>
        <div class="row">
          <div class="field">
            <label for="upNote">机场备注（仅自己可见）</label>
            <input id="upNote" type="text" placeholder="例如：XX机场 - 200G月付" />
          </div>
          <div class="field">
            <label for="upUa">拉取 User-Agent（默认无需修改）</label>
            <input id="upUa" type="text" value="clash-verge/v2.0.0" />
          </div>
        </div>
        <div class="row">
          <button id="saveUpBtn" class="primary">💾 保存并全员同步</button>
          <button id="testUpBtn" class="blue">🧪 测试当前输入框链接</button>
          <button id="refreshCacheBtn">🔄 强制刷新云端缓存</button>
        </div>
        <div id="cacheInfo" class="muted" style="margin-top: 12px;"></div>
      </div>

      <!-- 邀请码管理 -->
      <div class="card">
        <h2>🎟️ 好友邀请码管理（随时一键封禁）</h2>
        <div class="row" style="margin-bottom: 12px;">
          <input id="newLabel" type="text" placeholder="输入好友备注，比如：室友小明" style="max-width: 300px;" />
          <button id="createInviteBtn" class="primary">➕ 生成新邀请码</button>
        </div>
        <table>
          <thead>
            <tr>
              <th>邀请码</th>
              <th>备注</th>
              <th>状态</th>
              <th>拉取次数 / 最近活跃</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody id="inviteBody">
            <tr><td colspan="5" class="muted">暂无邀请码</td></tr>
          </tbody>
        </table>
      </div>
    </div>
  </div>

  <script>
    const $ = (id) => document.getElementById(id);
    const STORAGE_KEY = 'stars_admin_pwd';

    function toast(msg, type = 'ok') {
      const el = $('toast');
      el.textContent = msg;
      el.className = 'toast ' + type;
      el.style.display = 'block';
      clearTimeout(el._timer);
      el._timer = setTimeout(() => { el.style.display = 'none'; }, 3500);
    }

    function getPwd() { return sessionStorage.getItem(STORAGE_KEY) || ''; }

    async function api(path, options = {}) {
      const res = await fetch('/api/admin' + path, {
        ...options,
        headers: {
          'Content-Type': 'application/json',
          'X-Admin-Password': getPwd(),
          ...(options.headers || {}),
        },
      });
      const data = await res.json().catch(() => ({ ok: false, error: '响应解析失败' }));
      if (!res.ok || !data.ok) {
        throw new Error(data.error || ('HTTP ' + res.status));
      }
      return data;
    }

    function fmtTime(iso) {
      if (!iso) return '从未';
      return new Date(iso).toLocaleString('zh-CN', { hour12: false });
    }

    function escapeHtml(str) {
      return String(str).replace(/[&<>"']/g, (m) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
      }[m]));
    }

    async function loadStatus() {
      const data = await api('/status');
      const up = data.upstream;
      const cache = data.cache;

      if (up) {
        $('upUrl').value = up.url || '';
        $('upNote').value = up.note || '';
        $('upUa').value = up.userAgent || 'clash-verge/v2.0.0';
        $('statusSummary').innerHTML =
          '当前配置版本 <span class="badge info">v' + up.version + '</span> · 更新于 ' + fmtTime(up.updatedAt);
      } else {
        $('statusSummary').textContent = '尚未配置上游机场订阅链接';
      }

      if (cache) {
        $('cacheInfo').textContent =
          '云端缓存状态：已缓存 v' + cache.version + ' · 约 ' + cache.proxyCount +
          ' 个节点 · 大小 ' + cache.sizeKB + ' KB · 拉取于 ' + fmtTime(cache.fetchedAt);
      } else {
        $('cacheInfo').textContent = '云端缓存状态：暂无缓存（将在下次客户端请求或测试时自动拉取）';
      }

      const tbody = $('inviteBody');
      if (!data.invites.length) {
        tbody.innerHTML = '<tr><td colspan="5" class="muted">还没有生成邀请码，在上方输入好友备注生成一个吧～</td></tr>';
        return;
      }

      tbody.innerHTML = data.invites.map((inv) => {
        const statusBadge = inv.enabled
          ? '<span class="badge ok">已启用</span>'
          : '<span class="badge ban">已封禁</span>';
        const toggleText = inv.enabled ? '封禁' : '恢复';
        return \`
          <tr>
            <td>
              <code>\${escapeHtml(inv.code)}</code>
              <button type="button" onclick="copyCode('\${escapeHtml(inv.code)}')" style="padding:3px 8px;margin-left:4px;">复制</button>
            </td>
            <td>\${escapeHtml(inv.label)}</td>
            <td>\${statusBadge}</td>
            <td class="muted">\${inv.useCount} 次 · \${fmtTime(inv.lastUsedAt)}</td>
            <td>
              <button type="button" onclick="toggleInvite('\${escapeHtml(inv.code)}', \${!inv.enabled})">\${toggleText}</button>
              <button type="button" class="danger" onclick="removeInvite('\${escapeHtml(inv.code)}')">删除</button>
            </td>
          </tr>
        \`;
      }).join('');
    }

    window.copyCode = async (code) => {
      try {
        await navigator.clipboard.writeText(code);
        toast('已复制邀请码：' + code);
      } catch {
        toast('复制失败，请手动选中复制', 'err');
      }
    };

    window.toggleInvite = async (code, enabled) => {
      try {
        await api('/invites/' + encodeURIComponent(code), {
          method: 'PATCH',
          body: JSON.stringify({ enabled }),
        });
        toast(enabled ? '已恢复邀请码 ' + code : '已封禁邀请码 ' + code);
        await loadStatus();
      } catch (e) {
        toast(e.message, 'err');
      }
    };

    window.removeInvite = async (code) => {
      if (!confirm('确定要永久删除邀请码 ' + code + ' 吗？')) return;
      try {
        await api('/invites/' + encodeURIComponent(code), { method: 'DELETE' });
        toast('已删除邀请码 ' + code);
        await loadStatus();
      } catch (e) {
        toast(e.message, 'err');
      }
    };

    async function tryLogin() {
      const pwd = $('pwdInput').value.trim();
      if (!pwd) return toast('请输入密码', 'err');
      sessionStorage.setItem(STORAGE_KEY, pwd);
      try {
        await loadStatus();
        $('loginView').classList.add('hidden');
        $('mainView').classList.remove('hidden');
        toast('登录成功 ✨');
      } catch (e) {
        sessionStorage.removeItem(STORAGE_KEY);
        toast('登录失败：' + e.message, 'err');
      }
    }

    $('loginBtn').onclick = tryLogin;
    $('pwdInput').onkeydown = (e) => { if (e.key === 'Enter') tryLogin(); };

    $('logoutBtn').onclick = () => {
      sessionStorage.removeItem(STORAGE_KEY);
      $('mainView').classList.add('hidden');
      $('loginView').classList.remove('hidden');
      $('pwdInput').value = '';
    };

    $('refreshBtn').onclick = async () => {
      try { await loadStatus(); toast('已刷新状态'); } catch (e) { toast(e.message, 'err'); }
    };

    $('toggleUrlBtn').onclick = () => {
      const input = $('upUrl');
      const hidden = input.type === 'password';
      input.type = hidden ? 'text' : 'password';
      $('toggleUrlBtn').textContent = hidden ? '隐藏' : '显示';
    };

    $('saveUpBtn').onclick = async () => {
      try {
        const res = await api('/upstream', {
          method: 'PUT',
          body: JSON.stringify({
            url: $('upUrl').value.trim(),
            note: $('upNote').value.trim(),
            userAgent: $('upUa').value.trim(),
          }),
        });
        toast('保存成功！已升级至 v' + res.upstream.version + '，全员下次刷新自动同步');
        await loadStatus();
      } catch (e) {
        toast(e.message, 'err');
      }
    };

    $('testUpBtn').onclick = async () => {
      const url = $('upUrl').value.trim();
      if (!url) return toast('请先填入订阅链接', 'err');
      toast('正在由服务端测试拉取，请稍候...');
      try {
        const res = await api('/upstream/test', {
          method: 'POST',
          body: JSON.stringify({ url, userAgent: $('upUa').value.trim() }),
        });
        toast('测试成功！检测到约 ' + res.proxyCount + ' 个节点（' + res.sizeKB + ' KB）');
      } catch (e) {
        toast('测试失败：' + e.message, 'err');
      }
    };

    $('refreshCacheBtn').onclick = async () => {
      toast('正在强制刷新云端缓存...');
      try {
        const res = await api('/upstream/test', { method: 'POST', body: '{}' });
        toast('缓存已刷新！约 ' + res.proxyCount + ' 个节点（' + res.sizeKB + ' KB）');
        await loadStatus();
      } catch (e) {
        toast('刷新失败：' + e.message, 'err');
      }
    };

    $('createInviteBtn').onclick = async () => {
      try {
        const res = await api('/invites', {
          method: 'POST',
          body: JSON.stringify({ label: $('newLabel').value.trim() }),
        });
        $('newLabel').value = '';
        toast('已生成邀请码：' + res.invite.code);
        await loadStatus();
      } catch (e) {
        toast(e.message, 'err');
      }
    };

    // 页面打开时如果已有会话密码，自动登录
    if (getPwd()) {
      loadStatus()
        .then(() => {
          $('loginView').classList.add('hidden');
          $('mainView').classList.remove('hidden');
        })
        .catch(() => sessionStorage.removeItem(STORAGE_KEY));
    }
  </script>
</body>
</html>`;
}

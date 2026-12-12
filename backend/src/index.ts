import { Hono } from 'hono';
import { adminApi } from './admin';
import { renderAdminHtml } from './adminUi';
import { encryptPayload } from './crypto';
import { getInvite, getUpstreamConfig, touchInviteUsage } from './storage';
import { getSubscriptionYaml } from './upstream';

// 定义 Cloudflare Worker 的环境变量和 KV 绑定类型
export type Env = {
  STARS_KV: KVNamespace;
  ADMIN_PASSWORD: string;
  PAYLOAD_SECRET: string;
};

const app = new Hono<{ Bindings: Env }>();

// 根路径保持低调，不暴露任何后台信息
app.get('/', (c) => c.json({ ok: true }));

// 健康检查接口：用来确认 Worker 已经正常跑起来
app.get('/health', (c) => {
  return c.json({
    ok: true,
    service: 'my-stars-sync',
    time: new Date().toISOString(),
  });
});

// ============================================================
// 管理后台页面 & API
// ============================================================

app.get('/admin', (c) => c.html(renderAdminHtml()));
app.route('/api/admin', adminApi);

// ============================================================
// 客户端接口：供未来的 Windows / Android 客户端调用
// ============================================================

/**
 * 1. 轻量检查接口：验证邀请码是否有效 & 检查服务端配置版本号是否有更新
 *    这样客户端后台轮询时不用每次都下载整份 YAML，省流量又快！
 */
app.post('/api/client/check', async (c) => {
  const body = await c.req.json<{ inviteCode?: string }>().catch(() => null);
  const inviteCode = body?.inviteCode?.trim();
  if (!inviteCode) {
    return c.json({ ok: false, error: '请提供邀请码' }, 400);
  }

  const invite = await getInvite(c.env.STARS_KV, inviteCode);
  if (!invite) {
    return c.json({ ok: false, error: '邀请码无效' }, 401);
  }
  if (!invite.enabled) {
    return c.json({ ok: false, error: '该邀请码已被管理员停用' }, 403);
  }

  const upstream = await getUpstreamConfig(c.env.STARS_KV);
  return c.json({
    ok: true,
    label: invite.label,
    version: upstream?.version ?? 0,
    updatedAt: upstream?.updatedAt ?? null,
    ready: Boolean(upstream?.url),
  });
});

/**
 * 2. 核心拉取接口：校验邀请码 -> 服务端代拉机场 YAML -> AES-256-GCM 加密下发
 */
app.post('/api/client/config', async (c) => {
  const body = await c.req.json<{ inviteCode?: string }>().catch(() => null);
  const inviteCode = body?.inviteCode?.trim();
  if (!inviteCode) {
    return c.json({ ok: false, error: '请提供邀请码' }, 400);
  }

  const invite = await getInvite(c.env.STARS_KV, inviteCode);
  if (!invite) {
    return c.json({ ok: false, error: '邀请码无效' }, 401);
  }
  if (!invite.enabled) {
    return c.json({ ok: false, error: '该邀请码已被管理员停用' }, 403);
  }

  try {
    const { config, sub, fromCache } = await getSubscriptionYaml(c.env.STARS_KV);

    // 打包明文 JSON（只含版本号和 Clash YAML，绝不包含真实机场 URL 和机场响应头）
    const bundle = JSON.stringify({
      version: config.version,
      fetchedAt: sub.fetchedAt,
      yaml: sub.yaml,
    });

    const payload = await encryptPayload(c.env.PAYLOAD_SECRET, bundle);

    // 用 waitUntil 在后台异步更新独立 usage:<code> key（绝不覆写 invite:<code>）
    c.executionCtx.waitUntil(touchInviteUsage(c.env.STARS_KV, invite.code));

    return c.json({
      ok: true,
      version: config.version,
      updatedAt: config.updatedAt,
      proxyCount: sub.proxyCount,
      fromCache,
      payload,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : '服务端拉取配置失败';
    return c.json({ ok: false, error: message }, 502);
  }
});

export default app;

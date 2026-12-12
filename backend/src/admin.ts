// ============================================================
// 管理后台 API：只允许携带正确 X-Admin-Password 的管理员调用
// 功能：查看状态、更换机场链接、测试拉取、生成/封禁/删除邀请码
// ============================================================

import { Hono } from 'hono';
import { verifyPassword } from './crypto';
import type { Env } from './index';
import {
  checkAdminLocked,
  clearAdminFailures,
  createInvite,
  deleteInvite,
  getCachedSubscription,
  getUpstreamConfig,
  listInvites,
  recordAdminFailure,
  setInviteEnabled,
  setUpstreamConfig,
} from './storage';
import { fetchFromUpstream, getSubscriptionYaml } from './upstream';

export const adminApi = new Hono<{ Bindings: Env }>();

// 管理员鉴权中间件：拦截所有 /api/admin/* 请求（含按 IP 连续失败锁定，防止在线爆破）
adminApi.use('*', async (c, next) => {
  const expected = c.env.ADMIN_PASSWORD ?? '';
  if (!expected) {
    return c.json({ ok: false, error: '服务端未配置 ADMIN_PASSWORD' }, 500);
  }

  const clientIp =
    c.req.header('CF-Connecting-IP')?.trim() ||
    c.req.header('X-Forwarded-For')?.split(',')[0]?.trim() ||
    'unknown';

  const lock = await checkAdminLocked(c.env.STARS_KV, clientIp);
  if (lock.locked) {
    c.header('Retry-After', String(lock.retryAfterSec));
    return c.json(
      { ok: false, error: `密码错误次数过多，请 ${lock.retryAfterSec} 秒后再试` },
      429
    );
  }

  const provided = c.req.header('X-Admin-Password') ?? '';
  const valid = await verifyPassword(provided, expected);
  if (!valid) {
    const rl = await recordAdminFailure(c.env.STARS_KV, clientIp);
    if (rl.lockedUntil > Date.now()) {
      return c.json({ ok: false, error: '密码连续错误 5 次，该 IP 已临时锁定 15 分钟' }, 429);
    }
    return c.json({ ok: false, error: '管理员密码错误' }, 401);
  }

  c.executionCtx.waitUntil(clearAdminFailures(c.env.STARS_KV, clientIp));
  await next();
});

// 1. 获取全局状态（当前机场配置 + 缓存状态 + 所有邀请码）
adminApi.get('/status', async (c) => {
  const [upstream, cache, invites] = await Promise.all([
    getUpstreamConfig(c.env.STARS_KV),
    getCachedSubscription(c.env.STARS_KV),
    listInvites(c.env.STARS_KV),
  ]);

  return c.json({
    ok: true,
    upstream,
    cache: cache
      ? {
          version: cache.version,
          proxyCount: cache.proxyCount,
          fetchedAt: cache.fetchedAt,
          sizeKB: Number((cache.yaml.length / 1024).toFixed(1)),
        }
      : null,
    invites,
  });
});

// 2. 保存/更换上游机场订阅链接（自动递增版本号并清空旧缓存）
adminApi.put('/upstream', async (c) => {
  const body = await c.req
    .json<{ url?: string; note?: string; userAgent?: string }>()
    .catch(() => null);

  const url = body?.url?.trim();
  if (!url || (!url.startsWith('http://') && !url.startsWith('https://'))) {
    return c.json({ ok: false, error: '请填写有效的 http:// 或 https:// 订阅链接' }, 400);
  }

  const saved = await setUpstreamConfig(
    c.env.STARS_KV,
    url,
    body?.note ?? '',
    body?.userAgent ?? 'clash-verge/v2.0.0'
  );
  return c.json({ ok: true, upstream: saved });
});

// 3. 测试拉取订阅（可传入临时 url 试拉，或不传直接强制刷新当前已保存的订阅）
adminApi.post('/upstream/test', async (c) => {
  const body = await c.req
    .json<{ url?: string; userAgent?: string }>()
    .catch(() => ({} as { url?: string; userAgent?: string }));

  try {
    if (body?.url?.trim()) {
      // 试拉模式：不落库，只验证新链接是否可用
      const sub = await fetchFromUpstream({
        url: body.url.trim(),
        note: 'test',
        userAgent: body.userAgent?.trim() || 'clash-verge/v2.0.0',
        version: 0,
        updatedAt: new Date().toISOString(),
      });
      return c.json({
        ok: true,
        mode: 'dry-run',
        proxyCount: sub.proxyCount,
        fetchedAt: sub.fetchedAt,
        sizeKB: Number((sub.yaml.length / 1024).toFixed(1)),
      });
    }

    // 强制刷新当前线上配置缓存
    const { config, sub } = await getSubscriptionYaml(c.env.STARS_KV, true);
    return c.json({
      ok: true,
      mode: 'refresh',
      version: config.version,
      proxyCount: sub.proxyCount,
      fetchedAt: sub.fetchedAt,
      sizeKB: Number((sub.yaml.length / 1024).toFixed(1)),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : '拉取失败';
    return c.json({ ok: false, error: message }, 502);
  }
});

// 4. 生成新邀请码
adminApi.post('/invites', async (c) => {
  const body = await c.req.json<{ label?: string }>().catch(() => null);
  const invite = await createInvite(c.env.STARS_KV, body?.label ?? '');
  return c.json({ ok: true, invite }, 201);
});

// 5. 启用 / 封禁指定邀请码
adminApi.patch('/invites/:code', async (c) => {
  const code = c.req.param('code');
  const body = await c.req.json<{ enabled?: boolean }>().catch(() => null);
  if (typeof body?.enabled !== 'boolean') {
    return c.json({ ok: false, error: '请传入布尔值 enabled' }, 400);
  }
  const updated = await setInviteEnabled(c.env.STARS_KV, code, body.enabled);
  if (!updated) {
    return c.json({ ok: false, error: '邀请码不存在' }, 404);
  }
  return c.json({ ok: true, invite: updated });
});

// 6. 永久删除指定邀请码
adminApi.delete('/invites/:code', async (c) => {
  const code = c.req.param('code');
  const deleted = await deleteInvite(c.env.STARS_KV, code);
  if (!deleted) {
    return c.json({ ok: false, error: '邀请码不存在' }, 404);
  }
  return c.json({ ok: true });
});

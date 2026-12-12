// ============================================================
// KV 存储层：管理「上游机场订阅」与「朋友邀请码」的数据读写
// ============================================================

export interface UpstreamConfig {
  /** 真实的机场订阅链接（永远只保存在服务端 KV，不暴露给客户端） */
  url: string;
  /** 备注，比如 "XX机场-月付套餐" */
  note: string;
  /** 拉取订阅时伪装的 User-Agent，默认 clash-verge/v2.0.0（兼容 Mihomo/Clash Meta） */
  userAgent: string;
  /** 配置版本号：每次你更换机场链接时自动 +1，方便客户端感知更新 */
  version: number;
  /** 最后更新时间 (ISO 字符串) */
  updatedAt: string;
}

export interface CachedSubscription {
  /** 拉取到的净化后 Clash/Mihomo YAML 配置文本 */
  yaml: string;
  /** 对应的上游配置版本号 */
  version: number;
  /** 净化策略版本号：策略升级后自动穿透旧 KV 缓存立即生效 */
  sanitizeVersion?: number;
  /** 精准统计的真实可用节点数量（已剔除官网/流量等假节点） */
  proxyCount: number;
  /** 拉取时间 (ISO 字符串) */
  fetchedAt: string;
}

export interface InviteRecord {
  /** 邀请码，比如 STARS-A7K9-M2P4 */
  code: string;
  /** 给谁用的备注，比如 "室友小明" */
  label: string;
  /** 是否启用（false 即立刻封禁，下次拉取/刷新直接拒绝） */
  enabled: boolean;
  /** 创建时间 */
  createdAt: string;
  /** 最后一次使用时间 */
  lastUsedAt: string | null;
  /** 累计拉取配置次数 */
  useCount: number;
}

export interface InviteUsage {
  /** 最后一次使用时间 */
  lastUsedAt: string | null;
  /** 累计拉取配置次数 */
  useCount: number;
}

export interface AdminRateLimit {
  failures: number;
  lockedUntil: number;
}

const KEY_UPSTREAM = 'upstream:config';
const KEY_CACHE = 'upstream:cache';
const INVITE_PREFIX = 'invite:';
const USAGE_PREFIX = 'usage:';
const ADMIN_RL_PREFIX = 'ratelimit:admin:';

// ---------- 上游机场配置 ----------

export async function getUpstreamConfig(kv: KVNamespace): Promise<UpstreamConfig | null> {
  return kv.get<UpstreamConfig>(KEY_UPSTREAM, 'json');
}

export async function setUpstreamConfig(
  kv: KVNamespace,
  url: string,
  note = '',
  userAgent = 'clash-verge/v2.0.0'
): Promise<UpstreamConfig> {
  const prev = await getUpstreamConfig(kv);
  const next: UpstreamConfig = {
    url: url.trim(),
    note: note.trim(),
    userAgent: userAgent.trim() || 'clash-verge/v2.0.0',
    version: (prev?.version ?? 0) + 1,
    updatedAt: new Date().toISOString(),
  };

  // 保存新机场链接，同时立刻清空旧缓存，确保客户端马上同步到新机场
  await Promise.all([kv.put(KEY_UPSTREAM, JSON.stringify(next)), kv.delete(KEY_CACHE)]);
  return next;
}

// ---------- 订阅缓存（避免频繁请求上游机场被限流） ----------

export async function getCachedSubscription(kv: KVNamespace): Promise<CachedSubscription | null> {
  return kv.get<CachedSubscription>(KEY_CACHE, 'json');
}

export async function setCachedSubscription(
  kv: KVNamespace,
  cache: CachedSubscription,
  ttlSeconds = 300 // 默认缓存 5 分钟
): Promise<void> {
  await kv.put(KEY_CACHE, JSON.stringify(cache), { expirationTtl: ttlSeconds });
}

export async function clearCachedSubscription(kv: KVNamespace): Promise<void> {
  await kv.delete(KEY_CACHE);
}

// ---------- 邀请码管理 ----------

/** 生成易读的随机邀请码，去掉容易混淆的 0/O/1/I */
export function generateInviteCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  const part1 = Array.from(bytes.slice(0, 4), (b) => chars[b % chars.length]).join('');
  const part2 = Array.from(bytes.slice(4, 8), (b) => chars[b % chars.length]).join('');
  return `STARS-${part1}-${part2}`;
}

export async function getInvite(kv: KVNamespace, code: string): Promise<InviteRecord | null> {
  const normalized = code.trim().toUpperCase();
  if (!normalized) return null;
  return kv.get<InviteRecord>(`${INVITE_PREFIX}${normalized}`, 'json');
}

export async function createInvite(kv: KVNamespace, label: string): Promise<InviteRecord> {
  const code = generateInviteCode();
  const record: InviteRecord = {
    code,
    label: label.trim() || '未命名好友',
    enabled: true,
    createdAt: new Date().toISOString(),
    lastUsedAt: null,
    useCount: 0,
  };
  await kv.put(`${INVITE_PREFIX}${code}`, JSON.stringify(record));
  return record;
}

export async function listInvites(kv: KVNamespace): Promise<InviteRecord[]> {
  const listed = await kv.list({ prefix: INVITE_PREFIX });
  const records = await Promise.all(
    listed.keys.map(async (k) => {
      const rec = await kv.get<InviteRecord>(k.name, 'json');
      if (!rec) return null;
      // 合并独立 usage:<code> 中的使用统计（兼容旧记录里已有的字段）
      const usage = await kv.get<InviteUsage>(`${USAGE_PREFIX}${rec.code}`, 'json');
      if (usage) {
        return {
          ...rec,
          lastUsedAt: usage.lastUsedAt ?? rec.lastUsedAt,
          useCount: Math.max(rec.useCount ?? 0, usage.useCount ?? 0),
        };
      }
      return rec;
    })
  );
  return records
    .filter((r): r is InviteRecord => r !== null)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function setInviteEnabled(
  kv: KVNamespace,
  code: string,
  enabled: boolean
): Promise<InviteRecord | null> {
  const record = await getInvite(kv, code);
  if (!record) return null;
  record.enabled = enabled;
  await kv.put(`${INVITE_PREFIX}${record.code}`, JSON.stringify(record));
  return record;
}

export async function deleteInvite(kv: KVNamespace, code: string): Promise<boolean> {
  const normalized = code.trim().toUpperCase();
  const existing = await getInvite(kv, normalized);
  if (!existing) return false;
  await Promise.all([
    kv.delete(`${INVITE_PREFIX}${normalized}`),
    kv.delete(`${USAGE_PREFIX}${normalized}`),
  ]);
  return true;
}

/**
 * [P1-1 修复] 客户端拉取配置后仅更新独立的 usage:<code> key，
 * 绝不回写 invite:<code>，彻底消除「管理员封禁/删除被旧快照覆写撤销」的并发竞态。
 */
export async function touchInviteUsage(kv: KVNamespace, code: string): Promise<void> {
  const normalized = code.trim().toUpperCase();
  if (!normalized) return;
  const key = `${USAGE_PREFIX}${normalized}`;
  const prev = await kv.get<InviteUsage>(key, 'json');
  const next: InviteUsage = {
    lastUsedAt: new Date().toISOString(),
    useCount: (prev?.useCount ?? 0) + 1,
  };
  await kv.put(key, JSON.stringify(next));
}

// ---------- 管理后台按 IP 防爆破限流（[P2-1 修复]） ----------

const ADMIN_MAX_FAILURES = 5;
const ADMIN_LOCK_SECONDS = 15 * 60; // 连续错 5 次锁 15 分钟

export async function checkAdminLocked(
  kv: KVNamespace,
  ip: string
): Promise<{ locked: boolean; retryAfterSec: number }> {
  const rec = await kv.get<AdminRateLimit>(`${ADMIN_RL_PREFIX}${ip}`, 'json');
  if (!rec) return { locked: false, retryAfterSec: 0 };
  const now = Date.now();
  if (rec.lockedUntil > now) {
    return {
      locked: true,
      retryAfterSec: Math.max(1, Math.ceil((rec.lockedUntil - now) / 1000)),
    };
  }
  return { locked: false, retryAfterSec: 0 };
}

export async function recordAdminFailure(kv: KVNamespace, ip: string): Promise<AdminRateLimit> {
  const key = `${ADMIN_RL_PREFIX}${ip}`;
  const prev = await kv.get<AdminRateLimit>(key, 'json');
  const now = Date.now();
  const failures = (prev && prev.lockedUntil <= now ? prev.failures : 0) + 1;
  const lockedUntil = failures >= ADMIN_MAX_FAILURES ? now + ADMIN_LOCK_SECONDS * 1000 : 0;
  const next: AdminRateLimit = { failures, lockedUntil };
  await kv.put(key, JSON.stringify(next), { expirationTtl: ADMIN_LOCK_SECONDS });
  return next;
}

export async function clearAdminFailures(kv: KVNamespace, ip: string): Promise<void> {
  await kv.delete(`${ADMIN_RL_PREFIX}${ip}`);
}

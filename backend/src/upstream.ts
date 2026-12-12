// ============================================================
// 上游订阅代拉与安全净化模块：由 Cloudflare 边缘节点代拉真实机场配置
// 1. 真实订阅链接只在这里被 fetch，绝不返回给客户端
// 2. [P0-1 短期止血] 服务端展开 proxy-providers 并剥离带 token 的 provider URL
// 3. [P2-2 纵深防御] 按白名单清洗顶层字段，剔除 listeners / external-controller-tls / tun / dns.listen
// ============================================================

import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import {
  type CachedSubscription,
  type UpstreamConfig,
  getCachedSubscription,
  getUpstreamConfig,
  setCachedSubscription,
} from './storage';

const CURRENT_SANITIZE_VERSION = 2;

const ALLOWED_TOP_KEYS = new Set([
  'proxies',
  'proxy-groups',
  'rules',
  'rule-providers',
  'dns',
  'sniffer',
  'geodata-mode',
  'geox-url',
]);

const SENSITIVE_QUERY_KEYS = ['token', 'key', 'auth', 'secret', 'password', 'pwd', 'pass', 'sub'];

/**
 * 识别机场塞在节点列表里的“信息提示假节点”（如 剩余流量 / 套餐到期 / 永久官网 / 防失联地址 / 群组广告等），
 * 在服务端下发前直接剔除，既让节点列表干净，又彻底隐藏真实机场官网网址与套餐余量！
 */
const INFO_NODE_PATTERNS: RegExp[] = [
  /剩余流量|套餐到期|到期时间|到期|过期|距离下次重置|下次重置|流量重置|已用流量|流量说明|流量/i,
  /永久官网|直连官网|最新官网|官网地址|官方网址|官网|网址|发布页|防失联|失联|备用地址|最新地址|域名/i,
  /电报群|电报频道|tg群|telegram|t\.me\/|群组|客服|公告|通知|故障|维护|教程|说明|续费|购买|优惠|邀请返利|更新订阅/i,
  /https?:\/\//i,
  // 匹配节点名中夹带的网址域名（如 example.com / sub.xyz / abc.top 等，避开正常 0.5x / v2.0 倍率数字）
  /(?:^|[\s:：(\[【\-_])(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:com|net|org|xyz|cc|me|top|io|vip|pro|club|pw|icu|site|co|info|app|dev|one|ink|fun|live|shop|store|link|online|click|work|tech|cn|hk|tw|jp|uk|us)(?:$|[\s/)\]】\-_])/i,
];

export function isInfoPseudoNode(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed) return true;
  return INFO_NODE_PATTERNS.some((re) => re.test(trimmed));
}

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function hasSensitiveUrl(rawUrl: string, upstreamHost: string): boolean {
  try {
    const u = new URL(rawUrl);
    if (upstreamHost && u.hostname.toLowerCase() === upstreamHost.toLowerCase()) {
      return true;
    }
    for (const [k] of u.searchParams.entries()) {
      const lower = k.toLowerCase();
      if (SENSITIVE_QUERY_KEYS.some((s) => lower === s || lower.includes(s))) {
        return true;
      }
    }
    return false;
  } catch {
    return true;
  }
}

async function fetchTextWithTimeout(
  url: string,
  userAgent: string,
  timeoutMs = 15_000
): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      method: 'GET',
      headers: {
        'User-Agent': userAgent || 'clash-verge/v2.0.0',
        Accept: '*/*',
      },
      redirect: 'follow',
      signal: controller.signal,
    });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }
    return await resp.text();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 解析上游 YAML -> 服务端内联展开 proxy-providers -> 剥离可能带机场 token 的 URL -> 白名单清洗
 */
async function sanitizeAndInlineYaml(
  rawText: string,
  upstreamUrl: string,
  userAgent: string
): Promise<{ yaml: string; proxyCount: number }> {
  const cleanedRaw = stripBom(rawText).trim();
  let parsed: unknown;
  try {
    parsed = parseYaml(cleanedRaw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`上游 YAML 语法解析失败: ${msg}`);
  }

  if (!isRecord(parsed)) {
    throw new Error('上游返回的内容不是有效的 Clash/Mihomo YAML 映射对象');
  }

  let upstreamHost = '';
  try {
    upstreamHost = new URL(upstreamUrl).hostname;
  } catch {
    // ignore
  }

  // 1. 收集已有内联节点
  const proxies: Record<string, unknown>[] = [];
  const seenProxyNames = new Set<string>();
  const addProxy = (item: unknown) => {
    if (!isRecord(item) || typeof item.name !== 'string' || !item.name.trim()) return;
    const name = item.name.trim();
    if (seenProxyNames.has(name)) return;
    seenProxyNames.add(name);
    proxies.push(item);
  };

  if (Array.isArray(parsed.proxies)) {
    for (const p of parsed.proxies) {
      addProxy(p);
    }
  }

  // 2. [P0-1 短期止血] 若上游包含 proxy-providers，由服务端代拉并展开成内联 proxies，绝不下发带 token 的 URL
  const providerProxyNames = new Map<string, string[]>();
  if (isRecord(parsed['proxy-providers'])) {
    const entries = Object.entries(parsed['proxy-providers']);
    for (const [providerName, providerCfg] of entries) {
      if (!isRecord(providerCfg)) continue;
      const pType = String(providerCfg.type ?? '').toLowerCase();
      const pUrl = typeof providerCfg.url === 'string' ? providerCfg.url.trim() : '';
      if (pType !== 'http' || (!pUrl.startsWith('http://') && !pUrl.startsWith('https://'))) {
        continue;
      }

      let subText: string;
      try {
        subText = await fetchTextWithTimeout(pUrl, userAgent, 10_000);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`服务端展开 proxy-provider「${providerName}」失败: ${msg}`);
      }

      const subDoc = parseYaml(stripBom(subText).trim());
      const extracted: unknown[] = Array.isArray(subDoc)
        ? subDoc
        : isRecord(subDoc) && Array.isArray(subDoc.proxies)
          ? subDoc.proxies
          : [];

      const names: string[] = [];
      for (const item of extracted) {
        if (isRecord(item) && typeof item.name === 'string' && item.name.trim()) {
          addProxy(item);
          names.push(item.name.trim());
        }
      }
      providerProxyNames.set(providerName, names);
    }
  }

  if (proxies.length === 0) {
    throw new Error('上游配置中未解析出任何可用节点（proxies 为空），请检查订阅链接或 User-Agent');
  }

  // 2.5 过滤隐藏机场“信息提示假节点”（剩余流量 / 套餐到期 / 永久官网 / 网址等）
  const removedPseudoNames = new Set<string>();
  const realProxies = proxies.filter((p) => {
    const name = String(p.name ?? '').trim();
    if (isInfoPseudoNode(name)) {
      removedPseudoNames.add(name);
      return false;
    }
    return true;
  });
  // 安全兜底：万一极端订阅全部命中，保留原列表不至于报错断服
  const finalProxies = realProxies.length > 0 ? realProxies : proxies;
  if (realProxies.length === 0) {
    removedPseudoNames.clear();
  }

  // 3. 把 proxy-groups 里引用 proxy-providers 的 `use:` 替换展开进 `proxies:`，删除 `use`，并同步移除假节点引用
  const sanitizedGroups: unknown[] = [];
  if (Array.isArray(parsed['proxy-groups'])) {
    for (const group of parsed['proxy-groups']) {
      if (!isRecord(group)) continue;
      const cloned: Record<string, unknown> = { ...group };
      let currentProxies: string[] = Array.isArray(cloned.proxies)
        ? cloned.proxies.filter((x): x is string => typeof x === 'string')
        : [];

      if (Array.isArray(cloned.use)) {
        const existingSet = new Set(currentProxies);
        for (const providerRef of cloned.use) {
          if (typeof providerRef !== 'string') continue;
          const expanded = providerProxyNames.get(providerRef) ?? [];
          for (const n of expanded) {
            if (!existingSet.has(n)) {
              existingSet.add(n);
              currentProxies.push(n);
            }
          }
        }
        delete cloned.use;
      }

      // 剔除已隐藏的机场假节点，避免 mihomo 校验时报找不到节点引用；若某组全为假节点则用 DIRECT 兜底
      if (removedPseudoNames.size > 0 && currentProxies.length > 0) {
        const filtered = currentProxies.filter((n) => !removedPseudoNames.has(n.trim()));
        currentProxies = filtered.length > 0 ? filtered : ['DIRECT'];
      }

      if (Array.isArray(cloned.proxies) || currentProxies.length > 0) {
        cloned.proxies = currentProxies;
      }
      sanitizedGroups.push(cloned);
    }
  }

  // 4. 清理 rule-providers 中疑似包含机场私有 token 或同源链接的项
  const strippedRuleProviders = new Set<string>();
  let sanitizedRuleProviders: Record<string, unknown> | undefined;
  if (isRecord(parsed['rule-providers'])) {
    const safeProviders: Record<string, unknown> = {};
    for (const [rpName, rpCfg] of Object.entries(parsed['rule-providers'])) {
      if (!isRecord(rpCfg)) continue;
      const url = typeof rpCfg.url === 'string' ? rpCfg.url.trim() : '';
      if (url && hasSensitiveUrl(url, upstreamHost)) {
        strippedRuleProviders.add(rpName);
        continue;
      }
      safeProviders[rpName] = rpCfg;
    }
    if (Object.keys(safeProviders).length > 0) {
      sanitizedRuleProviders = safeProviders;
    }
  }

  // 若某些敏感 rule-provider 被剥离，同步移除引用它的 RULE-SET 规则，避免 mihomo 启动报错
  let sanitizedRules: unknown[] | undefined;
  if (Array.isArray(parsed.rules)) {
    sanitizedRules = parsed.rules.filter((r) => {
      if (typeof r !== 'string' || strippedRuleProviders.size === 0) return true;
      const parts = r.split(',');
      if (parts.length >= 2 && parts[0].trim().toUpperCase() === 'RULE-SET') {
        return !strippedRuleProviders.has(parts[1].trim());
      }
      return true;
    });
  }

  // 5. 按白名单重建安全顶层 YAML（彻底剔除 listeners / external-controller-tls / tun / proxy-providers 等）
  const safeDoc: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(parsed)) {
    if (!ALLOWED_TOP_KEYS.has(key)) continue;
    if (key === 'proxies' || key === 'proxy-groups' || key === 'rules' || key === 'rule-providers') {
      continue;
    }
    if (key === 'dns' && isRecord(val)) {
      const safeDns: Record<string, unknown> = { ...val };
      delete safeDns.listen; // 防止 DNS 监听到 0.0.0.0:53
      safeDoc.dns = safeDns;
      continue;
    }
    safeDoc[key] = val;
  }

  safeDoc.proxies = finalProxies;
  if (sanitizedGroups.length > 0) {
    safeDoc['proxy-groups'] = sanitizedGroups;
  }
  if (sanitizedRuleProviders) {
    safeDoc['rule-providers'] = sanitizedRuleProviders;
  }
  if (sanitizedRules && sanitizedRules.length > 0) {
    safeDoc.rules = sanitizedRules;
  }

  const outYaml = stringifyYaml(safeDoc, { lineWidth: 0 });
  return {
    yaml: outYaml,
    proxyCount: finalProxies.length,
  };
}

/** 从真实机场 URL 拉取并清洗 Clash YAML 配置 */
export async function fetchFromUpstream(config: UpstreamConfig): Promise<CachedSubscription> {
  let rawText: string;
  try {
    rawText = await fetchTextWithTimeout(config.url, config.userAgent, 15_000);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`拉取上游订阅超时或网络失败: ${msg}`);
  }

  if (!rawText.trim() || (!rawText.includes('proxies:') && !rawText.includes('proxy-providers:'))) {
    throw new Error(
      '上游返回的内容不像有效的 Clash/Mihomo YAML 配置（未检测到 proxies 字段），请检查订阅链接或 User-Agent'
    );
  }

  const { yaml, proxyCount } = await sanitizeAndInlineYaml(rawText, config.url, config.userAgent);

  return {
    yaml,
    version: config.version,
    sanitizeVersion: CURRENT_SANITIZE_VERSION,
    proxyCount,
    fetchedAt: new Date().toISOString(),
  };
}

/**
 * 获取当前有效的订阅配置（优先命中 5 分钟 KV 缓存；若版本/净化策略变了或强制刷新则重新拉取）
 */
export async function getSubscriptionYaml(
  kv: KVNamespace,
  forceRefresh = false
): Promise<{ config: UpstreamConfig; sub: CachedSubscription; fromCache: boolean }> {
  const config = await getUpstreamConfig(kv);
  if (!config || !config.url) {
    throw new Error('管理员尚未在后台配置上游订阅链接');
  }

  if (!forceRefresh) {
    const cached = await getCachedSubscription(kv);
    if (
      cached &&
      cached.version === config.version &&
      cached.sanitizeVersion === CURRENT_SANITIZE_VERSION
    ) {
      return { config, sub: cached, fromCache: true };
    }
  }

  const fresh = await fetchFromUpstream(config);
  await setCachedSubscription(kv, fresh, 300);
  return { config, sub: fresh, fromCache: false };
}

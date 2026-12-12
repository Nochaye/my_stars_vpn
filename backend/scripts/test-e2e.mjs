// ============================================================
// 端到端联调测试脚本：模拟「机场 -> Worker 中控 -> 客户端解密 -> 换机场 -> 封禁」全流程
// 运行方式：node scripts/test-e2e.mjs
// ============================================================

import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// 读取 .dev.vars 里的本地密钥
const devVarsPath = path.resolve(import.meta.dirname, '..', '.dev.vars');
const vars = Object.fromEntries(
  fs
    .readFileSync(devVarsPath, 'utf-8')
    .split(/\r?\n/)
    .filter((line) => line && !line.startsWith('#') && line.includes('='))
    .map((line) => {
      const idx = line.indexOf('=');
      return [line.slice(0, idx).trim(), line.slice(idx + 1).trim()];
    })
);

const WORKER_URL = 'http://127.0.0.1:8787';
const ADMIN_PASSWORD = vars.ADMIN_PASSWORD;
const PAYLOAD_SECRET = vars.PAYLOAD_SECRET;

// 模拟两个不同的机场订阅
const MOCK_YAML_A = `
mixed-port: 7890
proxies:
  - { name: "香港-测试节点A1", type: ss, server: hk1.example.com, port: 443, cipher: aes-128-gcm, password: test }
  - { name: "日本-测试节点A2", type: ss, server: jp1.example.com, port: 443, cipher: aes-128-gcm, password: test }
proxy-groups:
  - name: PROXY
    type: select
    proxies: ["香港-测试节点A1", "日本-测试节点A2"]
rules:
  - MATCH,PROXY
`.trim();

const MOCK_YAML_B = `
mixed-port: 7890
proxies:
  - { name: "新加坡-新机场B1", type: ss, server: sg1.example.com, port: 443, cipher: aes-128-gcm, password: test }
  - { name: "美国-新机场B2", type: ss, server: us1.example.com, port: 443, cipher: aes-128-gcm, password: test }
  - { name: "台湾-新机场B3", type: ss, server: tw1.example.com, port: 443, cipher: aes-128-gcm, password: test }
proxy-groups:
  - name: PROXY
    type: select
    proxies: ["新加坡-新机场B1", "美国-新机场B2", "台湾-新机场B3"]
rules:
  - MATCH,PROXY
`.trim();

// 客户端本地 AES-256-GCM 解密函数（未来 Dart/Flutter 客户端就是这套一模一样的逻辑）
function decryptOnClient(secret, ivB64, ciphertextB64) {
  const key = crypto.createHash('sha256').update(secret, 'utf8').digest();
  const iv = Buffer.from(ivB64, 'base64');
  const raw = Buffer.from(ciphertextB64, 'base64');
  // Web Crypto AES-GCM 把 16 字节认证标签拼在密文末尾
  const authTag = raw.subarray(raw.length - 16);
  const encrypted = raw.subarray(0, raw.length - 16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
  return decrypted.toString('utf8');
}

function assert(cond, msg) {
  if (!cond) throw new Error(`断言失败: ${msg}`);
}

// 启动临时本地假机场服务器
const mockAirport = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/yaml; charset=utf-8' });
  if (req.url === '/sub-a') return res.end(MOCK_YAML_A);
  if (req.url === '/sub-b') return res.end(MOCK_YAML_B);
  res.writeHead(404);
  res.end('not found');
});

await new Promise((resolve) => mockAirport.listen(18787, '127.0.0.1', resolve));
console.log('1) 临时模拟机场已启动在 http://127.0.0.1:18787');

try {
  // Step A: 健康检查
  const health = await fetch(`${WORKER_URL}/health`).then((r) => r.json());
  assert(health.ok === true, '健康检查未通过');
  console.log('2) Worker 健康检查通过:', health.service);

  // Step B: 管理员配置机场 A
  const setA = await fetch(`${WORKER_URL}/api/admin/upstream`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'X-Admin-Password': ADMIN_PASSWORD },
    body: JSON.stringify({ url: 'http://127.0.0.1:18787/sub-a', note: '模拟机场A' }),
  }).then((r) => r.json());
  assert(setA.ok, `保存机场A失败: ${JSON.stringify(setA)}`);
  console.log(`3) 管理员已设置机场 A (版本号 v${setA.upstream.version})`);

  // Step C: 管理员生成测试邀请码
  const invRes = await fetch(`${WORKER_URL}/api/admin/invites`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Admin-Password': ADMIN_PASSWORD },
    body: JSON.stringify({ label: '联调测试好友' }),
  }).then((r) => r.json());
  assert(invRes.ok, '生成邀请码失败');
  const code = invRes.invite.code;
  console.log(`4) 已生成测试邀请码: ${code}`);

  // Step D: 模拟客户端拉取加密配置 & 本地解密
  const cfgA = await fetch(`${WORKER_URL}/api/client/config`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ inviteCode: code }),
  }).then((r) => r.json());
  assert(cfgA.ok && cfgA.payload?.ciphertext, `拉取配置A失败: ${JSON.stringify(cfgA)}`);
  console.log(`5) 客户端收到密文 (前36字符): ${cfgA.payload.ciphertext.slice(0, 36)}...`);

  const plainA = JSON.parse(decryptOnClient(PAYLOAD_SECRET, cfgA.payload.iv, cfgA.payload.ciphertext));
  assert(plainA.yaml.includes('香港-测试节点A1'), '解密结果不包含机场A节点');
  console.log(`6) 客户端本地 AES-256-GCM 解密成功！检测到 ${cfgA.proxyCount} 个节点（含 香港-测试节点A1）`);

  // Step E: 管理员热切换成机场 B -> 客户端再次拉取验证同步
  const setB = await fetch(`${WORKER_URL}/api/admin/upstream`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'X-Admin-Password': ADMIN_PASSWORD },
    body: JSON.stringify({ url: 'http://127.0.0.1:18787/sub-b', note: '模拟机场B' }),
  }).then((r) => r.json());
  assert(setB.ok && setB.upstream.version > setA.upstream.version, '切换机场B失败');

  const cfgB = await fetch(`${WORKER_URL}/api/client/config`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ inviteCode: code }),
  }).then((r) => r.json());
  const plainB = JSON.parse(decryptOnClient(PAYLOAD_SECRET, cfgB.payload.iv, cfgB.payload.ciphertext));
  assert(plainB.yaml.includes('新加坡-新机场B1'), '切换后未同步到机场B节点');
  console.log(`7) 管理员热切换至机场 B (v${setB.upstream.version})，客户端立刻同步拿到 ${cfgB.proxyCount} 个新节点！`);

  // Step F: 管理员封禁该邀请码 -> 客户端再次拉取应被 403 拒绝
  await fetch(`${WORKER_URL}/api/admin/invites/${encodeURIComponent(code)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', 'X-Admin-Password': ADMIN_PASSWORD },
    body: JSON.stringify({ enabled: false }),
  });
  const bannedResp = await fetch(`${WORKER_URL}/api/client/config`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ inviteCode: code }),
  });
  assert(bannedResp.status === 403, `封禁后期望 403，实际 ${bannedResp.status}`);
  console.log('8) 管理员一键封禁生效：被封邀请码已被 403 拒绝！');

  // 清理测试邀请码
  await fetch(`${WORKER_URL}/api/admin/invites/${encodeURIComponent(code)}`, {
    method: 'DELETE',
    headers: { 'X-Admin-Password': ADMIN_PASSWORD },
  });
  console.log('🎉 全部 8 项端到端测试完美通过！');
} finally {
  mockAirport.close();
}

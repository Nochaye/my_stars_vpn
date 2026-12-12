// ============================================================
// 加密模块：使用 Web Crypto API 的 AES-256-GCM 加密下发配置
// 特点：既加密（防偷看），又带认证标签（防篡改），且跨语言标准统一
// ============================================================

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * 将任意长度的 PAYLOAD_SECRET 通过 SHA-256 派生为标准的 256-bit (32 字节) AES 密钥
 * 这样在客户端（Dart / FlClash）里也只需要对同一个密钥做 SHA-256，就能完美对齐！
 */
async function deriveAesKey(
  secret: string,
  usage: ('encrypt' | 'decrypt')[]
): Promise<CryptoKey> {
  const keyMaterial = await crypto.subtle.digest('SHA-256', encoder.encode(secret));
  return crypto.subtle.importKey('raw', keyMaterial, { name: 'AES-GCM' }, false, usage);
}

export interface EncryptedPayload {
  /** 算法标识，方便未来升级 */
  alg: 'AES-256-GCM';
  /** 12 字节随机初始化向量 (Base64)，每次加密都不同 */
  iv: string;
  /** 加密后的密文 + 16 字节 GCM 认证标签 (Base64) */
  ciphertext: string;
}

/** 加密明文字符串（比如 Clash YAML 配置） */
export async function encryptPayload(secret: string, plaintext: string): Promise<EncryptedPayload> {
  const key = await deriveAesKey(secret, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encryptedBuf = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    encoder.encode(plaintext)
  );
  return {
    alg: 'AES-256-GCM',
    iv: bytesToBase64(iv),
    ciphertext: bytesToBase64(new Uint8Array(encryptedBuf)),
  };
}

/** 解密密文（用于测试验证，未来客户端 Dart 版也是完全一样的逻辑） */
export async function decryptPayload(
  secret: string,
  ivB64: string,
  ciphertextB64: string
): Promise<string> {
  const key = await deriveAesKey(secret, ['decrypt']);
  const iv = base64ToBytes(ivB64);
  const ciphertext = base64ToBytes(ciphertextB64);
  const decryptedBuf = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv },
    key,
    ciphertext
  );
  return decoder.decode(decryptedBuf);
}

/** 常量时间比对管理员密码，防止时序攻击 */
export async function verifyPassword(input: string, expected: string): Promise<boolean> {
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(input)),
    crypto.subtle.digest('SHA-256', encoder.encode(expected)),
  ]);
  const a = new Uint8Array(hashA);
  const b = new Uint8Array(hashB);
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

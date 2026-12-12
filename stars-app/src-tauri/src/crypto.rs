use aes_gcm::{
    aead::{Aead, KeyInit},
    Aes256Gcm, Nonce,
};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use serde::Deserialize;
use sha2::{Digest, Sha256};

/// 对应 Cloudflare Workers 返回的 AES-256-GCM 密文结构
#[derive(Debug, Clone, Deserialize)]
pub struct EncryptedPayload {
    pub alg: String,
    pub iv: String,
    pub ciphertext: String,
}

/// 使用与 backend/src/crypto.ts 完全一致的算法解密配置：
/// 1. 对任意长度的 secret 做 SHA-256 得到 32 字节 AES-256 密钥
/// 2. Base64 解码 12 字节 IV 和密文（末尾自动含 16 字节 GCM 认证标签）
/// 3. AES-256-GCM 解密并校验完整性
pub fn decrypt_payload(secret: &str, payload: &EncryptedPayload) -> Result<String, String> {
    if payload.alg != "AES-256-GCM" {
        return Err(format!("不支持的加密算法: {}", payload.alg));
    }

    let key_bytes = Sha256::digest(secret.as_bytes());
    let iv_bytes = BASE64
        .decode(payload.iv.trim())
        .map_err(|e| format!("IV 解码失败: {e}"))?;
    if iv_bytes.len() != 12 {
        return Err(format!("IV 长度异常: {}", iv_bytes.len()));
    }
    let cipher_bytes = BASE64
        .decode(payload.ciphertext.trim())
        .map_err(|e| format!("密文解码失败: {e}"))?;

    let cipher =
        Aes256Gcm::new_from_slice(&key_bytes).map_err(|e| format!("初始化 AES 失败: {e}"))?;
    let nonce = Nonce::from_slice(&iv_bytes);
    let plain_bytes = cipher
        .decrypt(nonce, cipher_bytes.as_ref())
        .map_err(|_| "AES-256-GCM 解密失败（请检查服务端 PAYLOAD_SECRET 密钥是否正确）".to_string())?;

    String::from_utf8(plain_bytes).map_err(|e| format!("解密结果不是有效 UTF-8: {e}"))
}

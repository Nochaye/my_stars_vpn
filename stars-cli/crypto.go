package main

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
)

// EncryptedPayload 对应后端 Cloudflare Workers 返回的 payload 结构
type EncryptedPayload struct {
	Alg        string `json:"alg"`        // 固定 "AES-256-GCM"
	IV         string `json:"iv"`         // 12 字节随机初始化向量 (Base64)
	Ciphertext string `json:"ciphertext"` // 密文 + 16 字节认证标签 (Base64)
}

// decryptPayload 使用与 backend/src/crypto.ts 完全一致的算法解密配置：
// 1. 对任意长度的 PAYLOAD_SECRET 做 SHA-256，得到标准的 32 字节 (256-bit) AES 密钥
// 2. 用 AES-256-GCM + 12 字节 IV 解密，并自动校验数据是否被篡改
func decryptPayload(secret string, payload EncryptedPayload) ([]byte, error) {
	if payload.Alg != "AES-256-GCM" {
		return nil, fmt.Errorf("不支持的加密算法: %s", payload.Alg)
	}

	// 第 1 步：SHA-256 派生 32 字节密钥
	key := sha256.Sum256([]byte(secret))

	// 第 2 步：Base64 解码 IV 和密文
	iv, err := base64.StdEncoding.DecodeString(payload.IV)
	if err != nil {
		return nil, fmt.Errorf("IV 解码失败: %w", err)
	}
	ciphertext, err := base64.StdEncoding.DecodeString(payload.Ciphertext)
	if err != nil {
		return nil, fmt.Errorf("密文解码失败: %w", err)
	}

	// 第 3 步：构造 AES-GCM 解密器并解密（GCM 会顺便校验末尾 16 字节认证标签）
	block, err := aes.NewCipher(key[:])
	if err != nil {
		return nil, fmt.Errorf("创建 AES 失败: %w", err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, fmt.Errorf("创建 GCM 失败: %w", err)
	}

	plaintext, err := gcm.Open(nil, iv, ciphertext, nil)
	if err != nil {
		return nil, fmt.Errorf("AES-GCM 解密失败（通常是 PAYLOAD_SECRET 密钥填错了）: %w", err)
	}
	return plaintext, nil
}

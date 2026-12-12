//! 密钥加密：AES-256-GCM。
//!
//! 安全红线（AGENTS.md §5.8）：
//! - API Key 永不下发前端，前端只能拿到 has_key 与掩码；
//! - 密钥不进日志、不进错误信息、不进导出包；
//! - 主密钥存数据根目录（~/.design-studio）下的独立文件，权限 0600。
//!
//! 密文布局：`ciphertext` 与 `tag` 分列存储（对应 PRD §11.2 的表结构），
//! 解密时再拼回 `ciphertext || tag`。

use std::fs;
use std::path::Path;

use aes_gcm::aead::{Aead, Key, KeyInit, consts::U12};
use aes_gcm::{Aes256Gcm, Nonce};

pub const MASTER_KEY_BYTES: usize = 32;
pub const NONCE_BYTES: usize = 12;
pub const TAG_BYTES: usize = 16;

/// 主密钥文件权限（仅属主可读写）
pub const MASTER_KEY_FILE_MODE: u32 = 0o600;

/// 加密结果，字段与 `credentials` 表列一一对应
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Sealed {
    pub ciphertext: Vec<u8>,
    pub nonce: Vec<u8>,
    pub tag: Vec<u8>,
}

/// 读取主密钥；不存在时随机生成并以 0600 权限落盘。
pub fn load_or_create_master_key(path: &Path) -> Result<[u8; MASTER_KEY_BYTES], String> {
    if path.exists() {
        let bytes = fs::read(path).map_err(|e| format!("读取主密钥失败：{e}"))?;
        if bytes.len() != MASTER_KEY_BYTES {
            return Err(format!(
                "主密钥文件长度异常（应为 {MASTER_KEY_BYTES} 字节，实际 {}）",
                bytes.len()
            ));
        }
        let mut key = [0u8; MASTER_KEY_BYTES];
        key.copy_from_slice(&bytes);
        return Ok(key);
    }

    let mut key = [0u8; MASTER_KEY_BYTES];
    rand::fill(&mut key);

    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建主密钥目录失败：{e}"))?;
    }
    fs::write(path, key).map_err(|e| format!("写入主密钥失败：{e}"))?;
    restrict_permissions(path)?;

    Ok(key)
}

/// 把文件权限收紧到 0600（仅 Unix 生效；Windows 依赖应用数据目录自身的 ACL）。
fn restrict_permissions(path: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let perms = fs::Permissions::from_mode(MASTER_KEY_FILE_MODE);
        fs::set_permissions(path, perms).map_err(|e| format!("设置主密钥权限失败：{e}"))?;
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
    Ok(())
}

/// 加密：返回的 ciphertext 不含 tag，tag 单独存放。
pub fn seal(master: &[u8; MASTER_KEY_BYTES], plaintext: &[u8]) -> Result<Sealed, String> {
    let key = <&Key<Aes256Gcm>>::try_from(master.as_slice())
        .map_err(|_| "主密钥长度错误".to_string())?;
    let cipher = Aes256Gcm::new(key);

    let mut nonce_bytes = [0u8; NONCE_BYTES];
    rand::fill(&mut nonce_bytes);
    let nonce = <&Nonce<U12>>::try_from(nonce_bytes.as_slice())
        .map_err(|_| "nonce 长度错误".to_string())?;

    // aes-gcm 输出为 ciphertext || tag
    let mut out = cipher
        .encrypt(nonce, plaintext)
        .map_err(|_| "加密失败".to_string())?;

    if out.len() < TAG_BYTES {
        return Err("密文长度异常".to_string());
    }
    let tag = out.split_off(out.len() - TAG_BYTES);

    Ok(Sealed {
        ciphertext: out,
        nonce: nonce_bytes.to_vec(),
        tag,
    })
}

/// 解密：把 ciphertext 与 tag 拼回后交给 AEAD 校验。
pub fn open(master: &[u8; MASTER_KEY_BYTES], sealed: &Sealed) -> Result<Vec<u8>, String> {
    if sealed.nonce.len() != NONCE_BYTES {
        return Err("nonce 长度异常".to_string());
    }
    if sealed.tag.len() != TAG_BYTES {
        return Err("tag 长度异常".to_string());
    }

    let key = <&Key<Aes256Gcm>>::try_from(master.as_slice())
        .map_err(|_| "主密钥长度错误".to_string())?;
    let cipher = Aes256Gcm::new(key);
    let nonce = <&Nonce<U12>>::try_from(sealed.nonce.as_slice())
        .map_err(|_| "nonce 长度错误".to_string())?;

    let mut buf = Vec::with_capacity(sealed.ciphertext.len() + sealed.tag.len());
    buf.extend_from_slice(&sealed.ciphertext);
    buf.extend_from_slice(&sealed.tag);

    cipher
        .decrypt(nonce, buf.as_ref())
        .map_err(|_| "解密失败：主密钥不匹配或数据已损坏".to_string())
}

/// 前端可见的凭据摘要：只暴露存在性与掩码，绝不暴露明文。
#[derive(Debug, Clone, serde::Serialize)]
pub struct CredentialSummary {
    pub id: String,
    /// 作用域："provider"（供应商级）或 "model"（模型级覆盖）
    pub scope: String,
    /// 供应商 id 或模型 id
    pub scope_id: String,
    pub has_key: bool,
    pub masked: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub last_used_at: Option<i64>,
}

/// 生成掩码：仅保留末 4 位，其余以 * 代替。
pub fn mask(secret: &str) -> String {
    let chars: Vec<char> = secret.chars().collect();
    if chars.len() <= 4 {
        return "*".repeat(chars.len());
    }
    let tail: String = chars[chars.len() - 4..].iter().collect();
    format!("{}{}", "*".repeat(8), tail)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_key() -> [u8; MASTER_KEY_BYTES] {
        let mut k = [0u8; MASTER_KEY_BYTES];
        rand::fill(&mut k);
        k
    }

    #[test]
    fn seal_open_roundtrip() {
        let key = test_key();
        let sealed = seal(&key, b"sk-test-1234567890").expect("seal");
        assert_eq!(sealed.nonce.len(), NONCE_BYTES);
        assert_eq!(sealed.tag.len(), TAG_BYTES);
        let plain = open(&key, &sealed).expect("open");
        assert_eq!(plain, b"sk-test-1234567890");
    }

    #[test]
    fn nonce_is_unique_per_message() {
        let key = test_key();
        let a = seal(&key, b"same").expect("seal a");
        let b = seal(&key, b"same").expect("seal b");
        assert_ne!(a.nonce, b.nonce, "每次加密必须使用新的 nonce");
        assert_ne!(a.ciphertext, b.ciphertext);
    }

    #[test]
    fn wrong_key_fails() {
        let key = test_key();
        let other = test_key();
        let sealed = seal(&key, b"secret").expect("seal");
        assert!(open(&other, &sealed).is_err());
    }

    #[test]
    fn tampered_ciphertext_fails() {
        let key = test_key();
        let mut sealed = seal(&key, b"secret").expect("seal");
        if let Some(byte) = sealed.ciphertext.first_mut() {
            *byte ^= 0xFF;
        }
        assert!(open(&key, &sealed).is_err(), "篡改密文必须被 AEAD 检出");
    }

    #[test]
    fn mask_keeps_only_tail() {
        assert_eq!(mask("sk-proj-abcdefghijkl"), "********ijkl");
        assert_eq!(mask("abc"), "***");
        assert_eq!(mask(""), "");
    }

    #[test]
    fn master_key_is_created_once_and_reused() {
        let dir = std::env::temp_dir().join(format!("studio-test-{}", rand::random::<u32>()));
        let path = dir.join("master.key");

        let first = load_or_create_master_key(&path).expect("首次创建");
        assert!(path.exists(), "主密钥文件应已落盘");
        assert_eq!(fs::metadata(&path).expect("stat").len(), MASTER_KEY_BYTES as u64);

        let second = load_or_create_master_key(&path).expect("二次读取");
        assert_eq!(first, second, "已存在的主密钥必须被复用，不能重新生成");

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn master_key_file_is_owner_only() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!("studio-perm-{}", rand::random::<u32>()));
        let path = dir.join("master.key");
        load_or_create_master_key(&path).expect("创建");

        let mode = fs::metadata(&path).expect("stat").permissions().mode() & 0o777;
        assert_eq!(mode, MASTER_KEY_FILE_MODE, "主密钥权限必须是 0600，实际 {mode:o}");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_master_key_with_wrong_length() {
        let dir = std::env::temp_dir().join(format!("studio-bad-{}", rand::random::<u32>()));
        fs::create_dir_all(&dir).expect("mkdir");
        let path = dir.join("master.key");
        fs::write(&path, b"too-short").expect("write");

        assert!(load_or_create_master_key(&path).is_err());

        let _ = fs::remove_dir_all(&dir);
    }
}

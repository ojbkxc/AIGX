// Ported from Agent2API v3.6.1 (AGPL-3.0, Copyright (c) 2026 aimod-cc)
//! Windows Authenticode 签名读取（`desktop.launch.v1` 的 `Identity::Authenticode`）。
//!
//! ── 与上游的等价改写（如实声明）─────────────────────────────────────
//! 上游用 `windows` crate 的 `CryptQueryObject` / `CertFindCertificateInStore`
//! / `CertGetNameStringW` / `WinVerifyTrust`。AIGX 没有该依赖也不新增依赖，
//! 故用 `extern "system"` 直接声明同签名系统 FFI（只链系统 `crypt32` /
//! `wintrust`），结构体布局按 `wincrypt.h` / `wintrust.h` 逐字段镜像。
//! 语义一致：只读文件签名、离线信任校验（不联网取吊销）、取签名证书的
//! CN / O / 显示名，任一命中声明里的允许签名者即通过。
//!
//! ── 安全边界 ──────────────────────────────────────────────────────
//! - 只读：`CryptQueryObject` 以 `CERT_QUERY_OBJECT_FILE` 打开，不写文件。
//! - 所有句柄（证书库 / 消息 / 证书上下文）用 RAII guard 释放，异常路径不泄漏。
//! - 签名者名称大小与长度受限（`CertGetNameStringW` 结果 ≤ 512 宽字符）。
//! - 信任校验用 `WTD_CACHE_ONLY_URL_RETRIEVAL`，不因离线而误放行、也不发起网络。

use std::ffi::c_void;
use std::os::windows::ffi::OsStrExt;
use std::path::Path;

// ── 原始 Win32 类型（镜像 wincrypt.h / wintrust.h）──────────────────────

/// `CRYPT_DATA_BLOB` / `CRYPT_INTEGER_BLOB` / `CERT_NAME_BLOB`（同布局）。
#[repr(C)]
#[derive(Clone, Copy)]
struct CryptBlob {
    cb_data: u32,
    pb_data: *mut u8,
}

// 原始指针不实现 `Default`，手写零值（空 blob）。
impl Default for CryptBlob {
    fn default() -> Self {
        Self {
            cb_data: 0,
            pb_data: std::ptr::null_mut(),
        }
    }
}

#[repr(C)]
#[derive(Clone, Copy)]
struct CryptAlgorithmIdentifier {
    psz_obj_id: *mut u8,
    parameters: CryptBlob,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct CryptBitBlob {
    cb_data: u32,
    pb_data: *mut u8,
    c_unused_bits: u32,
}

impl Default for CryptBitBlob {
    fn default() -> Self {
        Self {
            cb_data: 0,
            pb_data: std::ptr::null_mut(),
            c_unused_bits: 0,
        }
    }
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct FileTime {
    dw_low_date_time: u32,
    dw_high_date_time: u32,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct CertPublicKeyInfo {
    algorithm: CryptAlgorithmIdentifier,
    public_key: CryptBitBlob,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct CertExtension {
    psz_obj_id: *mut u8,
    f_critical: i32,
    value: CryptBlob,
}

/// `CERT_INFO`（只填 `Issuer` / `SerialNumber` 供查找，其余零值）。
#[repr(C)]
struct CertInfo {
    dw_version: u32,
    serial_number: CryptBlob,
    signature_algorithm: CryptAlgorithmIdentifier,
    issuer: CryptBlob,
    not_before: FileTime,
    not_after: FileTime,
    subject: CryptBlob,
    subject_public_key_info: CertPublicKeyInfo,
    issuer_unique_id: CryptBitBlob,
    subject_unique_id: CryptBitBlob,
    c_extension: u32,
    rg_extension: *mut CertExtension,
}

impl Default for CertInfo {
    fn default() -> Self {
        Self {
            dw_version: 0,
            serial_number: CryptBlob::default(),
            signature_algorithm: CryptAlgorithmIdentifier {
                psz_obj_id: std::ptr::null_mut(),
                parameters: CryptBlob::default(),
            },
            issuer: CryptBlob::default(),
            not_before: FileTime::default(),
            not_after: FileTime::default(),
            subject: CryptBlob::default(),
            subject_public_key_info: CertPublicKeyInfo {
                algorithm: CryptAlgorithmIdentifier {
                    psz_obj_id: std::ptr::null_mut(),
                    parameters: CryptBlob::default(),
                },
                public_key: CryptBitBlob::default(),
            },
            issuer_unique_id: CryptBitBlob::default(),
            subject_unique_id: CryptBitBlob::default(),
            c_extension: 0,
            rg_extension: std::ptr::null_mut(),
        }
    }
}

#[repr(C)]
#[derive(Clone, Copy)]
struct CryptAttributes {
    c_attr: u32,
    rg_attr: *mut c_void,
}

/// `CMSG_SIGNER_INFO`（从 `CryptMsgGetParam` 拿到的字节按此布局读取）。
#[repr(C)]
struct CmsgSignerInfo {
    dw_version: u32,
    issuer: CryptBlob,
    serial_number: CryptBlob,
    hash_algorithm: CryptAlgorithmIdentifier,
    hash_encryption_algorithm: CryptAlgorithmIdentifier,
    encrypted_hash: CryptBlob,
    auth_attrs: CryptAttributes,
    unauth_attrs: CryptAttributes,
}

#[repr(C)]
struct Guid {
    data1: u32,
    data2: u16,
    data3: u16,
    data4: [u8; 8],
}

#[repr(C)]
struct WintrustFileInfo {
    cb_struct: u32,
    file_path: *const u16,
    file: *mut c_void,
    known_subject: *mut Guid,
}

#[repr(C)]
struct WintrustData {
    cb_struct: u32,
    policy_callback_data: *mut c_void,
    sip_client_data: *mut c_void,
    ui_choice: u32,
    revocation_checks: u32,
    union_choice: u32,
    file_info: *mut WintrustFileInfo,
    state_action: u32,
    state_data: *mut c_void,
    url_reference: *mut u16,
    prov_flags: u32,
    ui_context: u32,
    signature_settings: *mut c_void,
}

/// 证书库句柄（`HCERTSTORE`）。
type HCertStore = *mut c_void;
/// 消息句柄（`HCRYPTMSG`）。
type HCryptMsg = *mut c_void;
/// 证书上下文指针（`PCCERT_CONTEXT`）。
type PCertContext = *const c_void;

#[link(name = "crypt32")]
extern "system" {
    fn CryptQueryObject(
        dw_object_type: u32,
        pv_object: *const c_void,
        dw_expected_content_type_flags: u32,
        dw_expected_format_type_flags: u32,
        dw_flags: u32,
        pdw_msg_and_cert_encoding_type: *mut u32,
        pdw_content_type: *mut u32,
        pdw_format_type: *mut u32,
        ph_cert_store: *mut HCertStore,
        ph_msg: *mut HCryptMsg,
        ppv_context: *mut *mut c_void,
    ) -> i32;

    fn CryptMsgGetParam(
        h_crypt_msg: HCryptMsg,
        dw_param_type: u32,
        dw_index: u32,
        pv_data: *mut c_void,
        pcb_data: *mut u32,
    ) -> i32;

    fn CertFindCertificateInStore(
        h_cert_store: HCertStore,
        dw_cert_encoding_type: u32,
        dw_flags: u32,
        dw_find_type: u32,
        pv_find_para: *const c_void,
        p_prev_cert_context: PCertContext,
    ) -> PCertContext;

    fn CertGetNameStringW(
        p_cert_context: PCertContext,
        dw_type: u32,
        dw_flags: u32,
        pv_type_para: *mut c_void,
        psz_name_string: *mut u16,
        cch_name_string: u32,
    ) -> u32;

    fn CertFreeCertificateContext(p_cert_context: PCertContext) -> i32;

    fn CertCloseStore(h_cert_store: HCertStore, dw_flags: u32) -> i32;

    fn CryptMsgClose(h_crypt_msg: HCryptMsg) -> i32;
}

#[link(name = "wintrust")]
extern "system" {
    fn WinVerifyTrust(hwnd: *mut c_void, action_id: *mut Guid, data: *mut c_void) -> i32;
}

// ── 常量（wincrypt.h / wintrust.h）──────────────────────────────────
const CERT_QUERY_OBJECT_FILE: u32 = 0x0000_0001;
const CERT_QUERY_CONTENT_FLAG_PKCS7_SIGNED_EMBED: u32 = 0x0000_0400;
const CERT_QUERY_FORMAT_FLAG_BINARY: u32 = 0x0000_0002;
const CMSG_SIGNER_INFO_PARAM: u32 = 6;
const X509_ASN_ENCODING: u32 = 0x0000_0001;
const PKCS_7_ASN_ENCODING: u32 = 0x0001_0000;
const CERT_FIND_SUBJECT_CERT: u32 = 0x000b_0000;
const CERT_NAME_ATTR_TYPE: u32 = 3;
const CERT_NAME_SIMPLE_DISPLAY_TYPE: u32 = 4;

const WTD_UI_NONE: u32 = 2;
const WTD_REVOKE_NONE: u32 = 0;
const WTD_CHOICE_FILE: u32 = 1;
const WTD_STATEACTION_VERIFY: u32 = 1;
const WTD_STATEACTION_CLOSE: u32 = 2;
const WTD_REVOCATION_CHECK_NONE: u32 = 0x0000_0010;
const WTD_CACHE_ONLY_URL_RETRIEVAL: u32 = 0x0000_1000;

struct StoreGuard(HCertStore);
impl Drop for StoreGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                let _ = CertCloseStore(self.0, 0);
            }
        }
    }
}

struct MsgGuard(HCryptMsg);
impl Drop for MsgGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                let _ = CryptMsgClose(self.0);
            }
        }
    }
}

struct CertGuard(PCertContext);
impl Drop for CertGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                let _ = CertFreeCertificateContext(self.0);
            }
        }
    }
}

fn verify_trust_offline(wide_path: &[u16]) -> Result<(), String> {
    let mut action = Guid {
        data1: 0x00aa_c56b,
        data2: 0xcd44,
        data3: 0x11d0,
        data4: [0x8c, 0xc2, 0x00, 0xc0, 0x4f, 0xc2, 0x95, 0xee],
    };
    let mut file_info = WintrustFileInfo {
        cb_struct: std::mem::size_of::<WintrustFileInfo>() as u32,
        file_path: wide_path.as_ptr(),
        file: std::ptr::null_mut(),
        known_subject: std::ptr::null_mut(),
    };
    let mut data = WintrustData {
        cb_struct: std::mem::size_of::<WintrustData>() as u32,
        policy_callback_data: std::ptr::null_mut(),
        sip_client_data: std::ptr::null_mut(),
        ui_choice: WTD_UI_NONE,
        revocation_checks: WTD_REVOKE_NONE,
        union_choice: WTD_CHOICE_FILE,
        file_info: &mut file_info,
        state_action: WTD_STATEACTION_VERIFY,
        state_data: std::ptr::null_mut(),
        url_reference: std::ptr::null_mut(),
        prov_flags: WTD_REVOCATION_CHECK_NONE | WTD_CACHE_ONLY_URL_RETRIEVAL,
        ui_context: 0,
        signature_settings: std::ptr::null_mut(),
    };
    // `INVALID_HANDLE_VALUE`（-1）表示无 UI 宿主。
    let invalid_hwnd = (-1isize) as *mut c_void;
    let status = unsafe {
        WinVerifyTrust(
            invalid_hwnd,
            &mut action,
            (&mut data as *mut WintrustData).cast(),
        )
    };
    data.state_action = WTD_STATEACTION_CLOSE;
    unsafe {
        let _ = WinVerifyTrust(
            invalid_hwnd,
            &mut action,
            (&mut data as *mut WintrustData).cast(),
        );
    }
    if status != 0 {
        return Err("客户端程序数字签名无效或不受信任".into());
    }
    Ok(())
}

fn cert_name(cert: PCertContext, name_type: u32, param: *mut c_void) -> Option<String> {
    let len = unsafe { CertGetNameStringW(cert, name_type, 0, param, std::ptr::null_mut(), 0) };
    if len <= 1 || len > 512 {
        return None;
    }
    let mut buf = vec![0u16; len as usize];
    let written = unsafe { CertGetNameStringW(cert, name_type, 0, param, buf.as_mut_ptr(), len) };
    if written <= 1 {
        return None;
    }
    let end = buf.iter().position(|unit| *unit == 0).unwrap_or(buf.len());
    let text = String::from_utf16(&buf[..end]).ok()?;
    let trimmed = text.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_string())
}

fn signer_names(wide_path: &[u16]) -> Result<Vec<String>, String> {
    let mut encoding = 0u32;
    let mut store: HCertStore = std::ptr::null_mut();
    let mut msg: HCryptMsg = std::ptr::null_mut();
    let ok = unsafe {
        CryptQueryObject(
            CERT_QUERY_OBJECT_FILE,
            wide_path.as_ptr().cast(),
            CERT_QUERY_CONTENT_FLAG_PKCS7_SIGNED_EMBED,
            CERT_QUERY_FORMAT_FLAG_BINARY,
            0,
            &mut encoding,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &mut store,
            &mut msg,
            std::ptr::null_mut(),
        )
    };
    if ok == 0 {
        return Err("客户端程序数字签名信息不可读".into());
    }
    let _store = StoreGuard(store);
    let _msg = MsgGuard(msg);

    let mut signer_size = 0u32;
    if unsafe {
        CryptMsgGetParam(
            msg,
            CMSG_SIGNER_INFO_PARAM,
            0,
            std::ptr::null_mut(),
            &mut signer_size,
        )
    } == 0
    {
        return Err("客户端程序数字签名信息不可读".into());
    }
    if signer_size < std::mem::size_of::<CmsgSignerInfo>() as u32 || signer_size > 256 * 1024 {
        return Err("客户端程序数字签名格式无效".into());
    }
    // 按 8 字节对齐分配，确保可按 `CmsgSignerInfo` 读取。
    let mut words = vec![0u64; (signer_size as usize).div_ceil(8)];
    if unsafe {
        CryptMsgGetParam(
            msg,
            CMSG_SIGNER_INFO_PARAM,
            0,
            words.as_mut_ptr().cast(),
            &mut signer_size,
        )
    } == 0
    {
        return Err("客户端程序数字签名信息不可读".into());
    }

    let signer_info = unsafe { &*(words.as_ptr().cast::<CmsgSignerInfo>()) };
    let cert_info = CertInfo {
        issuer: signer_info.issuer,
        serial_number: signer_info.serial_number,
        ..CertInfo::default()
    };

    let cert = unsafe {
        CertFindCertificateInStore(
            store,
            X509_ASN_ENCODING | PKCS_7_ASN_ENCODING,
            0,
            CERT_FIND_SUBJECT_CERT,
            (&cert_info as *const CertInfo).cast(),
            std::ptr::null(),
        )
    };
    if cert.is_null() {
        return Err("客户端程序签名证书缺失".into());
    }
    let _cert = CertGuard(cert);

    let mut names = Vec::new();
    const OID_CN: &[u8] = b"2.5.4.3\0";
    const OID_O: &[u8] = b"2.5.4.10\0";
    if let Some(cn) = cert_name(cert, CERT_NAME_ATTR_TYPE, OID_CN.as_ptr() as *mut c_void) {
        names.push(cn);
    }
    if let Some(org) = cert_name(cert, CERT_NAME_ATTR_TYPE, OID_O.as_ptr() as *mut c_void) {
        names.push(org);
    }
    if let Some(simple) = cert_name(cert, CERT_NAME_SIMPLE_DISPLAY_TYPE, std::ptr::null_mut()) {
        names.push(simple);
    }
    if names.is_empty() {
        return Err("客户端程序签名身份缺失".into());
    }
    Ok(names)
}

/// 校验 `path` 的 Authenticode 签名可信，且签名者命中 `expected_signers`
/// 之一（大小写不敏感）。任一环节失败都返回明确文案，不静默放行。
pub(crate) fn verify_authenticode(path: &Path, expected_signers: &[String]) -> Result<(), String> {
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    verify_trust_offline(&wide)?;
    let actual = signer_names(&wide)?;
    if !actual.iter().any(|name| {
        expected_signers
            .iter()
            .any(|allowed| name.eq_ignore_ascii_case(allowed))
    }) {
        return Err("客户端程序签名身份不符，未切换凭证".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_unsigned_file() {
        let dir = std::env::temp_dir().join(format!("aigx-sig-test-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("unsigned.exe");
        std::fs::write(&path, b"not a signed pe").expect("write temp file");
        let err = verify_authenticode(&path, &["Google LLC".into()]).unwrap_err();
        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_dir(&dir);
        assert!(err.contains("数字签名"));
    }
}

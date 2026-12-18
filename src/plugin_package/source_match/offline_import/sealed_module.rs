//! Test-only Linux handoff primitive, not permission to run a module.
use anyhow::{ensure, Result};
use rustix::{
    fs::{self, MemfdFlags, Mode, OFlags, SealFlags},
    io::{fcntl_getfd, FdFlags},
};
use sha2::{Digest, Sha256};
use std::{
    fs::File,
    io::{Read, Write},
    os::fd::{AsRawFd, OwnedFd},
};

fn required_seals() -> SealFlags {
    SealFlags::WRITE | SealFlags::GROW | SealFlags::SHRINK | SealFlags::SEAL
}

pub(super) fn sealed_read_only(module: &[u8], expected: [u8; 32]) -> Result<OwnedFd> {
    ensure!((8..=crate::plugin_package::MAX_WASM_BYTES).contains(&(module.len() as u64)));
    ensure!(<[u8; 32]>::from(Sha256::digest(module)) == expected);
    let mut writable = File::from(fs::memfd_create(
        c"aigx-module",
        MemfdFlags::CLOEXEC | MemfdFlags::ALLOW_SEALING,
    )?);
    writable.write_all(module)?;
    let seals = required_seals();
    fs::fcntl_add_seals(&writable, seals)?;
    let original = fs::fstat(&writable)?;
    // A new read-only file description starts at offset zero; a dup would
    // preserve the writer's access mode and offset.
    let path = format!("/proc/self/fd/{}", writable.as_raw_fd());
    let read_only = fs::open(
        path.as_str(),
        OFlags::RDONLY | OFlags::CLOEXEC,
        Mode::empty(),
    )?;
    let actual = fs::fstat(&read_only)?;
    ensure!(
        actual.st_dev == original.st_dev
            && actual.st_ino == original.st_ino
            && actual.st_size == module.len() as i64
    );
    ensure!(
        fs::fcntl_getfl(&read_only)? & OFlags::ACCMODE == OFlags::RDONLY
            && fcntl_getfd(&read_only)?.contains(FdFlags::CLOEXEC)
            && fs::fcntl_get_seals(&read_only)?.contains(seals)
    );
    Ok(read_only)
}

const INERT: &[u8] = b"\0asm\x01\0\0\0";

#[test]
fn checked_bytes_are_immutable_even_if_reopened_for_write() -> Result<()> {
    let mut file = File::from(sealed_read_only(INERT, Sha256::digest(INERT).into())?);
    let mut actual = Vec::new();
    file.read_to_end(&mut actual)?;
    assert_eq!(actual, INERT);
    assert!(fs::fcntl_get_seals(&file)?.contains(required_seals()));
    assert!(file.write_all(b"x").is_err());
    let path = format!("/proc/self/fd/{}", file.as_raw_fd());
    let mut writer = std::fs::OpenOptions::new().write(true).open(path)?;
    assert!(writer.write_all(b"x").is_err());
    assert!(writer.set_len(0).is_err());
    assert!(writer.set_len(9).is_err());
    Ok(())
}

#[test]
fn wrong_digest_and_out_of_bound_lengths_are_refused() {
    assert!(sealed_read_only(INERT, [0; 32]).is_err());
    assert!(sealed_read_only(b"short", Sha256::digest(b"short").into()).is_err());
    let oversized = vec![0; crate::plugin_package::MAX_WASM_BYTES as usize + 1];
    assert!(sealed_read_only(&oversized, [0; 32]).is_err());
}

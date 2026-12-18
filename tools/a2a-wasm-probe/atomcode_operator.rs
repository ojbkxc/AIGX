//! Fixed, offline AtomCode metadata probe. Requires an independent OCI launcher.
#[path = "codearts.rs"]
#[allow(dead_code)]
mod codearts;

use anyhow::{ensure, Result};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{self, IsTerminal, Read},
};

const MODULE_BYTES: usize = 528_977;
const PIN: &str = "69079d0b482cf43c3e5ec875edcfbd708d6397cd9e455c1276e3919335a26df1";
const QUERY: &[u8] = br#"{"method":"provider.info","params":{"provider":"atomcode"}}"#;

fn local_restrictions() -> Result<()> {
    let status = fs::read_to_string("/proc/self/status")?;
    let field = |name: &str| -> Option<&str> {
        status
            .lines()
            .find_map(|line| line.strip_prefix(name).map(str::trim))
    };
    for name in ["Uid:", "Gid:"] {
        ensure!(field(name).is_some_and(|value| value.split_ascii_whitespace().eq(["65534"; 4])));
    }
    ensure!(field("NoNewPrivs:") == Some("1") && field("Seccomp:") == Some("2"));
    for name in ["CapInh:", "CapPrm:", "CapEff:", "CapBnd:", "CapAmb:"] {
        ensure!(
            field(name).is_some_and(|value| !value.is_empty() && value.bytes().all(|b| b == b'0'))
        );
    }
    let info = fs::read_to_string("/proc/self/mountinfo")?;
    let mut roots = info.lines().filter_map(|line| {
        let mut fields = line.split_ascii_whitespace().skip(4);
        (fields.next() == Some("/"))
            .then(|| fields.next())
            .flatten()
    });
    ensure!(
        roots
            .next()
            .is_some_and(|mode| mode.split(',').any(|v| v == "ro"))
            && roots.next().is_none()
    );
    codearts::isolated()
}

fn run() -> Result<()> {
    ensure!(
        std::env::args_os()
            .skip(1)
            .eq([std::ffi::OsStr::new("--provider-info")])
            && !io::stdin().is_terminal()
    );
    local_restrictions()?;
    let mut bytes = Vec::with_capacity(MODULE_BYTES + 1);
    io::stdin()
        .lock()
        .take((MODULE_BYTES + 1) as u64)
        .read_to_end(&mut bytes)?;
    ensure!(bytes.len() == MODULE_BYTES && hex::encode(Sha256::digest(&bytes)) == PIN);
    let (engine, module) = codearts::compile_pinned_bytes(&bytes)?;
    codearts::invoke_discovery(&engine, &module, QUERY, |raw| {
        let info: serde_json::Value = codearts::decode_result(raw)?;
        ensure!(
            info["id"] == "atomcode"
                && info["label"] == "AtomCode"
                && info["order"] == 14
                && info["capabilities"].is_object()
        );
        Ok(())
    })?;
    println!(r#"{{"provider":"atomcode","operation":"provider.info","runtime_authorized":false}}"#);
    Ok(())
}

fn main() -> std::process::ExitCode {
    if run().is_ok() {
        std::process::ExitCode::SUCCESS
    } else {
        eprintln!("fixed AtomCode offline probe refused");
        std::process::ExitCode::FAILURE
    }
}

#[cfg(all(test, target_os = "linux", feature = "sqlite-kv"))]
mod sealed_fd_boundary {
    use anyhow::{ensure, Result};
    use rustix::fs::{self, FileType, MemfdFlags, Mode, OFlags, SealFlags};
    use sha2::{Digest, Sha256};
    use std::{
        fs::File,
        io::{Seek, SeekFrom, Write},
        os::{fd::AsRawFd, unix::fs::FileExt},
    };

    fn required_seals() -> SealFlags {
        SealFlags::WRITE | SealFlags::GROW | SealFlags::SHRINK | SealFlags::SEAL
    }

    // Receiver-side proof only. No CLI accepts a file descriptor until a trusted
    // launcher can enforce peer identity, one-shot authorization and isolation.
    fn read_verified(file: &File, len: usize, pin: [u8; 32]) -> Result<Vec<u8>> {
        ensure!((8..=super::MODULE_BYTES).contains(&len));
        ensure!(fs::fcntl_getfl(file)? & OFlags::ACCMODE == OFlags::RDONLY);
        // Check irreversible seals before size or contents.
        ensure!(fs::fcntl_get_seals(file)?.contains(required_seals()));
        let stat = fs::fstat(file)?;
        ensure!(FileType::from_raw_mode(stat.st_mode) == FileType::RegularFile);
        ensure!(u64::try_from(stat.st_size)? == len as u64);
        let mut bytes = vec![0; len];
        file.read_exact_at(&mut bytes, 0)?;
        ensure!(<[u8; 32]>::from(Sha256::digest(&bytes)) == pin);
        Ok(bytes)
    }

    fn descriptors(bytes: &[u8]) -> Result<(File, File)> {
        let mut source = File::from(fs::memfd_create(
            c"aigx-atomcode-fd-test",
            MemfdFlags::CLOEXEC | MemfdFlags::ALLOW_SEALING,
        )?);
        source.write_all(bytes)?;
        let path = format!("/proc/self/fd/{}", source.as_raw_fd());
        let read_only = File::from(fs::open(
            path.as_str(),
            OFlags::RDONLY | OFlags::CLOEXEC,
            Mode::empty(),
        )?);
        Ok((source, read_only))
    }

    #[test]
    fn only_read_only_fully_sealed_pinned_bytes_pass() -> Result<()> {
        const INERT: &[u8] = b"\0asm\x01\0\0\0";
        let pin = Sha256::digest(INERT).into();
        let (source, mut read_only) = descriptors(INERT)?;
        assert!(read_verified(&read_only, INERT.len(), pin).is_err());
        fs::fcntl_add_seals(
            &source,
            SealFlags::WRITE | SealFlags::GROW | SealFlags::SHRINK,
        )?;
        assert!(read_verified(&read_only, INERT.len(), pin).is_err());
        fs::fcntl_add_seals(&source, SealFlags::SEAL)?;
        read_only.seek(SeekFrom::End(0))?;
        assert_eq!(
            read_verified(&read_only, INERT.len(), pin)?.as_slice(),
            INERT
        );
        assert!(read_verified(&source, INERT.len(), pin).is_err());
        assert!(read_verified(&read_only, INERT.len(), [0; 32]).is_err());
        assert!(read_verified(&read_only, INERT.len() + 1, pin).is_err());
        assert!(read_verified(&read_only, super::MODULE_BYTES + 1, pin).is_err());
        assert!(read_verified(&File::open("/dev/null")?, INERT.len(), pin).is_err());
        Ok(())
    }

    #[test]
    #[ignore = "requires the pinned AtomCode artifact prepared by hosted CI"]
    fn publisher_module_pin_matches_sealed_input() -> Result<()> {
        use std::io::Read;

        let artifact = std::env::var_os("AIGX_ATOMCODE_FD_FIXTURE")
            .ok_or_else(|| anyhow::anyhow!("missing fixed AtomCode fixture"))?;
        let mut bytes = Vec::with_capacity(super::MODULE_BYTES + 1);
        File::open(artifact)?
            .take((super::MODULE_BYTES + 1) as u64)
            .read_to_end(&mut bytes)?;
        let pin = hex::decode(super::PIN)?;
        let pin: [u8; 32] = pin
            .try_into()
            .map_err(|_| anyhow::anyhow!("invalid fixed AtomCode digest length"))?;
        let (source, read_only) = descriptors(&bytes)?;
        fs::fcntl_add_seals(&source, required_seals())?;
        drop(source);
        assert_eq!(read_verified(&read_only, super::MODULE_BYTES, pin)?, bytes);
        Ok(())
    }
}

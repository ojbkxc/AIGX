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

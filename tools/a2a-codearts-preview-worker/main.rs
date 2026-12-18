//! Experimental single-call CodeArts metadata fixture. No AIGX API integration.
#[cfg(target_os = "linux")]
#[path = "../a2a-wasm-probe/codearts.rs"]
mod codearts;

#[cfg(target_os = "linux")]
mod linux {
    use super::codearts;
    use anyhow::{ensure, Context, Result};
    use serde::Serialize;
    use std::io::{self, Read, Write};

    const REQUEST_LIMIT: usize = 192;
    const REPLY_LIMIT: usize = 1024;
    const PREFIX: &str = "{\"v\":1,\"nonce\":\"";
    const SUFFIX: &str = "\"}";

    fn read_nonce(input: impl Read) -> Result<String> {
        // The supervisor closes stdin and enforces the wall-clock deadline.
        let mut frame = Vec::with_capacity(4 + REQUEST_LIMIT);
        input
            .take((5 + REQUEST_LIMIT) as u64)
            .read_to_end(&mut frame)?;
        ensure!(
            (5..=4 + REQUEST_LIMIT).contains(&frame.len()),
            "invalid request size"
        );
        let size = u32::from_be_bytes(frame[..4].try_into()?) as usize;
        ensure!(
            size == frame.len() - 4,
            "expected one complete request frame"
        );
        let text = std::str::from_utf8(&frame[4..])?;
        let nonce = text
            .strip_prefix(PREFIX)
            .and_then(|rest| rest.strip_suffix(SUFFIX))
            .context("unexpected request fields")?;
        ensure!(
            nonce.len() == 32
                && nonce
                    .bytes()
                    .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)),
            "invalid nonce"
        );
        Ok(nonce.to_owned())
    }

    #[derive(Serialize)]
    struct Reply<'a> {
        v: u8,
        nonce: &'a str,
        #[serde(flatten)]
        summary: codearts::Summary,
    }

    fn write_reply(mut out: impl Write, reply: Reply<'_>) -> Result<()> {
        let bytes = serde_json::to_vec(&reply)?;
        ensure!(
            (1..=REPLY_LIMIT).contains(&bytes.len()),
            "invalid reply size"
        );
        out.write_all(&(bytes.len() as u32).to_be_bytes())?;
        out.write_all(&bytes)?;
        out.flush()?;
        Ok(())
    }

    pub(super) fn run() -> Result<()> {
        ensure!(std::env::args_os().len() == 1, "arguments are not accepted");
        codearts::isolated().map_err(|_| anyhow::anyhow!("isolation prerequisite failed"))?;
        let nonce =
            read_nonce(io::stdin().lock()).map_err(|_| anyhow::anyhow!("request refused"))?;
        let (engine, module) =
            codearts::load_module().map_err(|_| anyhow::anyhow!("pinned module unavailable"))?;
        let summary = codearts::invoke_discovery(
            &engine,
            &module,
            codearts::PROVIDER_INFO,
            codearts::check_metadata,
        )
        .map_err(|_| anyhow::anyhow!("metadata probe failed"))?;
        write_reply(
            io::stdout().lock(),
            Reply {
                v: 1,
                nonce: &nonce,
                summary,
            },
        )
        .map_err(|_| anyhow::anyhow!("reply could not be written"))?;
        Ok(())
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        fn frame(body: &str) -> Vec<u8> {
            let mut frame = (body.len() as u32).to_be_bytes().to_vec();
            frame.extend_from_slice(body.as_bytes());
            frame
        }

        #[test]
        fn accepts_only_one_canonical_nonce_frame() {
            const NONCE: &str = "1234567890abcdef1234567890abcdef";
            let valid = format!("{PREFIX}{NONCE}{SUFFIX}");
            let correct = frame(&valid);
            assert_eq!(read_nonce(&*correct).unwrap(), NONCE);
            for body in [
                format!("{valid}\n"),
                format!("{PREFIX}{}{SUFFIX}", NONCE.to_uppercase()),
                format!("{PREFIX}{}{SUFFIX}", &NONCE[1..]),
                format!("{{\"v\":2,\"nonce\":\"{NONCE}\"}}"),
                format!("{{\"v\":1,\"nonce\":\"{NONCE}\",\"method\":\"other\"}}"),
                "x".repeat(REQUEST_LIMIT + 1),
            ] {
                assert!(read_nonce(&*frame(&body)).is_err(), "{body}");
            }
            assert!(read_nonce(&correct[..correct.len() - 1]).is_err());
            let mut multiple = correct.clone();
            multiple.extend_from_slice(&correct);
            assert!(read_nonce(&*multiple).is_err());
        }
    }
}

#[cfg(target_os = "linux")]
fn main() {
    if let Err(error) = linux::run() {
        eprintln!("CodeArts offline worker: {error}");
        std::process::exit(1);
    }
}

#[cfg(not(target_os = "linux"))]
fn main() {
    eprintln!("CodeArts offline worker requires a Linux isolation supervisor");
    std::process::exit(1);
}

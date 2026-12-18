//! Fixed v1 request to an independently verified CodeArts relay, never a raw worker.
use serde::Deserialize;
use std::{io, time::Duration};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

const MAX_REPLY: usize = 1024;
const DEADLINE: Duration = Duration::from_secs(4);

#[derive(Debug, PartialEq, Eq)]
pub(super) struct Metadata {
    pub(super) label: String,
    pub(super) advertised_capabilities: usize,
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub(super) enum Error {
    #[error("CodeArts relay deadline exceeded")]
    Deadline,
    #[error("CodeArts relay transport failed")]
    Transport,
    #[error("CodeArts relay reply refused")]
    Reply,
}

impl From<io::Error> for Error {
    fn from(_: io::Error) -> Self {
        Self::Transport
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Reply {
    v: u8,
    nonce: String,
    provider: String,
    label: String,
    advertised_capabilities: usize,
}

/// The stream must already be authenticated as the trusted out-of-process relay.
/// This parser cannot verify worker exit or sandboxing; that is the relay's job.
pub(super) async fn exchange<S>(stream: S) -> Result<Metadata, Error>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    exchange_with_deadline(stream, &hex::encode(rand::random::<[u8; 16]>()), DEADLINE).await
}

async fn exchange_with_deadline<S>(
    mut stream: S,
    nonce: &str,
    deadline: Duration,
) -> Result<Metadata, Error>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    tokio::time::timeout(deadline, async {
        let request = format!(r#"{{"v":1,"nonce":"{nonce}"}}"#);
        stream
            .write_all(&(request.len() as u32).to_be_bytes())
            .await?;
        stream.write_all(request.as_bytes()).await?;
        stream.shutdown().await?;
        let size = stream.read_u32().await? as usize;
        if !(1..=MAX_REPLY).contains(&size) {
            return Err(Error::Reply);
        }
        let mut body = [0u8; MAX_REPLY];
        stream.read_exact(&mut body[..size]).await?;
        let mut extra = [0];
        if stream.read(&mut extra).await? != 0 {
            return Err(Error::Reply);
        }
        let parsed: Reply = serde_json::from_slice(&body[..size]).map_err(|_| Error::Reply)?;
        if parsed.v != 1
            || parsed.nonce != nonce
            || parsed.provider != "codearts"
            || parsed.label.trim().is_empty()
            || parsed.label.len() > 256
            || parsed.label.chars().any(char::is_control)
            || parsed.advertised_capabilities > 128
        {
            return Err(Error::Reply);
        }
        Ok(Metadata {
            label: parsed.label,
            advertised_capabilities: parsed.advertised_capabilities,
        })
    })
    .await
    .map_err(|_| Error::Deadline)?
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::duplex;

    const NONCE: &str = "0123456789abcdef0123456789abcdef";

    fn frame(body: &str) -> Vec<u8> {
        let mut bytes = (body.len() as u32).to_be_bytes().to_vec();
        bytes.extend_from_slice(body.as_bytes());
        bytes
    }

    fn reply(nonce: &str) -> String {
        serde_json::json!({"v":1,"nonce":nonce,"provider":"codearts",
            "label":"CodeArts", "advertised_capabilities":3})
        .to_string()
    }

    #[tokio::test]
    async fn sends_one_exact_request_then_half_closes_and_reads_one_reply() {
        let (client, mut relay) = duplex(2048);
        let server = async {
            let mut request = Vec::new();
            relay.read_to_end(&mut request).await.unwrap();
            let data: serde_json::Value = serde_json::from_slice(&request[4..]).unwrap();
            let nonce = data["nonce"].as_str().unwrap();
            assert_eq!(nonce.len(), 32);
            assert!(nonce
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)));
            assert_eq!(request, frame(&format!(r#"{{"v":1,"nonce":"{nonce}"}}"#)));
            relay.write_all(&frame(&reply(nonce))).await.unwrap();
            relay.shutdown().await.unwrap();
        };
        let (verified, ()) = tokio::join!(exchange(client), server);
        assert_eq!(
            verified.unwrap(),
            Metadata {
                label: "CodeArts".into(),
                advertised_capabilities: 3
            }
        );
    }

    async fn receive(response: &[u8]) -> Result<Metadata, Error> {
        let (client, mut relay) = duplex(2048);
        let server = async {
            relay.read_to_end(&mut Vec::new()).await.unwrap();
            relay.write_all(response).await.unwrap();
            relay.shutdown().await.unwrap();
        };
        tokio::join!(exchange_with_deadline(client, NONCE, DEADLINE), server).0
    }

    #[tokio::test]
    async fn rejects_unknown_duplicate_or_invalid_fields_and_trailing_data() {
        let valid = reply(NONCE);
        let unknown = format!(r#"{},"account":"fixture"}}"#, &valid[..valid.len() - 1]);
        let duplicate = format!(r#"{},"provider":"codearts"}}"#, &valid[..valid.len() - 1]);
        for body in [
            unknown,
            duplicate,
            valid.replace(NONCE, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
            valid.replace("\"codearts\"", "\"other\""),
            valid.replace("\"CodeArts\"", "\"\\u0000\""),
            valid.replace("\"CodeArts\"", &format!("\"{}\"", "界".repeat(86))),
            valid.replace("capabilities\":3", "capabilities\":129"),
        ] {
            assert_eq!(receive(&frame(&body)).await, Err(Error::Reply));
        }
        let mut trailing = frame(&valid);
        trailing.push(b'\n');
        assert_eq!(receive(&trailing).await, Err(Error::Reply));
        assert_eq!(receive(&1025u32.to_be_bytes()).await, Err(Error::Reply));
    }

    #[tokio::test]
    async fn no_eof_cannot_pass_and_does_not_get_a_new_deadline() {
        let (client, mut relay) = duplex(2048);
        let server = async {
            relay.read_to_end(&mut Vec::new()).await.unwrap();
            relay.write_all(&frame(&reply(NONCE))).await.unwrap();
            std::future::pending::<()>().await;
        };
        tokio::pin!(server);
        let result = tokio::select! {
            result = exchange_with_deadline(client, NONCE, Duration::from_millis(25)) => result,
            _ = &mut server => panic!("fixture must not close"),
        };
        assert_eq!(result, Err(Error::Deadline));
    }
}

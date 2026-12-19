//! Data-only evidence for the admin upload preview, never an installation input.
use super::*;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Evidence {
    provenance: &'static str,
    archive_sha256: String,
    entry: String,
    bytes: u64,
    sha256: String,
}

// Called with the inspection and the very same immutable upload buffer.
// The administrator's expected ZIP digest is not a publisher signature.
pub(crate) fn evidence(inspection: &Inspection, bytes: &[u8]) -> Option<Evidence> {
    if !matches!(inspection.expected_digest, ExpectedDigest::Matched)
        || !matches!(inspection.layout, Layout::Recognized)
    {
        return None;
    }
    let entry = inspection.pack.as_ref()?.entry.get(TARGET)?;
    let mut archive =
        open_checked_archive(bytes, PackageKind::ProviderWasm.max_declared_bytes()).ok()?;
    let member = archive.by_name(entry).ok()?;
    let size = member.size();
    if size > MAX_WASM_BYTES {
        return None;
    }
    let mut stream = member.take(size + 1);
    let mut digest = Sha256::new();
    let mut buffer = [0u8; 8192];
    let mut count = 0u64;
    loop {
        let n = stream.read(&mut buffer).ok()?;
        if n == 0 {
            break;
        }
        count += n as u64;
        if count > size {
            return None;
        }
        digest.update(&buffer[..n]);
    }
    (count == size).then(|| Evidence {
        provenance: "administrator_supplied_archive_digest",
        archive_sha256: inspection.sha256.clone(),
        entry: entry.clone(),
        bytes: count,
        sha256: hex::encode(digest.finalize()),
    })
}

//! Compare local bytes with a pinned catalog and the exact provider release.
//! Nothing is retained, published, selected for routing, or authorized to run.
use serde::Serialize;
use sha2::{Digest, Sha256};

use super::{inspect, ExpectedDigest, Layout, PackageKind};
use crate::plugin_catalog::selection;

#[cfg(feature = "sqlite-kv")]
#[path = "source_locks.rs"]
pub(crate) mod source_locks;

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Refusal {
    CatalogDigest,
    CatalogSelection(selection::Error),
    PackageSize,
    PackageDigest,
    PackageIdentity,
}

#[derive(Debug, Serialize)]
pub(crate) struct Match {
    id: String,
    version: String,
    target: &'static str,
    catalog_sha256: String,
    archive_sha256: String,
    archive_bytes: u64,
}

pub(crate) fn verify(
    catalog: &[u8],
    package: &[u8],
    expected_catalog_sha256: [u8; 32],
    id: &str,
    version: &str,
) -> Result<Match, Refusal> {
    if catalog.len() > crate::plugin_catalog::MAX_CATALOG_BYTES {
        return Err(Refusal::CatalogSelection(selection::Error::Bounds));
    }
    if <[u8; 32]>::from(Sha256::digest(catalog)) != expected_catalog_sha256 {
        return Err(Refusal::CatalogDigest);
    }
    let kind = PackageKind::ProviderWasm;
    let release =
        selection::select(catalog, kind, id, version).map_err(Refusal::CatalogSelection)?;
    if package.len() as u64 != release.size {
        return Err(Refusal::PackageSize);
    }
    let checked =
        inspect(package, Some(release.artifact_sha256), kind).ok_or(Refusal::PackageSize)?;
    if !matches!(checked.expected_digest, ExpectedDigest::Matched) {
        return Err(Refusal::PackageDigest);
    }
    if !matches!(checked.layout, Layout::Recognized)
        || !checked.findings.is_empty()
        || checked.pack.as_ref().is_none_or(|pack| {
            pack.id != id
                || pack.version != version
                || !matches!(pack.provider_category.as_deref(), None | Some("agent"))
        })
    {
        return Err(Refusal::PackageIdentity);
    }
    Ok(Match {
        id: id.to_owned(),
        version: version.to_owned(),
        target: release.target,
        catalog_sha256: hex::encode(release.catalog_sha256),
        archive_sha256: checked.sha256,
        archive_bytes: release.size,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::{Cursor, Write};

    pub(super) fn package(id: &str, version: &str) -> Vec<u8> {
        let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
        let options = zip::write::SimpleFileOptions::default();
        zip.start_file("pack.json", options).unwrap();
        let pack = json!({"id":id,"version":version,"protocol":1,
            "providers":[{"id":"fixture"}],"entry":{"wasm32-unknown-unknown":"fixture.wasm"}});
        serde_json::to_writer(&mut zip, &pack).unwrap();
        zip.start_file("wasm.json", options).unwrap();
        zip.write_all(br#"{"abi":1,"requires":[],"origins":[]}"#)
            .unwrap();
        zip.start_file("fixture.wasm", options).unwrap();
        zip.write_all(b"\0asm\x01\0\0\0").unwrap();
        zip.finish().unwrap().into_inner()
    }

    pub(super) fn catalog(bytes: &[u8], size: usize) -> Vec<u8> {
        serde_json::to_vec(&json!({"schemaVersion":2, "plugins":[{
            "id":"fixture", "category":"agent", "version":"1.0.0",
            "asset":{"size":size,"target":"wasm32-unknown-unknown",
             "sha256":hex::encode(Sha256::digest(bytes)),
             "url":"https://plugins.example.test/a.zip"}
        }]}))
        .unwrap()
    }

    #[test]
    fn ties_the_original_bytes_to_the_explicit_release() {
        let zip = package("fixture", "1.0.0");
        let doc = catalog(&zip, zip.len());
        let hash = Sha256::digest(&doc).into();
        let result = verify(&doc, &zip, hash, "fixture", "1.0.0").unwrap();
        assert_eq!(result.archive_bytes, zip.len() as u64);
        assert_eq!(result.catalog_sha256, hex::encode(hash));
        let rendered = serde_json::to_string(&result).unwrap();
        assert!(!rendered.contains("example.test"));
        assert!(!rendered.contains("fixture.wasm"));
        assert_eq!(
            verify(&doc, &zip, [0; 32], "fixture", "1.0.0").unwrap_err(),
            Refusal::CatalogDigest
        );
        assert_eq!(
            verify(&doc, &zip[..zip.len() - 1], hash, "fixture", "1.0.0").unwrap_err(),
            Refusal::PackageSize
        );
        let mut replaced = zip.clone();
        replaced[0] ^= 1;
        assert_eq!(
            verify(&doc, &replaced, hash, "fixture", "1.0.0").unwrap_err(),
            Refusal::PackageDigest
        );
        let different = package("fixture", "2.0.0");
        let misleading = catalog(&different, different.len());
        assert_eq!(
            verify(
                &misleading,
                &different,
                Sha256::digest(&misleading).into(),
                "fixture",
                "1.0.0"
            )
            .unwrap_err(),
            Refusal::PackageIdentity
        );
    }
}

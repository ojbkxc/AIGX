//! Compare local bytes with a pinned catalog and the exact provider release.
//! Nothing is retained, published, selected for routing, or authorized to run.
use serde::Serialize;
use sha2::{Digest, Sha256};

use super::{inspect, ExpectedDigest, Layout, PackageKind};
use crate::plugin_catalog::selection;

#[cfg(feature = "sqlite-kv")]
#[path = "source_locks.rs"]
pub(crate) mod source_locks;

#[cfg(all(target_os = "linux", feature = "sqlite-kv"))]
pub(crate) mod offline_import;
#[cfg(all(feature = "sqlite-kv", any(test, target_os = "linux")))]
mod retention;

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

    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "only the pinned CodeArts archive in the offline OCI fixture"]
    fn pinned_original_codearts_source_match() -> anyhow::Result<()> {
        use anyhow::ensure;
        use std::{fs, io::Read};

        const ID: &str = "agent2api-wasm-codearts";
        const VERSION: &str = "0.1.0-beta.1";
        const TARGET: &str = "wasm32-unknown-unknown";
        const SHA: &str = "ba0df16bd0a579ef0ea6d71408dd07d4cccb39e2d65357d784d045cd0194f5c1";
        const LIMIT: usize = 1024 * 1024;

        ensure!(std::env::var("AIGX_PINNED_CODEARTS_SOURCE_MATCH_OCI").as_deref() == Ok("1"));
        let mut interfaces = fs::read_dir("/sys/class/net")?;
        ensure!(
            interfaces
                .next()
                .transpose()?
                .is_some_and(|entry| entry.file_name() == "lo")
                && interfaces.next().is_none(),
            "container must be offline"
        );
        let file = fs::File::open("/verified-codearts.zip")?;
        let mut package = Vec::new();
        file.take((LIMIT + 1) as u64).read_to_end(&mut package)?;
        ensure!(
            !package.is_empty() && package.len() <= LIMIT,
            "wrong bounded archive size"
        );
        let digest =
            crate::plugin_package::parse_expected_digest(SHA).expect("valid pinned digest");
        assert_eq!(<[u8; 32]>::from(Sha256::digest(&package)), digest);
        let inspected =
            inspect(&package, Some(digest), PackageKind::ProviderWasm).expect("bounded archive");
        assert!(matches!(inspected.expected_digest, ExpectedDigest::Matched));
        assert!(
            matches!(inspected.layout, Layout::Recognized),
            "original package inspection: {:?}",
            inspected.findings
        );
        assert!(
            inspected.findings.is_empty(),
            "original package inspection: {:?}",
            inspected.findings
        );
        let pack = inspected.pack.as_ref().expect("recognized provider pack");
        assert_eq!(
            (pack.id.as_str(), pack.version.as_str(), pack.protocol),
            (ID, VERSION, 1)
        );
        assert_eq!(
            pack.entry.get(TARGET).map(String::as_str),
            Some("codearts.wasm")
        );
        assert_eq!(
            pack.providers
                .iter()
                .map(|provider| provider.id.as_str())
                .collect::<Vec<_>>(),
            ["codearts"]
        );
        assert_eq!(
            inspected
                .permissions
                .as_ref()
                .expect("recognized permissions")
                .abi,
            1
        );

        // A local stand-in for catalog declarations; not a verified publisher catalog.
        let catalog = serde_json::to_vec(&json!({"schemaVersion":2,"plugins":[{
            "id":ID,"category":"agent","version":VERSION,"protocol":1,"abi":1,
            "asset":{"size":package.len(),"target":TARGET,"sha256":SHA}
        }]}))?;
        let catalog_digest: [u8; 32] = Sha256::digest(&catalog).into();
        let matched = verify(&catalog, &package, catalog_digest, ID, VERSION)
            .expect("original package source match");
        assert_eq!(
            (
                matched.id.as_str(),
                matched.version.as_str(),
                matched.target
            ),
            (ID, VERSION, TARGET)
        );
        assert_eq!(matched.catalog_sha256, hex::encode(catalog_digest));
        assert_eq!(matched.archive_sha256, SHA);
        assert_eq!(matched.archive_bytes, package.len() as u64);
        assert_eq!(
            verify(
                &catalog,
                &package[..package.len() - 1],
                catalog_digest,
                ID,
                VERSION
            )
            .unwrap_err(),
            Refusal::PackageSize
        );
        package[0] ^= 1;
        assert_eq!(
            verify(&catalog, &package, catalog_digest, ID, VERSION).unwrap_err(),
            Refusal::PackageDigest
        );
        println!(
            "pinned-original-codearts-source-match-with-local-catalog-fixture-verified {}",
            matched.archive_bytes
        );
        Ok(())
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

//! Metadata-only preview of the candidate order in the pinned A2A script host.
use serde::Serialize;
use serde_json::Value;

pub(super) const MAX_MANIFEST: usize = 64 * 1024;
const CONDITIONS: [&str; 5] = ["import", "default", "node", "require", "bun"];
const FALLBACK: [&str; 10] = [
    "server.ts",
    "server.tsx",
    "server.js",
    "server.mjs",
    "server.cjs",
    "index.ts",
    "index.tsx",
    "index.js",
    "index.mjs",
    "index.cjs",
];

#[derive(Debug)]
pub(super) enum Error {
    Invalid,
    UnsafeEntry,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "snake_case")]
enum Origin {
    ExportsServer,
    Main,
    ExportsRoot,
    Exports,
    ConventionalName,
}

#[derive(Debug, Serialize)]
struct Candidate<'a> {
    source: Origin,
    path: &'a str,
}

#[derive(Debug, Serialize)]
pub(super) struct Preview<'a> {
    name: &'a str,
    version: &'a str,
    candidates: Vec<Candidate<'a>>,
}

fn pick(value: &Value) -> Option<&str> {
    if value.is_string() {
        return value.as_str();
    }
    CONDITIONS
        .iter()
        .filter_map(|key| value.as_object()?.get(*key))
        .find_map(pick)
}

fn package_segment(value: &str) -> bool {
    !value.is_empty()
        && !value.starts_with(['.', '_'])
        && value.bytes().all(|b| {
            b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'-' | b'_' | b'.' | b'~')
        })
}

fn valid_package(value: &str) -> bool {
    value.len() <= 214
        && match value.strip_prefix('@') {
            Some(scoped) => scoped
                .split_once('/')
                .is_some_and(|(scope, name)| package_segment(scope) && package_segment(name)),
            None => package_segment(value),
        }
}

fn inside_package(entry: &str) -> Option<&str> {
    let path = entry.strip_prefix("./").unwrap_or(entry);
    if path.len() > 240
        || path.split('/').any(|segment| {
            segment.is_empty()
                || segment == "."
                || segment == ".."
                || segment.ends_with('.')
                || !segment
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'@'))
        })
    {
        return None;
    }
    Some(path)
}

pub(super) fn parse(value: &Value) -> Result<Preview<'_>, Error> {
    let name = value
        .get("name")
        .and_then(Value::as_str)
        .filter(|value| valid_package(value))
        .ok_or(Error::Invalid)?;
    let version = value
        .get("version")
        .and_then(Value::as_str)
        .filter(|value| {
            !value.is_empty()
                && value.len() <= 128
                && value
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'+'))
        })
        .ok_or(Error::Invalid)?;
    let exports = value.get("exports");
    let mut candidates: Vec<Candidate<'_>> = Vec::new();
    for (entry, source) in [
        (
            exports
                .and_then(|value| value.get("./server"))
                .and_then(pick),
            Origin::ExportsServer,
        ),
        (value.get("main").and_then(Value::as_str), Origin::Main),
        (
            exports.and_then(|value| value.get(".")).and_then(pick),
            Origin::ExportsRoot,
        ),
        (exports.and_then(pick), Origin::Exports),
    ]
    .into_iter()
    .chain(
        FALLBACK
            .into_iter()
            .map(|path| (Some(path), Origin::ConventionalName)),
    ) {
        let Some(entry) = entry.filter(|entry| !entry.trim().is_empty()) else {
            continue;
        };
        let path = inside_package(entry).ok_or(Error::UnsafeEntry)?;
        if !candidates.iter().any(|candidate| candidate.path == path) {
            candidates.push(Candidate { source, path });
        }
    }
    Ok(Preview {
        name,
        version,
        candidates,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn declared_order_precedes_inferred_fallbacks_without_file_probes() {
        let value = json!({"name":"@fixture/example","version":"1.2.3","main":"./dist/main.js","exports":{
            "./server":{"node":"./unused.js","import":{"default":"./dist/server.js"}},
            ".":{"import":["./ignored.js"],"require":"./dist/root.cjs"},
            "bun":"./dist/main.js"
        }});
        let result = serde_json::to_value(parse(&value).unwrap()).unwrap();
        assert_eq!(result["candidates"][0]["source"], "exports_server");
        assert_eq!(result["candidates"][0]["path"], "dist/server.js");
        assert_eq!(result["candidates"][1]["source"], "main");
        assert_eq!(result["candidates"][2]["source"], "exports_root");
        assert_eq!(result["candidates"][3]["source"], "conventional_name");
    }

    #[test]
    fn rejects_external_absolute_and_escaping_entries_without_echoing_them() {
        for path in [
            "https://example.test/test.js",
            "/tmp/test.js",
            "../test.js",
            "./out/../test.js",
            "C:\\test.js",
            "%2e%2e/test.js",
        ] {
            let value = json!({"name":"fixture","version":"1.0.0","main":path});
            assert!(matches!(parse(&value), Err(Error::UnsafeEntry)));
        }
    }
}

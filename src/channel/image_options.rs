//! Administrator-declared generation sizes; not a public capability or quote.
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

const MAX_DECLARED_IMAGE_MODELS: usize = 16;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub(crate) enum ImageSize {
    #[serde(rename = "256x256")]
    Square256,
    #[serde(rename = "512x512")]
    Square512,
    #[serde(rename = "1024x1024")]
    Square1024,
    #[serde(rename = "1024x1536")]
    Portrait1536,
    #[serde(rename = "1536x1024")]
    Landscape1536,
    #[serde(rename = "1024x1792")]
    Portrait1792,
    #[serde(rename = "1792x1024")]
    Landscape1792,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Declaration {
    upstream_model: String,
    sizes: Vec<ImageSize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "Vec<Declaration>")]
pub(crate) struct ImageGenerationSizes(Vec<Declaration>);

impl ImageGenerationSizes {
    pub(crate) fn for_model(&self, exact_model: &str) -> &[ImageSize] {
        self.0
            .iter()
            .find(|row| row.upstream_model == exact_model)
            .map_or(&[], |row| row.sizes.as_slice())
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

impl TryFrom<Vec<Declaration>> for ImageGenerationSizes {
    type Error = &'static str;

    fn try_from(rows: Vec<Declaration>) -> Result<Self, Self::Error> {
        if rows.len() > MAX_DECLARED_IMAGE_MODELS {
            return Err("too many image model declarations");
        }
        let mut models = HashSet::new();
        for row in &rows {
            let model = &row.upstream_model;
            if model.is_empty()
                || model.len() > 255
                || !model
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"-._:/@".contains(&byte))
                || !model.bytes().any(|byte| byte.is_ascii_alphanumeric())
                || !models.insert(model.as_str())
            {
                return Err("image sizes require unique exact upstream model names");
            }
            if row.sizes.is_empty()
                || row.sizes.len() > 7
                || row.sizes.iter().collect::<HashSet<_>>().len() != row.sizes.len()
            {
                return Err("image size declarations require non-empty distinct sizes");
            }
        }
        drop(models);
        Ok(Self(rows))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn exact_name_and_declared_sizes_roundtrip() {
        let input = json!([{
            "upstream_model": "provider/Exact-V1",
            "sizes": ["1024x1024", "1536x1024"]
        }]);
        let parsed: ImageGenerationSizes = serde_json::from_value(input.clone()).unwrap();
        assert!(!parsed.is_empty());
        assert_eq!(serde_json::to_value(parsed).unwrap(), input);
        assert!(serde_json::from_value::<ImageGenerationSizes>(json!([]))
            .unwrap()
            .is_empty());
    }

    #[test]
    fn rejects_unknown_fields_dimensions_names_and_duplicates() {
        for bad in [
            json!([{"upstream_model":"*", "sizes":["1024x1024"]}]),
            json!([{"upstream_model":" image-v1", "sizes":["1024x1024"]}]),
            json!([{"upstream_model":"image-v1", "sizes":["auto"]}]),
            json!([{"upstream_model":"image-v1", "sizes":["1024X1024"]}]),
            json!([{"upstream_model":"image-v1", "sizes":["9999x9999"]}]),
            json!([{"upstream_model":"image-v1", "sizes":["1024x1024","1024x1024"]}]),
            json!([{"upstream_model":"image-v1", "sizes":[]}]),
            json!([{"upstream_model":"image-v1", "sizes":["1024x1024"], "quality":"high"}]),
            json!([
                {"upstream_model":"image-v1", "sizes":["1024x1024"]},
                {"upstream_model":"image-v1", "sizes":["1536x1024"]}
            ]),
            json!((0..17)
                .map(|i| json!({"upstream_model":format!("image-{i}"), "sizes":["1024x1024"]}))
                .collect::<Vec<_>>()),
        ] {
            assert!(
                serde_json::from_value::<ImageGenerationSizes>(bad.clone()).is_err(),
                "{bad}"
            );
        }
    }
}

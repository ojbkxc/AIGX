use super::{model_binding_exclusion, RoutingBinding, REASON_MODEL_RULES_DISABLED};
use crate::model::manage::ModelRules;
use crate::storage::FileStore;
use std::sync::Arc;
use tempfile::TempDir;

const PROVIDER_NOT_MAPPED: &str = "alias_provider_not_mapped";

fn fixture() -> (TempDir, ModelRules) {
    let dir = TempDir::new().unwrap();
    let rules = ModelRules::new(Arc::new(FileStore::new(dir.path().to_owned())));
    rules
        .set_enabled("openai_compatible", "upstream-model", false)
        .unwrap();
    (dir, rules)
}

#[test]
fn explicit_non_self_binding_can_use_a_target_whose_default_binding_is_off() {
    let (_dir, rules) = fixture();
    assert!(rules.is_disabled("openai_compatible", "upstream-model"));
    let bindings: [RoutingBinding; 1] = [("Upstream-Model".into(), None)];

    assert_eq!(
        model_binding_exclusion(
            &rules,
            "public-alias",
            "upstream-model",
            "openai_compatible",
            &bindings,
        ),
        None
    );

    for self_bindings in [&[] as &[RoutingBinding], bindings.as_slice()] {
        assert_eq!(
            model_binding_exclusion(
                &rules,
                "Upstream-Model",
                "upstream-model",
                "openai_compatible",
                self_bindings,
            ),
            Some(REASON_MODEL_RULES_DISABLED),
            "direct and case-equivalent self mappings keep the default switch",
        );
    }

    // Empty active bindings cannot authorize an old alias target even when
    // that alias and the target are different names.
    assert_eq!(
        model_binding_exclusion(
            &rules,
            "disabled-public-alias",
            "upstream-model",
            "openai_compatible",
            &[],
        ),
        Some(REASON_MODEL_RULES_DISABLED)
    );
}

#[test]
fn alias_exception_is_limited_to_the_bound_target_and_provider() {
    let (_dir, rules) = fixture();
    let bindings: [RoutingBinding; 1] =
        [("upstream-model".into(), Some("openai_compatible".into()))];

    assert_eq!(
        model_binding_exclusion(
            &rules,
            "public-alias",
            "upstream-model",
            "openai_compatible",
            &bindings,
        ),
        None
    );
    for (target, provider) in [
        ("upstream-model", "anthropic"),
        ("other-model", "openai_compatible"),
    ] {
        assert_eq!(
            model_binding_exclusion(&rules, "public-alias", target, provider, &bindings),
            Some(PROVIDER_NOT_MAPPED)
        );
    }
}

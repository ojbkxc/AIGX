//! Experimental internal routing ID format. IDs here identify a plan; they
//! never authorize it. Nothing in the gateway reads or emits them yet.
use std::num::NonZeroU64;

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use uuid::{Uuid, Variant};

const VERSION: &str = "pr2";
// Fixed wire cap. If the catalog ever raises its current 128-byte alias cap,
// callers must reject an oversized route ID, not truncate or substitute it.
const MAX_ALIAS_BYTES: usize = 128;
const MAX_ALIAS_WIRE_BYTES: usize = (MAX_ALIAS_BYTES * 4).div_ceil(3);
const UUID_WIRE_BYTES: usize = 36;
const EPOCH_WIRE_BYTES: usize = 20;
const MAX_WIRE_BYTES: usize =
    VERSION.len() + 4 + 2 * UUID_WIRE_BYTES + EPOCH_WIRE_BYTES + MAX_ALIAS_WIRE_BYTES;

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct AliasGenerationId {
    boot: Uuid,
    epoch: NonZeroU64,
    alias: String,
    account: Uuid,
}

impl AliasGenerationId {
    pub(crate) fn new(boot: Uuid, epoch: u64, alias: &str, account: Uuid) -> Option<Self> {
        if !is_v4(&boot) || !is_v4(&account) || !valid_alias(alias) {
            return None;
        }
        Some(Self {
            boot,
            epoch: NonZeroU64::new(epoch)?,
            alias: alias.to_ascii_lowercase(),
            account,
        })
    }

    pub(crate) fn encode(&self) -> String {
        format!(
            "{VERSION}:{}:{}:{}:{}",
            self.boot,
            self.epoch,
            URL_SAFE_NO_PAD.encode(&self.alias),
            self.account
        )
    }

    pub(crate) fn decode(wire: &str) -> Option<Self> {
        if wire.len() > MAX_WIRE_BYTES {
            return None;
        }
        let mut parts = wire.split(':');
        if parts.next()? != VERSION {
            return None;
        }
        let boot = parse_uuid(parts.next()?)?;
        let raw_epoch = parts.next()?;
        let epoch: u64 = raw_epoch.parse().ok()?;
        if epoch == 0 || raw_epoch != epoch.to_string() {
            return None;
        }
        let raw_alias = parts.next()?;
        if raw_alias.len() > MAX_ALIAS_WIRE_BYTES {
            return None;
        }
        let alias = String::from_utf8(URL_SAFE_NO_PAD.decode(raw_alias).ok()?).ok()?;
        if URL_SAFE_NO_PAD.encode(&alias) != raw_alias || alias.to_ascii_lowercase() != alias {
            return None;
        }
        let account = parse_uuid(parts.next()?)?;
        if parts.next().is_some() {
            return None;
        }
        Self::new(boot, epoch, &alias, account)
    }

    pub(crate) fn boot(&self) -> Uuid {
        self.boot
    }

    pub(crate) fn epoch(&self) -> u64 {
        self.epoch.get()
    }

    pub(crate) fn alias(&self) -> &str {
        &self.alias
    }

    pub(crate) fn account(&self) -> Uuid {
        self.account
    }
}

fn is_v4(uuid: &Uuid) -> bool {
    uuid.get_version_num() == 4 && uuid.get_variant() == Variant::RFC4122
}

fn parse_uuid(raw: &str) -> Option<Uuid> {
    if raw.len() != UUID_WIRE_BYTES {
        return None;
    }
    let value = Uuid::parse_str(raw).ok()?;
    (is_v4(&value) && value.to_string() == raw).then_some(value)
}

fn valid_alias(alias: &str) -> bool {
    (1..=MAX_ALIAS_BYTES).contains(&alias.len())
        && alias.trim() == alias
        && !alias.chars().any(char::is_control)
}

#[cfg(test)]
mod tests {
    use super::*;

    const BOOT: &str = "6a000000-0000-4000-8000-000000000001";
    const NEXT_BOOT: &str = "6a000000-0000-4000-8000-000000000002";
    const ACCOUNT: &str = "4b000000-0000-4000-8000-0000000000aa";
    const OTHER_ACCOUNT: &str = "4b000000-0000-4000-8000-0000000000bb";

    fn id(boot: &str, epoch: u64, alias: &str, account: &str) -> AliasGenerationId {
        AliasGenerationId::new(
            Uuid::parse_str(boot).unwrap(),
            epoch,
            alias,
            Uuid::parse_str(account).unwrap(),
        )
        .unwrap()
    }

    #[test]
    fn alias_generation_id_has_one_exact_wire_representation() {
        let plan = id(BOOT, 7, "Alpha:MODEL", ACCOUNT);
        let wire = format!("pr2:{BOOT}:7:YWxwaGE6bW9kZWw:{ACCOUNT}");
        assert_eq!(plan.encode(), wire);
        let decoded = AliasGenerationId::decode(&wire).unwrap();
        assert_eq!(decoded, plan);
        assert_eq!(decoded.boot().to_string(), BOOT);
        assert_eq!(decoded.epoch(), 7);
        assert_eq!(decoded.alias(), "alpha:model");
        assert_eq!(decoded.account().to_string(), ACCOUNT);
        // AIGX lookup only folds ASCII; do not alias Unicode case or use a
        // guessed delimiter split of the model name.
        assert_ne!(
            id(BOOT, 7, "Ä:model", ACCOUNT).encode(),
            id(BOOT, 7, "ä:model", ACCOUNT).encode()
        );
    }

    #[test]
    fn shared_account_and_epoch_cannot_collide_across_aliases_or_boots() {
        let candidates = [
            id(BOOT, 7, "alpha:model", ACCOUNT),
            id(BOOT, 7, "beta:model", ACCOUNT),
            id(NEXT_BOOT, 7, "alpha:model", ACCOUNT),
            id(BOOT, 8, "alpha:model", ACCOUNT),
            id(BOOT, 7, "alpha:model", OTHER_ACCOUNT),
        ];
        let mut encoded = std::collections::HashSet::new();
        for candidate in candidates {
            let wire = candidate.encode();
            assert_eq!(AliasGenerationId::decode(&wire), Some(candidate));
            assert!(encoded.insert(wire));
        }
    }

    #[test]
    fn rejects_noncanonical_uuid_epoch_alias_and_unknown_format() {
        let too_long = "a".repeat(MAX_WIRE_BYTES + 1);
        let bad_aliases = [
            String::new(),
            "bQ==".to_owned(), // padded
            "bR".to_owned(),   // noncanonical trailing bits
            "_w".to_owned(),   // not UTF-8
            URL_SAFE_NO_PAD.encode("Alpha"),
            URL_SAFE_NO_PAD.encode(" x"),
            URL_SAFE_NO_PAD.encode("x\u{0000}y"),
            URL_SAFE_NO_PAD.encode("x".repeat(MAX_ALIAS_BYTES + 1)),
        ];
        for alias in bad_aliases {
            assert!(
                AliasGenerationId::decode(&format!("pr2:{BOOT}:7:{alias}:{ACCOUNT}")).is_none()
            );
        }
        for epoch in ["0", "07", "+7", "-7", "18446744073709551616", "７"] {
            assert!(
                AliasGenerationId::decode(&format!("pr2:{BOOT}:{epoch}:bQ:{ACCOUNT}")).is_none()
            );
        }
        for raw in [
            format!("plugin-route:7:{ACCOUNT}"),
            format!("pr3:{BOOT}:7:bQ:{ACCOUNT}"),
            format!("pr2:{}:7:bQ:{ACCOUNT}", BOOT.to_ascii_uppercase()),
            format!("pr2:{BOOT}:7:bQ:{}", ACCOUNT.to_ascii_uppercase()),
            format!("pr2:{BOOT}:7:bQ:4b000000-0000-4000-0000-0000000000aa"),
            format!("pr2:{BOOT}:7:bQ:4b000000-0000-7000-8000-0000000000aa"),
            format!("pr2:{BOOT}:7:bQ:{ACCOUNT}:extra"),
            too_long,
        ] {
            assert!(AliasGenerationId::decode(&raw).is_none());
        }
    }

    #[test]
    fn wire_limits_are_checked_without_truncating() {
        let wide = "界".repeat(42) + "xy";
        assert_eq!(wide.len(), MAX_ALIAS_BYTES);
        let candidate = id(BOOT, u64::MAX, &wide, ACCOUNT);
        let wire = candidate.encode();
        assert_eq!(wire.len(), MAX_WIRE_BYTES);
        assert_eq!(AliasGenerationId::decode(&wire), Some(candidate));
        let boot = Uuid::parse_str(BOOT).unwrap();
        let account = Uuid::parse_str(ACCOUNT).unwrap();
        assert!(AliasGenerationId::new(boot, 7, &(wide + "z"), account).is_none());
        assert!(AliasGenerationId::new(boot, 0, "alpha", account).is_none());
        assert!(AliasGenerationId::new(Uuid::nil(), 7, "alpha", account).is_none());
    }
}

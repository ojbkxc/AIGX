//! Magpie identity reconciliation shared by the read-only launch proof. It cannot publish a
//! provider or acquire a runner. Runtime admission stays blocked until a trusted
//! launcher can bind both reports to a verified worker/package generation.

use serde::Deserialize;
use std::collections::{BTreeMap, BTreeSet};

const MAX_PACKAGES: usize = 64;
const MAX_PROVIDERS_PER_PACKAGE: usize = 64;
const MAX_PROVIDERS_TOTAL: usize = 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Session {
    pub(super) generation: u64,
    pub(super) nonce: [u8; 16],
}

pub(super) struct InitReport {
    pub(super) session: Session,
    pub(super) providers: Vec<String>,
}

pub(super) struct PackagesReport {
    pub(super) session: Session,
    pub(super) packages: Vec<Package>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Package {
    pub(super) id: String, // Host-assigned install ID, not an npm name or provider ID.
    providers: Vec<String>,
    aliases: Vec<(String, String)>, // Raw ordered pairs, preserve duplicates.
    execution_ids: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(super) struct Owner {
    package: String,
    original: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(super) struct Snapshot {
    pub(super) generation: u64,
    pub(super) owners: BTreeMap<String, Owner>,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Refusal {
    StaleSession,
    InvalidPackages,
    InvalidProviders,
    InvalidAliases,
    InvalidExecution,
    OwnershipConflict,
}

fn valid_id(id: &str) -> bool {
    id.len() <= 128
        && id.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
        && id
            .bytes()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, b'_' | b'.' | b'-'))
}

fn ids(values: &[String]) -> Option<BTreeSet<&str>> {
    let unique: BTreeSet<_> = values.iter().map(String::as_str).collect();
    (unique.len() == values.len() && unique.iter().all(|id| valid_id(id))).then_some(unique)
}

pub(super) fn reconcile(
    previous: &Snapshot,
    expected: Session,
    expected_packages: &BTreeSet<String>,
    reserved: &BTreeSet<String>,
    init: InitReport,
    reports: PackagesReport,
) -> Result<Snapshot, Refusal> {
    if expected.generation <= previous.generation
        || init.session != expected
        || reports.session != expected
    {
        return Err(Refusal::StaleSession);
    }
    if reports.packages.is_empty()
        || reports.packages.len() > MAX_PACKAGES
        || reports.packages.len() != expected_packages.len()
    {
        return Err(Refusal::InvalidPackages);
    }
    if init.providers.is_empty() || init.providers.len() > MAX_PROVIDERS_TOTAL {
        return Err(Refusal::InvalidProviders);
    }
    let init_ids = ids(&init.providers).ok_or(Refusal::InvalidProviders)?;
    let previous_aliases: BTreeMap<_, _> = previous
        .owners
        .iter()
        .map(|(id, owner)| (owner, id))
        .collect();

    let mut seen_packages = BTreeSet::new();
    let mut owners = BTreeMap::new();
    for package in &reports.packages {
        if !valid_id(&package.id)
            || !expected_packages.contains(&package.id)
            || !seen_packages.insert(package.id.as_str())
        {
            return Err(Refusal::InvalidPackages);
        }
        if package.providers.is_empty()
            || package.providers.len() > MAX_PROVIDERS_PER_PACKAGE
            || owners.len() + package.providers.len() > MAX_PROVIDERS_TOTAL
        {
            return Err(Refusal::InvalidProviders);
        }
        let provider_ids = ids(&package.providers).ok_or(Refusal::InvalidProviders)?;
        if package.execution_ids.len() != provider_ids.len()
            || ids(&package.execution_ids).as_ref() != Some(&provider_ids)
        {
            return Err(Refusal::InvalidExecution);
        }
        if package.aliases.len() != provider_ids.len() {
            return Err(Refusal::InvalidAliases);
        }
        let mut originals = BTreeSet::new();
        let mut destinations = BTreeSet::new();
        for (original, assigned) in &package.aliases {
            if !valid_id(original)
                || !originals.insert(original.as_str())
                || !destinations.insert(assigned.as_str())
                || !provider_ids.contains(assigned.as_str())
            {
                return Err(Refusal::InvalidAliases);
            }
            let owner = Owner {
                package: package.id.clone(),
                original: original.clone(),
            };
            if assigned.starts_with("custom-")
                || reserved.contains(assigned)
                || previous
                    .owners
                    .get(assigned)
                    .is_some_and(|old| old != &owner)
                || previous_aliases
                    .get(&owner)
                    .is_some_and(|old| *old != assigned)
                || owners.insert(assigned.clone(), owner).is_some()
            {
                return Err(Refusal::OwnershipConflict);
            }
        }
    }
    if !owners.keys().map(String::as_str).eq(init_ids) {
        return Err(Refusal::InvalidProviders);
    }
    Ok(Snapshot {
        generation: expected.generation,
        owners,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn owned(ids: &[&str]) -> Vec<String> {
        ids.iter().map(|id| (*id).to_owned()).collect()
    }

    fn session(generation: u64) -> Session {
        Session {
            generation,
            nonce: [17; 16],
        }
    }

    fn reports() -> (InitReport, PackagesReport) {
        (
            InitReport {
                session: session(2),
                providers: owned(&["east", "west", "north"]),
            },
            PackagesReport {
                session: session(2),
                packages: vec![
                    Package {
                        id: "install-1".into(),
                        providers: owned(&["west", "east"]),
                        aliases: vec![
                            ("west".into(), "west".into()),
                            ("east".into(), "east".into()),
                        ],
                        execution_ids: owned(&["east", "west"]),
                    },
                    Package {
                        id: "install-2".into(),
                        providers: owned(&["north"]),
                        aliases: vec![("original".into(), "north".into())],
                        execution_ids: owned(&["north"]),
                    },
                ],
            },
        )
    }

    fn accept(
        current: &mut Snapshot,
        init: InitReport,
        reports: PackagesReport,
    ) -> Result<(), Refusal> {
        // Swap only once the complete batch is validated. No global registry,
        // visibility or routes are ever involved in this design fixture.
        let next = reconcile(
            current,
            session(2),
            &BTreeSet::from(["install-1".to_owned(), "install-2".to_owned()]),
            &BTreeSet::from(["native".to_owned()]),
            init,
            reports,
        )?;
        *current = next;
        Ok(())
    }

    #[test]
    fn accepts_multi_provider_packages_by_exact_identity_sets_not_input_order() {
        let (init, reports) = reports();
        let mut current = Snapshot::default();
        accept(&mut current, init, reports).unwrap();
        assert_eq!(current.generation, 2);
        assert_eq!(current.owners.len(), 3);
        assert_eq!(current.owners["west"].package, "install-1");
        assert_eq!(current.owners["east"].package, "install-1");
        assert_eq!(current.owners["north"].original, "original");
        let (init, reports) = self::reports();
        assert_eq!(
            accept(&mut current, init, reports),
            Err(Refusal::StaleSession)
        );
    }

    #[test]
    fn bad_candidate_cannot_partially_replace_the_previous_generation() {
        let previous = Snapshot {
            generation: 1,
            owners: BTreeMap::from([(
                "north".to_owned(),
                Owner {
                    package: "install-2".to_owned(),
                    original: "original".to_owned(),
                },
            )]),
        };
        let cases = [
            Refusal::StaleSession,
            Refusal::StaleSession,
            Refusal::InvalidPackages,
            Refusal::InvalidProviders,
            Refusal::InvalidProviders,
            Refusal::InvalidAliases,
            Refusal::InvalidAliases,
            Refusal::InvalidExecution,
            Refusal::OwnershipConflict,
            Refusal::OwnershipConflict,
            Refusal::OwnershipConflict,
            Refusal::OwnershipConflict,
        ];
        for (case, expected) in cases.into_iter().enumerate() {
            let mut current = previous.clone();
            let (mut init, mut reports) = reports();
            let package = &mut reports.packages[1];
            match case {
                0 => reports.session.nonce = [88; 16],
                1 => init.session.generation = 1,
                2 => package.id = "install-1".into(),
                3 => init.providers.push("east".into()),
                4 => init.providers.retain(|id| id != "north"),
                5 => package.aliases[0].1 = "west".into(),
                6 => reports.packages[0].aliases[1].0 = "west".into(),
                7 => package.execution_ids[0] = "east".into(),
                8..=10 => {
                    let id = ["native", "east", "custom-fixture"][case - 8];
                    package.aliases[0].1 = id.into();
                    package.providers[0] = id.into();
                    package.execution_ids[0] = id.into();
                }
                11 => package.aliases[0].0 = "different-owner".into(),
                _ => unreachable!(),
            }
            assert_eq!(
                accept(&mut current, init, reports),
                Err(expected),
                "case {case}"
            );
            assert_eq!(current, previous, "case {case} altered active generation");
        }
    }
}

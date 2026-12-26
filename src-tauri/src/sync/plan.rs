use std::collections::{BTreeMap, BTreeSet};

use super::relpath::RelPath;
use super::remote::RemoteEntry;
use super::scan::{LocalEntry, SkipReason, Skipped, case_keys_in_conflict, in_case_conflict};
use super::state::{BaseRecord, Snapshot};
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SyncMode {
    TwoWay,
    UploadOnly,
    DownloadOnly,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Side {
    Local,
    Remote,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Action {
    Upload {
        path: RelPath,
        if_match: Option<String>,
        create_only: bool,
    },
    Download {
        path: RelPath,
    },
    DeleteRemote {
        path: RelPath,
        if_match: Option<String>,
    },
    DeleteLocal {
        path: RelPath,
    },
    /// Both sides changed. `winner` is set when the mode decides instead of
    /// the modification times, and the losing side is backed up first.
    Resolve {
        path: RelPath,
        winner: Option<Side>,
    },
    /// The content equals the snapshot but size or mtime moved.
    Adopt {
        path: RelPath,
    },
    /// Drops the snapshot record without touching either side.
    Forget {
        path: RelPath,
    },
}

impl Action {
    pub fn path(&self) -> &RelPath {
        match self {
            Self::Upload { path, .. }
            | Self::Download { path }
            | Self::DeleteRemote { path, .. }
            | Self::DeleteLocal { path }
            | Self::Resolve { path, .. }
            | Self::Adopt { path }
            | Self::Forget { path } => path,
        }
    }
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct Plan {
    pub actions: Vec<Action>,
    pub skipped: Vec<Skipped>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum LocalState {
    Absent,
    Unchanged,
    Touched,
    Changed,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum RemoteState {
    Absent,
    Unchanged,
    Changed,
}

/// A pure comparison of the two listings against the last synced state.
pub fn plan(local: &[LocalEntry], remote: &[RemoteEntry], base: &Snapshot, mode: SyncMode) -> Plan {
    let locals: BTreeMap<&RelPath, &LocalEntry> =
        local.iter().map(|entry| (&entry.path, entry)).collect();
    let remotes: BTreeMap<&RelPath, &RemoteEntry> =
        remote.iter().map(|entry| (&entry.path, entry)).collect();
    let conflicts = listing_conflicts(&locals, &remotes);
    let mut paths: BTreeSet<&RelPath> = locals.keys().copied().collect();
    paths.extend(remotes.keys().copied());
    paths.extend(base.files.keys());
    let mut plan = Plan::default();
    for path in paths {
        if in_case_conflict(path, &conflicts) {
            plan.skipped.push(Skipped {
                path: path.as_str().to_owned(),
                reason: SkipReason::CaseConflict,
            });
            continue;
        }
        let record = base.files.get(path);
        let local_now = locals
            .get(path)
            .map_or(LocalState::Absent, |entry| local_state(entry, record));
        let remote_now = remotes
            .get(path)
            .map_or(RemoteState::Absent, |entry| remote_state(entry, record));
        if let Some(action) = decide(path, local_now, remote_now, record, mode) {
            plan.actions.push(action);
        }
    }
    plan
}

/// One spelling may exist only locally and the other only remotely. A case
/// insensitive file system could not hold both, so neither is planned.
fn listing_conflicts(
    locals: &BTreeMap<&RelPath, &LocalEntry>,
    remotes: &BTreeMap<&RelPath, &RemoteEntry>,
) -> BTreeSet<String> {
    let listed: Vec<RelPath> = locals
        .keys()
        .chain(remotes.keys())
        .map(|path| (*path).clone())
        .collect();
    case_keys_in_conflict(&listed)
}

/// Removes the actions that touch a path a listing could not judge, and
/// keeps the skipped entries for the report.
///
/// A file the scan skipped is missing from the local listing, and a file the
/// remote listing skipped is missing from that one. Planned without this, the
/// first looks deleted locally and the second looks deleted remotely.
pub fn withhold(mut plan: Plan, skipped: impl IntoIterator<Item = Skipped>) -> Plan {
    let mut withheld: BTreeMap<String, Vec<Skipped>> = BTreeMap::new();
    for skipped in skipped {
        // A skipped path keeps the spelling a listing saw, which a file
        // system may have stored decomposed, so paths are compared by case key.
        let key = RelPath::from_remote(&skipped.path)
            .map(|path| path.case_key())
            .unwrap_or_else(|_| skipped.path.clone());
        withheld.entry(key).or_default().push(skipped);
    }
    if !withheld.is_empty() {
        plan.actions.retain(|action| {
            !action
                .path()
                .ancestors()
                .any(|path| withheld.contains_key(&path.case_key()))
        });
    }
    plan.skipped.extend(withheld.into_values().flatten());
    plan.skipped.sort_by(|a, b| a.path.cmp(&b.path));
    plan.skipped
        .dedup_by(|a, b| a.path == b.path && a.reason == b.reason);
    plan
}

fn decide(
    path: &RelPath,
    local: LocalState,
    remote: RemoteState,
    record: Option<&BaseRecord>,
    mode: SyncMode,
) -> Option<Action> {
    match mode {
        SyncMode::TwoWay => two_way(path, local, remote, record),
        SyncMode::UploadOnly => upload_only(path, local, remote, record),
        SyncMode::DownloadOnly => download_only(path, local, remote),
    }
}

fn two_way(
    path: &RelPath,
    local: LocalState,
    remote: RemoteState,
    record: Option<&BaseRecord>,
) -> Option<Action> {
    match (local, remote) {
        (LocalState::Absent, RemoteState::Absent) => Some(forget(path)),
        (LocalState::Changed, RemoteState::Changed) => Some(resolve(path, None)),
        (LocalState::Changed, RemoteState::Unchanged) => {
            let if_match = record.and_then(|record| record.remote_tag.clone());
            Some(upload(path, if_match, false))
        }
        // A modification outlives a remote deletion, and the object is gone,
        // so the upload only has to not clobber a new one.
        (LocalState::Changed, RemoteState::Absent) => Some(upload(path, None, true)),
        (_, RemoteState::Changed) => Some(download(path)),
        (LocalState::Absent, RemoteState::Unchanged) => Some(Action::DeleteRemote {
            path: path.clone(),
            if_match: record.and_then(|record| record.remote_tag.clone()),
        }),
        (LocalState::Touched, RemoteState::Unchanged) => Some(adopt(path)),
        (LocalState::Unchanged | LocalState::Touched, RemoteState::Absent) => {
            Some(delete_local(path))
        }
        (LocalState::Unchanged, RemoteState::Unchanged) => None,
    }
}

fn upload_only(
    path: &RelPath,
    local: LocalState,
    remote: RemoteState,
    record: Option<&BaseRecord>,
) -> Option<Action> {
    match (local, remote) {
        (LocalState::Absent, RemoteState::Absent) => Some(forget(path)),
        (LocalState::Changed, RemoteState::Changed) => Some(resolve(path, Some(Side::Local))),
        (LocalState::Changed, RemoteState::Unchanged) => {
            let if_match = record.and_then(|record| record.remote_tag.clone());
            Some(upload(path, if_match, false))
        }
        (LocalState::Changed, RemoteState::Absent) => Some(upload(path, None, true)),
        (LocalState::Touched, _) => Some(adopt(path)),
        // A change only the remote side made, and every deletion, is left alone.
        _ => None,
    }
}

fn download_only(path: &RelPath, local: LocalState, remote: RemoteState) -> Option<Action> {
    match (local, remote) {
        (LocalState::Absent, RemoteState::Absent) => Some(forget(path)),
        (LocalState::Changed, RemoteState::Changed) => Some(resolve(path, Some(Side::Remote))),
        // A change only the local side made, and every deletion, is left alone.
        (LocalState::Changed, _) => None,
        (_, RemoteState::Changed) => Some(download(path)),
        (LocalState::Touched, _) => Some(adopt(path)),
        _ => None,
    }
}

fn upload(path: &RelPath, if_match: Option<String>, create_only: bool) -> Action {
    Action::Upload {
        path: path.clone(),
        if_match,
        create_only,
    }
}

fn download(path: &RelPath) -> Action {
    Action::Download { path: path.clone() }
}

fn delete_local(path: &RelPath) -> Action {
    Action::DeleteLocal { path: path.clone() }
}

fn forget(path: &RelPath) -> Action {
    Action::Forget { path: path.clone() }
}

fn resolve(path: &RelPath, winner: Option<Side>) -> Action {
    Action::Resolve {
        path: path.clone(),
        winner,
    }
}

fn adopt(path: &RelPath) -> Action {
    Action::Adopt { path: path.clone() }
}

/// The scan already compared size and mtime with the snapshot: it leaves the
/// hash out when they match, and hashes the file otherwise.
fn local_state(entry: &LocalEntry, record: Option<&BaseRecord>) -> LocalState {
    let Some(record) = record else {
        return LocalState::Changed;
    };
    match &entry.sha256 {
        None => LocalState::Unchanged,
        Some(sha256) if sha256 == &record.sha256 => LocalState::Touched,
        Some(_) => LocalState::Changed,
    }
}

// Some WebDAV servers omit the HTTP quotes in PROPFIND but include them in PUT.
fn comparable_tag(tag: &str) -> &str {
    tag.strip_prefix('"')
        .and_then(|inner| inner.strip_suffix('"'))
        .unwrap_or(tag)
}

/// Tags are compared when both are known. A write that returned no tag leaves
/// the snapshot without one, and then size and modification time stand in.
fn remote_state(entry: &RemoteEntry, record: Option<&BaseRecord>) -> RemoteState {
    let Some(record) = record else {
        return RemoteState::Changed;
    };
    let same = match (&entry.tag, &record.remote_tag) {
        (Some(tag), Some(known)) => comparable_tag(tag) == comparable_tag(known),
        _ => {
            entry.size == record.remote_size
                && entry.modified_ms.is_some()
                && entry.modified_ms == record.remote_modified_ms
        }
    };
    match same {
        true => RemoteState::Unchanged,
        false => RemoteState::Changed,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remote_without_tag_or_modified_time_requires_content_check() {
        let record = BaseRecord {
            size: 4,
            mtime_ms: 1,
            sha256: String::new(),
            remote_tag: None,
            remote_size: 4,
            remote_modified_ms: None,
        };
        let entry = RemoteEntry {
            path: RelPath::from_remote("a.md").unwrap(),
            size: 4,
            tag: None,
            modified_ms: None,
        };
        assert!(matches!(
            remote_state(&entry, Some(&record)),
            RemoteState::Changed
        ));
    }

    const BASE: &str = "base-content";
    const NEXT: &str = "next-content";
    const TAG: &str = "tag-base";
    const NEXT_TAG: &str = "tag-next";
    const PATH: &str = "a.md";
    const SOURCE: &str = "src_0123456789ab";
    const MTIME: i64 = 1_700_000_000_000;

    /// What the scan reports for the file. `Same` leaves the hash out.
    #[derive(Clone, Copy)]
    enum Local {
        Absent,
        Same,
        Touched,
        Modified,
    }

    #[derive(Clone, Copy)]
    enum Remote {
        Absent,
        Same,
        Modified,
    }

    /// (name, local, remote, tag the snapshot recorded, expected actions).
    /// No recorded tag means the snapshot has no record of the file.
    type Case = (
        &'static str,
        Local,
        Remote,
        Option<&'static str>,
        Vec<Action>,
    );

    fn rel(key: &str) -> RelPath {
        RelPath::from_remote(key).unwrap()
    }

    fn local_entry(key: &str, sha256: Option<&str>) -> LocalEntry {
        LocalEntry {
            path: rel(key),
            size: 1,
            mtime_ms: MTIME,
            sha256: sha256.map(Into::into),
        }
    }

    fn remote_entry(key: &str, tag: Option<&str>) -> RemoteEntry {
        RemoteEntry {
            path: rel(key),
            size: 1,
            tag: tag.map(Into::into),
            modified_ms: Some(MTIME),
        }
    }

    fn record_with(tag: Option<&str>, size: u64, modified_ms: Option<i64>) -> BaseRecord {
        BaseRecord {
            size,
            mtime_ms: MTIME,
            sha256: BASE.into(),
            remote_tag: tag.map(Into::into),
            remote_size: size,
            remote_modified_ms: modified_ms,
        }
    }

    #[test]
    fn dav_listing_can_omit_the_quotes_of_a_put_tag() {
        let record = record_with(Some("\"v1\""), 1, None);
        for (tag, unchanged) in [("v1", true), ("v2", false), ("W/\"v1\"", false)] {
            let entry = remote_entry(PATH, Some(tag));
            assert_eq!(
                matches!(remote_state(&entry, Some(&record)), RemoteState::Unchanged),
                unchanged
            );
        }
    }

    fn snapshot(files: &[(&str, Option<&str>)]) -> Snapshot {
        let mut snapshot = Snapshot::new("/projects/demo", SOURCE);
        for (key, tag) in files {
            snapshot
                .files
                .insert(rel(key), record_with(*tag, 1, Some(MTIME)));
        }
        snapshot
    }

    fn upload(if_match: Option<&str>, create_only: bool) -> Action {
        Action::Upload {
            path: rel(PATH),
            if_match: if_match.map(Into::into),
            create_only,
        }
    }

    fn download() -> Action {
        Action::Download { path: rel(PATH) }
    }

    fn delete_remote(if_match: Option<&str>) -> Action {
        Action::DeleteRemote {
            path: rel(PATH),
            if_match: if_match.map(Into::into),
        }
    }

    fn delete_local() -> Action {
        Action::DeleteLocal { path: rel(PATH) }
    }

    fn resolve(winner: Option<Side>) -> Action {
        Action::Resolve {
            path: rel(PATH),
            winner,
        }
    }

    fn adopt() -> Action {
        Action::Adopt { path: rel(PATH) }
    }

    fn forget() -> Action {
        Action::Forget { path: rel(PATH) }
    }

    fn listed(local: Local, remote: Remote) -> (Vec<LocalEntry>, Vec<RemoteEntry>) {
        let local = match local {
            Local::Absent => None,
            Local::Same => Some(local_entry(PATH, None)),
            Local::Touched => Some(local_entry(PATH, Some(BASE))),
            Local::Modified => Some(local_entry(PATH, Some(NEXT))),
        };
        let remote = match remote {
            Remote::Absent => None,
            Remote::Same => Some(remote_entry(PATH, Some(TAG))),
            Remote::Modified => Some(remote_entry(PATH, Some(NEXT_TAG))),
        };
        (local.into_iter().collect(), remote.into_iter().collect())
    }

    fn check(mode: SyncMode, cases: &[Case]) {
        for (name, local, remote, tag, expected) in cases {
            let (local, remote) = listed(*local, *remote);
            let base = match tag {
                Some(tag) => snapshot(&[(PATH, Some(*tag))]),
                None => Snapshot::new("/projects/demo", SOURCE),
            };

            let plan = plan(&local, &remote, &base, mode);

            assert_eq!(plan.actions, *expected, "{name}");
            assert!(plan.skipped.is_empty(), "{name}");
        }
    }

    fn is_deletion(action: &Action) -> bool {
        matches!(
            action,
            Action::DeleteLocal { .. } | Action::DeleteRemote { .. }
        )
    }

    #[test]
    fn two_way_follows_the_decision_table() {
        check(
            SyncMode::TwoWay,
            &[
                (
                    "unchanged/unchanged",
                    Local::Same,
                    Remote::Same,
                    Some(TAG),
                    vec![],
                ),
                (
                    "modified/unchanged",
                    Local::Modified,
                    Remote::Same,
                    Some(TAG),
                    vec![upload(Some(TAG), false)],
                ),
                (
                    "added/absent",
                    Local::Modified,
                    Remote::Absent,
                    None,
                    vec![upload(None, true)],
                ),
                (
                    "unchanged/modified",
                    Local::Same,
                    Remote::Modified,
                    Some(TAG),
                    vec![download()],
                ),
                (
                    "absent/added",
                    Local::Absent,
                    Remote::Modified,
                    None,
                    vec![download()],
                ),
                (
                    "deleted/unchanged",
                    Local::Absent,
                    Remote::Same,
                    Some(TAG),
                    vec![delete_remote(Some(TAG))],
                ),
                (
                    "unchanged/deleted",
                    Local::Same,
                    Remote::Absent,
                    Some(TAG),
                    vec![delete_local()],
                ),
                (
                    "deleted/modified",
                    Local::Absent,
                    Remote::Modified,
                    Some(TAG),
                    vec![download()],
                ),
                (
                    "modified/deleted",
                    Local::Modified,
                    Remote::Absent,
                    Some(TAG),
                    vec![upload(None, true)],
                ),
                (
                    "modified/modified",
                    Local::Modified,
                    Remote::Modified,
                    Some(TAG),
                    vec![resolve(None)],
                ),
                (
                    "added/added",
                    Local::Modified,
                    Remote::Modified,
                    None,
                    vec![resolve(None)],
                ),
                (
                    "deleted/deleted",
                    Local::Absent,
                    Remote::Absent,
                    Some(TAG),
                    vec![forget()],
                ),
                (
                    "touched/unchanged",
                    Local::Touched,
                    Remote::Same,
                    Some(TAG),
                    vec![adopt()],
                ),
                (
                    "touched/modified",
                    Local::Touched,
                    Remote::Modified,
                    Some(TAG),
                    vec![download()],
                ),
                (
                    "touched/deleted",
                    Local::Touched,
                    Remote::Absent,
                    Some(TAG),
                    vec![delete_local()],
                ),
                (
                    "known to nobody",
                    Local::Absent,
                    Remote::Absent,
                    None,
                    vec![],
                ),
            ],
        );
    }

    #[test]
    fn upload_only_pushes_local_changes_and_deletes_nothing() {
        check(
            SyncMode::UploadOnly,
            &[
                (
                    "unchanged/unchanged",
                    Local::Same,
                    Remote::Same,
                    Some(TAG),
                    vec![],
                ),
                (
                    "modified/unchanged",
                    Local::Modified,
                    Remote::Same,
                    Some(TAG),
                    vec![upload(Some(TAG), false)],
                ),
                (
                    "added/absent",
                    Local::Modified,
                    Remote::Absent,
                    None,
                    vec![upload(None, true)],
                ),
                (
                    "modified/deleted",
                    Local::Modified,
                    Remote::Absent,
                    Some(TAG),
                    vec![upload(None, true)],
                ),
                (
                    "modified/modified",
                    Local::Modified,
                    Remote::Modified,
                    Some(TAG),
                    vec![resolve(Some(Side::Local))],
                ),
                (
                    "added/added",
                    Local::Modified,
                    Remote::Modified,
                    None,
                    vec![resolve(Some(Side::Local))],
                ),
                (
                    "unchanged/modified",
                    Local::Same,
                    Remote::Modified,
                    Some(TAG),
                    vec![],
                ),
                (
                    "absent/added",
                    Local::Absent,
                    Remote::Modified,
                    None,
                    vec![],
                ),
                (
                    "absent/unchanged",
                    Local::Absent,
                    Remote::Same,
                    Some(TAG),
                    vec![],
                ),
                (
                    "unchanged/deleted",
                    Local::Same,
                    Remote::Absent,
                    Some(TAG),
                    vec![],
                ),
                (
                    "deleted/deleted",
                    Local::Absent,
                    Remote::Absent,
                    Some(TAG),
                    vec![forget()],
                ),
                (
                    "touched/unchanged",
                    Local::Touched,
                    Remote::Same,
                    Some(TAG),
                    vec![adopt()],
                ),
                (
                    "touched/modified",
                    Local::Touched,
                    Remote::Modified,
                    Some(TAG),
                    vec![adopt()],
                ),
                (
                    "touched/deleted",
                    Local::Touched,
                    Remote::Absent,
                    Some(TAG),
                    vec![adopt()],
                ),
            ],
        );
    }

    #[test]
    fn download_only_pulls_remote_changes_and_deletes_nothing() {
        check(
            SyncMode::DownloadOnly,
            &[
                (
                    "unchanged/unchanged",
                    Local::Same,
                    Remote::Same,
                    Some(TAG),
                    vec![],
                ),
                (
                    "unchanged/modified",
                    Local::Same,
                    Remote::Modified,
                    Some(TAG),
                    vec![download()],
                ),
                (
                    "absent/added",
                    Local::Absent,
                    Remote::Modified,
                    None,
                    vec![download()],
                ),
                (
                    "deleted/modified",
                    Local::Absent,
                    Remote::Modified,
                    Some(TAG),
                    vec![download()],
                ),
                (
                    "touched/modified",
                    Local::Touched,
                    Remote::Modified,
                    Some(TAG),
                    vec![download()],
                ),
                (
                    "modified/modified",
                    Local::Modified,
                    Remote::Modified,
                    Some(TAG),
                    vec![resolve(Some(Side::Remote))],
                ),
                (
                    "added/added",
                    Local::Modified,
                    Remote::Modified,
                    None,
                    vec![resolve(Some(Side::Remote))],
                ),
                (
                    "modified/unchanged",
                    Local::Modified,
                    Remote::Same,
                    Some(TAG),
                    vec![],
                ),
                (
                    "added/absent",
                    Local::Modified,
                    Remote::Absent,
                    None,
                    vec![],
                ),
                (
                    "modified/deleted",
                    Local::Modified,
                    Remote::Absent,
                    Some(TAG),
                    vec![],
                ),
                (
                    "absent/unchanged",
                    Local::Absent,
                    Remote::Same,
                    Some(TAG),
                    vec![],
                ),
                (
                    "unchanged/deleted",
                    Local::Same,
                    Remote::Absent,
                    Some(TAG),
                    vec![],
                ),
                (
                    "deleted/deleted",
                    Local::Absent,
                    Remote::Absent,
                    Some(TAG),
                    vec![forget()],
                ),
                (
                    "touched/unchanged",
                    Local::Touched,
                    Remote::Same,
                    Some(TAG),
                    vec![adopt()],
                ),
                (
                    "touched/deleted",
                    Local::Touched,
                    Remote::Absent,
                    Some(TAG),
                    vec![adopt()],
                ),
            ],
        );
    }

    #[test]
    fn first_sync_merges_both_sides_and_never_deletes() {
        let local = [
            local_entry("a.md", Some(NEXT)),
            local_entry("notes/b.md", Some(NEXT)),
        ];
        let remote = [remote_entry("c.md", Some(NEXT_TAG))];
        let base = Snapshot::new("/projects/demo", SOURCE);
        let upload = |key: &str| Action::Upload {
            path: rel(key),
            if_match: None,
            create_only: true,
        };

        let first = plan(&local, &remote, &base, SyncMode::TwoWay);

        assert_eq!(
            first.actions,
            [
                upload("a.md"),
                Action::Download { path: rel("c.md") },
                upload("notes/b.md"),
            ]
        );
        for mode in [
            SyncMode::TwoWay,
            SyncMode::UploadOnly,
            SyncMode::DownloadOnly,
        ] {
            let planned = plan(&local, &remote, &base, mode);
            assert!(!planned.actions.iter().any(is_deletion), "{mode:?}");
            assert!(planned.skipped.is_empty(), "{mode:?}");
        }
    }

    #[test]
    fn the_same_new_file_on_both_sides_is_resolved() {
        let local = [local_entry(PATH, Some(NEXT))];
        let remote = [remote_entry(PATH, Some(NEXT_TAG))];
        let base = Snapshot::new("/projects/demo", SOURCE);

        let plan = plan(&local, &remote, &base, SyncMode::TwoWay);

        assert_eq!(plan.actions, [resolve(None)]);
    }

    #[test]
    fn a_path_present_only_in_the_snapshot_is_forgotten_in_every_mode() {
        let base = snapshot(&[("secret/token.md", Some(TAG))]);
        for mode in [
            SyncMode::TwoWay,
            SyncMode::UploadOnly,
            SyncMode::DownloadOnly,
        ] {
            let plan = plan(&[], &[], &base, mode);
            assert_eq!(
                plan.actions,
                [Action::Forget {
                    path: rel("secret/token.md")
                }],
                "{mode:?}"
            );
        }
    }

    #[test]
    fn actions_come_out_ordered_by_path() {
        let local = [
            local_entry("b.md", Some(NEXT)),
            local_entry("a.md", Some(NEXT)),
        ];
        let base = snapshot(&[("c.md", Some(TAG))]);

        let plan = plan(&local, &[], &base, SyncMode::TwoWay);

        let paths: Vec<&str> = plan
            .actions
            .iter()
            .map(|action| action.path().as_str())
            .collect();
        assert_eq!(paths, ["a.md", "b.md", "c.md"]);
    }

    #[test]
    fn remote_changes_fall_back_to_size_and_time_when_a_tag_is_missing() {
        let same = Some(MTIME);
        let later = Some(MTIME + 1);
        let cases = [
            ("no tags, same size and time", None, None, 1, same, false),
            ("no tags, other size", None, None, 2, same, true),
            ("no tags, other time", None, None, 1, later, true),
            (
                "remote tag only, same size and time",
                Some(TAG),
                None,
                1,
                same,
                false,
            ),
            (
                "remote tag only, other size",
                Some(TAG),
                None,
                2,
                same,
                true,
            ),
            (
                "snapshot tag only, same size and time",
                None,
                Some(TAG),
                1,
                same,
                false,
            ),
            (
                "snapshot tag only, other time",
                None,
                Some(TAG),
                1,
                later,
                true,
            ),
            ("both tags, equal", Some(TAG), Some(TAG), 2, Some(0), false),
            (
                "both tags, different",
                Some(NEXT_TAG),
                Some(TAG),
                1,
                same,
                true,
            ),
        ];
        for (name, tag, known, size, modified, changed) in cases {
            let local = [local_entry(PATH, None)];
            let remote = [RemoteEntry {
                path: rel(PATH),
                size,
                tag: tag.map(Into::into),
                modified_ms: modified,
            }];
            let mut base = Snapshot::new("/projects/demo", SOURCE);
            base.files.insert(rel(PATH), record_with(known, 1, same));

            let plan = plan(&local, &remote, &base, SyncMode::TwoWay);

            let expected = match changed {
                true => vec![download()],
                false => vec![],
            };
            assert_eq!(plan.actions, expected, "{name}");
        }
    }

    #[test]
    fn spellings_that_differ_only_by_case_across_the_listings_are_skipped() {
        let local = [
            local_entry("Readme.md", Some(NEXT)),
            local_entry("Docs/a.md", Some(NEXT)),
            local_entry("keep.md", Some(NEXT)),
        ];
        let remote = [
            remote_entry("README.md", Some(NEXT_TAG)),
            remote_entry("docs/b.md", Some(NEXT_TAG)),
        ];
        let base = Snapshot::new("/projects/demo", SOURCE);

        let plan = plan(&local, &remote, &base, SyncMode::TwoWay);

        assert_eq!(
            plan.actions,
            [Action::Upload {
                path: rel("keep.md"),
                if_match: None,
                create_only: true
            }]
        );
        let skipped: Vec<(&str, SkipReason)> = plan
            .skipped
            .iter()
            .map(|skipped| (skipped.path.as_str(), skipped.reason))
            .collect();
        assert_eq!(
            skipped,
            [
                ("Docs/a.md", SkipReason::CaseConflict),
                ("README.md", SkipReason::CaseConflict),
                ("Readme.md", SkipReason::CaseConflict),
                ("docs/b.md", SkipReason::CaseConflict),
            ]
        );
    }

    #[test]
    fn a_skipped_decomposed_directory_protects_its_descendants() {
        let base = snapshot(&[("é/note.md", Some(TAG))]);
        let local = [local_entry("é/note.md", None)];
        let proposed = plan(&local, &[], &base, SyncMode::TwoWay);
        assert!(is_deletion(&proposed.actions[0]));
        let filtered = withhold(
            proposed,
            [Skipped {
                path: "e\u{301}".into(),
                reason: SkipReason::InvalidName,
            }],
        );
        assert!(filtered.actions.is_empty());
    }

    #[test]
    fn withheld_paths_keep_their_snapshot_record_and_are_reported() {
        let base = snapshot(&[("big.bin", Some(TAG))]);
        let unjudged = plan(
            &[],
            &[remote_entry("big.bin", Some(TAG))],
            &base,
            SyncMode::TwoWay,
        );
        assert_eq!(unjudged.actions.len(), 1);

        let plan = withhold(
            unjudged,
            [Skipped {
                path: "big.bin".into(),
                reason: SkipReason::TooLarge,
            }],
        );

        assert!(plan.actions.is_empty());
        assert_eq!(
            plan.skipped,
            [Skipped {
                path: "big.bin".into(),
                reason: SkipReason::TooLarge
            }]
        );
    }

    #[test]
    fn withheld_paths_match_by_case_key_and_keep_the_other_actions() {
        let base = snapshot(&[("notes/\u{e9}.md", Some(TAG)), ("gone.md", Some(TAG))]);
        let local = [local_entry("notes/\u{e9}.md", None)];
        let remote = [remote_entry("notes/\u{e9}.md", Some(NEXT_TAG))];
        let unjudged = plan(&local, &remote, &base, SyncMode::TwoWay);
        assert_eq!(unjudged.actions.len(), 2);
        let decomposed = "notes/e\u{301}.md";

        let plan = withhold(
            unjudged,
            [Skipped {
                path: decomposed.into(),
                reason: SkipReason::TooLarge,
            }],
        );

        assert_eq!(
            plan.actions,
            [Action::Forget {
                path: rel("gone.md")
            }]
        );
        assert_eq!(
            plan.skipped,
            [Skipped {
                path: decomposed.into(),
                reason: SkipReason::TooLarge
            }]
        );
    }
}

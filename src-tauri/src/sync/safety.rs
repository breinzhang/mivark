use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};

use super::params::{DELETE_ABS_THRESHOLD, DELETE_RATIO_THRESHOLD};
use super::plan::{Action, Plan};
use super::relpath::RelPath;
use super::state::Snapshot;

/// What the executor found when it looked at the project folder.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LocalRootState {
    Missing,
    Empty,
    /// At least one entry is present, counted regardless of ignore rules.
    Populated,
}

#[derive(Debug, PartialEq, Eq)]
pub enum SafetyVerdict {
    Proceed,
    NeedsConfirm {
        delete_local: Vec<RelPath>,
        delete_remote: Vec<RelPath>,
    },
    Abort(AbortReason),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AbortReason {
    LocalRootMissing,
    LocalRootEmpty,
}

/// Guards against a plan that would wipe a side because the view of the
/// other one was wrong: an unmounted disk, a wrong prefix or a broken listing.
#[allow(dead_code, reason = "Wired in M1-B")]
pub fn check(plan: &Plan, snapshot: &Snapshot, local_root: LocalRootState) -> SafetyVerdict {
    let root = match local_root {
        LocalRootState::Populated => None,
        LocalRootState::Missing => Some(AbortReason::LocalRootMissing),
        // An empty folder next to a non-empty snapshot is a disk that did not
        // mount. An empty snapshot means the project simply has no files yet.
        LocalRootState::Empty if !snapshot.files.is_empty() => Some(AbortReason::LocalRootEmpty),
        LocalRootState::Empty => None,
    };
    if let Some(reason) = root {
        return SafetyVerdict::Abort(reason);
    }
    let (delete_local, delete_remote) = deletions(plan);
    let tracked = snapshot.files.len();
    let over_count =
        delete_local.len() > DELETE_ABS_THRESHOLD || delete_remote.len() > DELETE_ABS_THRESHOLD;
    let over_ratio = tracked >= RATIO_MIN_TRACKED
        && ((delete_local.len() as f64) > tracked as f64 * DELETE_RATIO_THRESHOLD
            || (delete_remote.len() as f64) > tracked as f64 * DELETE_RATIO_THRESHOLD);
    if !over_count && !over_ratio {
        return SafetyVerdict::Proceed;
    }
    SafetyVerdict::NeedsConfirm {
        delete_local,
        delete_remote,
    }
}

/// The ratio is unreliable for a handful of files: deleting two of five is
/// routine, deleting two hundred of five hundred is a wiped folder.
const RATIO_MIN_TRACKED: usize = 10;

/// The snapshot record is dropped once the deletion has been carried out, so
/// a path the plan deletes on both sides is counted on neither.
fn deletions(plan: &Plan) -> (Vec<RelPath>, Vec<RelPath>) {
    let mut local = BTreeSet::new();
    let mut remote = BTreeSet::new();
    for action in &plan.actions {
        match action {
            Action::DeleteLocal { path } => {
                local.insert(path.clone());
            }
            Action::DeleteRemote { path, .. } => {
                remote.insert(path.clone());
            }
            _ => {}
        }
    }
    (local.into_iter().collect(), remote.into_iter().collect())
}

/// Whether the project folder can be scanned at all, looking only at its own
/// entries so that a folder of nothing but ignored files still counts.
#[allow(dead_code, reason = "Wired in M1-B")]
pub fn local_root_state(root: &std::path::Path) -> Result<LocalRootState, crate::error::FileError> {
    let mut entries = match std::fs::read_dir(root) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(LocalRootState::Missing);
        }
        Err(error) => return Err(crate::error::io_error(&root.to_string_lossy(), &error)),
    };
    // A file system that cannot say what the folder holds must not be
    // mistaken for an empty one, so the first entry decides only when it
    // can be read.
    let first = entries.next();
    match first {
        Some(Ok(_)) => Ok(LocalRootState::Populated),
        Some(Err(error)) => Err(crate::error::io_error(&root.to_string_lossy(), &error)),
        None => Ok(LocalRootState::Empty),
    }
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::super::plan::SyncMode;
    use super::*;

    const SOURCE: &str = "src_0123456789ab";
    const TAG: &str = "tag";

    fn rel(key: &str) -> RelPath {
        RelPath::from_remote(key).unwrap()
    }

    fn tracked(count: usize) -> Snapshot {
        let mut snapshot = Snapshot::new("/projects/demo", SOURCE);
        for index in 0..count {
            snapshot.files.insert(
                rel(&format!("dir-{index:03}/file.md")),
                super::super::state::BaseRecord {
                    size: 1,
                    mtime_ms: 1,
                    sha256: "content".into(),
                    remote_tag: Some(TAG.into()),
                    remote_size: 1,
                    remote_modified_ms: Some(1),
                },
            );
        }
        snapshot
    }

    fn plan_with(actions: Vec<Action>) -> Plan {
        Plan {
            actions,
            skipped: Vec::new(),
        }
    }

    fn deleting_local(count: usize) -> Plan {
        plan_with(
            (0..count)
                .map(|index| Action::DeleteLocal {
                    path: rel(&format!("local-{index:03}.md")),
                })
                .collect(),
        )
    }

    fn deleting_remote(count: usize) -> Plan {
        plan_with(
            (0..count)
                .map(|index| Action::DeleteRemote {
                    path: rel(&format!("remote-{index:03}.md")),
                    if_match: Some(TAG.into()),
                })
                .collect(),
        )
    }

    fn deleting_both(local: usize, remote: usize) -> Plan {
        let mut plan = deleting_local(local);
        plan.actions.extend(deleting_remote(remote).actions);
        plan
    }

    fn needs_confirm(verdict: &SafetyVerdict) -> bool {
        matches!(verdict, SafetyVerdict::NeedsConfirm { .. })
    }

    #[test]
    fn a_plan_without_deletions_proceeds() {
        let plan = plan_with(vec![
            Action::Upload {
                path: rel("a.md"),
                if_match: None,
                create_only: true,
            },
            Action::Download { path: rel("b.md") },
            Action::Forget { path: rel("c.md") },
        ]);

        assert_eq!(
            check(&plan, &tracked(100), LocalRootState::Populated),
            SafetyVerdict::Proceed
        );
        assert_eq!(
            check(
                &plan,
                &Snapshot::new("/projects/demo", SOURCE),
                LocalRootState::Empty
            ),
            SafetyVerdict::Proceed
        );
    }

    #[test]
    fn twenty_deletions_proceed_and_twenty_one_ask() {
        let snapshot = tracked(100);
        for plan in [deleting_local(20), deleting_remote(20)] {
            assert_eq!(
                check(&plan, &snapshot, LocalRootState::Populated),
                SafetyVerdict::Proceed
            );
        }
        for plan in [deleting_local(21), deleting_remote(21)] {
            let verdict = check(&plan, &snapshot, LocalRootState::Populated);
            assert!(needs_confirm(&verdict));
        }
    }

    #[test]
    fn the_count_threshold_applies_to_each_side_on_its_own() {
        let snapshot = tracked(1000);

        assert_eq!(
            check(&deleting_both(15, 15), &snapshot, LocalRootState::Populated),
            SafetyVerdict::Proceed
        );
        assert!(needs_confirm(&check(
            &deleting_both(15, 21),
            &snapshot,
            LocalRootState::Populated
        )));
    }

    #[test]
    fn the_ratio_is_not_applied_below_ten_tracked_files() {
        for count in [1usize, 5, 9] {
            let snapshot = tracked(count);
            let plan = deleting_local(count);

            assert_eq!(
                check(&plan, &snapshot, LocalRootState::Populated),
                SafetyVerdict::Proceed,
                "{count} tracked files, all deleted"
            );
        }
    }

    #[test]
    fn nine_tracked_files_may_all_be_deleted() {
        let snapshot = tracked(9);

        assert_eq!(
            check(&deleting_local(9), &snapshot, LocalRootState::Populated),
            SafetyVerdict::Proceed
        );
    }

    #[test]
    fn ten_tracked_files_ask_from_four_deletions() {
        let snapshot = tracked(10);

        assert_eq!(
            check(&deleting_local(3), &snapshot, LocalRootState::Populated),
            SafetyVerdict::Proceed
        );
        assert!(needs_confirm(&check(
            &deleting_local(4),
            &snapshot,
            LocalRootState::Populated
        )));
    }

    #[test]
    fn twenty_nine_percent_proceeds_and_thirty_one_percent_asks() {
        // Forty tracked files keep the deletion count below the absolute
        // threshold, so only the ratio can decide.
        assert_eq!(
            check(
                &deleting_remote(11),
                &tracked(40),
                LocalRootState::Populated
            ),
            SafetyVerdict::Proceed
        );
        assert!(needs_confirm(&check(
            &deleting_remote(13),
            &tracked(40),
            LocalRootState::Populated
        )));
    }

    #[test]
    fn exactly_thirty_percent_proceeds() {
        assert_eq!(
            check(&deleting_local(6), &tracked(20), LocalRootState::Populated),
            SafetyVerdict::Proceed
        );
        assert_eq!(
            check(&deleting_local(3), &tracked(10), LocalRootState::Populated),
            SafetyVerdict::Proceed
        );
    }

    #[test]
    fn a_wiped_project_folder_asks_over_a_large_snapshot() {
        let plan = deleting_local(400);

        let verdict = check(&plan, &tracked(1000), LocalRootState::Populated);

        assert!(needs_confirm(&verdict));
    }

    #[test]
    fn confirmation_lists_the_paths_of_both_sides_in_order() {
        let plan = deleting_both(25, 21);

        let verdict = check(&plan, &tracked(100), LocalRootState::Populated);

        let SafetyVerdict::NeedsConfirm {
            delete_local,
            delete_remote,
        } = verdict
        else {
            panic!("expected a confirmation");
        };
        assert_eq!(delete_local.len(), 25);
        assert_eq!(delete_remote.len(), 21);
        assert!(delete_local.windows(2).all(|pair| pair[0] < pair[1]));
        assert!(delete_remote.windows(2).all(|pair| pair[0] < pair[1]));
    }

    #[test]
    fn a_missing_project_folder_aborts_even_over_an_empty_snapshot() {
        let snapshot = tracked(5);
        let plan = plan_with(Vec::new());

        assert_eq!(
            check(&plan, &snapshot, LocalRootState::Missing),
            SafetyVerdict::Abort(AbortReason::LocalRootMissing)
        );
        assert_eq!(
            check(
                &deleting_local(50),
                &Snapshot::new("/projects/demo", SOURCE),
                LocalRootState::Missing
            ),
            SafetyVerdict::Abort(AbortReason::LocalRootMissing)
        );
    }

    #[test]
    fn an_empty_project_folder_aborts_only_over_a_non_empty_snapshot() {
        assert_eq!(
            check(&plan_with(Vec::new()), &tracked(5), LocalRootState::Empty),
            SafetyVerdict::Abort(AbortReason::LocalRootEmpty)
        );
        // The empty folder is not read as a wiped disk here, but fifty
        // deletions still pass the count every user has to confirm.
        assert!(needs_confirm(&check(
            &deleting_remote(50),
            &Snapshot::new("/projects/demo", SOURCE),
            LocalRootState::Empty
        )));
    }

    #[test]
    fn an_abort_outranks_a_confirmation() {
        assert_eq!(
            check(&deleting_local(50), &tracked(100), LocalRootState::Empty),
            SafetyVerdict::Abort(AbortReason::LocalRootEmpty)
        );
    }

    #[test]
    fn a_path_deleted_on_both_sides_never_crosses_a_threshold() {
        let path = rel("same.md");
        let plan = plan_with(vec![
            Action::DeleteLocal { path: path.clone() },
            Action::DeleteLocal { path: path.clone() },
            Action::DeleteRemote {
                path,
                if_match: None,
            },
        ]);

        let verdict = check(&plan, &tracked(10), LocalRootState::Populated);

        assert_eq!(verdict, SafetyVerdict::Proceed);
    }

    #[test]
    fn the_planner_and_the_check_agree_on_a_real_plan() {
        let base = tracked(40);
        let remote: Vec<_> = base
            .files
            .keys()
            .map(|path| super::super::remote::RemoteEntry {
                path: path.clone(),
                size: 1,
                tag: Some(TAG.into()),
                modified_ms: Some(1),
            })
            .collect();
        let empty: Vec<super::super::scan::LocalEntry> = Vec::new();

        let plan = super::super::plan::plan(&empty, &remote, &base, SyncMode::TwoWay);

        assert!(needs_confirm(&check(
            &plan,
            &base,
            LocalRootState::Populated
        )));
    }

    #[test]
    fn the_project_folder_is_classified_from_its_own_entries() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("project");

        assert_eq!(local_root_state(&root).unwrap(), LocalRootState::Missing);

        fs::create_dir(&root).unwrap();
        assert_eq!(local_root_state(&root).unwrap(), LocalRootState::Empty);

        fs::write(root.join(".git-keep"), "").unwrap();
        assert_eq!(local_root_state(&root).unwrap(), LocalRootState::Populated);
    }

    #[test]
    fn a_file_in_place_of_the_project_folder_is_reported() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("project");
        fs::write(&root, "").unwrap();

        assert_eq!(
            local_root_state(&root).unwrap_err().code,
            crate::error::FileErrorCode::Unknown
        );
    }
}

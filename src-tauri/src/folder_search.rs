use std::io::Read;
use std::ops::ControlFlow::{Break, Continue};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

use regex::RegexBuilder;
use serde::Serialize;
use tauri::{State, WebviewWindow, ipc::Channel};

use crate::asset_file;
use crate::commands::AppState;
use crate::error::{FileError, FileErrorCode};
use crate::files::{self, JSON_INLINE_MAX, MARKDOWN_INLINE_MAX, TEXT_INLINE_MAX};
use crate::quick_open::walk_folder;
use crate::types::FileKind;

const MAX_RESULTS: usize = 500;
const MAX_SEARCH_BYTES: u64 = 256 * 1024 * 1024;
const MAX_QUERY_BYTES: usize = 1024;
const BATCH_SIZE: usize = 24;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderSearchHit {
    path: String,
    relative_path: String,
    line: usize,
    column: usize,
    before: String,
    matched: String,
    after: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderSearchSummary {
    truncated: bool,
}

fn scan(
    root: &Path,
    query: &str,
    cancelled: &AtomicBool,
    show_hidden_files: bool,
    mut publish: impl FnMut(Vec<FolderSearchHit>) -> bool,
) -> Result<Option<FolderSearchSummary>, FileError> {
    if query.is_empty() || query.len() > MAX_QUERY_BYTES || query.contains(['\r', '\n']) {
        return Ok(Some(FolderSearchSummary { truncated: false }));
    }
    let matcher = RegexBuilder::new(&regex::escape(query))
        .case_insensitive(true)
        .build()
        .map_err(|error| FileError::new(FileErrorCode::Unknown, error.to_string(), false))?;

    let mut count = 0;
    let mut remaining = MAX_SEARCH_BYTES;
    let mut omitted = false;
    let status = walk_folder(root, cancelled, show_hidden_files, |relative_path| {
        let path = root.join(relative_path.split('/').collect::<PathBuf>());
        let Some(path_text) = path.to_str() else {
            return Continue(());
        };
        let max_bytes = match files::kind_for_path(&path) {
            Some(FileKind::Markdown) => MARKDOWN_INLINE_MAX,
            Some(FileKind::Json) => JSON_INLINE_MAX,
            Some(FileKind::Image | FileKind::Pdf) => return Continue(()),
            Some(FileKind::Text) | None => TEXT_INLINE_MAX,
        };
        let Ok(file) = asset_file::open(&path) else {
            omitted = true;
            return Continue(());
        };
        let Ok(metadata) = file.metadata() else {
            omitted = true;
            return Continue(());
        };
        if metadata.len() > max_bytes {
            omitted = true;
            return Continue(());
        }
        if remaining == 0 {
            return Break(());
        }
        if metadata.len() > remaining {
            omitted = true;
            return Continue(());
        }
        let limit = max_bytes.min(remaining);
        let mut bytes = Vec::new();
        let read = file.take(limit + 1).read_to_end(&mut bytes);
        remaining = remaining.saturating_sub(bytes.len() as u64);
        if read.is_err() || bytes.len() as u64 > limit {
            omitted = true;
            return Continue(());
        }
        let bytes = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes);
        let Ok(text) = std::str::from_utf8(bytes) else {
            return Continue(());
        };
        if bytes.contains(&0) {
            return Continue(());
        }

        let mut batch = Vec::new();
        for (index, line) in text.lines().flat_map(|line| line.split('\r')).enumerate() {
            if cancelled.load(Ordering::Relaxed) {
                return Break(());
            }
            let mut last_end = 0;
            let mut column = 0;
            for hit in matcher.find_iter(line) {
                if cancelled.load(Ordering::Relaxed) || count == MAX_RESULTS {
                    return Break(());
                }
                column += line[last_end..hit.start()].encode_utf16().count();
                let before = &line[line[..hit.start()]
                    .char_indices()
                    .rev()
                    .nth(59)
                    .map_or(0, |(index, _)| index)..hit.start()];
                let after = &line[hit.end()..];
                let after = &after[..after
                    .char_indices()
                    .nth(100)
                    .map_or(after.len(), |(index, _)| index)];
                batch.push(FolderSearchHit {
                    path: path_text.to_owned(),
                    relative_path: relative_path.to_owned(),
                    line: index + 1,
                    column,
                    before: before.to_owned(),
                    matched: hit.as_str().to_owned(),
                    after: after.to_owned(),
                });
                count += 1;
                column += hit.as_str().encode_utf16().count();
                last_end = hit.end();
                if (batch.len() == BATCH_SIZE || count == MAX_RESULTS)
                    && !publish(std::mem::take(&mut batch))
                {
                    return Break(());
                }
            }
        }
        if !batch.is_empty() && !publish(batch) {
            return Break(());
        }
        Continue(())
    })?;
    Ok(status.map(|status| FolderSearchSummary {
        truncated: status.truncated || status.skipped > 0 || omitted,
    }))
}

#[tauri::command]
pub fn begin_folder_search(
    root: String,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<String, FileError> {
    let path = Path::new(&root);
    if !path.is_absolute() || state.paths.ensure_authorized(path)? != path {
        return Err(FileError::not_authorized(&root));
    }
    Ok(state
        .folder_search
        .begin(window.label(), path.to_path_buf()))
}

#[tauri::command]
pub async fn scan_folder_search(
    id: String,
    query: String,
    show_hidden_files: bool,
    results: Channel<Vec<FolderSearchHit>>,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<Option<FolderSearchSummary>, FileError> {
    let Some(search) = state.folder_search.start(window.label(), &id) else {
        return Ok(None);
    };
    let result = tauri::async_runtime::spawn_blocking(move || {
        scan(
            &search.root,
            &query,
            &search.cancelled,
            show_hidden_files,
            |hits| results.send(hits).is_ok(),
        )
    })
    .await;
    if state
        .folder_search
        .take(window.label(), Some(&id))
        .is_none()
    {
        return Ok(None);
    }
    result.map_err(|error| FileError::new(FileErrorCode::Unknown, error.to_string(), true))?
}

#[tauri::command]
pub fn cancel_folder_search(id: String, window: WebviewWindow, state: State<'_, AppState>) {
    state.folder_search.cancel(window.label(), Some(&id));
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn searches_disk_files_under_the_selected_folder_with_utf16_columns() {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().canonicalize().unwrap();
        let root = workspace.join("notes");
        fs::create_dir_all(root.join("nested")).unwrap();
        fs::create_dir(root.join(".hidden")).unwrap();
        fs::write(workspace.join("other.md"), "key").unwrap();
        fs::write(root.join(".hidden/secret.md"), "key").unwrap();
        fs::write(root.join("image.svg"), "<svg>key</svg>").unwrap();
        fs::write(root.join("binary"), b"key\0").unwrap();
        fs::write(
            root.join("nested/notes"),
            "\u{feff}Title\r\n\r\n🍎 KEY and key\rkey\n",
        )
        .unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(workspace.join("other.md"), root.join("linked.md")).unwrap();
        let cancelled = AtomicBool::new(false);
        let mut matches = Vec::new();
        let summary = scan(&root, "key", &cancelled, false, |hits| {
            matches.extend(hits);
            true
        })
        .unwrap()
        .unwrap();
        assert!(!summary.truncated);
        let positions = matches
            .iter()
            .map(|hit| {
                (
                    hit.relative_path.as_str(),
                    hit.line,
                    hit.column,
                    hit.matched.as_str(),
                )
            })
            .collect::<Vec<_>>();
        assert_eq!(
            positions,
            [
                ("nested/notes", 3, 3, "KEY"),
                ("nested/notes", 3, 11, "key"),
                ("nested/notes", 4, 0, "key"),
            ]
        );
    }

    #[test]
    fn caps_streamed_matches_and_stops_a_cancelled_search() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        fs::write(root.join("hits.md"), "needle ".repeat(MAX_RESULTS + 1)).unwrap();
        let cancelled = AtomicBool::new(false);
        let mut count = 0;
        let summary = scan(&root, "needle", &cancelled, false, |hits| {
            count += hits.len();
            true
        })
        .unwrap()
        .unwrap();
        assert!(summary.truncated);
        assert_eq!(count, MAX_RESULTS);

        let mut count = 0;
        let summary = scan(&root, "needle", &cancelled, false, |hits| {
            count += hits.len();
            cancelled.store(true, Ordering::Relaxed);
            true
        })
        .unwrap();
        assert!(summary.is_none());
        assert_eq!(count, BATCH_SIZE);
    }
}

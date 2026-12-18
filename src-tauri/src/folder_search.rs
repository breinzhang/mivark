use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::ops::ControlFlow::{self, Break, Continue};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

use regex::{Regex, RegexBuilder};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State, WebviewWindow, ipc::Channel};

use crate::asset_file;
use crate::commands::AppState;
use crate::error::{FileError, FileErrorCode, io_error};
use crate::files::{
    self, AtomicWrite, JSON_INLINE_MAX, MARKDOWN_INLINE_MAX, TEXT_INLINE_MAX, atomic_write,
};
use crate::paths::canonicalize_lenient;
use crate::quick_open::{WalkStatus, walk_folder};
use crate::types::{Eol, FileIdentity, FileKind};

const MAX_RESULTS: usize = 500;
const MAX_SEARCH_BYTES: u64 = 256 * 1024 * 1024;
const MAX_QUERY_BYTES: usize = 1024;
const MAX_FILTER_BYTES: usize = 2048;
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

#[derive(Serialize, Deserialize)]
struct PreviewFile {
    token: String,
    count: usize,
}

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderSearchSummary {
    truncated: bool,
    count: usize,
    files: HashMap<String, PreviewFile>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderReplaceTarget {
    path: String,
    line: usize,
    column: usize,
    matched: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderReplaceFileResult {
    path: String,
    identity: FileIdentity,
    text: String,
    eol: Eol,
    has_bom: bool,
    mixed_eol: bool,
    replacements: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderReplaceSummary {
    #[serde(skip_serializing_if = "Option::is_none")]
    resume_column: Option<usize>,
    replaced_count: usize,
    file_count: usize,
    files: Vec<FolderReplaceFileResult>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

#[derive(Clone, Default)]
pub(crate) struct FolderSearchOptions {
    pub use_regex: bool,
    pub include: String,
    pub exclude: String,
}

enum PathFilter {
    Directory(String),
    Path(Regex),
    Regex(Regex),
}

impl PathFilter {
    fn is_match(&self, relative_path: &str) -> bool {
        match self {
            Self::Directory(prefix) => relative_path.starts_with(prefix),
            Self::Path(pattern) | Self::Regex(pattern) => pattern.is_match(relative_path),
        }
    }
}

fn workspace_directory(input: &str) -> Option<String> {
    let relative = input.strip_prefix("./")?;
    if !relative.is_empty() && !relative.ends_with('/') {
        return None;
    }
    let mut path = String::new();
    let mut chars = relative.chars();
    while let Some(ch) = chars.next() {
        match ch {
            '\\' => match chars.next()? {
                escaped @ ('\\' | ',' | '*' | '?') => path.push(escaped),
                _ => return None,
            },
            ',' | '*' | '?' => return None,
            _ => path.push(ch),
        }
    }
    Some(path)
}

fn split_filter_tokens(input: &str) -> Vec<&str> {
    let mut tokens = Vec::new();
    let mut start = 0;
    let mut paren = 0usize;
    let mut bracket = 0usize;
    let mut brace = 0usize;
    let mut in_slash = false;
    let mut escaped = false;
    let bytes = input.as_bytes();
    let mut index = 0;
    while index < bytes.len() {
        let ch = bytes[index];
        if escaped {
            escaped = false;
            index += 1;
            continue;
        }
        if ch == b'\\' {
            escaped = true;
            index += 1;
            continue;
        }
        if in_slash {
            if ch == b'/' && bracket == 0 {
                in_slash = false;
            } else if ch == b'[' {
                bracket += 1;
            } else if ch == b']' && bracket > 0 {
                bracket -= 1;
            }
            index += 1;
            continue;
        }
        match ch {
            b'/' if input[start..index].trim().is_empty() => {
                in_slash = true;
            }
            b'(' if bracket == 0 => paren += 1,
            b')' if bracket == 0 && paren > 0 => paren -= 1,
            b'[' => bracket += 1,
            b']' if bracket > 0 => bracket -= 1,
            b'{' if bracket == 0 => brace += 1,
            b'}' if bracket == 0 && brace > 0 => brace -= 1,
            b',' if paren == 0 && bracket == 0 && brace == 0 => {
                let token = input[start..index].trim();
                if !token.is_empty() {
                    tokens.push(token);
                }
                start = index + 1;
            }
            _ => {}
        }
        index += 1;
    }
    let tail = input[start..].trim();
    if !tail.is_empty() {
        tokens.push(tail);
    }
    tokens
}

fn parse_slash_regex(token: &str) -> Option<(String, bool)> {
    if !token.starts_with('/') || token.len() < 2 {
        return None;
    }
    let inner = token
        .strip_suffix("/i")
        .or_else(|| token.strip_suffix('/'))?;
    let body = inner.strip_prefix('/')?;
    if body.is_empty() {
        return None;
    }
    Some((body.replace("\\/", "/"), true))
}

fn has_regex_escape(token: &str) -> bool {
    let bytes = token.as_bytes();
    let mut index = 0;
    while index + 1 < bytes.len() {
        if bytes[index] == b'\\' {
            let next = bytes[index + 1];
            if matches!(
                next,
                b'.' | b'+'
                    | b'*'
                    | b'?'
                    | b'^'
                    | b'$'
                    | b'('
                    | b')'
                    | b'['
                    | b']'
                    | b'{'
                    | b'}'
                    | b'|'
            ) {
                return true;
            }
            if matches!(next, b'd' | b'D' | b'w' | b'W' | b's' | b'S' | b'b' | b'B') {
                let after = bytes.get(index + 2).copied();
                if !after.is_some_and(|ch| ch.is_ascii_alphanumeric() || ch == b'_') {
                    return true;
                }
            }
            index += 2;
            continue;
        }
        index += 1;
    }
    false
}

fn has_regex_syntax(token: &str) -> bool {
    token
        .split('/')
        .any(|part| part != ".*" && part.contains(".*"))
        || token.contains(".+")
        || token.bytes().any(|b| {
            matches!(
                b,
                b'^' | b'$' | b'(' | b')' | b'[' | b']' | b'{' | b'}' | b'+' | b'|'
            )
        })
        || has_regex_escape(token)
}

fn is_pure_glob(token: &str) -> bool {
    (token.contains('*') || token.contains('?')) && !has_regex_syntax(token)
}

fn glob_to_regex(pattern: &str) -> String {
    let normalized = pattern.replace('\\', "/");
    let trimmed = normalized
        .trim_start_matches("./")
        .trim_start_matches('/')
        .trim_end_matches('/');
    let mut body = String::new();
    let chars: Vec<char> = trimmed.chars().collect();
    let mut index = 0;
    while index < chars.len() {
        if chars[index] == '*' {
            if index + 1 < chars.len() && chars[index + 1] == '*' {
                if index + 2 < chars.len() && chars[index + 2] == '/' {
                    body.push_str("(?:.*/)?");
                    index += 3;
                } else {
                    body.push_str(".*");
                    index += 2;
                }
            } else {
                body.push_str("[^/]*");
                index += 1;
            }
        } else if chars[index] == '?' {
            body.push_str("[^/]");
            index += 1;
        } else {
            body.push_str(&regex::escape(&chars[index].to_string()));
            index += 1;
        }
    }
    if trimmed.contains('/') {
        format!("^{body}(?:/.*)?$")
    } else {
        format!("(?:^|/){body}(?:/.*)?$")
    }
}

fn compile_filter_token(token: &str, use_regex: bool) -> Result<Option<PathFilter>, FileError> {
    let compile = |pattern: &str, case_insensitive| {
        RegexBuilder::new(pattern)
            .case_insensitive(case_insensitive)
            .build()
            .map_err(|error| FileError::new(FileErrorCode::InvalidPath, error.to_string(), true))
    };
    if let Some(directory) = workspace_directory(token) {
        return Ok(Some(PathFilter::Directory(directory)));
    }
    if let Some((pattern, case_insensitive)) = parse_slash_regex(token) {
        return Ok(Some(PathFilter::Regex(compile(
            &pattern,
            case_insensitive,
        )?)));
    }
    if is_pure_glob(token) {
        return Ok(Some(PathFilter::Path(compile(
            &glob_to_regex(token),
            true,
        )?)));
    }

    let dot_path = token.split('/').any(|part| part.starts_with('.'));
    if has_regex_syntax(token) || (use_regex && !dot_path && !token.contains('\\')) {
        return Ok(Some(PathFilter::Regex(compile(token, true)?)));
    }

    let normalized = token.replace('\\', "/");
    let trimmed = normalized
        .trim_start_matches("./")
        .trim_start_matches('/')
        .trim_end_matches('/');
    if trimmed.is_empty() {
        return Ok(None);
    }
    let escaped = regex::escape(trimmed);
    let pattern = if trimmed.contains('/') {
        format!("^{escaped}(?:/|$)")
    } else {
        format!("(?:^|/){escaped}(?:/|$)")
    };
    Ok(Some(PathFilter::Path(compile(&pattern, true)?)))
}

fn parse_path_filter(input: &str, use_regex: bool) -> Result<Vec<PathFilter>, FileError> {
    let trimmed = input.trim();
    if trimmed.len() > MAX_FILTER_BYTES {
        return Err(FileError::new(
            FileErrorCode::InvalidPath,
            crate::locale::text("folderSearchFilterTooLong"),
            true,
        ));
    }
    let mut filters = Vec::new();
    for token in split_filter_tokens(trimmed) {
        if let Some(filter) = compile_filter_token(token, use_regex)? {
            filters.push(filter);
        }
    }
    Ok(filters)
}

fn build_query_matcher(query: &str, use_regex: bool) -> Result<Regex, FileError> {
    let pattern = if use_regex {
        query.to_owned()
    } else {
        regex::escape(query)
    };
    RegexBuilder::new(&pattern)
        .case_insensitive(true)
        .build()
        .map_err(|error| FileError::new(FileErrorCode::InvalidPath, error.to_string(), true))
}

fn split_lines_with_endings(text: &str) -> Vec<(&str, &str)> {
    let mut result = Vec::new();
    let bytes = text.as_bytes();
    let mut start = 0;
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'\r' => {
                let end = if index + 1 < bytes.len() && bytes[index + 1] == b'\n' {
                    index + 2
                } else {
                    index + 1
                };
                result.push((&text[start..index], &text[index..end]));
                start = end;
                index = end;
            }
            b'\n' => {
                result.push((&text[start..index], &text[index..index + 1]));
                start = index + 1;
                index += 1;
            }
            _ => {
                index += 1;
            }
        }
    }
    if start < bytes.len() {
        result.push((&text[start..], ""));
    }
    result
}

fn walk_matches(
    root: &Path,
    cancelled: &AtomicBool,
    show_hidden_files: bool,
    options: &FolderSearchOptions,
    mut file: impl FnMut(&str) -> ControlFlow<()>,
) -> Result<Option<WalkStatus>, FileError> {
    let include = parse_path_filter(&options.include, options.use_regex)?;
    let exclude = parse_path_filter(&options.exclude, options.use_regex)?;
    let descend = |path: &str| {
        if let [PathFilter::Directory(prefix)] = include.as_slice()
            && !path.starts_with(prefix)
            && !Path::new(prefix).starts_with(path)
        {
            return false;
        }
        if exclude.is_empty() {
            return true;
        }
        // A regex can match a directory name without matching its descendants.
        let directory = format!("{path}/");
        !exclude
            .iter()
            .any(|filter| !matches!(filter, PathFilter::Regex(_)) && filter.is_match(&directory))
    };
    walk_folder(root, cancelled, show_hidden_files, &descend, |path| {
        if (!include.is_empty() && !include.iter().any(|filter| filter.is_match(path)))
            || exclude.iter().any(|filter| filter.is_match(path))
        {
            return Continue(());
        }
        file(path)
    })
}

fn max_inline_bytes_for_path(path: &Path) -> Option<u64> {
    match files::kind_for_path(path) {
        Some(FileKind::Markdown) => Some(MARKDOWN_INLINE_MAX),
        Some(FileKind::Json) => Some(JSON_INLINE_MAX),
        Some(FileKind::Image | FileKind::Pdf) => None,
        Some(FileKind::Text) | None => Some(TEXT_INLINE_MAX),
    }
}

fn file_too_large(path: &Path) -> FileError {
    FileError::new(
        FileErrorCode::FileTooLarge,
        crate::locale::detail("fileTooLarge", path.display()),
        true,
    )
}

fn scan(
    root: &Path,
    query: &str,
    cancelled: &AtomicBool,
    show_hidden_files: bool,
    options: &FolderSearchOptions,
    mut publish: impl FnMut(Vec<FolderSearchHit>) -> bool,
) -> Result<Option<FolderSearchSummary>, FileError> {
    if query.is_empty() || query.len() > MAX_QUERY_BYTES || query.contains(['\r', '\n']) {
        return Ok(Some(FolderSearchSummary::default()));
    }
    let matcher = build_query_matcher(query, options.use_regex)?;

    let mut count = 0;
    let mut preview = HashMap::new();
    let mut remaining = MAX_SEARCH_BYTES;
    let mut omitted = false;
    let scan_file = |relative_path: &str| {
        let path = root.join(relative_path.split('/').collect::<PathBuf>());
        let Some(path_text) = path.to_str() else {
            return Continue(());
        };
        let Some(max_bytes) = max_inline_bytes_for_path(&path) else {
            return Continue(());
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
        let body = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes);
        let Ok(text) = std::str::from_utf8(body) else {
            return Continue(());
        };
        if bytes.contains(&0) {
            return Continue(());
        }

        let start_count = count;
        let mut batch = Vec::new();
        for (index, (line, _)) in split_lines_with_endings(text).into_iter().enumerate() {
            if cancelled.load(Ordering::Relaxed) {
                return Break(());
            }
            let mut last_end = 0;
            let mut column = 0;
            for hit in matcher.find_iter(line) {
                if hit.start() == hit.end() {
                    continue;
                }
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
        if count > start_count {
            preview.insert(
                path_text.to_owned(),
                PreviewFile {
                    token: files::sha256_hex(&bytes),
                    count: count - start_count,
                },
            );
        }
        if !batch.is_empty() && !publish(batch) {
            return Break(());
        }
        Continue(())
    };
    let status = walk_matches(root, cancelled, show_hidden_files, options, scan_file)?;
    Ok(status.map(|status| FolderSearchSummary {
        truncated: status.truncated || status.skipped > 0 || omitted,
        count,
        files: preview,
    }))
}

fn replace_in_line_all(
    line: &str,
    matcher: &Regex,
    replacement: &str,
    use_regex: bool,
    max_len: usize,
) -> Result<(String, usize), ()> {
    let mut out = String::with_capacity(line.len().min(max_len));
    let mut last_end = 0;
    let mut count = 0;
    for caps in matcher.captures_iter(line) {
        let Some(hit) = caps.get(0) else { continue };
        if hit.start() == hit.end() {
            continue;
        }
        let prefix = &line[last_end..hit.start()];
        if out.len().saturating_add(prefix.len()) > max_len {
            return Err(());
        }
        out.push_str(prefix);
        if use_regex {
            caps.expand(replacement, &mut out);
        } else {
            out.push_str(replacement);
        }
        if out.len() > max_len {
            return Err(());
        }
        last_end = hit.end();
        count += 1;
    }
    if count == 0 {
        return if line.len() > max_len {
            Err(())
        } else {
            Ok((line.to_owned(), 0))
        };
    }
    let tail = &line[last_end..];
    if out.len().saturating_add(tail.len()) > max_len {
        return Err(());
    }
    out.push_str(tail);
    Ok((out, count))
}

fn replace_in_line_target(
    line: &str,
    matcher: &Regex,
    replacement: &str,
    use_regex: bool,
    target_column: usize,
    target_matched: &str,
    max_len: usize,
) -> Result<Option<(String, usize)>, ()> {
    let mut last_end = 0;
    let mut column = 0;
    for caps in matcher.captures_iter(line) {
        let Some(hit) = caps.get(0) else { continue };
        if hit.start() == hit.end() {
            continue;
        }
        column += line[last_end..hit.start()].encode_utf16().count();
        if column == target_column && hit.as_str() == target_matched {
            let mut expanded = String::new();
            if use_regex {
                caps.expand(replacement, &mut expanded);
            } else {
                expanded.push_str(replacement);
            }
            let total = hit
                .start()
                .saturating_add(expanded.len())
                .saturating_add(line.len() - hit.end());
            if total > max_len {
                return Err(());
            }
            let mut out = String::with_capacity(total);
            out.push_str(&line[..hit.start()]);
            out.push_str(&expanded);
            out.push_str(&line[hit.end()..]);
            return Ok(Some((out, column + expanded.encode_utf16().count())));
        }
        column += hit.as_str().encode_utf16().count();
        last_end = hit.end();
    }
    Ok(None)
}

struct SearchableFile {
    original_token: String,
    has_bom: bool,
    text: String,
    max_bytes: u64,
}

fn read_searchable_text(path: &Path) -> Result<Option<SearchableFile>, FileError> {
    let Some(max_bytes) = max_inline_bytes_for_path(path) else {
        return Ok(None);
    };
    let file = asset_file::open(path).map_err(|err| io_error(&path.to_string_lossy(), &err))?;
    let metadata = file
        .metadata()
        .map_err(|err| io_error(&path.to_string_lossy(), &err))?;
    if metadata.len() > max_bytes {
        return Ok(None);
    }
    let mut bytes = Vec::new();
    file.take(max_bytes + 1)
        .read_to_end(&mut bytes)
        .map_err(|err| io_error(&path.to_string_lossy(), &err))?;
    if bytes.len() as u64 > max_bytes {
        return Ok(None);
    }
    let (has_bom, body) = match bytes.strip_prefix(b"\xef\xbb\xbf") {
        Some(rest) => (true, rest),
        None => (false, bytes.as_slice()),
    };
    if body.contains(&0) {
        return Ok(None);
    }
    let Ok(text) = std::str::from_utf8(body) else {
        return Ok(None);
    };
    let text = text.to_owned();
    let original_token = files::token_for_written(path, &bytes)?;
    Ok(Some(SearchableFile {
        original_token,
        has_bom,
        text,
        max_bytes,
    }))
}

fn verify_replace_target(root: &Path, path: &Path, original_token: &str) -> Result<(), FileError> {
    let conflict = || {
        FileError::new(
            FileErrorCode::ExternalModification,
            crate::locale::text("fileChangedOnDisk"),
            true,
        )
    };
    let canonical = canonicalize_lenient(path).map_err(|err| {
        if err.code == FileErrorCode::NotFound {
            conflict()
        } else {
            err
        }
    })?;
    if canonical != path || !canonical.starts_with(root) {
        return Err(FileError::not_authorized(&path.to_string_lossy()));
    }
    let meta = fs::symlink_metadata(path).map_err(|err| io_error(&path.to_string_lossy(), &err))?;
    if !meta.is_file() || meta.file_type().is_symlink() {
        return Err(conflict());
    }
    if files::current_token(path)? != original_token {
        return Err(conflict());
    }
    Ok(())
}

fn commit_replaced_file(
    root: &Path,
    path: &Path,
    original_token: &str,
    has_bom: bool,
    new_text: &str,
    replacements: usize,
) -> Result<FolderReplaceFileResult, FileError> {
    verify_replace_target(root, path, original_token)?;
    let mut encoded = Vec::with_capacity(new_text.len() + if has_bom { 3 } else { 0 });
    if has_bom {
        encoded.extend_from_slice(b"\xef\xbb\xbf");
    }
    encoded.extend_from_slice(new_text.as_bytes());
    atomic_write(path, &encoded, AtomicWrite::Replace, || {
        verify_replace_target(root, path, original_token)
    })?;
    let decoded = files::decode_text(&encoded)?;
    let kind = files::kind_for_path(path).unwrap_or(FileKind::Text);
    let token = files::token_for_written(path, &encoded)?;
    let identity = files::file_identity(path, kind, token)?;
    Ok(FolderReplaceFileResult {
        path: path.to_string_lossy().into_owned(),
        identity,
        text: decoded.text,
        eol: decoded.eol,
        has_bom: decoded.has_bom,
        mixed_eol: decoded.mixed_eol,
        replacements,
    })
}

fn replace_single_in_folder(
    root: &Path,
    query: &str,
    replacement: &str,
    use_regex: bool,
    target: &FolderReplaceTarget,
) -> Result<FolderReplaceSummary, FileError> {
    if query.is_empty() || query.len() > MAX_QUERY_BYTES || query.contains(['\r', '\n']) {
        return Ok(FolderReplaceSummary {
            resume_column: None,
            replaced_count: 0,
            file_count: 0,
            files: Vec::new(),
            error: None,
        });
    }
    let target_path = Path::new(&target.path);
    if !target_path.is_absolute() || !target_path.starts_with(root) {
        return Err(FileError::not_authorized(&target.path));
    }
    let matcher = build_query_matcher(query, use_regex)?;
    let Some(file) = read_searchable_text(target_path)? else {
        return Err(FileError::new(
            FileErrorCode::UnsupportedType,
            crate::locale::detail("unsupportedKindPath", target_path.display()),
            false,
        ));
    };
    let bom_len = if file.has_bom { 3 } else { 0 };
    let max_text_bytes = (file.max_bytes as usize).saturating_sub(bom_len);
    let lines = split_lines_with_endings(&file.text);
    let Some(line_index) = target.line.checked_sub(1) else {
        return Err(FileError::new(
            FileErrorCode::ExternalModification,
            crate::locale::text("folderSearchMatchChanged"),
            true,
        ));
    };
    let Some(&(line, _)) = lines.get(line_index) else {
        return Err(FileError::new(
            FileErrorCode::ExternalModification,
            crate::locale::text("folderSearchMatchChanged"),
            true,
        ));
    };
    let other_bytes = file.text.len().saturating_sub(line.len());
    let max_line_bytes = max_text_bytes.saturating_sub(other_bytes);
    let (replaced_line, resume_column) = replace_in_line_target(
        line,
        &matcher,
        replacement,
        use_regex,
        target.column,
        &target.matched,
        max_line_bytes,
    )
    .map_err(|()| file_too_large(target_path))?
    .ok_or_else(|| {
        FileError::new(
            FileErrorCode::ExternalModification,
            crate::locale::text("folderSearchMatchChanged"),
            true,
        )
    })?;
    let mut new_text = String::with_capacity(other_bytes + replaced_line.len());
    for (idx, (content, ending)) in lines.into_iter().enumerate() {
        if idx == line_index {
            new_text.push_str(&replaced_line);
        } else {
            new_text.push_str(content);
        }
        new_text.push_str(ending);
    }
    let result = commit_replaced_file(
        root,
        target_path,
        &file.original_token,
        file.has_bom,
        &new_text,
        1,
    )?;
    Ok(FolderReplaceSummary {
        resume_column: Some(resume_column),
        replaced_count: 1,
        file_count: 1,
        files: vec![result],
        error: None,
    })
}

struct PlannedReplacement {
    path: PathBuf,
    original_token: String,
    has_bom: bool,
    new_text: String,
    replacements: usize,
}

fn preview_changed() -> FileError {
    FileError::new(
        FileErrorCode::ExternalModification,
        crate::locale::text("folderSearchPreviewChanged"),
        true,
    )
}

fn replace_all_in_folder(
    root: &Path,
    query: &str,
    replacement: &str,
    show_hidden_files: bool,
    options: &FolderSearchOptions,
    dirty_paths: &HashSet<String>,
    preview: &FolderSearchSummary,
) -> Result<FolderReplaceSummary, FileError> {
    if query.is_empty() || query.len() > MAX_QUERY_BYTES || query.contains(['\r', '\n']) {
        return Ok(FolderReplaceSummary {
            resume_column: None,
            replaced_count: 0,
            file_count: 0,
            files: Vec::new(),
            error: None,
        });
    }
    let matcher = build_query_matcher(query, options.use_regex)?;

    let count = preview
        .files
        .values()
        .fold(0usize, |n, file| n.saturating_add(file.count));
    if preview.truncated || count != preview.count || count == 0 || count > MAX_RESULTS {
        return Err(FileError::new(
            FileErrorCode::InvalidPath,
            crate::locale::text("folderSearchIncomplete"),
            true,
        ));
    }
    if preview.files.keys().any(|path| dirty_paths.contains(path)) {
        return Err(FileError::new(
            FileErrorCode::ExternalModification,
            crate::locale::text("saveAffectedDocuments"),
            true,
        ));
    }
    let mut candidates = Vec::new();
    walk_matches(
        root,
        &AtomicBool::new(false),
        show_hidden_files,
        options,
        |relative_path| {
            let path = root.join(relative_path.split('/').collect::<PathBuf>());
            if let Some(expected) = path.to_str().and_then(|p| preview.files.get(p)) {
                candidates.push((path, expected));
            }
            Continue(())
        },
    )?;
    if candidates.len() != preview.files.len() {
        return Err(preview_changed());
    }

    // Verify the entire preview before the first write.
    let mut remaining_input = MAX_SEARCH_BYTES;
    let mut total_output_bytes = 0u64;
    let mut planned = Vec::new();
    for (path, expected) in candidates {
        let file = read_searchable_text(&path)?.ok_or_else(preview_changed)?;
        let bom_len = if file.has_bom { 3 } else { 0 };
        let input_len = (file.text.len() + bom_len) as u64;
        if file.original_token != expected.token || input_len > remaining_input {
            return Err(preview_changed());
        }
        remaining_input = remaining_input.saturating_sub(input_len);

        let max_text_bytes = (file.max_bytes as usize).saturating_sub(bom_len);
        let lines = split_lines_with_endings(&file.text);
        let mut file_replacements = 0usize;
        let mut new_text = String::with_capacity(file.text.len().min(max_text_bytes));
        for (content, ending) in lines {
            let line_budget = max_text_bytes
                .saturating_sub(new_text.len())
                .saturating_sub(ending.len());
            let (updated, count) = replace_in_line_all(
                content,
                &matcher,
                replacement,
                options.use_regex,
                line_budget,
            )
            .map_err(|()| file_too_large(&path))?;
            file_replacements += count;
            new_text.push_str(&updated);
            new_text.push_str(ending);
        }
        if file_replacements == 0 || file_replacements != expected.count {
            return Err(preview_changed());
        }
        let output_len = (new_text.len() + bom_len) as u64;
        total_output_bytes = total_output_bytes.saturating_add(output_len);
        if total_output_bytes > MAX_SEARCH_BYTES {
            return Err(file_too_large(&path));
        }
        planned.push(PlannedReplacement {
            path,
            original_token: file.original_token,
            has_bom: file.has_bom,
            new_text,
            replacements: file_replacements,
        });
    }

    // Phase 2: commit atomically with pre-commit path & version verification.
    // If a later write fails after earlier files succeeded, return the partial
    // results along with the error so open tabs stay synchronized.
    let mut replaced_count = 0usize;
    let mut files_out = Vec::new();
    let mut partial_error: Option<String> = None;
    for item in planned {
        match commit_replaced_file(
            root,
            &item.path,
            &item.original_token,
            item.has_bom,
            &item.new_text,
            item.replacements,
        ) {
            Ok(file_result) => {
                replaced_count += item.replacements;
                files_out.push(file_result);
            }
            Err(err) => {
                if files_out.is_empty() {
                    return Err(err);
                }
                partial_error = Some(err.message);
                break;
            }
        }
    }

    Ok(FolderReplaceSummary {
        resume_column: None,
        replaced_count,
        file_count: files_out.len(),
        files: files_out,
        error: partial_error,
    })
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

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn scan_folder_search(
    id: String,
    query: String,
    show_hidden_files: bool,
    use_regex: Option<bool>,
    include: Option<String>,
    exclude: Option<String>,
    results: Channel<Vec<FolderSearchHit>>,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<Option<FolderSearchSummary>, FileError> {
    let Some(search) = state.folder_search.start(window.label(), &id) else {
        return Ok(None);
    };
    let options = FolderSearchOptions {
        use_regex: use_regex.unwrap_or(false),
        include: include.unwrap_or_default(),
        exclude: exclude.unwrap_or_default(),
    };
    let result = tauri::async_runtime::spawn_blocking(move || {
        scan(
            &search.root,
            &query,
            &search.cancelled,
            show_hidden_files,
            &options,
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

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn replace_folder_search(
    root: String,
    query: String,
    replacement: String,
    show_hidden_files: bool,
    use_regex: Option<bool>,
    include: Option<String>,
    exclude: Option<String>,
    target: Option<FolderReplaceTarget>,
    preview: Option<FolderSearchSummary>,
    dirty_paths: Option<Vec<String>>,
    app: AppHandle,
) -> Result<FolderReplaceSummary, FileError> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let _lock = state
            .workspace_files
            .lock()
            .expect("workspace files poisoned");
        let root_path = Path::new(&root);
        if !root_path.is_absolute() || state.paths.ensure_authorized(root_path)? != root_path {
            return Err(FileError::not_authorized(&root));
        }
        if let Some(target) = target {
            let target_path = Path::new(&target.path);
            let canonical = state.paths.ensure_authorized(target_path)?;
            if canonical != target_path || !canonical.starts_with(root_path) {
                return Err(FileError::not_authorized(&target.path));
            }
            return replace_single_in_folder(
                root_path,
                &query,
                &replacement,
                use_regex.unwrap_or(false),
                &target,
            );
        }
        let options = FolderSearchOptions {
            use_regex: use_regex.unwrap_or(false),
            include: include.unwrap_or_default(),
            exclude: exclude.unwrap_or_default(),
        };
        let dirty: HashSet<String> = dirty_paths.unwrap_or_default().into_iter().collect();
        replace_all_in_folder(
            root_path,
            &query,
            &replacement,
            show_hidden_files,
            &options,
            &dirty,
            &preview.ok_or_else(preview_changed)?,
        )
    })
    .await
    .map_err(|error| FileError::new(FileErrorCode::Unknown, error.to_string(), true))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn preview(
        root: &Path,
        query: &str,
        hidden: bool,
        options: &FolderSearchOptions,
    ) -> FolderSearchSummary {
        scan(
            root,
            query,
            &AtomicBool::new(false),
            hidden,
            options,
            |_| true,
        )
        .unwrap()
        .unwrap()
    }

    fn search_then_replace(
        root: &Path,
        query: &str,
        replacement: &str,
        hidden: bool,
        options: &FolderSearchOptions,
        dirty: &HashSet<String>,
    ) -> Result<FolderReplaceSummary, FileError> {
        let summary = preview(root, query, hidden, options);
        replace_all_in_folder(root, query, replacement, hidden, options, dirty, &summary)
    }

    #[test]
    fn searches_disk_files_under_the_selected_folder_with_utf16_columns() {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().canonicalize().unwrap();
        let root = workspace.join("notes");
        fs::create_dir_all(root.join("nested")).unwrap();
        fs::write(workspace.join("other.md"), "key").unwrap();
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
        let summary = scan(
            &root,
            "key",
            &cancelled,
            false,
            &FolderSearchOptions::default(),
            |hits| {
                matches.extend(hits);
                true
            },
        )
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
    fn searches_hidden_directories_and_replaces_only_in_the_included_folder() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        for dir in ["notes/.drafts/.old", "other/notes", "notes-v2"] {
            fs::create_dir_all(root.join(dir)).unwrap();
            fs::write(root.join(dir).join("note.md"), "needle").unwrap();
        }
        fs::write(root.join("notes/.drafts/.DS_Store"), "needle").unwrap();
        let search = |options: &FolderSearchOptions, show_hidden| {
            let mut paths = Vec::new();
            scan(
                &root,
                "needle",
                &AtomicBool::new(false),
                show_hidden,
                options,
                |hits| {
                    paths.extend(hits.into_iter().map(|hit| hit.relative_path));
                    true
                },
            )
            .unwrap();
            paths.sort();
            paths
        };
        let all = FolderSearchOptions::default();
        assert_eq!(
            search(&all, true),
            [
                "notes-v2/note.md",
                "notes/.drafts/.old/note.md",
                "other/notes/note.md"
            ]
        );
        let scoped = FolderSearchOptions {
            include: "./notes/".into(),
            use_regex: true,
            ..Default::default()
        };
        assert_eq!(search(&scoped, false), ["notes/.drafts/.old/note.md"]);
        let summary =
            search_then_replace(&root, "needle", "done", false, &scoped, &HashSet::new()).unwrap();
        assert_eq!(summary.replaced_count, 1);
        assert_eq!(
            search(&all, true),
            ["notes-v2/note.md", "other/notes/note.md"]
        );
    }

    #[test]
    fn excludes_hidden_directories_without_matching_similar_names() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        for dir in [
            ".cache",
            "docs/.cache/nested",
            "docs/.cache-old",
            "docs/xcache",
            "docs/.drafts",
        ] {
            fs::create_dir_all(root.join(dir)).unwrap();
            fs::write(root.join(dir).join("a.md"), "needle").unwrap();
        }
        let search = |exclude: &str, use_regex: bool| {
            let mut hits = Vec::new();
            let options = FolderSearchOptions {
                exclude: exclude.into(),
                use_regex,
                ..Default::default()
            };
            let summary = scan(
                &root,
                "needle",
                &AtomicBool::new(false),
                true,
                &options,
                |batch| {
                    hits.extend(batch.into_iter().map(|hit| hit.relative_path));
                    true
                },
            )
            .unwrap()
            .unwrap();
            assert!(!summary.truncated);
            hits.sort();
            hits
        };
        let visible = [
            "docs/.cache-old/a.md",
            "docs/.drafts/a.md",
            "docs/xcache/a.md",
        ];
        for rule in [".cache", ".cache/", "**/.cache/**", r"/(^|\/)\.cache\//"] {
            for regex in [false, true] {
                assert_eq!(
                    search(rule, regex),
                    visible,
                    "exclude={rule}, regex={regex}"
                );
            }
        }
        assert_eq!(search("./.cache/", false).len(), 4);
        assert_eq!(
            search("./.cache/, .drafts", false),
            [
                "docs/.cache-old/a.md",
                "docs/.cache/nested/a.md",
                "docs/xcache/a.md"
            ]
        );
        assert_eq!(search("**/.*/**", false), ["docs/xcache/a.md"]);
        let options = FolderSearchOptions {
            include: "./docs/".into(),
            exclude: ".cache, .drafts".into(),
            ..Default::default()
        };
        let summary =
            search_then_replace(&root, "needle", "done", true, &options, &HashSet::new()).unwrap();
        assert_eq!(summary.replaced_count, 2);
        assert_eq!(
            search("", false),
            [
                ".cache/a.md",
                "docs/.cache/nested/a.md",
                "docs/.drafts/a.md"
            ]
        );
    }

    #[test]
    fn batch_replacement_checks_the_entire_preview_and_ignores_new_files() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let first = root.join("first.md");
        let second = root.join("second.txt");
        let added = root.join("created.txt");
        fs::write(&first, "before key").unwrap();
        fs::write(&second, "key").unwrap();
        let options = FolderSearchOptions::default();
        let snapshot = preview(&root, "key", false, &options);
        let replace = || {
            replace_all_in_folder(
                &root,
                "key",
                "done",
                false,
                &options,
                &HashSet::new(),
                &snapshot,
            )
        };
        fs::write(&added, "key").unwrap();
        for updated in ["KEY", "key key", "no matches"] {
            fs::write(&second, updated).unwrap();
            assert_eq!(
                replace().unwrap_err().code,
                FileErrorCode::ExternalModification
            );
            assert_eq!(fs::read_to_string(&first).unwrap(), "before key");
            assert_eq!(fs::read_to_string(&second).unwrap(), updated);
        }
        fs::rename(&second, root.join("renamed.txt")).unwrap();
        assert_eq!(
            replace().unwrap_err().code,
            FileErrorCode::ExternalModification
        );
        assert_eq!(fs::read_to_string(&first).unwrap(), "before key");
        fs::write(&second, "key").unwrap();
        let result = replace().unwrap();
        assert_eq!((result.replaced_count, result.file_count), (2, 2));
        assert_eq!(fs::read_to_string(&added).unwrap(), "key");
    }

    #[test]
    fn incomplete_preview_never_allows_batch_replacement_even_with_an_unrelated_draft() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let first = root.join("first.txt");
        let more = root.join("more.txt");
        let other = root.join("excluded.txt");
        let options = FolderSearchOptions {
            exclude: "excluded.txt".into(),
            ..Default::default()
        };
        fs::write(&first, "key").unwrap();
        fs::write(&more, "key ".repeat(MAX_RESULTS)).unwrap();
        fs::write(&other, "key").unwrap();
        let dirty = HashSet::from([other.to_string_lossy().into_owned()]);
        let snapshot = preview(&root, "key", false, &options);
        assert!(snapshot.truncated);
        let err = replace_all_in_folder(&root, "key", "done", false, &options, &dirty, &snapshot)
            .unwrap_err();
        assert_eq!(err.message, crate::locale::text("folderSearchIncomplete"));
        assert_eq!(fs::read_to_string(&first).unwrap(), "key");
        assert_eq!(
            fs::read_to_string(&more).unwrap(),
            "key ".repeat(MAX_RESULTS)
        );
        fs::write(&more, "key ".repeat(MAX_RESULTS - 1)).unwrap();
        let result = search_then_replace(&root, "key", "done", false, &options, &dirty).unwrap();
        assert_eq!(result.replaced_count, MAX_RESULTS);
        assert_eq!(fs::read_to_string(&other).unwrap(), "key");
    }

    #[test]
    fn single_replace_resumes_after_expanded_text_in_utf16_columns() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let path = root.join("notes.md");
        fs::write(&path, "🍎keykey").unwrap();
        let target = FolderReplaceTarget {
            path: path.to_string_lossy().into_owned(),
            line: 1,
            column: 2,
            matched: "key".into(),
        };
        let first = replace_single_in_folder(&root, "(key)", "$1🍇$1", true, &target).unwrap();
        assert_eq!(first.resume_column, Some(10));
        let second = replace_single_in_folder(
            &root,
            "key",
            "",
            false,
            &FolderReplaceTarget {
                column: first.resume_column.unwrap(),
                ..target
            },
        )
        .unwrap();
        assert_eq!(second.resume_column, Some(10));
        assert_eq!(fs::read_to_string(&path).unwrap(), "🍎key🍇key");
    }

    #[test]
    fn caps_streamed_matches_and_stops_a_cancelled_search() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        fs::write(root.join("hits.md"), "needle ".repeat(MAX_RESULTS + 1)).unwrap();
        let cancelled = AtomicBool::new(false);
        let mut count = 0;
        let summary = scan(
            &root,
            "needle",
            &cancelled,
            false,
            &FolderSearchOptions::default(),
            |hits| {
                count += hits.len();
                true
            },
        )
        .unwrap()
        .unwrap();
        assert!(summary.truncated);
        assert_eq!(count, MAX_RESULTS);

        let mut count = 0;
        let summary = scan(
            &root,
            "needle",
            &cancelled,
            false,
            &FolderSearchOptions::default(),
            |hits| {
                count += hits.len();
                cancelled.store(true, Ordering::Relaxed);
                true
            },
        )
        .unwrap();
        assert!(summary.is_none());
        assert_eq!(count, BATCH_SIZE);
    }

    #[test]
    fn filters_by_include_and_exclude_paths_globs_windows_paths_and_regex() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        fs::create_dir_all(root.join("src/nested")).unwrap();
        fs::create_dir_all(root.join("docs")).unwrap();
        fs::write(root.join("src/app.ts"), "target 123\n").unwrap();
        fs::write(root.join("src/nested/util.ts"), "target 456\n").unwrap();
        fs::write(root.join("src/app.test.ts"), "target 789\n").unwrap();
        fs::write(root.join("docs/guide.md"), "target 000\n").unwrap();

        let run = |query: &str, options: FolderSearchOptions| {
            let cancelled = AtomicBool::new(false);
            let mut hits = Vec::new();
            scan(&root, query, &cancelled, false, &options, |batch| {
                hits.extend(batch);
                true
            })
            .unwrap()
            .unwrap();
            hits.into_iter()
                .map(|hit| (hit.relative_path, hit.matched))
                .collect::<Vec<_>>()
        };

        let mut ts_only = run(
            r"target \d+",
            FolderSearchOptions {
                use_regex: true,
                include: "*.ts".into(),
                exclude: "*.test.ts".into(),
            },
        );
        ts_only.sort();
        assert_eq!(
            ts_only,
            vec![
                ("src/app.ts".into(), "target 123".into()),
                ("src/nested/util.ts".into(), "target 456".into()),
            ]
        );

        let regex_filter = run(
            "target",
            FolderSearchOptions {
                use_regex: false,
                include: r"^src/.*\.ts$".into(),
                exclude: r"/nested|\.test\./".into(),
            },
        );
        assert_eq!(regex_filter, vec![("src/app.ts".into(), "target".into())]);

        let windows_path = run(
            "target",
            FolderSearchOptions {
                use_regex: true,
                include: r"src\nested\util.ts".into(),
                exclude: String::new(),
            },
        );
        assert_eq!(
            windows_path,
            vec![("src/nested/util.ts".into(), "target".into())]
        );

        let windows_dir = run(
            "target",
            FolderSearchOptions {
                use_regex: false,
                include: r"src\nested".into(),
                exclude: String::new(),
            },
        );
        assert_eq!(
            windows_dir,
            vec![("src/nested/util.ts".into(), "target".into())]
        );

        let dir_filter = run(
            "target",
            FolderSearchOptions {
                use_regex: false,
                include: "docs".into(),
                exclude: String::new(),
            },
        );
        assert_eq!(dir_filter, vec![("docs/guide.md".into(), "target".into())]);
    }

    #[test]
    fn replaces_single_and_all_matches_preserving_bom_eol_and_regex_captures() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let first = root.join("first.md");
        let second = root.join("second.txt");
        fs::write(&first, b"\xef\xbb\xbfitem-1 and item-2\r\nitem-3\r\n").unwrap();
        fs::write(&second, "item-4\n").unwrap();

        let single = replace_single_in_folder(
            &root,
            r"item-(\d+)",
            "num_$1",
            true,
            &FolderReplaceTarget {
                path: first.to_string_lossy().into_owned(),
                line: 1,
                column: 11,
                matched: "item-2".into(),
            },
        )
        .unwrap();
        assert_eq!(single.replaced_count, 1);
        assert_eq!(single.file_count, 1);
        assert!(single.error.is_none());
        assert_eq!(
            fs::read(&first).unwrap(),
            b"\xef\xbb\xbfitem-1 and num_2\r\nitem-3\r\n"
        );

        let dirty = HashSet::from([first.to_string_lossy().into_owned()]);
        let blocked = search_then_replace(
            &root,
            r"item-(\d+)",
            "[$1]",
            false,
            &FolderSearchOptions {
                use_regex: true,
                include: String::new(),
                exclude: "*.txt".into(),
            },
            &dirty,
        )
        .unwrap_err();
        assert_eq!(blocked.code, FileErrorCode::ExternalModification);
        assert_eq!(
            fs::read(&first).unwrap(),
            b"\xef\xbb\xbfitem-1 and num_2\r\nitem-3\r\n"
        );

        let all = search_then_replace(
            &root,
            r"item-(\d+)",
            "[$1]",
            false,
            &FolderSearchOptions {
                use_regex: true,
                include: String::new(),
                exclude: "*.txt".into(),
            },
            &HashSet::new(),
        )
        .unwrap();
        assert_eq!(all.replaced_count, 2);
        assert_eq!(all.file_count, 1);
        assert!(all.error.is_none());
        assert_eq!(
            fs::read(&first).unwrap(),
            b"\xef\xbb\xbf[1] and num_2\r\n[3]\r\n"
        );
        assert_eq!(fs::read_to_string(&second).unwrap(), "item-4\n");
    }

    #[test]
    fn enforces_output_size_budget_and_rejects_external_modification_before_commit() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let big = root.join("expand.md");
        fs::write(&big, "a".repeat(500)).unwrap();
        let huge_replacement = "x".repeat(11_000);
        let err = search_then_replace(
            &root,
            "a",
            &huge_replacement,
            false,
            &FolderSearchOptions::default(),
            &HashSet::new(),
        )
        .unwrap_err();
        assert_eq!(err.code, FileErrorCode::FileTooLarge);
        assert_eq!(fs::read(&big).unwrap().len(), 500);

        let verified = root.join("verified.md");
        fs::write(&verified, "before").unwrap();
        let token = files::current_token(&verified).unwrap();
        fs::write(&verified, "external edit").unwrap();
        let conflict = verify_replace_target(&root, &verified, &token).unwrap_err();
        assert_eq!(conflict.code, FileErrorCode::ExternalModification);
    }

    #[test]
    fn rejects_invalid_regex_in_query_or_filters() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        fs::write(root.join("a.md"), "hello").unwrap();
        let cancelled = AtomicBool::new(false);
        assert!(
            scan(
                &root,
                "[unclosed",
                &cancelled,
                false,
                &FolderSearchOptions {
                    use_regex: true,
                    include: String::new(),
                    exclude: String::new(),
                },
                |_| true,
            )
            .is_err()
        );
        assert!(
            scan(
                &root,
                "hello",
                &cancelled,
                false,
                &FolderSearchOptions {
                    use_regex: false,
                    include: "/[unclosed/".into(),
                    exclude: String::new(),
                },
                |_| true,
            )
            .is_err()
        );
    }
}

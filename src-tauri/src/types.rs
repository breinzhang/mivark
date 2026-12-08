use serde::{Deserialize, Serialize};

/// Canonical type shapes for the Tauri command surface. The frontend mirrors
/// these in src/shared/types.ts; keep both in sync (04-INTERFACES-AND-DATA.md).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FileKind {
    Markdown,
    Json,
    Text,
    Image,
    Pdf,
}

impl FileKind {
    pub fn is_text(self) -> bool {
        matches!(self, Self::Markdown | Self::Json | Self::Text)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Eol {
    Lf,
    Crlf,
}

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum OpenSource {
    Launch,
    Drop,
}

#[derive(Debug, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum OpenItem {
    File {
        path: String,
    },
    Folder {
        path: String,
    },
    Error {
        path: String,
        error: crate::error::FileError,
    },
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenBatch {
    pub source: OpenSource,
    pub items: Vec<OpenItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileIdentity {
    pub path: String,
    pub display_name: String,
    pub kind: FileKind,
    /// Opaque version token: hex SHA-256 of the file bytes ("missing" for a
    /// path that does not exist yet, so new-file saves can still conflict-check).
    pub file_token: String,
    /// File-system identity across renames, independent of the content version.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_key: Option<String>,
    pub size_bytes: u64,
    pub modified_at_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenResult {
    pub identity: FileIdentity,
    pub kind: FileKind,
    pub eol: Option<Eol>,
    pub has_bom: Option<bool>,
    pub mixed_eol: Option<bool>,
    /// Present unless the file exceeds the inline-text threshold for its kind.
    pub text: Option<String>,
    pub paged: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PageResult {
    pub text: String,
    pub next_byte_offset: u64,
    pub eof: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveResult {
    pub identity: FileIdentity,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum OverwritePolicy {
    FailIfExists,
    Overwrite { expected_token: String },
}

#[derive(Debug, Clone, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum SaveAsResult {
    Saved { identity: FileIdentity },
    // A missing token means there is no regular file at the selected path
    // that may be offered for replacement.
    Conflict { target_token: Option<String> },
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AssetInfo {
    pub asset_id: String,
    pub mime: String,
    pub size_bytes: u64,
}

/// Explorer listing entry (user report 2026-11-03: workspace directory
/// management). `file_kind` is None for directories and unknown extensions.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub file_kind: Option<FileKind>,
    pub size_bytes: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirListing {
    pub path: String,
    pub entries: Vec<DirEntry>,
    pub truncated: bool,
}

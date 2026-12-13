use std::fmt;
use std::path::{Component, Path, PathBuf};
use std::str::FromStr;

use serde::{Deserialize, Serialize};
use unicode_normalization::UnicodeNormalization;

use crate::error::{FileError, FileErrorCode};

/// True when a single path segment is a name Windows can store, whatever the
/// platform Mivark runs on.
pub fn is_valid_windows_name(name: &str) -> bool {
    if name.is_empty() || name.ends_with([' ', '.']) {
        return false;
    }
    if name.contains([':', '*', '?', '"', '<', '>', '|']) {
        return false;
    }
    let stem = name
        .split('.')
        .next()
        .unwrap_or_default()
        .to_ascii_uppercase();
    let stem = stem.as_str();
    !matches!(
        stem,
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

/// A project-relative path: `/`-separated, Unicode NFC, with normalized
/// segments only and no name Windows cannot store.
#[derive(Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
pub struct RelPath(String);

impl RelPath {
    #[allow(dead_code, reason = "Wired in M1-B")]
    pub fn from_local(root: &Path, abs: &Path) -> Result<Self, FileError> {
        let rel = abs
            .strip_prefix(root)
            .map_err(|_| invalid("path escapes the project root"))?;
        Self::from_components(rel.components())
    }

    #[allow(dead_code, reason = "Wired in M1-B")]
    pub fn from_remote(key: &str) -> Result<Self, FileError> {
        if key.is_empty()
            || key.contains(['\\', '\0'])
            || key.starts_with('/')
            || key.ends_with('/')
        {
            return Err(invalid("remote path is not a normalized file path"));
        }
        let mut segments = Vec::new();
        for raw in key.split('/') {
            Self::push_segment(&mut segments, raw)?;
        }
        Ok(Self(segments.join("/")))
    }

    fn from_components<'a>(
        components: impl IntoIterator<Item = Component<'a>>,
    ) -> Result<Self, FileError> {
        let mut segments = Vec::new();
        for component in components {
            let Component::Normal(segment) = component else {
                return Err(invalid("path contains an empty, current or parent segment"));
            };
            let segment = segment
                .to_str()
                .ok_or_else(|| invalid("path is not valid UTF-8"))?;
            Self::push_segment(&mut segments, segment)?;
        }
        if segments.is_empty() {
            return Err(invalid("path is empty"));
        }
        Ok(Self(segments.join("/")))
    }

    fn push_segment(segments: &mut Vec<String>, raw: &str) -> Result<(), FileError> {
        if raw.is_empty() || raw == "." {
            // Path::components() drops `.` and empty segments silently, so the
            // caller's separators are checked before it normalizes them away.
            return Err(invalid("path contains an empty or current segment"));
        }
        let segment = raw.nfc().collect::<String>();
        if !is_valid_windows_name(&segment) {
            return Err(invalid("path contains a name Windows cannot store"));
        }
        segments.push(segment);
        Ok(())
    }

    #[allow(dead_code, reason = "Wired in M1-B")]
    pub fn to_local(&self, root: &Path) -> PathBuf {
        let mut path = root.to_path_buf();
        for segment in self.0.split('/') {
            path.push(segment);
        }
        path
    }

    #[allow(dead_code, reason = "Wired in M1-B")]
    pub fn case_key(&self) -> String {
        self.0
            .nfd()
            .flat_map(char::to_lowercase)
            .collect::<String>()
            .nfc()
            .collect()
    }

    #[allow(dead_code, reason = "Wired in M1-B")]
    pub fn as_str(&self) -> &str {
        &self.0
    }

    /// The project root, which is not a synced path itself. It names the
    /// directory that holds the root-level rule files.
    #[allow(dead_code, reason = "Wired in M1-B")]
    pub fn root() -> Self {
        Self(String::new())
    }

    pub fn is_root(&self) -> bool {
        self.0.is_empty()
    }

    #[allow(dead_code, reason = "Wired in M1-B")]
    pub fn file_name(&self) -> &str {
        self.0.rsplit('/').next().unwrap_or_default()
    }

    #[allow(dead_code, reason = "Wired in M1-B")]
    pub fn parent(&self) -> Self {
        match self.0.rsplit_once('/') {
            Some((parent, _)) => Self(parent.to_string()),
            None => Self::root(),
        }
    }

    /// This path and every directory above it, ending with the project root.
    #[allow(dead_code, reason = "Wired in M1-B")]
    pub fn ancestors(&self) -> impl Iterator<Item = Self> {
        let mut current = Some(self.clone());
        std::iter::from_fn(move || {
            let path = current.take()?;
            if !path.is_root() {
                current = Some(path.parent());
            }
            Some(path)
        })
    }
}

impl fmt::Debug for RelPath {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{:?}", self.0)
    }
}

impl FromStr for RelPath {
    type Err = FileError;

    fn from_str(key: &str) -> Result<Self, Self::Err> {
        Self::from_remote(key)
    }
}

impl<'de> Deserialize<'de> for RelPath {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let key = String::deserialize(deserializer)?;
        key.parse().map_err(serde::de::Error::custom)
    }
}

fn invalid(message: &str) -> FileError {
    FileError::new(FileErrorCode::InvalidPath, message, false)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn local(root: &Path, abs: &str) -> Result<RelPath, FileError> {
        RelPath::from_local(root, &root.join(abs))
    }

    #[test]
    fn nfd_input_is_normalized_to_nfc() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let nfd = "cafe\u{301}.md";
        let rel = local(root, nfd).unwrap();
        assert_eq!(rel.as_str(), "café.md");
        assert!(rel.as_str().nfc().eq(rel.as_str().chars()));
        let remote = RelPath::from_remote("dir/cafe\u{301}.md").unwrap();
        assert_eq!(remote.as_str(), "dir/café.md");
    }

    #[test]
    fn parent_current_and_empty_segments_are_rejected() {
        for key in ["..", "a/../b", ".", "a/./b", "", "a//b", "/a", "a/"] {
            assert!(RelPath::from_remote(key).is_err(), "{key:?}");
        }
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        assert!(local(root, "a/../b").is_err());
        assert!(local(root, ".").is_err());
    }

    #[test]
    fn backslash_and_nul_are_rejected() {
        assert!(RelPath::from_remote("a\\b").is_err());
        assert!(RelPath::from_remote("a\u{0}b").is_err());
    }

    #[test]
    fn paths_outside_the_root_are_rejected() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        assert!(RelPath::from_local(root, &root.join("..").join("x")).is_err());
    }

    #[test]
    fn windows_reserved_names_and_characters_are_rejected_on_every_platform() {
        for name in [
            "CON",
            "nul.txt",
            "Aux",
            "com1",
            "LPT9.log",
            "a:b",
            "a?b",
            "a*b",
            "a\"b",
            "a<b",
            "a>b",
            "a|b",
            "trailing.",
            "trailing ",
            "",
        ] {
            assert!(!is_valid_windows_name(name), "{name:?}");
        }
        assert!(RelPath::from_remote("docs/NUL").is_err());
        assert!(RelPath::from_remote("a./b").is_err());
        for name in [
            "notes.md",
            "CONSOLE",
            "COM10",
            "console.txt",
            "a.b.c",
            "nuls",
            "auxiliary",
        ] {
            assert!(is_valid_windows_name(name), "{name:?}");
        }
        for name in ["nul", "aux.txt", "con.md"] {
            assert!(RelPath::from_remote(name).is_err(), "{name:?}");
        }
    }

    #[test]
    fn to_local_joins_the_root_and_each_segment() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let rel = RelPath::from_remote("docs/intro.md").unwrap();
        assert_eq!(rel.to_local(root), root.join("docs").join("intro.md"));
        assert_eq!(local(root, "docs/intro.md").unwrap(), rel);
    }

    #[test]
    fn case_key_lowercases_and_normalizes() {
        let upper = RelPath::from_remote("Docs/README.md").unwrap();
        let lower = RelPath::from_remote("docs/readme.md").unwrap();
        assert_eq!(upper.case_key(), lower.case_key());
        let nfd = RelPath::from_remote("cafe\u{301}.md").unwrap();
        assert_eq!(nfd.case_key(), "café.md");
    }

    #[test]
    fn ordering_and_hashing_use_the_normalized_form() {
        let a = RelPath::from_remote("a.md").unwrap();
        let b = RelPath::from_remote("b.md").unwrap();
        assert!(a < b);
        let set = std::collections::BTreeSet::from([a.clone(), b, a.clone()]);
        assert_eq!(set.len(), 2);
    }

    #[test]
    fn json_round_trip_validates_on_deserialize() {
        let ok: RelPath = serde_json::from_str("\"docs/a.md\"").unwrap();
        assert_eq!(ok.as_str(), "docs/a.md");
        assert!(serde_json::from_str::<RelPath>("\"../escape\"").is_err());
        assert!(serde_json::from_str::<RelPath>("\"/abs\"").is_err());
    }

    #[test]
    fn deserialization_of_the_nfd_form_yields_nfc() {
        let rel: RelPath = serde_json::from_str("\"cafe\u{301}.md\"").unwrap();
        assert_eq!(rel.as_str(), "café.md");
    }

    #[test]
    fn root_is_empty_and_has_no_parent() {
        let root = RelPath::root();
        assert!(root.is_root());
        assert_eq!(root.as_str(), "");
        assert_eq!(root.file_name(), "");
        assert!(root.parent().is_root());
        assert_eq!(root.ancestors().count(), 1);
    }

    #[test]
    fn file_name_and_parent_follow_the_segments() {
        let rel = RelPath::from_remote("docs/guide/intro.md").unwrap();
        assert_eq!(rel.file_name(), "intro.md");
        assert_eq!(rel.parent().as_str(), "docs/guide");
        let top = RelPath::from_remote("a.md").unwrap();
        assert_eq!(top.parent(), RelPath::root());
    }

    #[test]
    fn ancestors_start_at_the_path_and_end_at_the_root() {
        let rel = RelPath::from_remote("a/b/c.md").unwrap();
        let paths: Vec<String> = rel.ancestors().map(|p| p.as_str().to_owned()).collect();
        assert_eq!(paths, ["a/b/c.md", "a/b", "a", ""]);
    }
}

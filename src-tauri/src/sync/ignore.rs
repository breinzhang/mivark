use std::collections::BTreeMap;
use std::path::Path;

use ignore::gitignore::{Gitignore, GitignoreBuilder};
use ignore::{Match, Walk, WalkBuilder};
use std::io::{BufRead, BufReader};

use super::relpath::RelPath;
use crate::error::{FileError, FileErrorCode, io_error};
use crate::files::{AtomicWrite, atomic_write};

pub const IGNORE_FILE: &str = ".mivarkignore";

fn fixed_rules() -> Vec<String> {
    BUILTIN_NAMES
        .iter()
        .map(|name| name.to_string())
        .chain(BUILTIN_PREFIXES.iter().map(|prefix| format!("{prefix}*")))
        .collect()
}

fn template() -> String {
    format!(
        "# Mivark sync ignore rules (gitignore syntax)\n.git/\nnode_modules/\n{}\n",
        fixed_rules().join("\n")
    )
}

const BUILTIN_NAMES: &[&str] = &[".DS_Store", "Thumbs.db", "desktop.ini"];

const BUILTIN_PREFIXES: &[&str] = &["._", ".mivark-sync-tmp-", ".mivark-tmp-"];

fn is_builtin(name: &str) -> bool {
    BUILTIN_NAMES.contains(&name)
        || BUILTIN_PREFIXES
            .iter()
            .any(|prefix| name.starts_with(prefix))
}

/// The `.mivarkignore` layers of one project, judged the way the `ignore`
/// crate judges a walk: the deepest rule file that mentions a path decides.
pub struct IgnoreRules {
    layers: BTreeMap<RelPath, Gitignore>,
}

impl IgnoreRules {
    pub fn load(root: &Path) -> Self {
        let mut rules = if !root.join(IGNORE_FILE).is_file() {
            Self::with_default_template()
        } else {
            Self {
                layers: BTreeMap::new(),
            }
        };
        let mut dirs = walkdir::WalkDir::new(root)
            .follow_root_links(false)
            .into_iter();
        while let Some(entry) = dirs.next() {
            let Ok(entry) = entry else { continue };
            if !entry.file_type().is_dir() {
                continue;
            }
            let dir = if entry.depth() == 0 {
                RelPath::root()
            } else {
                let Ok(dir) = RelPath::from_local(root, entry.path()) else {
                    dirs.skip_current_dir();
                    continue;
                };
                if rules.is_ignored(&dir, true) {
                    dirs.skip_current_dir();
                    continue;
                }
                dir
            };
            if let Some(layer) = layer(entry.path(), &dir) {
                rules.layers.insert(dir, layer);
            }
        }
        rules
    }

    /// Built-in exclusions are decided first, so no `!` rule can cancel them.
    pub fn is_ignored(&self, rel: &RelPath, is_dir: bool) -> bool {
        if rel.is_root() {
            return false;
        }
        if is_builtin(rel.file_name()) {
            return true;
        }
        self.matched(rel, is_dir).is_ignore()
    }

    /// Judges a path the way the walk does: the walk never descends into an
    /// ignored directory, so a `!` rule cannot bring back what lies below one.
    pub fn is_ignored_path(&self, rel: &RelPath, is_dir: bool) -> bool {
        let below_ignored_dir = rel
            .ancestors()
            .skip(1)
            .any(|dir| self.is_ignored(&dir, true));
        below_ignored_dir || self.is_ignored(rel, is_dir)
    }

    /// The first match wins, and the rule files are asked from the deepest
    /// directory upwards. A directory is never judged by the rule file it
    /// contains itself, exactly as the crate walks.
    fn matched(&self, rel: &RelPath, is_dir: bool) -> Match<()> {
        let path = rel.as_str();
        let scope = if is_dir { rel.parent() } else { rel.clone() };
        for dir in scope.ancestors() {
            let Some(rules) = self.layers.get(&dir) else {
                continue;
            };
            let matched = rules.matched(path, is_dir);
            if !matched.is_none() {
                return matched.map(|_| ());
            }
        }
        Match::None
    }

    pub fn with_default_template() -> Self {
        let mut builder = GitignoreBuilder::new("");
        for line in template().lines() {
            let _ = builder.add_line(None, line);
        }
        let rules = builder.build().unwrap_or_else(|_| Gitignore::empty());
        Self {
            layers: BTreeMap::from([(RelPath::root(), rules)]),
        }
    }
}

fn open_rules(path: &Path) -> std::io::Result<std::fs::File> {
    if !path.symlink_metadata()?.is_file() {
        return Err(std::io::Error::other("expected a regular rule file"));
    }
    let mut open = std::fs::OpenOptions::new();
    open.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        open.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        open.custom_flags(0x00200000); // FILE_FLAG_OPEN_REPARSE_POINT
    }
    let file = open.open(path)?;
    if !file.metadata()?.is_file() {
        return Err(std::io::Error::other("expected a regular rule file"));
    }
    Ok(file)
}

#[derive(serde::Serialize)]
pub struct RuleSettings {
    text: String,
    exists: bool,
    fixed: Vec<String>,
}

pub fn read_settings(root: &Path) -> Result<RuleSettings, FileError> {
    use std::io::Read;
    let path = root.join(IGNORE_FILE);
    let mut text = String::new();
    let exists = match open_rules(&path) {
        Ok(file) => {
            file.take(1024 * 1024 + 1)
                .read_to_string(&mut text)
                .map_err(|e| io_error(&path.to_string_lossy(), &e))?;
            check_size(&text)?;
            true
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            text = template();
            false
        }
        Err(e) => return Err(io_error(&path.to_string_lossy(), &e)),
    };
    Ok(RuleSettings {
        text,
        exists,
        fixed: fixed_rules(),
    })
}

fn check_size(text: &str) -> Result<(), FileError> {
    if text.len() > 1024 * 1024 {
        return Err(FileError::new(
            FileErrorCode::FileTooLarge,
            "rule file too large",
            false,
        ));
    }
    Ok(())
}

pub fn save_settings(
    root: &Path,
    expected: Option<String>,
    mut text: String,
) -> Result<RuleSettings, FileError> {
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let newline = if text.contains("\r\n") { "\r\n" } else { "\n" };
    for rule in fixed_rules() {
        if !text.lines().any(|line| line == rule) {
            if !text.is_empty() && !text.ends_with('\n') {
                text.push_str(newline);
            }
            text.push_str(&rule);
            text.push_str(newline);
        }
    }
    check_size(&text)?;
    let mut builder = GitignoreBuilder::new("");
    let invalid =
        |e: ignore::Error| FileError::new(FileErrorCode::InvalidPath, e.to_string(), true);
    for line in text.lines() {
        builder.add_line(None, line).map_err(invalid)?;
    }
    builder.build().map_err(invalid)?;
    // Enabling sync can materialize the exact template already shown in Settings.
    let expected = expected.or_else(|| root.join(IGNORE_FILE).is_file().then(template));
    let mode = if expected.is_some() {
        AtomicWrite::Replace
    } else {
        AtomicWrite::CreateNew
    };
    atomic_write(&root.join(IGNORE_FILE), text.as_bytes(), mode, || {
        let current = read_settings(root)?;
        if current.exists.then_some(current.text) != expected {
            return Err(FileError::new(
                FileErrorCode::ExternalModification,
                "rules changed",
                true,
            ));
        }
        Ok(())
    })?;
    Ok(RuleSettings {
        text,
        exists: true,
        fixed: fixed_rules(),
    })
}

fn layer(directory: &Path, dir: &RelPath) -> Option<Gitignore> {
    let path = directory.join(IGNORE_FILE);
    let file = open_rules(&path).ok()?;
    let mut builder = GitignoreBuilder::new(dir.as_str());
    for line in BufReader::new(file).lines().map_while(Result::ok) {
        let _ = builder.add_line(None, &line);
    }
    builder.build().ok()
}

pub fn walker(root: &Path, rules: std::sync::Arc<IgnoreRules>) -> Walk {
    let root = root.to_owned();
    WalkBuilder::new(&root)
        .standard_filters(false)
        .follow_links(false)
        .filter_entry(move |entry| {
            entry.depth() == 0
                || !RelPath::from_local(&root, entry.path()).is_ok_and(|rel| {
                    rules.is_ignored(&rel, entry.file_type().is_some_and(|ft| ft.is_dir()))
                })
        })
        .build()
}

/// Writes the default template when the project has no rule file yet.
pub fn ensure_template(root: &Path) -> Result<bool, FileError> {
    let path = root.join(IGNORE_FILE);
    if path.symlink_metadata().is_ok() {
        return Ok(false);
    }
    atomic_write(&path, template().as_bytes(), AtomicWrite::CreateNew, || {
        Ok(())
    })?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::Path;

    use super::*;

    #[cfg(unix)]
    #[test]
    fn ignores_symlink_rules_and_reads_decomposed_directories() {
        let dir = tempfile::tempdir().unwrap();
        let outside = project("*.md\n");
        std::os::unix::fs::symlink(
            outside.path().join(IGNORE_FILE),
            dir.path().join(IGNORE_FILE),
        )
        .unwrap();
        write(dir.path(), "ok.md", "");
        write(dir.path(), "e\u{301}/.mivarkignore", "*.log\n");
        write(dir.path(), "e\u{301}/test.log", "");
        let files = local_files(dir.path());
        assert!(files.contains(&"ok.md".into()));
        assert!(!files.contains(&"é/test.log".into()));
    }

    fn project(rules: &str) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join(IGNORE_FILE), rules).unwrap();
        dir
    }

    fn write(dir: &Path, rel: &str, body: &str) {
        let path = dir.join(rel);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, body).unwrap();
    }

    fn rel(key: &str) -> RelPath {
        RelPath::from_remote(key).unwrap()
    }

    fn local_files(dir: &Path) -> Vec<String> {
        let mut paths: Vec<String> = walker(dir, std::sync::Arc::new(IgnoreRules::load(dir)))
            .filter_map(|entry| entry.ok())
            .filter(|entry| entry.file_type().is_some_and(|ft| ft.is_file()))
            .map(|entry| {
                RelPath::from_local(dir, entry.path())
                    .unwrap()
                    .as_str()
                    .to_owned()
            })
            .collect();
        paths.sort();
        paths
    }

    #[test]
    fn root_rules_ignore_matching_files_at_any_depth() {
        let dir = project("*.log\n");
        let rules = IgnoreRules::load(dir.path());
        assert!(rules.is_ignored(&rel("a.log"), false));
        assert!(rules.is_ignored(&rel("notes/a.log"), false));
        assert!(!rules.is_ignored(&rel("a.md"), false));
    }

    #[test]
    fn anchored_rules_only_match_at_the_root() {
        let dir = project("/*.log\n");
        let rules = IgnoreRules::load(dir.path());
        assert!(rules.is_ignored(&rel("a.log"), false));
        assert!(!rules.is_ignored(&rel("notes/a.log"), false));
    }

    #[test]
    fn nested_rules_only_apply_below_their_directory() {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), ".mivarkignore", "");
        write(dir.path(), "sub/.mivarkignore", "dist/\n");
        let rules = IgnoreRules::load(dir.path());
        assert!(rules.is_ignored(&rel("sub/dist"), true));
        assert!(!rules.is_ignored(&rel("dist"), true));
        assert!(rules.is_ignored_path(&rel("sub/dist/app.js"), false));
        assert!(!rules.is_ignored_path(&rel("dist/app.js"), false));
    }

    #[test]
    fn nested_rules_override_root_rules() {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), ".mivarkignore", "*.log\n");
        write(dir.path(), "sub/.mivarkignore", "!*.log\n");
        let rules = IgnoreRules::load(dir.path());
        assert!(rules.is_ignored(&rel("x.log"), false));
        assert!(!rules.is_ignored(&rel("sub/x.log"), false));
    }

    #[test]
    fn nested_rules_apply_even_when_they_ignore_themselves() {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), ".mivarkignore", "");
        write(dir.path(), "sub/.mivarkignore", "*\n");
        write(dir.path(), "sub/x.md", "x");
        let rules = IgnoreRules::load(dir.path());
        assert!(!rules.is_ignored(&rel("sub"), true));
        assert!(rules.is_ignored_path(&rel("sub/.mivarkignore"), false));
        assert!(rules.is_ignored_path(&rel("sub/x.md"), false));
        assert_eq!(local_files(dir.path()), [".mivarkignore"]);
    }

    #[test]
    fn negation_reincludes_files() {
        let dir = project("*.log\n!keep.log\n");
        let rules = IgnoreRules::load(dir.path());
        assert!(rules.is_ignored(&rel("drop.log"), false));
        assert!(!rules.is_ignored(&rel("keep.log"), false));
    }

    #[test]
    fn negation_cannot_reinclude_files_below_an_ignored_directory() {
        let dir = project("build/\n!build/keep.txt\n");
        write(dir.path(), "build/keep.txt", "x");
        write(dir.path(), "build/drop.txt", "x");
        let rules = IgnoreRules::load(dir.path());
        assert!(rules.is_ignored_path(&rel("build/keep.txt"), false));
        assert!(rules.is_ignored_path(&rel("build/drop.txt"), false));
        assert_eq!(local_files(dir.path()), [".mivarkignore"]);
    }

    #[test]
    fn trailing_slash_only_ignores_directories() {
        let dir = project("secret/\n");
        let rules = IgnoreRules::load(dir.path());
        assert!(rules.is_ignored(&rel("secret"), true));
        assert!(!rules.is_ignored(&rel("secret"), false));
        assert!(rules.is_ignored(&rel("docs/secret"), true));
        assert!(rules.is_ignored_path(&rel("secret/plan.md"), false));
        assert!(!rules.is_ignored_path(&rel("secret"), false));
        assert!(rules.is_ignored_path(&rel("secret"), true));
    }

    #[test]
    fn builtin_rules_cannot_be_cancelled() {
        let dir =
            project("!*\n!.DS_Store\n!Thumbs.db\n!._*\n!.mivark-sync-tmp-*\n!.mivark-tmp-*\n");
        let rules = IgnoreRules::load(dir.path());
        for name in [
            ".DS_Store",
            "Thumbs.db",
            "desktop.ini",
            "._notes.md",
            ".mivark-sync-tmp-0123456789abcdef",
            ".mivark-tmp-0123456789abcdef",
        ] {
            assert!(rules.is_ignored(&rel(name), false), "{name}");
            assert!(
                rules.is_ignored(&rel(&format!("docs/{name}")), false),
                "{name}"
            );
        }
        assert!(!rules.is_ignored(&rel("notes.md"), false));
    }

    #[test]
    fn builtin_rules_are_excluded_from_the_local_walk() {
        let dir = project("!*\n");
        write(dir.path(), "a.md", "kept");
        write(dir.path(), ".DS_Store", "");
        write(dir.path(), ".mivark-tmp-0123456789abcdef", "");
        write(dir.path(), "docs/._a.md", "");
        write(dir.path(), "docs/.mivark-sync-tmp-0123456789abcdef", "");
        assert_eq!(local_files(dir.path()), [".mivarkignore", "a.md"]);
    }

    #[test]
    fn remote_filter_matches_the_local_walk() {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), ".mivarkignore", "*.log\nbuild/\n!keep.log\n");
        write(
            dir.path(),
            "sub/.mivarkignore",
            "*.tmp\n!special.tmp\ndist/\n",
        );
        let files = [
            ".mivarkignore",
            "a.md",
            "a.log",
            "keep.log",
            "build/out.txt",
            "dist/app.js",
            "sub/.mivarkignore",
            "sub/b.md",
            "sub/b.tmp",
            "sub/special.tmp",
            "sub/build/out.txt",
            "sub/dist/app.js",
            "sub/keep.log",
            ".DS_Store",
            "docs/._a.md",
            ".mivark-tmp-0123456789abcdef",
            "docs/.mivark-sync-tmp-0123456789abcdef",
        ];
        for file in files.iter().filter(|file| !file.ends_with(IGNORE_FILE)) {
            write(dir.path(), file, "x");
        }
        let rules = IgnoreRules::load(dir.path());
        let mut remote: Vec<String> = files
            .iter()
            .filter(|file| !rules.is_ignored_path(&rel(file), false))
            .map(|file| file.to_string())
            .collect();
        remote.sort();
        assert_eq!(
            remote,
            [
                ".mivarkignore",
                "a.md",
                "dist/app.js",
                "keep.log",
                "sub/.mivarkignore",
                "sub/b.md",
                "sub/keep.log",
                "sub/special.tmp",
            ]
        );
        assert_eq!(local_files(dir.path()), remote);
    }

    #[test]
    fn default_template_rules_exclude_git_and_node_modules() {
        let rules = IgnoreRules::with_default_template();
        assert!(rules.is_ignored_path(&rel(".git/config"), false));
        assert!(rules.is_ignored_path(&rel("node_modules/pkg/index.js"), false));
        assert!(!rules.is_ignored_path(&rel(".github/workflows/ci.yml"), false));
        assert!(!rules.is_ignored_path(&rel("notes.md"), false));
        assert!(rules.is_ignored(&rel(".git"), true));
        assert!(rules.is_ignored_path(&rel(".git"), true));
    }

    #[test]
    fn settings_apply_defaults_and_protect_concurrent_edits() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let initial = read_settings(root).unwrap();
        assert!(!initial.exists);
        assert!(IgnoreRules::load(root).is_ignored_path(&rel(".git/config"), false));
        assert!(!root.join(IGNORE_FILE).exists());
        for rule in initial
            .fixed
            .iter()
            .map(String::as_str)
            .chain([".git/", "node_modules/"])
        {
            assert!(initial.text.lines().any(|line| line == rule));
        }
        let saved = save_settings(root, None, format!("{}*.log\n", initial.text)).unwrap();
        assert!(IgnoreRules::load(root).is_ignored_path(&rel("sub/test.log"), false));
        assert!(save_settings(root, Some(saved.text.clone()), r"bad\".into()).is_err());
        fs::write(root.join(IGNORE_FILE), "# external\n*.bak\n").unwrap();
        assert!(save_settings(root, Some(saved.text), String::new()).is_err());
        let old = read_settings(root).unwrap();
        let next = save_settings(root, Some(old.text.clone()), old.text).unwrap();
        assert!(next.text.starts_with("# external\n*.bak\n"));
        assert!(next.text.contains(".DS_Store"));
    }

    #[test]
    fn settings_opened_before_enabling_sync_accept_only_the_unchanged_template() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let initial = read_settings(root).unwrap();
        assert!(!initial.exists);
        ensure_template(root).unwrap();
        let edited = format!("{}drafts/\n", initial.text);
        save_settings(root, None, edited.clone()).unwrap();
        let conflict = save_settings(root, None, initial.text).err().unwrap();
        assert_eq!(conflict.code, FileErrorCode::ExternalModification);
        assert_eq!(read_settings(root).unwrap().text, edited);
    }

    #[test]
    fn ensure_template_writes_once_and_never_overwrites() {
        let dir = tempfile::tempdir().unwrap();
        assert!(ensure_template(dir.path()).unwrap());
        assert_eq!(
            fs::read_to_string(dir.path().join(IGNORE_FILE)).unwrap(),
            template()
        );
        fs::write(dir.path().join(IGNORE_FILE), "*.log\n").unwrap();
        assert!(!ensure_template(dir.path()).unwrap());
        assert_eq!(
            fs::read_to_string(dir.path().join(IGNORE_FILE)).unwrap(),
            "*.log\n"
        );
    }

    #[test]
    fn invalid_lines_are_skipped_like_the_walk_does() {
        let dir = tempfile::tempdir().unwrap();
        let mut rules = b"*.log\n".to_vec();
        rules.extend_from_slice(b"\xff\xfe\n");
        fs::write(dir.path().join(IGNORE_FILE), rules).unwrap();
        write(dir.path(), "a.log", "");
        write(dir.path(), "a.md", "");
        let rules = IgnoreRules::load(dir.path());
        assert!(rules.is_ignored(&rel("a.log"), false));
        assert!(!rules.is_ignored(&rel("a.md"), false));
        assert_eq!(local_files(dir.path()), [".mivarkignore", "a.md"]);
    }
}

use std::collections::BTreeMap;
use std::path::Path;

use ignore::gitignore::{Gitignore, GitignoreBuilder};
use ignore::{Match, Walk, WalkBuilder};
use std::io::{BufRead, BufReader};

use super::relpath::RelPath;
use crate::error::FileError;
use crate::files::{AtomicWrite, atomic_write};

pub const IGNORE_FILE: &str = ".mivarkignore";

pub const IGNORE_TEMPLATE: &str =
    "# Mivark sync ignore rules (gitignore syntax)\n.git/\nnode_modules/\n";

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
        Self::discover(root, false)
    }

    pub fn discover(root: &Path, preview: bool) -> Self {
        let mut rules = if preview && !root.join(IGNORE_FILE).exists() {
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

    /// Rules for a project that has no rule file yet but is about to receive
    /// the default template, so a preview can estimate what it would exclude.
    pub fn with_default_template() -> Self {
        let mut builder = GitignoreBuilder::new("");
        for line in IGNORE_TEMPLATE.lines() {
            let _ = builder.add_line(None, line);
        }
        let rules = builder.build().unwrap_or_else(|_| Gitignore::empty());
        Self {
            layers: BTreeMap::from([(RelPath::root(), rules)]),
        }
    }
}

fn layer(directory: &Path, dir: &RelPath) -> Option<Gitignore> {
    let path = directory.join(IGNORE_FILE);
    if !path.symlink_metadata().ok()?.is_file() {
        return None;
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
    let file = open.open(path).ok()?;
    if !file.metadata().ok()?.is_file() {
        return None;
    }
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
    atomic_write(
        &path,
        IGNORE_TEMPLATE.as_bytes(),
        AtomicWrite::CreateNew,
        || Ok(()),
    )?;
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
    fn ensure_template_writes_once_and_never_overwrites() {
        let dir = tempfile::tempdir().unwrap();
        assert!(ensure_template(dir.path()).unwrap());
        assert_eq!(
            fs::read_to_string(dir.path().join(IGNORE_FILE)).unwrap(),
            IGNORE_TEMPLATE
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

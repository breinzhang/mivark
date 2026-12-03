use std::io::{self, Write};
use std::path::Path;

use cap_std::fs::{Dir, OpenOptions};

use crate::asset_file::{open_child, open_dir};
use crate::assets::{AssetRegistry, read_bounded_asset};
use crate::error::{FileError, FileErrorCode, io_error};
use crate::files::{self, IMAGE_INLINE_MAX};
use crate::paths::{PathRegistry, ensure_regular_file};
use crate::types::FileKind;

pub fn import(
    paths: &PathRegistry,
    assets: &AssetRegistry,
    document_id: &str,
    document_path: &Path,
    source_path: &Path,
) -> Result<String, FileError> {
    let document = paths.ensure_authorized(document_path)?;
    if assets.bound_document(document_id).as_deref() != Some(document.as_path())
        || files::kind_for_extension(&document) != Some(FileKind::Markdown)
    {
        return Err(FileError::new(
            FileErrorCode::InvalidPath,
            crate::locale::text("imageImportDocumentRequired"),
            false,
        ));
    }
    ensure_regular_file(&document)?;
    let source = paths.ensure_authorized(source_path)?;
    if !paths.has_exact(&source) {
        return Err(FileError::not_authorized(&source.to_string_lossy()));
    }
    let length = std::fs::metadata(&source)
        .map_err(|error| io_error(&source.to_string_lossy(), &error))?
        .len();
    if length > IMAGE_INLINE_MAX {
        return Err(FileError::new(
            FileErrorCode::FileTooLarge,
            crate::locale::detail("assetTooLarge", length),
            true,
        ));
    }
    let bytes =
        read_bounded_asset(&source).map_err(|error| io_error(&source.to_string_lossy(), &error))?;
    let (mime, _) = AssetRegistry::check_entry(&source, &bytes)?;
    let extension = match mime.as_str() {
        "image/jpeg"
            if source
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("jpeg")) =>
        {
            "jpeg"
        }
        "image/jpeg" => "jpg",
        "image/svg+xml" => "svg",
        mime => mime.strip_prefix("image/").expect("checked image MIME"),
    };

    // Recheck after the bounded read. A Save As/rebind while it was in
    // progress must not redirect the copy to the new document.
    if assets.bound_document(document_id).as_deref() != Some(document.as_path()) {
        return Err(FileError::new(
            FileErrorCode::InvalidPath,
            crate::locale::text("fileChangedOnDisk"),
            true,
        ));
    }
    let parent = document.parent().expect("bound document has a parent");
    let dir = open_dir(parent).map_err(|error| io_error(&parent.to_string_lossy(), &error))?;
    // Check against the same directory handle used to create assets/.
    let leaf = document.file_name().expect("document has a file name");
    if !dir.symlink_metadata(leaf).is_ok_and(|meta| meta.is_file()) {
        return Err(FileError::new(
            FileErrorCode::NotFound,
            crate::locale::text("imageImportDocumentMissing"),
            true,
        ));
    }
    let result = (|| {
        match dir.create_dir("assets") {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error),
        }
        let dest = open_child(&dir, "assets".as_ref())?;
        copy_unique(&dest, &portable_stem(&source), extension, &bytes)
    })();
    result
        .map(|name| format!("assets/{name}"))
        .map_err(|error| io_error(&parent.join("assets").to_string_lossy(), &error))
}

// Keep Unicode names and normalize characters that prevent the assets folder
// from travelling between macOS and Windows. Leave room for a collision suffix.
fn portable_stem(source: &Path) -> String {
    let mut stem = String::new();
    for ch in source
        .file_stem()
        .unwrap_or_default()
        .to_string_lossy()
        .chars()
    {
        if stem.len() + ch.len_utf8() > 200 {
            break;
        }
        stem.push(if ch.is_control() || "<>:\"/\\|?*".contains(ch) {
            '_'
        } else {
            ch
        });
    }
    let stem = stem.trim_matches([' ', '.']);
    if stem.is_empty() {
        return "image".into();
    }
    let device = stem
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end()
        .to_ascii_uppercase();
    if matches!(device.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || ["COM", "LPT"].iter().any(|prefix| {
            device.strip_prefix(prefix).is_some_and(|suffix| {
                matches!(
                    suffix,
                    "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
                )
            })
        })
    {
        return format!("_{stem}");
    }
    stem.to_owned()
}

fn copy_unique(dir: &Dir, stem: &str, extension: &str, bytes: &[u8]) -> io::Result<String> {
    for index in 1..=10_000 {
        let name = if index == 1 {
            format!("{stem}.{extension}")
        } else {
            format!("{stem}-{index}.{extension}")
        };
        // An exclusive create protects symlink destinations and concurrent
        // imports across windows or processes without an existence-check race.
        let mut file = match dir.open_with(&name, OpenOptions::new().write(true).create_new(true)) {
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            result => result?,
        };
        let result = file.write_all(bytes).and_then(|()| file.sync_all());
        drop(file);
        if let Err(error) = result {
            let _ = dir.remove_file(&name);
            return Err(error);
        }
        return Ok(name);
    }
    Err(io::Error::new(
        io::ErrorKind::AlreadyExists,
        crate::locale::text("imageImportNamesExhausted"),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;

    const PNG: &[u8] = include_bytes!("../../tests/fixtures/images/sample.png");

    struct Fixture {
        root: PathBuf,
        document: PathBuf,
        source: PathBuf,
        paths: PathRegistry,
        assets: AssetRegistry,
    }

    impl Fixture {
        fn new() -> Self {
            let root =
                std::env::temp_dir().join(format!("mivark_import_{:016x}", rand::random::<u64>()));
            fs::create_dir(&root).unwrap();
            let root = root.canonicalize().unwrap();
            fs::create_dir(root.join("project")).unwrap();
            let document = root.join("project/日本語.md");
            fs::write(&document, "# 文档\r\n").unwrap();
            let source = root.join("画像 (原本)#%.png");
            fs::write(&source, PNG).unwrap();
            let paths = PathRegistry::new();
            paths.authorize(&document).unwrap();
            let assets = AssetRegistry::new();
            assets.bind_root("document", &document).unwrap();
            Self {
                root,
                document,
                source,
                paths,
                assets,
            }
        }

        fn copy(&self, source: &Path) -> Result<String, FileError> {
            import(
                &self.paths,
                &self.assets,
                "document",
                &self.document,
                source,
            )
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.root).unwrap();
        }
    }

    #[test]
    fn concurrent_same_names_copy_distinct_bytes_and_preserve_existing_file() {
        let f = Fixture::new();
        let parent = f.document.parent().unwrap();
        fs::create_dir(parent.join("assets")).unwrap();
        let name = f.source.file_name().unwrap();
        let existing = parent.join("assets").join(name);
        fs::write(&existing, b"existing").unwrap();

        let other_dir = f.root.join("other");
        fs::create_dir(&other_dir).unwrap();
        let other = other_dir.join(name);
        let mut other_png = PNG.to_vec();
        other_png.push(42);
        fs::write(&other, &other_png).unwrap();
        f.paths.authorize(&f.source).unwrap();
        f.paths.authorize(&other).unwrap();

        let barrier = std::sync::Barrier::new(2);
        let (first, second) = std::thread::scope(|scope| {
            let first = scope.spawn(|| {
                barrier.wait();
                f.copy(&f.source).unwrap()
            });
            let second = scope.spawn(|| {
                barrier.wait();
                f.copy(&other).unwrap()
            });
            (first.join().unwrap(), second.join().unwrap())
        });
        assert_ne!(first, second);
        assert_eq!(fs::read(parent.join(&first)).unwrap(), PNG);
        assert_eq!(fs::read(parent.join(&second)).unwrap(), other_png);
        assert_eq!(fs::read(existing).unwrap(), b"existing");
        assert_eq!(fs::read(&f.document).unwrap(), "# 文档\r\n".as_bytes());
    }

    #[test]
    fn import_requires_the_bound_document_and_explicitly_authorized_image() {
        let f = Fixture::new();
        f.paths.authorize(&f.root).unwrap();
        assert_eq!(
            f.copy(&f.source).unwrap_err().code,
            FileErrorCode::NotAuthorized
        );

        f.paths.authorize(&f.source).unwrap();
        let moved = f.root.join("new.md");
        fs::rename(&f.document, &moved).unwrap();
        f.assets.bind_root("document", &moved).unwrap();
        assert_eq!(
            f.copy(&f.source).unwrap_err().code,
            FileErrorCode::InvalidPath
        );
        let reference = import(&f.paths, &f.assets, "document", &moved, &f.source).unwrap();
        assert_eq!(fs::read(f.root.join(reference)).unwrap(), PNG);
        assert!(!f.document.parent().unwrap().join("assets").exists());
    }

    #[test]
    fn invalid_content_and_oversized_images_do_not_create_assets() {
        let f = Fixture::new();
        f.paths.authorize(&f.source).unwrap();
        fs::write(&f.source, b"not a PNG").unwrap();
        assert_eq!(
            f.copy(&f.source).unwrap_err().code,
            FileErrorCode::AssetTypeDenied
        );
        fs::File::create(&f.source)
            .unwrap()
            .set_len(IMAGE_INLINE_MAX + 1)
            .unwrap();
        assert_eq!(
            f.copy(&f.source).unwrap_err().code,
            FileErrorCode::FileTooLarge
        );
        assert!(!f.document.parent().unwrap().join("assets").exists());
    }

    #[cfg(unix)]
    #[test]
    fn assets_symlink_cannot_redirect_a_copy() {
        let f = Fixture::new();
        f.paths.authorize(&f.source).unwrap();
        let outside = f.root.join("outside");
        fs::create_dir(&outside).unwrap();
        std::os::unix::fs::symlink(&outside, f.document.parent().unwrap().join("assets")).unwrap();
        assert!(f.copy(&f.source).is_err());
        assert_eq!(fs::read_dir(outside).unwrap().count(), 0);
    }
}

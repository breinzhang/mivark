use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use crate::error::{FileError, FileErrorCode};
use crate::files;

/// One registered read-only asset: an opaque id mapped to a canonical file we
/// verified (MIME whitelist, size cap, containment). The WebView only ever
/// sees the opaque id — never a raw path (04-INTERFACES §5).
#[derive(Debug, Clone)]
pub struct AssetEntry {
    pub path: PathBuf,
    pub mime: String,
}

pub const ALLOWED_MIME: &[&str] = &[
    "image/png",
    "image/jpeg",
    "image/webp",
    "image/gif",
    "image/bmp",
    "image/svg+xml",
];

#[derive(Default)]
pub struct AssetRegistry {
    /// (documentId, assetId) -> entry
    assets: Mutex<HashMap<(String, String), AssetEntry>>,
    /// documentId -> canonical document path.
    documents: Mutex<HashMap<String, PathBuf>>,
}

impl AssetRegistry {
    pub fn new() -> Self {
        Self {
            assets: Mutex::new(HashMap::new()),
            documents: Mutex::new(HashMap::new()),
        }
    }

    /// Bind the root directory all relative references of a document resolve
    /// against. `document_path` must already be authorized; the root is its
    /// canonical parent directory.
    pub fn bind_root(&self, document_id: &str, document_path: &Path) -> Result<(), FileError> {
        let canonical = crate::paths::canonicalize_lenient(document_path)?;
        if canonical.parent().is_none() {
            return Err(FileError::new(
                FileErrorCode::InvalidPath,
                crate::locale::text("documentParentMissing"),
                false,
            ));
        }
        self.documents
            .lock()
            .expect("asset documents poisoned")
            .insert(document_id.to_string(), canonical);
        Ok(())
    }

    pub fn bound_document(&self, document_id: &str) -> Option<PathBuf> {
        self.documents
            .lock()
            .expect("asset documents poisoned")
            .get(document_id)
            .cloned()
    }

    pub fn check_entry(path: &Path, bytes: &[u8]) -> Result<(String, u64), FileError> {
        let mime = files::sniff_image_kind(bytes).ok_or_else(|| {
            FileError::new(
                FileErrorCode::AssetTypeDenied,
                crate::locale::detail("unsupportedImagePath", path.display()),
                false,
            )
        })?;
        if !ALLOWED_MIME.contains(&mime) {
            return Err(FileError::new(
                FileErrorCode::AssetTypeDenied,
                crate::locale::detail("imageMimeDenied", mime),
                false,
            ));
        }
        let size = bytes.len() as u64;
        if size > files::IMAGE_INLINE_MAX {
            return Err(FileError::new(
                FileErrorCode::FileTooLarge,
                crate::locale::detail("assetTooLarge", size),
                true,
            ));
        }
        Ok((mime.to_string(), size))
    }

    /// Register an asset for a document. Absolute references must be
    /// pre-authorized paths (document itself / user-picked files); relative
    /// references resolve against the bound root and must not escape it —
    /// canonicalize first so `..`, symlinks and URL encodings cannot sneak out.
    pub fn register(
        &self,
        document_id: &str,
        reference: &str,
        ensure_authorized: impl Fn(&Path) -> Result<PathBuf, FileError>,
    ) -> Result<crate::types::AssetInfo, FileError> {
        if reference.is_empty() {
            return Err(FileError::new(
                FileErrorCode::AssetOutsideRoot,
                crate::locale::text("emptyReference"),
                false,
            ));
        }
        let raw = Path::new(reference);
        let canonical = if raw.is_absolute() {
            let decoded = crate::paths::percent_decode(reference);
            if decoded != reference && !raw.exists() {
                ensure_authorized(Path::new(&decoded))?
            } else {
                ensure_authorized(raw)?
            }
        } else {
            let decoded = crate::paths::percent_decode(reference);
            let raw = Path::new(&decoded);
            if raw.has_root()
                || matches!(
                    raw.components().next(),
                    Some(std::path::Component::Prefix(_))
                )
            {
                return Err(FileError::new(
                    FileErrorCode::AssetOutsideRoot,
                    crate::locale::detail("referenceOutsideRoot", reference),
                    false,
                ));
            }
            let document = self.bound_document(document_id).ok_or_else(|| {
                FileError::new(
                    FileErrorCode::AssetOutsideRoot,
                    crate::locale::text("documentRootMissing"),
                    false,
                )
            })?;
            let root = document.parent().expect("bound document has a parent");
            let joined =
                crate::paths::join_relative_within_root(root, &decoded).ok_or_else(|| {
                    FileError::new(
                        FileErrorCode::AssetOutsideRoot,
                        crate::locale::detail("referenceOutsideRoot", reference),
                        false,
                    )
                })?;
            let canonical = crate::paths::canonicalize_lenient(&joined)?;
            // Containment check AFTER canonicalization (symlink/`..` escape guard).
            if !canonical.starts_with(root) {
                return Err(FileError::new(
                    FileErrorCode::AssetOutsideRoot,
                    crate::locale::detail("referenceOutsideRoot", reference),
                    false,
                ));
            }
            crate::paths::ensure_regular_file(&canonical)?;
            canonical
        };

        // For relative refs the canonical path came from the bound root; for
        // absolute refs ensure_authorized already ran. Check the size cap via
        // metadata BEFORE reading, so an oversized "image" is rejected without
        // loading it into memory first (N5).
        let meta = std::fs::metadata(&canonical)
            .map_err(|e| crate::error::io_error(&canonical.to_string_lossy(), &e))?;
        if meta.len() > files::IMAGE_INLINE_MAX {
            return Err(FileError::new(
                FileErrorCode::FileTooLarge,
                crate::locale::detail("assetTooLarge", meta.len()),
                true,
            ));
        }
        let bytes = read_bounded_asset(&canonical)
            .map_err(|e| crate::error::io_error(&canonical.to_string_lossy(), &e))?;
        let (mime, size) = Self::check_entry(&canonical, &bytes)?;

        let asset_id = format!(
            "{:016x}{:08x}",
            rand::random::<u64>(),
            rand::random::<u32>()
        );

        self.assets.lock().expect("assets poisoned").insert(
            (document_id.to_string(), asset_id.clone()),
            AssetEntry {
                path: canonical,
                mime: mime.clone(),
            },
        );
        Ok(crate::types::AssetInfo {
            asset_id,
            mime,
            size_bytes: size,
        })
    }

    pub fn lookup(&self, document_id: &str, asset_id: &str) -> Option<AssetEntry> {
        self.assets
            .lock()
            .expect("assets poisoned")
            .get(&(document_id.to_string(), asset_id.to_string()))
            .cloned()
    }

    /// Serve-time re-verification (N6): the registered file may have been
    /// replaced since registration. Re-check it is still a regular file (not
    /// swapped for a symlink/dir), still within the size cap, and that its
    /// CURRENT content still sniffs as the whitelisted image type it was
    /// registered as. Returns the bytes to serve, or None → 404.
    pub fn verified_bytes(entry: &AssetEntry) -> Option<Vec<u8>> {
        // symlink_metadata does NOT follow links: a leaf replaced by a symlink
        // (possibly pointing outside the bound root) is rejected here.
        if crate::paths::canonicalize_lenient(&entry.path).ok()? != entry.path {
            return None;
        }
        let lmeta = std::fs::symlink_metadata(&entry.path).ok()?;
        if !lmeta.is_file() {
            return None;
        }
        let meta = std::fs::metadata(&entry.path).ok()?;
        if meta.len() > files::IMAGE_INLINE_MAX {
            return None;
        }
        let bytes = read_bounded_asset(&entry.path).ok()?;
        if files::sniff_image_kind(&bytes) != Some(entry.mime.as_str()) {
            return None; // content replaced with a different/non-image type
        }
        Some(bytes)
    }

    pub fn release(&self, document_id: &str) {
        self.assets
            .lock()
            .expect("assets poisoned")
            .retain(|(doc, _), _| doc != document_id);
        self.documents
            .lock()
            .expect("asset documents poisoned")
            .remove(document_id);
    }
}

// Bound allocation even if the file grows after the metadata check.
pub fn read_bounded_asset(path: &Path) -> std::io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    let file = crate::asset_file::open(path)?;
    let meta = file.metadata()?;
    if !meta.is_file() || meta.len() > files::IMAGE_INLINE_MAX {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "invalid asset file",
        ));
    }
    file.take(files::IMAGE_INLINE_MAX + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > files::IMAGE_INLINE_MAX {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "asset exceeds size limit",
        ));
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::paths::PathRegistry;
    use std::sync::Arc;

    fn setup(name: &str) -> (PathBuf, PathRegistry, AssetRegistry) {
        let dir = std::env::temp_dir().join(format!("mivark_assets_{name}_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        let reg = PathRegistry::new();
        (dir, reg, AssetRegistry::new())
    }

    fn no_auth(_: &Path) -> Result<PathBuf, FileError> {
        Err(FileError::not_authorized("test"))
    }

    #[test]
    #[cfg(unix)]
    fn parent_directory_symlink_swap_is_rejected() {
        let (dir, _, _) = setup("parent_swap");
        let parent = dir.join("sub");
        let image = parent.join("pic.png");
        std::fs::write(&image, b"\x89PNG\r\n\x1a\n12345678").unwrap();
        let entry = AssetEntry {
            path: std::fs::canonicalize(&image).unwrap(),
            mime: "image/png".into(),
        };
        assert!(AssetRegistry::verified_bytes(&entry).is_some());
        let moved = dir.join("moved");
        std::fs::rename(&parent, &moved).unwrap();
        std::os::unix::fs::symlink(&moved, &parent).unwrap();
        assert!(AssetRegistry::verified_bytes(&entry).is_none());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn bounded_read_rejects_oversized_file() {
        let (dir, _, _) = setup("bounded");
        let path = dir.join("large.png");
        std::fs::File::create(&path)
            .unwrap()
            .set_len(files::IMAGE_INLINE_MAX + 1)
            .unwrap();
        assert!(read_bounded_asset(&path).is_err());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn relative_references_decode_unicode_and_escaped_filename_characters_once() {
        let (dir, _, assets) = setup("encoded");
        assets.bind_root("docs", &dir.join("文档.md")).unwrap();
        let svg = b"<svg xmlns='http://www.w3.org/2000/svg'></svg>";
        std::fs::write(dir.join("画像.svg"), svg).unwrap();
        std::fs::write(dir.join("画像 #(%20)+.svg"), svg).unwrap();
        for reference in [
            "画像.svg",
            "%E7%94%BB%E5%83%8F.svg",
            "%E7%94%BB%E5%83%8F%20%23%28%2520%29%2B.svg",
        ] {
            let asset = assets.register("docs", reference, no_auth).unwrap();
            let entry = assets.lookup("docs", &asset.asset_id).unwrap();
            assert_eq!(AssetRegistry::verified_bytes(&entry).unwrap(), svg);
        }
        for reference in ["%2e%2e%2fout.svg", "%2Fetc/passwd"] {
            assert_eq!(
                assets
                    .register("docs", reference, no_auth)
                    .unwrap_err()
                    .code,
                FileErrorCode::AssetOutsideRoot,
            );
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn relative_reference_inside_root_is_allowed() {
        let (dir, pathreg, assets) = setup("inside");
        let img = dir.join("pic.png");
        std::fs::write(&img, b"\x89PNG\r\n\x1a\n12345678").unwrap();
        let doc = dir.join("doc.md");
        std::fs::write(&doc, b"# doc").unwrap();

        let doc_canon = pathreg.authorize(&doc).unwrap();
        assets.bind_root("d1", &doc_canon).unwrap();
        let info = assets
            .register("d1", "./pic.png", |p| pathreg.ensure_authorized(p))
            .unwrap();
        assert_eq!(info.mime, "image/png");
        assert!(assets.lookup("d1", &info.asset_id).is_some());
        assets.release("d1");
        assert!(assets.lookup("d1", &info.asset_id).is_none());
    }

    #[test]
    fn traversal_reference_is_rejected() {
        let (dir, pathreg, assets) = setup("traversal");
        let secret = dir.parent().unwrap().join("secret.png");
        std::fs::write(&secret, b"\x89PNG\r\n\x1a\n12345678").unwrap();
        let doc = dir.join("doc.md");
        std::fs::write(&doc, b"# doc").unwrap();

        let doc_canon = pathreg.authorize(&doc).unwrap();
        assets.bind_root("d2", &doc_canon).unwrap();
        let err = assets.register("d2", "../../secret.png", |p| pathreg.ensure_authorized(p));
        assert!(err.is_err(), "`..` escape must be rejected");
        let _ = std::fs::remove_file(&secret);
    }

    #[test]
    fn symlink_escape_is_rejected() {
        #[cfg(unix)]
        {
            let (dir, pathreg, assets) = setup("symlink");
            let outside = dir.parent().unwrap().join("outside.png");
            std::fs::write(&outside, b"\x89PNG\r\n\x1a\n12345678").unwrap();
            let link = dir.join("sub").join("link.png");
            std::os::unix::fs::symlink(&outside, &link).unwrap();
            let doc = dir.join("doc.md");
            std::fs::write(&doc, b"# doc").unwrap();

            let doc_canon = pathreg.authorize(&doc).unwrap();
            assets.bind_root("d3", &doc_canon).unwrap();
            let err = assets.register("d3", "./sub/link.png", |p| pathreg.ensure_authorized(p));
            assert!(err.is_err(), "symlink escape must be rejected");
            let _ = std::fs::remove_file(&outside);
        }
    }

    #[test]
    fn bad_content_and_unauthorized_absolute_are_rejected() {
        let (dir, pathreg, assets) = setup("badcontent");
        let text_img = dir.join("fake.png");
        std::fs::write(&text_img, b"not an image at all").unwrap();
        let doc = dir.join("doc.md");
        std::fs::write(&doc, b"# doc").unwrap();
        let doc_canon = pathreg.authorize(&doc).unwrap();
        assets.bind_root("d4", &doc_canon).unwrap();

        let err = assets
            .register("d4", "./fake.png", |p| pathreg.ensure_authorized(p))
            .unwrap_err();
        assert_eq!(err.code, FileErrorCode::AssetTypeDenied);

        let err2 = assets
            .register("d4", &text_img.to_string_lossy(), no_auth)
            .unwrap_err();
        assert_eq!(err2.code, FileErrorCode::NotAuthorized);
        let _ = Arc::new(()); // keep import used on all platforms
    }

    #[test]
    fn absolute_references_decode_percent_encoded_spaces_and_preserve_authorization() {
        let (dir, pathreg, assets) = setup("abs_encoded");
        let space_dir = dir.join("my folder");
        std::fs::create_dir_all(&space_dir).unwrap();
        let img = space_dir.join("my pic.png");
        let literal_pct_img = space_dir.join("literal%20pic.png");
        let png = b"\x89PNG\r\n\x1a\n12345678";
        std::fs::write(&img, png).unwrap();
        std::fs::write(&literal_pct_img, png).unwrap();

        pathreg.authorize(&space_dir).unwrap();
        let encoded_ref = img.to_string_lossy().replace('\\', "/").replace(' ', "%20");
        let info = assets
            .register("d_abs", &encoded_ref, |p| pathreg.ensure_authorized(p))
            .unwrap();
        assert_eq!(info.mime, "image/png");
        let entry = assets.lookup("d_abs", &info.asset_id).unwrap();
        assert_eq!(AssetRegistry::verified_bytes(&entry).unwrap(), png);

        // Literal %20 in an unencoded local path still resolves directly.
        let literal_info = assets
            .register("d_abs", &literal_pct_img.to_string_lossy(), |p| {
                pathreg.ensure_authorized(p)
            })
            .unwrap();
        assert_eq!(literal_info.mime, "image/png");

        // Percent-encoded unauthorized absolute path must remain NotAuthorized.
        let err = assets.register("d_abs", &encoded_ref, no_auth).unwrap_err();
        assert_eq!(err.code, FileErrorCode::NotAuthorized);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn multi_level_relative_image_references_resolve_and_block_escape() {
        let (dir, pathreg, assets) = setup("nested_img");
        let nested = dir.join("assets").join("diagrams");
        std::fs::create_dir_all(&nested).unwrap();
        let img = nested.join("flow.png");
        let png = b"\x89PNG\r\n\x1a\n12345678";
        std::fs::write(&img, png).unwrap();
        let doc = dir.join("doc.md");
        std::fs::write(&doc, b"# doc").unwrap();

        let doc_canon = pathreg.authorize(&doc).unwrap();
        assets.bind_root("d_nested", &doc_canon).unwrap();
        for reference in [
            "assets/diagrams/flow.png",
            "./assets/diagrams/flow.png",
            "assets\\diagrams\\flow.png",
        ] {
            let info = assets
                .register("d_nested", reference, |p| pathreg.ensure_authorized(p))
                .unwrap();
            assert_eq!(info.mime, "image/png");
        }
        let err = assets
            .register("d_nested", "assets/../../outside.png", |p| {
                pathreg.ensure_authorized(p)
            })
            .unwrap_err();
        assert_eq!(err.code, FileErrorCode::AssetOutsideRoot);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn verified_bytes_recheck_retyped_content() {
        // N6: after registration the file is replaced with non-image bytes —
        // serving must fail even though the registry entry still exists.
        let (dir, pathreg, assets) = setup("retyped");
        let img = dir.join("pic.png");
        std::fs::write(&img, b"\x89PNG\r\n\x1a\n12345678").unwrap();
        let doc = dir.join("doc.md");
        std::fs::write(&doc, b"# doc").unwrap();
        let doc_canon = pathreg.authorize(&doc).unwrap();
        assets.bind_root("d5", &doc_canon).unwrap();
        let info = assets
            .register("d5", "./pic.png", |p| pathreg.ensure_authorized(p))
            .unwrap();
        let entry = assets.lookup("d5", &info.asset_id).unwrap();

        assert!(AssetRegistry::verified_bytes(&entry).is_some());
        std::fs::write(&img, b"now i am a script, sorry").unwrap();
        assert!(
            AssetRegistry::verified_bytes(&entry).is_none(),
            "replaced non-image content must not be served"
        );
    }

    #[test]
    fn verified_bytes_recheck_swapped_type() {
        // Replaced with a DIFFERENT whitelisted image type: the registration
        // said png, the file is now gif → 404 (no MIME laundering).
        let (dir, pathreg, assets) = setup("swapped");
        let img = dir.join("pic.png");
        std::fs::write(&img, b"\x89PNG\r\n\x1a\n12345678").unwrap();
        let doc = dir.join("doc.md");
        std::fs::write(&doc, b"# doc").unwrap();
        let doc_canon = pathreg.authorize(&doc).unwrap();
        assets.bind_root("d6", &doc_canon).unwrap();
        let info = assets
            .register("d6", "./pic.png", |p| pathreg.ensure_authorized(p))
            .unwrap();
        let entry = assets.lookup("d6", &info.asset_id).unwrap();

        std::fs::write(&img, b"GIF89a------").unwrap();
        assert!(
            AssetRegistry::verified_bytes(&entry).is_none(),
            "png registration must not serve gif bytes"
        );
    }

    #[test]
    fn verified_bytes_recheck_symlink_replacement() {
        #[cfg(unix)]
        {
            // The registered file is replaced by a symlink pointing outside
            // the bound root — the leaf must no longer be served.
            let (dir, pathreg, assets) = setup("symswap");
            let img = dir.join("pic.png");
            std::fs::write(&img, b"\x89PNG\r\n\x1a\n12345678").unwrap();
            let doc = dir.join("doc.md");
            std::fs::write(&doc, b"# doc").unwrap();
            let doc_canon = pathreg.authorize(&doc).unwrap();
            assets.bind_root("d7", &doc_canon).unwrap();
            let info = assets
                .register("d7", "./pic.png", |p| pathreg.ensure_authorized(p))
                .unwrap();
            let entry = assets.lookup("d7", &info.asset_id).unwrap();

            let outside = dir.parent().unwrap().join("mivark_outside_evil.png");
            std::fs::write(&outside, b"\x89PNG\r\n\x1a\n evil").unwrap();
            std::fs::remove_file(&img).unwrap();
            std::os::unix::fs::symlink(&outside, &img).unwrap();
            assert!(
                AssetRegistry::verified_bytes(&entry).is_none(),
                "symlink-swapped file must not be served"
            );
            let _ = std::fs::remove_file(&outside);
        }
    }
}

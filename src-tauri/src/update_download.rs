use std::collections::HashSet;
use std::fs::File;
use std::io::{self, Read};
use std::path::Path;
use std::time::Duration;

use base64::{Engine, engine::general_purpose::STANDARD};
use flate2::read::MultiGzDecoder;
use minisign_verify::Signature;
use reqwest::{Client, Url, redirect::Policy};
use semver::Version;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha512};
use tempfile::NamedTempFile;
use tokio::io::AsyncWriteExt;

const METADATA_LIMIT: u64 = 1024 * 1024;
const DOWNLOAD_LIMIT: u64 = 256 * 1024 * 1024;
const ARCHIVE_LIMIT: u64 = 256 * 1024 * 1024;
const MAX_REDIRECTS: usize = 5;
const MAX_ENTRIES: usize = 32;
const MAX_PAX: u64 = 4096;
const DEFAULT_SCOPE: &str = "@breinzhang";

type Result<T> = std::result::Result<T, String>;

#[derive(Clone, Copy)]
pub struct UpdateTarget {
    key: &'static str,
    platform: &'static str,
    extension: &'static str,
}

impl UpdateTarget {
    pub fn current() -> Result<Self> {
        match (std::env::consts::OS, std::env::consts::ARCH) {
            ("macos", "aarch64") => Ok(Self {
                key: "darwin-aarch64",
                platform: "darwin-arm64",
                extension: ".app.tar.gz",
            }),
            ("windows", "x86_64") => Ok(Self {
                key: "windows-x86_64",
                platform: "win32-x64",
                extension: "-setup.exe",
            }),
            _ => Err("This platform is outside the update distribution.".into()),
        }
    }

    pub fn key(self) -> &'static str {
        self.key
    }

    fn package(self) -> String {
        format!(
            "{}/mivark-updater-{}",
            option_env!("MIVARK_NPM_SCOPE").unwrap_or(DEFAULT_SCOPE),
            self.platform
        )
    }

    fn filename(self, version: &Version) -> String {
        format!("Mivark-{version}-{}{}", self.platform, self.extension)
    }
}

pub struct Candidate {
    pub version: Version,
    pub notes: Option<String>,
    pub manifest: Value,
    pub url: Url,
    pub filename: String,
    pub signature: String,
    integrity: Option<[u8; 64]>,
}

pub fn secure_url(raw: &str) -> Result<Url> {
    let url = Url::parse(raw).map_err(|_| "Invalid update URL.")?;
    if !allowed_url(&url)
        || raw.split_once("://").is_some_and(|(_, authority)| {
            authority
                .split(['/', '?', '#'])
                .next()
                .is_some_and(|host| host.contains('@'))
        })
    {
        return Err("Update URLs must use HTTPS without credentials.".into());
    }
    Ok(url)
}

fn allowed_url(url: &Url) -> bool {
    url.scheme() == "https"
        && url.has_host()
        && url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none()
}

pub fn normalize_registry(raw: &str) -> Result<String> {
    let mut url = secure_url(raw.trim())?;
    if url.query().is_some() {
        return Err("The custom npm registry must omit the query and fragment.".into());
    }
    while url.path().ends_with("//") {
        url.path_segments_mut()
            .map_err(|_| "Invalid registry path.")?
            .pop_if_empty();
    }
    if !url.path().ends_with('/') {
        url.path_segments_mut()
            .map_err(|_| "Invalid registry path.")?
            .push("");
    }
    Ok(url.into())
}

#[allow(deprecated, reason = "Use the updater's locked ring TLS provider.")]
fn client(connect: u64, idle: u64, total: u64) -> Result<reqwest::ClientBuilder> {
    if rustls::crypto::CryptoProvider::get_default().is_none()
        && rustls::crypto::ring::default_provider()
            .install_default()
            .is_err()
        && rustls::crypto::CryptoProvider::get_default().is_none()
    {
        return Err("Unable to initialize updater TLS.".into());
    }
    Ok(Client::builder()
        .https_only(true)
        .referer(false)
        .redirect(Policy::custom(|redirect| {
            if redirect.previous().len() > MAX_REDIRECTS || !allowed_url(redirect.url()) {
                redirect.error("Unsafe or excessive update redirect")
            } else {
                redirect.follow()
            }
        }))
        .connect_timeout(Duration::from_secs(connect))
        .read_timeout(Duration::from_secs(idle))
        .timeout(Duration::from_secs(total)))
}

fn http_error(error: reqwest::Error) -> String {
    error.without_url().to_string()
}

async fn collect(
    client: &Client,
    url: Url,
    limit: u64,
    mut consume: impl AsyncChunk,
) -> Result<()> {
    let mut response = client
        .get(url)
        .send()
        .await
        .map_err(http_error)?
        .error_for_status()
        .map_err(http_error)?;
    let total = response.content_length();
    if total.is_some_and(|size| size > limit) {
        return Err("Update download exceeds its size limit.".into());
    }
    let mut received = 0;
    while let Some(bytes) = response.chunk().await.map_err(http_error)? {
        received += bytes.len() as u64;
        if received > limit {
            return Err("Update download exceeds its size limit.".into());
        }
        consume.chunk(&bytes, received, total).await?;
    }
    if total.is_some_and(|total| total != received) {
        return Err("Update download was truncated.".into());
    }
    Ok(())
}

trait AsyncChunk {
    async fn chunk(&mut self, bytes: &[u8], received: u64, total: Option<u64>) -> Result<()>;
}

impl AsyncChunk for &mut Vec<u8> {
    async fn chunk(&mut self, bytes: &[u8], _: u64, _: Option<u64>) -> Result<()> {
        self.extend_from_slice(bytes);
        Ok(())
    }
}

struct FileDownload<F> {
    file: tokio::fs::File,
    digest: Sha512,
    progress: F,
}

impl<F: FnMut(u64, Option<u64>)> AsyncChunk for &mut FileDownload<F> {
    async fn chunk(&mut self, bytes: &[u8], received: u64, total: Option<u64>) -> Result<()> {
        self.file.write_all(bytes).await.map_err(io_error)?;
        self.digest.update(bytes);
        (self.progress)(received, total);
        Ok(())
    }
}

async fn metadata(url: Url, short: bool) -> Result<Vec<u8>> {
    let http = client(10, 15, if short { 6 } else { 15 })?
        .build()
        .map_err(http_error)?;
    let mut bytes = Vec::new();
    collect(&http, url, METADATA_LIMIT, &mut bytes).await?;
    Ok(bytes)
}

fn stable_version(raw: &str) -> Result<Version> {
    let version = Version::parse(raw).map_err(|_| "Invalid update version.")?;
    if !version.pre.is_empty() || !version.build.is_empty() {
        return Err("Update metadata must announce a stable version.".into());
    }
    Ok(version)
}

#[derive(Deserialize)]
struct NpmMetadata {
    name: String,
    version: String,
    dist: NpmDist,
    #[serde(rename = "mivarkUpdater")]
    updater: NpmUpdater,
}

#[derive(Deserialize)]
struct NpmDist {
    tarball: String,
    integrity: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NpmUpdater {
    schema: u32,
    target: String,
    file: String,
    signed_filename: String,
    signature: String,
    pub_date: String,
    notes: String,
}

fn check_signature_field(signature: &str) -> Result<()> {
    if signature.len() > 4096 {
        return Err("Invalid update signature length.".into());
    }
    let decoded = STANDARD
        .decode(signature)
        .map_err(|_| "Invalid update signature encoding.")?;
    let decoded =
        std::str::from_utf8(&decoded).map_err(|_| "Invalid update signature encoding.")?;
    if decoded.lines().count() != 4 {
        return Err("Invalid update signature format.".into());
    }
    Signature::decode(decoded).map_err(|_| "Invalid update signature format.")?;
    Ok(())
}

fn sri(raw: &str) -> Result<[u8; 64]> {
    let mut parts = raw
        .split_ascii_whitespace()
        .filter_map(|part| part.strip_prefix("sha512-"));
    let bytes = parts
        .next()
        .and_then(|part| STANDARD.decode(part).ok())
        .and_then(|bytes| bytes.try_into().ok());
    if parts.next().is_some() {
        return Err("The update tarball has ambiguous SHA-512 integrity.".into());
    }
    bytes.ok_or_else(|| "The update tarball needs SHA-512 integrity.".into())
}

fn npm_candidate(bytes: &[u8], package: &str, target: UpdateTarget) -> Result<Candidate> {
    let data: NpmMetadata =
        serde_json::from_slice(bytes).map_err(|_| "Invalid npm update metadata.")?;
    let version = stable_version(&data.version)?;
    let filename = target.filename(&version);
    if data.name != package
        || data.updater.schema != 1
        || data.updater.target != target.key
        || data.updater.file != filename
        || data.updater.signed_filename != filename
    {
        return Err("The npm update package does not match this target.".into());
    }
    let url = secure_url(&data.dist.tarball)?;
    let integrity = sri(&data.dist.integrity)?;
    check_signature_field(&data.updater.signature)?;
    let signature = data.updater.signature;
    let notes = Some(data.updater.notes);
    let manifest = json!({
        "version": version.to_string(), "url": url, "signature": signature,
        "notes": notes, "pub_date": data.updater.pub_date
    });
    Ok(Candidate {
        version,
        notes,
        manifest,
        url,
        filename,
        signature,
        integrity: Some(integrity),
    })
}

pub struct NpmLookupError {
    pub announced_newer: bool,
    pub reason: String,
}

fn npm_lookup_error(
    bytes: &[u8],
    package: &str,
    installed: &Version,
    reason: String,
) -> NpmLookupError {
    #[derive(Deserialize)]
    struct Announcement {
        name: String,
        version: String,
    }

    let announced_newer = serde_json::from_slice::<Announcement>(bytes).is_ok_and(|data| {
        data.name == package
            && stable_version(&data.version).is_ok_and(|version| &version > installed)
    });
    NpmLookupError {
        announced_newer,
        reason,
    }
}

pub async fn npm(
    registry: &str,
    target: UpdateTarget,
    installed: &Version,
) -> std::result::Result<Candidate, NpmLookupError> {
    let network_error = |reason| NpmLookupError {
        announced_newer: false,
        reason,
    };
    let package = target.package();
    let url = package_url(registry, &package).map_err(network_error)?;
    let bytes = metadata(url, false).await.map_err(network_error)?;
    npm_candidate(&bytes, &package, target)
        .map_err(|reason| npm_lookup_error(&bytes, &package, installed, reason))
}

fn package_url(registry: &str, package: &str) -> Result<Url> {
    let mut url = secure_url(registry)?;
    url.path_segments_mut()
        .map_err(|_| "Invalid npm registry path.")?
        .pop_if_empty()
        .push(package)
        .push("latest");
    Ok(url)
}

pub async fn github(
    endpoint: &str,
    target: UpdateTarget,
    installed: &Version,
    short: bool,
) -> Result<(Version, Option<Candidate>)> {
    let bytes = metadata(secure_url(endpoint)?, short).await?;
    let manifest: Value =
        serde_json::from_slice(&bytes).map_err(|_| "Invalid GitHub update metadata.")?;
    let version = stable_version(
        manifest
            .get("version")
            .and_then(Value::as_str)
            .ok_or("Missing GitHub update version.")?,
    )?;
    if &version <= installed {
        return Ok((version, None));
    }
    let platform = manifest
        .get("platforms")
        .and_then(|platforms| platforms.get(target.key))
        .ok_or("The GitHub release does not contain an update for this target.")?;
    let signature = platform
        .get("signature")
        .and_then(Value::as_str)
        .ok_or("Missing GitHub update signature.")?;
    check_signature_field(signature)?;
    let url = secure_url(
        platform
            .get("url")
            .and_then(Value::as_str)
            .ok_or("Missing GitHub update URL.")?,
    )?;
    let filename = target.filename(&version);
    if url.path_segments().and_then(Iterator::last) != Some(&filename) {
        return Err("The GitHub update URL names an unexpected file.".into());
    }
    let signature = signature.to_owned();
    let notes = manifest
        .get("notes")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let candidate = Candidate {
        version: version.clone(),
        manifest,
        notes,
        url,
        filename,
        signature,
        integrity: None,
    };
    Ok((version, Some(candidate)))
}

pub async fn download(
    candidate: &Candidate,
    progress: impl FnMut(u64, Option<u64>),
) -> Result<NamedTempFile> {
    let http = client(15, 30, 600)?.build().map_err(http_error)?;
    download_with_client(&http, candidate, progress).await
}

async fn download_with_client(
    http: &Client,
    candidate: &Candidate,
    progress: impl FnMut(u64, Option<u64>),
) -> Result<NamedTempFile> {
    let temporary = NamedTempFile::new().map_err(io_error)?;
    let mut download = FileDownload {
        file: tokio::fs::File::from_std(temporary.reopen().map_err(io_error)?),
        digest: Sha512::new(),
        progress,
    };
    collect(http, candidate.url.clone(), DOWNLOAD_LIMIT, &mut download).await?;
    download.file.flush().await.map_err(io_error)?;
    if let Some(expected) = candidate.integrity
        && download.digest.finalize().as_slice() != expected
    {
        return Err("The npm tarball failed SHA-512 integrity verification.".into());
    }
    Ok(temporary)
}

pub fn read_payload(temporary: &Path, candidate: &Candidate) -> Result<Vec<u8>> {
    if candidate.integrity.is_some() {
        match_tar(
            File::open(temporary).map_err(io_error)?,
            &candidate.filename,
            ARCHIVE_LIMIT,
        )
    } else {
        std::fs::read(temporary).map_err(io_error)
    }
}

// Call only after Tauri verifies the full artifact and Minisign global signature.
pub fn check_signed_comment(candidate: &Candidate) -> Result<()> {
    let decoded = STANDARD
        .decode(&candidate.signature)
        .map_err(|_| "Invalid updater signature encoding.")?;
    let decoded =
        std::str::from_utf8(&decoded).map_err(|_| "Invalid updater signature encoding.")?;
    let signature = Signature::decode(decoded).map_err(|_| "Invalid updater signature.")?;
    let packet = decoded
        .lines()
        .nth(1)
        .and_then(|line| STANDARD.decode(line).ok())
        .ok_or("Invalid updater signature packet.")?;
    if !packet.starts_with(b"ED") {
        return Err("The update requires a prehashed signature.".into());
    }
    for (field, expected) in [
        ("file:", candidate.filename.clone()),
        ("version:", candidate.version.to_string()),
    ] {
        let mut values = signature
            .trusted_comment()
            .split('\t')
            .filter_map(|part| part.strip_prefix(field));
        if values.next() != Some(expected.as_str()) || values.next().is_some() {
            return Err(format!("Unexpected signed {field} field."));
        }
    }
    Ok(())
}

fn io_error(error: io::Error) -> String {
    error.to_string()
}

struct BudgetReader<R> {
    stream: R,
    left: u64,
}

impl<R: Read> Read for BudgetReader<R> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let size = buffer.len().min(self.left.saturating_add(1) as usize);
        let count = self.stream.read(&mut buffer[..size])?;
        self.left = self
            .left
            .checked_sub(count as u64)
            .ok_or_else(|| io::Error::other("Update archive exceeds its expanded size limit."))?;
        Ok(count)
    }
}

fn match_tar(input: impl Read, filename: &str, limit: u64) -> Result<Vec<u8>> {
    let mut reader = BudgetReader {
        stream: MultiGzDecoder::new(input),
        left: limit,
    };
    let mut header_bytes = [0; 512];
    let mut seen = HashSet::new();
    let mut payload = None;
    let payload_name = format!("package/{filename}");
    let mut entries = 0;
    let mut pax_pending = false;
    loop {
        reader.read_exact(&mut header_bytes).map_err(io_error)?;
        if header_bytes.iter().all(|byte| *byte == 0) {
            if pax_pending {
                return Err("Unattached npm archive PAX header.".into());
            }
            reader.read_exact(&mut header_bytes).map_err(io_error)?;
            if header_bytes.iter().any(|byte| *byte != 0) {
                return Err("Invalid npm archive end markers.".into());
            }
            let mut tail = [0; 4096];
            loop {
                let size = reader.read(&mut tail).map_err(io_error)?;
                if size == 0 {
                    break;
                }
                if tail[..size].iter().any(|byte| *byte != 0) {
                    return Err("Unexpected data after the npm archive.".into());
                }
            }
            break;
        }
        entries += 1;
        if entries > MAX_ENTRIES {
            return Err("Too many npm archive entries.".into());
        }
        let header = tar::Header::from_byte_slice(&header_bytes);
        let checksum: u32 = header_bytes
            .iter()
            .enumerate()
            .map(|(i, byte)| {
                if (148..156).contains(&i) {
                    32
                } else {
                    u32::from(*byte)
                }
            })
            .sum();
        if header.cksum().map_err(io_error)? != checksum {
            return Err("Bad npm archive header checksum.".into());
        }
        let size = header.entry_size().map_err(io_error)?;
        let name = header.path_bytes();
        let name = std::str::from_utf8(&name).map_err(|_| "Invalid npm archive entry name.")?;
        let kind = header.entry_type();
        let padding = (512 - size % 512) % 512;
        if size.saturating_add(padding) > reader.left {
            return Err("Update archive exceeds its expanded size limit.".into());
        }

        if kind.is_pax_local_extensions() || kind.is_pax_global_extensions() {
            if pax_pending
                || size > MAX_PAX
                || name.is_empty()
                || name.contains('\\')
                || name
                    .split('/')
                    .any(|segment| segment == ".." || segment.is_empty())
            {
                return Err("Unsafe npm archive PAX header.".into());
            }
            let mut bytes = vec![0; size as usize];
            reader.read_exact(&mut bytes).map_err(io_error)?;
            for field in tar::PaxExtensions::new(&bytes) {
                let field = field.map_err(io_error)?;
                if !matches!(
                    field.key().map_err(|_| "Invalid PAX key.")?,
                    "mtime" | "atime" | "ctime" | "uid" | "gid" | "uname" | "gname"
                ) {
                    return Err("Unsupported npm archive PAX field.".into());
                }
            }
            pax_pending = kind.is_pax_local_extensions();
        } else {
            let allowed = matches!(
                name,
                "package/package.json"
                    | "package/LICENSE"
                    | "package/THIRD_PARTY_NOTICES.txt"
                    | "package/README.md"
            );
            if !seen.insert(name.trim_end_matches('/').to_owned()) {
                return Err("Duplicate npm archive entry.".into());
            }
            pax_pending = false;
            if kind.is_file() && name == payload_name && size > 0 {
                let mut bytes = Vec::new();
                let count = (&mut reader)
                    .take(size)
                    .read_to_end(&mut bytes)
                    .map_err(io_error)?;
                if count as u64 != size {
                    return Err("Truncated npm update payload.".into());
                }
                payload = Some(bytes);
            } else if kind.is_file() && allowed
                || kind.is_dir() && size == 0 && matches!(name, "package" | "package/")
            {
                let count =
                    io::copy(&mut (&mut reader).take(size), &mut io::sink()).map_err(io_error)?;
                if count != size {
                    return Err("Truncated npm archive entry.".into());
                }
            } else {
                return Err("Unexpected npm archive entry.".into());
            }
        }
        reader
            .read_exact(&mut [0; 512][..padding as usize])
            .map_err(io_error)?;
    }
    if !seen.contains("package/package.json") {
        return Err("Missing npm archive package metadata.".into());
    }
    payload.ok_or_else(|| "The npm archive is missing the expected update.".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::{Compression, write::GzEncoder};
    use minisign_verify::PublicKey;
    use rustls::pki_types::{CertificateDer, PrivateKeyDer, pem::PemObject};
    use std::io::{BufRead, BufReader, Write};
    use std::net::{SocketAddr, TcpListener};
    use std::sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    };

    const MAC: UpdateTarget = UpdateTarget {
        key: "darwin-aarch64",
        platform: "darwin-arm64",
        extension: ".app.tar.gz",
    };
    const WINDOWS: UpdateTarget = UpdateTarget {
        key: "windows-x86_64",
        platform: "win32-x64",
        extension: "-setup.exe",
    };
    const MAC_SIG: &str = include_str!("../tests/fixtures/updater/macos.sig");
    const WINDOWS_SIG: &str = include_str!("../tests/fixtures/updater/windows.sig");

    #[test]
    fn bounded_archive_accepts_only_the_expected_regular_payload() {
        let payload = "package/Mivark-9.8.7-darwin-arm64.app.tar.gz";
        let filename = &payload["package/".len()..];
        let archive = |entries: &[(&str, &[u8], tar::EntryType)]| {
            let writer = GzEncoder::new(Vec::new(), Compression::fast());
            let mut builder = tar::Builder::new(writer);
            for (name, bytes, kind) in entries {
                let mut header = tar::Header::new_gnu();
                if name.contains("../") {
                    header.as_gnu_mut().unwrap().name[..name.len()]
                        .copy_from_slice(name.as_bytes());
                } else {
                    header.set_path(name).unwrap();
                }
                header.set_mode(0o644);
                header.set_size(bytes.len() as u64);
                header.set_entry_type(*kind);
                header.set_cksum();
                builder.append(&header, *bytes).unwrap();
            }
            builder.into_inner().unwrap().finish().unwrap()
        };

        let regular = tar::EntryType::Regular;
        let manifest = ("package/package.json", b"{}".as_slice(), regular);
        let good = (payload, b"payload".as_slice(), regular);
        let bytes = archive(&[manifest, good]);
        assert_eq!(
            match_tar(bytes.as_slice(), filename, 4096).unwrap(),
            b"payload"
        );
        assert!(
            match_tar(bytes.as_slice(), filename, 550)
                .unwrap_err()
                .contains("size limit")
        );
        let truncated = &bytes[..bytes.len() - 5];
        assert!(match_tar(truncated, filename, 4096).is_err());
        for invalid in [
            vec![manifest],
            vec![manifest, good, good],
            vec![manifest, good, ("package/../escape", b"x", regular)],
            vec![
                manifest,
                good,
                ("package/README.md", b"", tar::EntryType::Symlink),
            ],
            vec![manifest, (payload, b"", tar::EntryType::Link)],
        ] {
            assert!(match_tar(archive(&invalid).as_slice(), filename, 4096).is_err());
        }
        assert_eq!(METADATA_LIMIT, 1_048_576);
        assert_eq!(DOWNLOAD_LIMIT, 268_435_456);
        assert_eq!(ARCHIVE_LIMIT, 268_435_456);
    }

    #[test]
    fn validates_real_tauri_signatures_and_binds_target_version_and_filename() {
        let url = package_url(
            "https://mirror.test/cache/npm/",
            "@foo/mivark-updater-darwin-arm64",
        )
        .unwrap();
        assert_eq!(
            url.path(),
            "/cache/npm/@foo%2Fmivark-updater-darwin-arm64/latest"
        );
        let version = Version::parse("9.8.7").unwrap();
        let key = STANDARD
            .decode(include_str!("../tests/fixtures/updater/minisign.pub").trim())
            .unwrap();
        let key = PublicKey::decode(std::str::from_utf8(&key).unwrap()).unwrap();
        for (target, signature) in [(MAC, MAC_SIG), (WINDOWS, WINDOWS_SIG)] {
            let signed = signature.trim();
            let bytes = format!("Mivark {} fixture\n", target.platform);
            let decoded = STANDARD.decode(signed).unwrap();
            let signature = Signature::decode(std::str::from_utf8(&decoded).unwrap()).unwrap();
            key.verify(bytes.as_bytes(), &signature, false).unwrap();
            assert!(key.verify(b"Wrong payload", &signature, false).is_err());

            let package = target.package();
            let file = target.filename(&version);
            let metadata = json!({
                "name": package, "version": version.to_string(),
                "dist": { "tarball": "https://cdn.example.invalid/archive.tgz?expiry=1234", "integrity": format!("sha512-{}", STANDARD.encode([0;64])) },
                "mivarkUpdater": {
                    "schema": 1, "target": target.key(), "file": file, "signedFilename": file,
                    "pubDate": "2026-01-01T00:00:00.000Z", "signature": signed, "notes": "test"
                }
            });
            let encode = |value: &Value| serde_json::to_vec(value).unwrap();
            let mut candidate = npm_candidate(&encode(&metadata), &package, target).unwrap();
            check_signed_comment(&candidate).unwrap();
            candidate.filename.push_str(".old");
            assert!(
                check_signed_comment(&candidate)
                    .unwrap_err()
                    .contains("file:")
            );
            candidate.filename = file;
            candidate.version.patch += 1;
            assert!(
                check_signed_comment(&candidate)
                    .unwrap_err()
                    .contains("version:")
            );

            for (pointer, value) in [
                ("/dist/integrity", Value::Null),
                ("/dist/integrity", json!("sha512-bogus")),
                ("/mivarkUpdater/target", json!("wrong-target")),
                ("/mivarkUpdater/file", json!("../invalid")),
                ("/version", json!("9.8.7-preview")),
            ] {
                let mut invalid = metadata.clone();
                *invalid.pointer_mut(pointer).unwrap() = value;
                assert!(npm_candidate(&encode(&invalid), &package, target).is_err());
                let failure = npm_lookup_error(
                    &encode(&invalid),
                    &package,
                    &Version::new(9, 8, 6),
                    "invalid metadata".into(),
                );
                assert_eq!(failure.announced_newer, pointer != "/version");
            }
        }
    }

    fn tls_server() -> (SocketAddr, Arc<AtomicBool>, std::thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let address = listener.local_addr().unwrap();
        let cert = CertificateDer::from_pem_slice(include_bytes!(
            "../tests/fixtures/updater/localhost-cert.pem"
        ))
        .unwrap();
        let key = PrivateKeyDer::from_pem_slice(include_bytes!(
            "../tests/fixtures/updater/localhost-key.pem"
        ))
        .unwrap();
        let server = Arc::new(
            rustls::ServerConfig::builder()
                .with_no_client_auth()
                .with_single_cert(vec![cert], key)
                .unwrap(),
        );
        let done = Arc::new(AtomicBool::new(false));
        let stopped = done.clone();
        let task = std::thread::spawn(move || {
            while !stopped.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((socket, _)) => {
                        socket.set_nonblocking(false).unwrap();
                        socket
                            .set_read_timeout(Some(Duration::from_secs(2)))
                            .unwrap();
                        socket
                            .set_write_timeout(Some(Duration::from_secs(2)))
                            .unwrap();
                        let conn = rustls::ServerConnection::new(server.clone()).unwrap();
                        let mut tls = rustls::StreamOwned::new(conn, socket);
                        let mut reader = BufReader::new(&mut tls);
                        let mut first_line = String::new();
                        if reader.read_line(&mut first_line).is_err() {
                            continue;
                        }
                        while reader
                            .read_line(&mut String::new())
                            .is_ok_and(|size| size > 2)
                        {}
                        let path = first_line.split_whitespace().nth(1).unwrap_or_default();
                        let response = match path {
                            "/cross" => format!("HTTP/1.1 302 Found\r\nLocation: https://127.0.0.1:{}/result?token=abc\r\nContent-Length: 0\r\nConnection: close\r\n\r\n", address.port()),
                            "/downgrade" => format!("HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:{}/result\r\nContent-Length: 0\r\nConnection: close\r\n\r\n", address.port()),
                            "/loop" => "HTTP/1.1 302 Found\r\nLocation: /loop\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".into(),
                            "/oversize" => "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n4\r\nabcd\r\n4\r\nefgh\r\n0\r\n\r\n".into(),
                            _ => "HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\ngood".into(),
                        };
                        let _ = tls.write_all(response.as_bytes());
                        tls.conn.send_close_notify();
                        let _ = tls.flush();
                    }
                    Err(err) if err.kind() == io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(5))
                    }
                    Err(err) => panic!("Local test TLS server failed: {err}"),
                }
            }
        });
        (address, done, task)
    }

    #[test]
    fn uses_test_root_only_in_local_client_and_bounds_redirects_and_streams() {
        let http = client(2, 2, 4)
            .unwrap()
            .no_proxy()
            .tls_certs_only([reqwest::Certificate::from_pem(include_bytes!(
                "../tests/fixtures/updater/localhost-root.pem"
            ))
            .unwrap()])
            .build()
            .unwrap();
        let (address, done, server) = tls_server();
        let outcome = tauri::async_runtime::block_on(async {
            let mut bytes = Vec::new();
            let url =
                |path| Url::parse(&format!("https://localhost:{}{path}", address.port())).unwrap();
            collect(&http, url("/cross"), 4, &mut bytes).await?;
            if bytes != b"good" {
                return Err("Cross-origin redirect consumed unexpected bytes.".to_string());
            }
            for path in ["/downgrade", "/loop"] {
                if collect(&http, url(path), 50, &mut Vec::new()).await.is_ok() {
                    return Err(format!("Allowed forbidden redirect {path}."));
                }
            }
            let error = collect(&http, url("/oversize"), 7, &mut Vec::new())
                .await
                .unwrap_err();
            if !error.contains("size limit") {
                return Err(error);
            }
            let mut candidate = Candidate {
                version: Version::new(9, 8, 7),
                notes: None,
                manifest: Value::Null,
                url: url("/result"),
                filename: "test".into(),
                signature: String::new(),
                integrity: Some([0; 64]),
            };
            let error = download_with_client(&http, &candidate, |_, _| {})
                .await
                .unwrap_err();
            assert!(error.contains("SHA-512"));
            candidate.integrity = Some(Sha512::digest(b"good").into());
            let artifact = download_with_client(&http, &candidate, |_, _| {}).await?;
            assert_eq!(std::fs::read(artifact.path()).unwrap(), b"good");
            Ok(())
        });
        done.store(true, Ordering::Relaxed);
        server.join().unwrap();
        outcome.unwrap();
    }
}

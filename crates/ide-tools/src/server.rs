//! `openidea-server` builds for remote development: the release of this
//! version publishes one per supported host platform (see `release-build.yml`).

use crate::process::Http;
use crate::{InstallEvent, fetch_verified, sources};
use ide_core::CancellationToken;
use ide_core::error::ErrorKind;
use ide_core::{IdeError, IdeResult};
use std::io::Read;
use std::path::{Path, PathBuf};

/// Fork: the only host of the server builds. Upstream also tries its CNB mirror (l0ng-ai on
/// CNB), which carries upstream's releases, not the fork's: the remote-dev server is never
/// downloaded from there.
const RELEASES: &str = "https://github.com/inno-bit-lab/ibl-openidea/releases/download";

/// Where [`fetch`] downloads a server from.
#[derive(Clone, Debug, Default)]
pub struct ReleaseSource {
    /// Upstream: try the CNB mirror before GitHub (the app's update source is CNB). The fork has
    /// no mirror, so this changes nothing: every source is the fork's GitHub release.
    pub prefer_mirror: bool,
    /// The updater's minisign public key (tauri.conf.json `plugins.updater.pubkey`). Releases
    /// sign each server archive with the updater key, so a signed archive verifies whichever
    /// source served it.
    pub updater_pubkey: Option<String>,
}

impl ReleaseSource {
    fn bases(&self) -> &'static [&'static str] {
        &[RELEASES]
    }
}

/// Host platforms with a published server (Rust's `OS`-`ARCH` names).
pub const PLATFORMS: &[(&str, &str)] = &[
    ("linux", "x86_64"),
    ("linux", "aarch64"),
    ("macos", "aarch64"),
    ("macos", "x86_64"),
    ("windows", "x86_64"),
    ("windows", "aarch64"),
];

/// The release asset of the server for `os`-`arch` (gzip-compressed binary).
pub fn asset_name(os: &str, arch: &str) -> String {
    format!("openidea-server-{os}-{arch}.gz")
}

/// Where a downloaded server of `version` is kept.
pub fn cached_path(app_data: &Path, version: &str, os: &str, arch: &str) -> PathBuf {
    app_data.join("server").join(version).join(format!("{os}-{arch}")).join("openidea-server")
}

/// The server of `version` for `os`-`arch`: the cached download, or the release
/// asset downloaded now. A signed archive (`.sig`, the updater key) is taken from the fork's
/// GitHub release; a release without signatures falls back to its `.sha256`.
pub fn fetch(
    app_data: &Path,
    version: &str,
    os: &str,
    arch: &str,
    source: &ReleaseSource,
    cancel: &CancellationToken,
    emit: &dyn Fn(InstallEvent),
) -> IdeResult<PathBuf> {
    let dest = cached_path(app_data, version, os, arch);
    if dest.is_file() {
        return Ok(dest);
    }
    if !PLATFORMS.contains(&(os, arch)) {
        return Err(IdeError::unavailable(format!("remote development does not support {os}-{arch} hosts")));
    }
    let name = asset_name(os, arch);
    let url = format!("{RELEASES}/v{version}/{name}");
    let dir = dest.parent().expect("cached path has a parent");
    std::fs::create_dir_all(dir)?;
    let staging = tempfile_dir(dir)?;
    let result = (|| {
        let http = Http::new(&ide_core::tool_path::search_path())?.https_only();
        ensure_published(&http, &url, version, os, arch, cancel)?;
        if let Some(pubkey) = source.updater_pubkey.as_deref()
            && let Some(archive) = fetch_signed(&http, source.bases(), version, &name, pubkey, &staging, cancel, emit)?
        {
            return install(&archive, &staging, &dest);
        }
        // The binary runs on the remote host: never install it unverified.
        let checksum_url = format!("{url}.sha256");
        let sha256 = sources::parse_checksum(&http.get_text(&checksum_url, cancel)?, &name)
            .ok_or_else(|| IdeError::unavailable(format!("no SHA-256 for {name} at {checksum_url}")))?;
        let dl = sources::Download {
            version: version.to_owned(),
            checksum_url: None,
            name,
            url,
            size: None,
            sha256: Some(sha256),
        };
        // The remote server binary is not part of Tools › Download sources: it always comes
        // from its own release.
        let archive = fetch_verified(&Default::default(), &http, &dl, &staging, cancel, emit)?;
        install(&archive, &staging, &dest)
    })();
    let _ = std::fs::remove_dir_all(&staging);
    result
}

/// Fork: what [`fetch`] answers when the release has no server for `os`-`arch`: it has only those it
/// was asked to build (`scripts/release-plan.ts`). `NotFound` alone does not say so: a file missing
/// on this computer gives it too.
pub fn not_released(version: &str, os: &str, arch: &str) -> IdeError {
    IdeError::not_found(format!("release v{version} has no remote development server for {os}-{arch} hosts"))
}

/// Fork: fails with [`not_released`] when the release has no server at `url`. Each one is published
/// with its `.sha256`.
fn ensure_published(
    http: &Http,
    url: &str,
    version: &str,
    os: &str,
    arch: &str,
    cancel: &CancellationToken,
) -> IdeResult<()> {
    // A 404 reads as `[]`. Any other failure is for the download to report.
    if http.get_text_or_empty_on_404(&format!("{url}.sha256"), cancel).is_ok_and(|text| text == "[]") {
        return Err(not_released(version, os, arch));
    }
    Ok(())
}

/// The archive from the first of `bases` that has a signature for it, verified against
/// `pubkey`. `None` when no source has a signature (a release built without the updater key);
/// an error when a signature exists but no source served an archive that matches it.
#[allow(clippy::too_many_arguments)]
fn fetch_signed(
    http: &Http,
    bases: &[&str],
    version: &str,
    name: &str,
    pubkey: &str,
    staging: &Path,
    cancel: &CancellationToken,
    emit: &dyn Fn(InstallEvent),
) -> IdeResult<Option<PathBuf>> {
    let archive = staging.join(name);
    let mut failures = Vec::new();
    for base in bases {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let url = format!("{base}/v{version}/{name}");
        let signature = match http.get_text_or_empty_on_404(&format!("{url}.sig"), cancel) {
            Ok(text) if !text.trim().is_empty() => text,
            Ok(_) => continue,
            Err(e) if e.kind == ErrorKind::Cancelled => return Err(e),
            Err(e) => {
                failures.push(format!("{url}.sig: {}", e.message));
                continue;
            }
        };
        let _ = std::fs::remove_file(&archive);
        let checked = http
            .download(&url, &archive, None, cancel, emit)
            .and_then(|()| Ok(std::fs::read(&archive)?))
            .and_then(|bytes| verify_signature(pubkey, &bytes, &signature).map_err(IdeError::unavailable));
        match checked {
            Ok(()) => return Ok(Some(archive)),
            Err(e) if e.kind == ErrorKind::Cancelled => return Err(e),
            Err(e) => failures.push(format!("{url}: {}", e.message)),
        }
    }
    if failures.is_empty() {
        return Ok(None);
    }
    Err(IdeError::unavailable(format!("no verified {name}: {}", failures.join("; "))))
}

/// Checks `data` against a Tauri updater signature: both the key and the `.sig` file are the
/// base64 of minisign's text format.
fn verify_signature(pubkey: &str, data: &[u8], signature: &str) -> Result<(), String> {
    use base64::Engine as _;
    let decode = |text: &str, what: &str| {
        base64::engine::general_purpose::STANDARD
            .decode(text.trim())
            .ok()
            .and_then(|bytes| String::from_utf8(bytes).ok())
            .ok_or_else(|| format!("unreadable {what}"))
    };
    let key = minisign_verify::PublicKey::decode(&decode(pubkey, "public key")?).map_err(|e| e.to_string())?;
    let signature = minisign_verify::Signature::decode(&decode(signature, "signature")?).map_err(|e| e.to_string())?;
    key.verify(data, &signature, true).map_err(|_| "the signature does not match".to_owned())
}

/// Unpacks the verified `archive` into the cache entry `dest`.
fn install(archive: &Path, staging: &Path, dest: &Path) -> IdeResult<PathBuf> {
    let unpacked = staging.join("openidea-server");
    let mut gz = flate2::read::GzDecoder::new(std::fs::File::open(archive)?);
    std::io::copy(&mut gz, &mut std::fs::File::create(&unpacked)?)?;
    drop(gz);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&unpacked, std::fs::Permissions::from_mode(0o755))?;
    }
    std::fs::rename(&unpacked, dest)?;
    // The executable is the cache entry; keeping the archive only optimizes SSH uploads.
    let _ = std::fs::rename(archive, dest.with_extension("gz"));
    Ok(dest.to_path_buf())
}

/// The cached release gzip, if it unpacks to the selected server binary.
pub fn matching_archive(binary: &Path, expected: blake3::Hash) -> Option<Vec<u8>> {
    let archive = binary.with_extension("gz");
    let binary_size = binary.metadata().ok()?.len();
    let meta = archive.metadata().ok()?;
    if !meta.is_file() || meta.len() >= binary_size {
        return None;
    }
    let mut packed = Vec::with_capacity(meta.len().try_into().ok()?);
    std::fs::File::open(archive).ok()?.take(binary_size).read_to_end(&mut packed).ok()?;
    if packed.len() as u64 >= binary_size {
        return None;
    }
    // The receiver decodes every gzip member. Read one byte past the expected size
    // so a correct-sized stream still has its trailer and any remaining input checked.
    let gzip = flate2::read::MultiGzDecoder::new(packed.as_slice());
    let mut hash = blake3::Hasher::new();
    let decoded_size = std::io::copy(&mut gzip.take(binary_size.checked_add(1)?), &mut hash).ok()?;
    (decoded_size == binary_size && hash.finalize() == expected).then_some(packed)
}

fn tempfile_dir(parent: &Path) -> IdeResult<PathBuf> {
    // Unique per call: two windows of this process may download at once.
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let dir = parent.join(format!(".download-{}-{n}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir)?;
    Ok(dir)
}

#[cfg(test)]
mod tests {
    use super::*;

    // A throwaway key pair and a signature of PAYLOAD, made with `tauri signer generate` / `sign`.
    const PUBKEY: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IEFDRjEyM0Y5NkQ2N0MxQzIKUldUQ3dXZHQrU1B4ckljNDNHNXR6QnBUQUI2WUVuSlZtNVk0cVYveGpmcEQ3cG1yYzlJN2thK24K";
    const PAYLOAD: &[u8] = b"openidea-server test payload\n";
    const SIGNATURE: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVUQ3dXZHQrU1B4ckZwcVlHejllNUl1T3h3Nk1ybVNPeWh6dTR5dXBwRmNSblE0ODBWZkdRLzZPZU16Y3NBN1hnbnpBNTk3K0VZQlk0bGkyaFlJdklQc3ZWWFdwK2F0ZEE0PQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk1OTYxNTY5CWZpbGU6cGF5bG9hZC5negpBNm52UVFPdEczK3NLZnVyOXBtVk1uUnFnYUNyRXF1bWpYbWN2RGt1SFEwV0x1b0dxb204RjJIYmo2dWlmSUtqaXdWdnRXVk9BYnpZQWFXM2JVVEhCdz09Cg==";

    #[test]
    fn archives_verify_against_the_updater_key() {
        assert_eq!(verify_signature(PUBKEY, PAYLOAD, SIGNATURE), Ok(()));
        assert_eq!(verify_signature(PUBKEY, PAYLOAD, &format!("{SIGNATURE}\n")), Ok(()));
        assert!(verify_signature(PUBKEY, b"tampered payload\n", SIGNATURE).is_err());
        assert!(verify_signature(PUBKEY, PAYLOAD, "not base64!").is_err());
    }

    /// Fork: whatever the update source, servers come from the fork's GitHub release only, never
    /// from upstream's CNB mirror.
    #[test]
    fn servers_come_from_the_fork_release_only() {
        for prefer_mirror in [false, true] {
            let source = ReleaseSource { prefer_mirror, updater_pubkey: None };
            assert_eq!(source.bases(), [RELEASES]);
            assert!(source.bases().iter().all(|base| base.starts_with("https://github.com/inno-bit-lab/")));
        }
        assert!(!include_str!("server.rs").contains(concat!("cnb", ".cool")));
    }

    #[test]
    fn names_and_cache_layout() {
        assert_eq!(asset_name("linux", "x86_64"), "openidea-server-linux-x86_64.gz");
        let p = cached_path(Path::new("/data"), "1.2.3", "linux", "aarch64");
        assert_eq!(p, Path::new("/data/server/1.2.3/linux-aarch64/openidea-server"));
        assert_eq!(RELEASES, "https://github.com/inno-bit-lab/ibl-openidea/releases/download");
    }

    #[test]
    fn cached_archive_must_decode_to_the_selected_build() {
        use std::io::Write as _;
        let pack = |bytes: &[u8]| {
            let mut gzip = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::best());
            gzip.write_all(bytes).unwrap();
            gzip.finish().unwrap()
        };
        let tmp = tempfile::tempdir().unwrap();
        let binary = tmp.path().join("openidea-server");
        let archive = binary.with_extension("gz");
        let payload = [b'a'; 4096];
        let expected = blake3::hash(&payload);
        std::fs::write(&binary, payload).unwrap();
        assert!(matching_archive(&binary, expected).is_none());

        let gzip = pack(&payload);
        std::fs::write(&archive, &gzip).unwrap();
        assert_eq!(matching_archive(&binary, expected), Some(gzip.clone()));

        let extra_member = pack(b"extra output");
        for invalid in [
            pack(&[b'b'; 4096]),
            gzip[..gzip.len() - 1].to_vec(),
            [gzip.as_slice(), &extra_member].concat(),
            [gzip.as_slice(), b"trailing junk"].concat(),
        ] {
            std::fs::write(&archive, &invalid).unwrap();
            assert!(matching_archive(&binary, expected).is_none());
        }
    }

    /// Fork: the macOS and Windows servers are only in the releases asked to build them.
    #[test]
    fn a_release_without_the_server_of_a_platform_says_so() {
        use std::io::{BufRead as _, Write as _};
        let http = Http::new(&ide_core::tool_path::search_path()).unwrap().allow_insecure();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let mut stream = stream.unwrap();
                let mut lines = std::io::BufReader::new(&stream).lines().map(Result::unwrap);
                let request = lines.next().unwrap();
                lines.find(|line| line.is_empty()).unwrap();
                let status = if request.starts_with("GET /published.gz.sha256 ") {
                    "200 OK"
                } else if request.starts_with("GET /refused.gz.sha256 ") {
                    "403 Forbidden"
                } else {
                    "404 Not Found"
                };
                let reply = format!("HTTP/1.1 {status}\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok");
                stream.write_all(reply.as_bytes()).unwrap();
            }
        });
        let check = |name: &str| {
            let url = format!("{base}/{name}.gz");
            ensure_published(&http, &url, "0.5.0", "windows", "x86_64", &CancellationToken::new())
        };
        let e = check("missing").unwrap_err();
        assert_eq!(e.kind, ErrorKind::NotFound);
        assert_eq!(e.message, "release v0.5.0 has no remote development server for windows-x86_64 hosts");
        assert!(check("published").is_ok());
        // Not an answer about the release: the download reports it.
        assert!(check("refused").is_ok());
    }

    #[test]
    fn unsupported_hosts_are_refused_without_downloading() {
        let tmp = tempfile::tempdir().unwrap();
        let e = fetch(
            tmp.path(),
            "1.2.3",
            "freebsd",
            "x86_64",
            &ReleaseSource::default(),
            &CancellationToken::new(),
            &|_| {},
        )
        .unwrap_err();
        assert!(e.message.contains("freebsd-x86_64"), "{e:?}");
    }
}

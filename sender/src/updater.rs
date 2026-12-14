//! Signed auto-update from GitHub Releases (or a mirror).
//!
//! - Release assets: roomcast-sender-update.json (manifest), roomcast-sender.exe, roomcast-sender.exe.minisig.
//! - The exe is verified with minisign (key compiled in, see update-pubkey.txt) and the signature's trusted
//!   comment must be exactly "roomcast-sender <version>", so an old signed build cannot be passed off as new.
//! - Policy (channel, hold, pin) comes from the server; versions that failed to start are never retried.
//! - Applying (swap + restart + rollback) is done by the caller when the sender is not live; a sharing machine
//!   (always live) also applies after `idle_minutes` without viewers or inside the nightly `window`, see
//!   [`may_apply_while_live`].

use crate::api::{UpdatePolicy, VERSION};
use crate::config;
use anyhow::{Context, Result, anyhow, bail};
use serde::Deserialize;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

pub const REPO: &str = "alee-ibrahim/roomcast";
const PUBKEY: &str = include_str!("../update-pubkey.txt");
const MANIFEST: &str = "roomcast-sender-update.json";
const MAX_EXE_BYTES: u64 = 200 * 1024 * 1024;

#[derive(Debug, Clone, Deserialize)]
pub struct Manifest {
    pub version: String,
    pub exe_url: String,
    pub signature_url: String,
    #[serde(default)]
    pub notes: Option<String>,
}

#[derive(Debug, Clone)]
pub struct Staged {
    pub version: String,
    pub path: PathBuf,
}

fn bad_versions_file() -> PathBuf {
    config::dir().join("bad-versions.txt")
}

pub fn health_file() -> PathBuf {
    config::dir().join("update-health.txt")
}

pub fn is_bad(version: &str) -> bool {
    std::fs::read_to_string(bad_versions_file()).map(|s| s.lines().any(|l| l.trim() == version)).unwrap_or(false)
}

fn mark_bad(version: &str) {
    let mut s = std::fs::read_to_string(bad_versions_file()).unwrap_or_default();
    s.push_str(version);
    s.push('\n');
    let _ = std::fs::write(bad_versions_file(), s);
}

/// The new process calls this once it is up (tray + capture + encoder running).
pub fn report_healthy() {
    let _ = std::fs::write(health_file(), VERSION);
}

fn manifest_url(agent: &ureq::Agent, policy: &UpdatePolicy, mirror: Option<&str>) -> Result<Option<String>> {
    if let Some(pin) = &policy.pin {
        return Ok(Some(match mirror {
            Some(m) => format!("{}/v{pin}/{MANIFEST}", m.trim_end_matches('/')),
            None => format!("https://github.com/{REPO}/releases/download/v{pin}/{MANIFEST}"),
        }));
    }
    if policy.hold {
        return Ok(None);
    }
    if let Some(m) = mirror {
        let ch = if policy.channel == "beta" { "beta" } else { "latest" };
        return Ok(Some(format!("{}/{ch}/{MANIFEST}", m.trim_end_matches('/'))));
    }
    if policy.channel != "beta" {
        // "latest" is the newest non-prerelease release; no API call (and no rate limit) needed.
        return Ok(Some(format!("https://github.com/{REPO}/releases/latest/download/{MANIFEST}")));
    }
    #[derive(Deserialize)]
    struct Asset {
        name: String,
        browser_download_url: String,
    }
    #[derive(Deserialize)]
    struct Release {
        draft: bool,
        assets: Vec<Asset>,
    }
    let mut res = agent
        .get(&format!("https://api.github.com/repos/{REPO}/releases?per_page=15"))
        .header("accept", "application/vnd.github+json")
        .call()
        .context("GitHub releases")?;
    let releases: Vec<Release> = res.body_mut().read_json()?;
    Ok(releases
        .into_iter()
        .filter(|r| !r.draft)
        .find_map(|r| r.assets.into_iter().find(|a| a.name == MANIFEST).map(|a| a.browser_download_url)))
}

/// What to install, if anything, under this policy.
pub fn check(agent: &ureq::Agent, policy: &UpdatePolicy, mirror: Option<&str>) -> Result<Option<Manifest>> {
    let Some(url) = manifest_url(agent, policy, mirror)? else { return Ok(None) };
    let mut res = agent.get(&url).call().with_context(|| format!("GET {url}"))?;
    let m: Manifest = res.body_mut().read_json().context("update manifest")?;
    let current = semver::Version::parse(VERSION)?;
    let offered = semver::Version::parse(&m.version).context("manifest version")?;
    let wanted = match &policy.pin {
        Some(pin) => offered.to_string() == *pin && offered != current,
        None => offered > current,
    };
    if !wanted || is_bad(&m.version) {
        return Ok(None);
    }
    Ok(Some(m))
}

pub fn verify(exe: &[u8], signature: &str, version: &str) -> Result<()> {
    let key_line = PUBKEY.lines().map(str::trim).find(|l| !l.is_empty() && !l.starts_with("untrusted comment"));
    let pk = minisign_verify::PublicKey::from_base64(key_line.ok_or_else(|| anyhow!("no update public key"))?)
        .map_err(|e| anyhow!("update public key: {e}"))?;
    let sig = minisign_verify::Signature::decode(signature).map_err(|e| anyhow!("signature: {e}"))?;
    pk.verify(exe, &sig, false).map_err(|e| anyhow!("signature does not verify: {e}"))?;
    let expected = format!("roomcast-sender {version}");
    if sig.trusted_comment().trim() != expected {
        bail!("signature is for \"{}\", expected \"{expected}\"", sig.trusted_comment());
    }
    Ok(())
}

/// Downloads and verifies the exe into %APPDATA%\roomcast\updates\<version>\.
pub fn download(agent: &ureq::Agent, m: &Manifest) -> Result<Staged> {
    let dir = config::dir().join("updates").join(&m.version);
    let path = dir.join("roomcast-sender.exe");
    let signature = agent.get(&m.signature_url).call().context("download signature")?.body_mut().read_to_string()?;
    let exe = agent
        .get(&m.exe_url)
        .call()
        .context("download update")?
        .body_mut()
        .with_config()
        .limit(MAX_EXE_BYTES)
        .read_to_vec()?;
    verify(&exe, &signature, &m.version)?;
    std::fs::create_dir_all(&dir)?;
    std::fs::write(&path, &exe)?;
    tracing::info!("update {} downloaded and verified", m.version);
    Ok(Staged { version: m.version.clone(), path })
}

/// Swaps the running exe for the staged one, starts it and waits for it to report healthy.
/// Ok(true): the new version runs, the caller must exit now. Ok(false): it failed and was rolled back.
pub fn apply(staged: &Staged) -> Result<bool> {
    let exe = std::env::current_exe()?;
    let old = exe.with_file_name("roomcast-sender.old.exe");
    let _ = std::fs::remove_file(&old);
    let _ = std::fs::remove_file(health_file());
    // Windows lets a running exe be renamed, not overwritten.
    std::fs::rename(&exe, &old).context("rename the running exe")?;
    if let Err(e) = std::fs::copy(&staged.path, &exe) {
        let _ = std::fs::rename(&old, &exe);
        return Err(e).context("install the update");
    }
    let mut child = match Command::new(&exe).arg("--updated-from").arg(VERSION).spawn() {
        Ok(c) => c,
        Err(e) => {
            rollback(&exe, &old, &staged.version);
            return Err(e).context("start the new version");
        }
    };
    let deadline = Instant::now() + Duration::from_secs(90);
    while Instant::now() < deadline {
        std::thread::sleep(Duration::from_secs(1));
        if std::fs::read_to_string(health_file()).is_ok_and(|v| v.trim() == staged.version) {
            tracing::info!("update to {} is healthy", staged.version);
            return Ok(true);
        }
        if let Ok(Some(status)) = child.try_wait() {
            tracing::error!("update {} exited with {status}", staged.version);
            break;
        }
    }
    let _ = child.kill();
    let _ = child.wait();
    rollback(&exe, &old, &staged.version);
    Ok(false)
}

/// Minutes since local midnight for "HH:MM" (24:00 allowed as an end).
fn minute_of_day(hhmm: &str) -> Option<u32> {
    let (h, m) = hhmm.split_once(':')?;
    let (h, m): (u32, u32) = (h.parse().ok()?, m.parse().ok()?);
    (m < 60 && (h < 24 || (h == 24 && m == 0))).then_some(h * 60 + m)
}

/// Is `now` (minutes since local midnight) inside "HH:MM-HH:MM"? Windows may cross midnight.
pub fn in_window(window: &str, now: u32) -> bool {
    let Some((a, b)) = window.split_once('-') else { return false };
    let (Some(start), Some(end)) = (minute_of_day(a), minute_of_day(b)) else { return false };
    if start <= end { (start..end).contains(&now) } else { now >= start || now < end }
}

/// A machine that shares all the time is always live, so "only when not live" would mean never: it may apply a staged update
/// once nobody has watched for `idle_minutes`, or inside the nightly window, whichever comes first.
pub fn may_apply_while_live(policy: &UpdatePolicy, unwatched_for: Option<Duration>, local_minute: u32) -> bool {
    let idle = match (policy.idle_minutes, unwatched_for) {
        (Some(n), Some(d)) if n > 0 => d >= Duration::from_secs(u64::from(n) * 60),
        _ => false,
    };
    idle || policy.window.as_deref().is_some_and(|w| in_window(w, local_minute))
}

fn rollback(exe: &Path, old: &Path, version: &str) {
    tracing::error!("rolling back the update to {version}");
    let _ = std::fs::remove_file(exe);
    if let Err(e) = std::fs::rename(old, exe) {
        tracing::error!("rollback failed: {e}");
    }
    mark_bad(version);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_garbage_signatures() {
        assert!(verify(b"exe", "not a signature", "1.2.3").is_err());
    }

    #[test]
    fn pinned_policy_uses_the_tagged_release() {
        let agent = crate::api::agent();
        let p = UpdatePolicy { channel: "stable".into(), hold: true, pin: Some("1.2.3".into()), ..Default::default() };
        let url = manifest_url(&agent, &p, None).unwrap().unwrap();
        assert!(url.ends_with("/releases/download/v1.2.3/roomcast-sender-update.json"));
        let held = UpdatePolicy { channel: "stable".into(), hold: true, pin: None, ..Default::default() };
        assert!(manifest_url(&agent, &held, None).unwrap().is_none());
        let mirror = UpdatePolicy { channel: "beta".into(), hold: false, pin: None, ..Default::default() };
        assert_eq!(
            manifest_url(&agent, &mirror, Some("https://m.example.org/rc/")).unwrap().unwrap(),
            "https://m.example.org/rc/beta/roomcast-sender-update.json"
        );
    }

    #[test]
    fn update_window_and_idle_rules() {
        assert!(in_window("03:00-05:00", 3 * 60));
        assert!(in_window("03:00-05:00", 4 * 60 + 59));
        assert!(!in_window("03:00-05:00", 5 * 60));
        assert!(!in_window("03:00-05:00", 2 * 60 + 59));
        assert!(
            in_window("22:00-02:00", 23 * 60) && in_window("22:00-02:00", 60) && !in_window("22:00-02:00", 12 * 60)
        );
        assert!(in_window("22:00-24:00", 23 * 60 + 59));
        assert!(!in_window("garbage", 0) && !in_window("25:00-26:00", 0));

        let p = UpdatePolicy { idle_minutes: Some(10), window: Some("03:00-05:00".into()), ..Default::default() };
        let noon = 12 * 60;
        assert!(!may_apply_while_live(&p, None, noon), "viewers watching, outside the window");
        assert!(!may_apply_while_live(&p, Some(Duration::from_secs(9 * 60)), noon));
        assert!(may_apply_while_live(&p, Some(Duration::from_secs(10 * 60)), noon));
        assert!(may_apply_while_live(&p, None, 4 * 60), "inside the window even with viewers");
        let off = UpdatePolicy::default();
        assert!(!may_apply_while_live(&off, Some(Duration::from_secs(86_400)), 4 * 60));
    }
}

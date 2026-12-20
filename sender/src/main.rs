//! roomcast sender: captures a display on Windows, encodes it on the GPU and pushes it to the roomcast relay.
//!
//!   roomcast-sender.exe                first run: installs itself per-user (+ autostart) and starts the tray app
//!   roomcast-sender.exe --portable     run from where it is, no install
//!   roomcast-sender.exe --displays     list displays and exit
#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

mod api;
mod config;
mod h264;
mod pattern;
mod screens;
mod takeover;
mod updater;
mod whip;
#[cfg(windows)]
mod win;

use std::sync::Mutex;

fn init_logging() {
    let dir = config::dir();
    let _ = std::fs::create_dir_all(&dir);
    let path = dir.join("sender.log");
    // Keep the log small: start over past 5 MB.
    if std::fs::metadata(&path).is_ok_and(|m| m.len() > 5 * 1024 * 1024) {
        let _ = std::fs::rename(&path, dir.join("sender.log.1"));
    }
    let filter = tracing_subscriber::EnvFilter::try_from_env("ROOMCAST_LOG")
        .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info,str0m=warn"));
    match std::fs::OpenOptions::new().create(true).append(true).open(&path) {
        Ok(file) => {
            tracing_subscriber::fmt().with_env_filter(filter).with_ansi(false).with_writer(Mutex::new(file)).init()
        }
        Err(_) => tracing_subscriber::fmt().with_env_filter(filter).init(),
    }
}

#[cfg(windows)]
fn main() {
    let args: Vec<String> = std::env::args().collect();
    let flag = |f: &str| args.iter().any(|a| a == f);
    let value = |f: &str| args.iter().position(|a| a == f).and_then(|i| args.get(i + 1).cloned());

    if flag("--displays") {
        for d in win::displays::list() {
            println!(
                "display {}{}: {} ({}) {}x{} at {},{}
  id {}",
                d.number,
                if d.primary { " (primary)" } else { "" },
                d.friendly,
                d.name,
                d.rect.right - d.rect.left,
                d.rect.bottom - d.rect.top,
                d.rect.left,
                d.rect.top,
                d.id
            );
        }
        return;
    }

    init_logging();
    tracing::info!("roomcast sender {} starting", api::VERSION);
    let updated_from = value("--updated-from");
    if updated_from.is_none() && !flag("--portable") {
        match win::system::install_if_needed() {
            Ok(true) => return,
            Ok(false) => {}
            Err(e) => tracing::warn!("install skipped: {e:#}"),
        }
    }
    if let Err(e) = win::app::run(updated_from) {
        tracing::error!("{e:#}");
        std::process::exit(1);
    }
}

#[cfg(not(windows))]
fn main() {
    // The sender is Windows-only (Windows Graphics Capture + Media Foundation); other modules are portable so
    // their unit tests run anywhere.
    let _ = (init_logging, whip::publish, api::device_config, updater::check);
    eprintln!("roomcast-sender runs on Windows 10 2004+ / Windows 11 only");
    std::process::exit(1);
}

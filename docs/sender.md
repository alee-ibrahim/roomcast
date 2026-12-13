# Windows sender

Requirements: Windows 10 2004 or Windows 11 (Windows Graphics Capture), a GPU with a hardware H.264 encoder
(NVIDIA NVENC, Intel Quick Sync, AMD AMF) and its normal driver. Network: TCP 443 to the server and UDP 7882 (or TCP
7881) to the media address.

Once installed it needs nobody: it starts with Windows, publishes whenever its display exists, reconnects by itself
and updates itself while it is not the live source. On the laptop, set `display` to the output that feeds the LED
processor: the sender only publishes while that output is connected, which is how the room picks the laptop
automatically.

## Install

1. In the admin: Rooms → room → Senders → **Add**, pick *Presentation laptop* or *Media PC*. Copy the config shown
   (the token appears once).
2. Run `roomcast-sender.exe` on that machine. It copies itself to `%LOCALAPPDATA%\roomcast\app`, adds itself to
   *Start with Windows*, starts in the tray and opens `%APPDATA%\roomcast\sender.toml`.
3. Paste the config values, set `display` (and `region` for the 9:16 LED area), save, tray → **Reload config**.
   `roomcast-sender.exe --displays` lists the displays with their numbers and positions.
4. The tray icon turns green when streaming, red when the room is watching this machine (LIVE).
5. Quality: by default three layers (full size, 720p, 360p) so each phone gets what its connection can take;
   `simulcast = false` sends only the full-size layer (half the GPU encode work).

## Tray menu

- **Show QR code on the wall**: a topmost, click-through QR in a corner of the captured display. It is excluded from
  all screen capture, so it is on the wall but not in the stream (and not in recordings).
- **Measurement pattern**: a small barcode of the clock, captured on purpose, for latency tests (docs/testing.md).
- **Pause streaming**, **Open config**, **Reload config**, **Start with Windows**, **Check for updates**, **Open log**
  (`%APPDATA%\roomcast\sender.log`).

## Keeping out of the show's way

Own D3D11 device at reduced GPU priority, process priority *below normal*, frames stay on the GPU (capture → video
processor → hardware encoder), frame rate capped, cursor and capture border off. The sender only reads the screen.

## Updates

Checked at start and every 6 hours from GitHub Releases (or `update_url`). Each release exe is signed with minisign;
the public key is built into the sender and the signature must name the exact version. The admin sets the channel
(stable / beta) or holds a sender at its version on the *Senders* page.

An update is applied only when this sender is **not the room's live source** (or while paused). The running exe is
renamed, the new one started; if it does not report healthy within 90 s the old version is restored and the new one
is never tried again on that machine.

## Releasing (maintainers)

Tag `vX.Y.Z` (or `vX.Y.Z-beta.N` for the beta channel) with `sender/Cargo.toml` at the same version. The release
workflow builds on `windows-latest`, signs with the `SENDER_SIGNING_KEY` secret (a minisign secret key; the matching
public key is `sender/update-pubkey.txt`) and publishes the exe, its `.minisig` and `roomcast-sender-update.json`.
A mirror for `update_url` serves `latest/`, `beta/` and `v<version>/` folders with those three files.

Future: Authenticode signing (needs a code-signing certificate) so SmartScreen does not warn on first run.

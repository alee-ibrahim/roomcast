# roomcast tray app (Windows)

Requirements: Windows 10 2004 or Windows 11 (Windows Graphics Capture), a GPU with a hardware H.264 encoder (NVIDIA
NVENC, Intel Quick Sync, AMD AMF) and its normal driver. Network: TCP 443 to the server and UDP 7882 (or TCP 7881)
to the media address.

## Install

1. Run `roomcast-sender.exe` once. It copies itself to `%LOCALAPPDATA%\roomcast\app`, starts with Windows and
   opens the **Set up roomcast** window.
2. Paste the **enrol link** from the admin (Machines → *Set up a new PC*; it holds the server address and the
   server's `ENROLL_KEY`) and press **Connect**: the app registers itself and gets its own room, named after the PC,
   with a short random link. Or paste the server address plus a machine token (Machines → **Add machine**, shown
   once). The name is optional (default: the computer name).
3. The tray menu shows the room's PIN and link (e.g. `PIN 7KPH · cast.example.org/s/k7m2`).

The settings are stored in `%APPDATA%\roomcast\sender.toml` (More ▸ *Open config file* for the advanced options;
More ▸ *Set up again* to connect to another server). `roomcast-sender.exe --displays` lists displays with their
numbers and positions.

## Rooms

A room owns the link (`/s/<code>`), the QR code, the PIN and the viewers; machines are assigned to a room in the admin
(Rooms, or the machine page → Room). Several machines can be in one room, e.g. the PC behind an LED wall and the
laptop a presenter brings: the one that started sharing last is shown (the server records when each publish was
accepted, so every replica agrees and phones switch once). The device it took over stops sharing and its tray says
"Taken over by …"; a PC with auto-start (the LED wall PC) waits instead and shows again as soon as the room is free. One printed QR per room is enough. A newly set-up PC gets its own room (1 PC = 1 room, no setup). From
the tray, **Share to** ▸ shares into any room for this session (a visiting laptop needs no admin setup).

Taking over: when you Start sharing, pick a screen or window, or choose **Share to** ▸ and another device is already
live in that room, the tray asks first ("Committee Room 7 is showing COM-7-HEDY. Take over?", with Take over / Cancel, Cancel the default); Cancel
leaves the other device on screen. No question in an empty room or when the live device is this PC (switching screens).
"Start sharing automatically when Windows starts" never takes a room over: it waits until the room is free. A
confirmed takeover: the device that started last is shown, and the one it replaced stops (or waits, with auto-start).

The PIN and QR change every minute and a code works only until its minute ends. The QR window shows the expiry
(countdown ring, "Expires in 42 s"), the tray's PIN line reads "PIN 7KPH · 42 s", and **Copy viewer link (valid N s)**
says how long the copied link still works. Phones already watching keep watching. **New link** ends every code handed
out so far.

## Tray menu

Left-click the icon: the QR window. Right-click: the menu, top to bottom:

- status (● LIVE in <room> · N watching / Not sharing / Screen locked / Reconnecting…) and the PIN with the short link;
- **Start sharing** (the screen pinned in the admin, else `display` from the config), **Share screen** ▸ (every
  connected screen, the main one marked), **Share a window** ▸, **Stop sharing**, **Share to** ▸ (the rooms; this PC's
  room first), **Start sharing automatically when Windows starts** (also in the admin: for PCs that always show their
  screen, such as an LED wall PC);
- **Show QR code…**: a normal window with the QR, the short link and the PIN in large text. Drag it to any screen;
  double-click or F11 for full screen, Esc to leave it. It updates by itself when the link or PIN changes. Being a
  normal window it is in the stream when it is on the shared screen;
- **Copy viewer link**;
- **New link (disconnects everyone)**, **Disconnect everyone (same link)**: everyone stops now and needs the (new)
  link or PIN;
- **More** ▸ start with Windows, set up again, config file, log, check for updates; **Quit**.

Nothing is ever drawn on the PC's screen: no on-screen label, no measurement strip, no Windows notifications (the
shared screen is often an LED wall or a projector, and anything drawn there is seen by the audience and can end up
in the stream). Status lives only in the tray: the icon colour (red = live, amber = connecting / screen locked /
reconnecting, grey = not sharing), its tooltip and the status line at the top of the menu ("LIVE · N watching").
The QR window opens only from **Show QR code…**. Without a screen pinned in the admin, a PowerPoint slideshow that starts on another screen is shared
instead and the chosen screen again when it ends; a pinned screen wins. **Stop sharing** ends it; phones show
"Waiting for the screen to be shared" and start again by themselves next time. With auto-start the app shares from
boot, reconnects forever and needs nobody; Stop sharing still stops it until the next start.

## Several screens

Screens are chosen by a stable id (the monitor's device path), not by Windows' numbering, so replugging or
reordering monitors does not switch what is shared. The heartbeat reports every connected screen (name, size,
position, primary) and the admin shows them: pin a **Screen** on the machine page (Start sharing and auto-start
share it; it wins over `display` in the config). If the chosen screen is not connected the primary is shared and the tray and
the admin say so; the chosen screen is shared again as soon as it is back. Each screen is captured at its native
size and the layers are scaled from that, so screens with different resolutions and scaling (DPI) work side by side.

## Locked screen and capture recovery

While the screen is locked (or the console belongs to another session, or the UAC prompt is up) the sender
sends nothing and reports **Screen locked** in the tray and on the admin page; phones show "The screen is
locked" instead of a black picture. Unlocking starts a fresh capture within about a second. The capture also
restarts by itself when the display or window it shares goes away, when the GPU is reset (driver update), and
once when the picture has been pure black for 5 s while the screen is unlocked (a capture that did not recover;
a black slide is left alone after that one restart). A resolution change restarts the stream at the new size.

## Quality and load

Two simulcast layers: the full picture (up to 1920 on the long side, 6 Mbps mean / 8 Mbps peak) and 720p (1.2 / 1.6
Mbps, 20 % of `bitrate_kbps`, so a phone on mobile data or Cloudflare TURN with ~2 Mbps still gets a picture). Nothing smaller: below 720p screen text is unreadable. A source of 720p or less is sent as one layer, and
`simulcast = false` always sends one.

Sharp text: peak-constrained VBR (the bitrate is a ceiling; a static slide converges to sharp text and then needs
~1–3.5 Mbps, video and animations use up to the peak), a long GOP (keyframes only when a viewer or the relay asks for
one, at most 4 per second, plus one every 20 s as a safety net) and, after each change, a second of full-frame-rate
refinement so a new slide is sharp within about a second. `bitrate_kbps = 3000` (the default before 0.1.3, written by
the old template) is read as 6000; set another value to keep a lower bitrate. Text is captured at the display's native
resolution (no scaling for a 1080p screen); chroma is 4:2:0 (what phones decode), so thin coloured text is slightly
softer than black text.

Screen content keeps its resolution under congestion: the encoders are tuned for
screen content (Media Foundation display-remoting scenario: NVENC, Quick Sync, AMF) and the sender drops frames rather
than lowering the resolution; a phone moves to 720p only when its own connection cannot take the full layer. Phones
ask for layers by their screen's device pixels, so a phone normally gets the full layer. The app runs at below-normal priority with its own GPU device at
reduced GPU priority, frames never leave the GPU, and it reports CPU %, GPU Video Encode %, encode time and layers to
the admin (machine page → Health).

Long-running kiosks: the process opts out of Windows power throttling (EcoQoS), which Windows applies to processes
without a visible window, and its capture, encode and network threads run at normal priority (the process stays below
normal). A watchdog compares what the encoders hand to the network side with what is actually sent; when a layer falls
more than 2 s behind it requests fresh keyframes once and the tray tooltip says "catching up", and if the backlog is still growing 10 s later it
publishes again with an empty queue (logged as "send backlog").

## Updates

Checked at start and every 6 hours from GitHub Releases (or `update_url`). Each release exe is signed with minisign;
the public key is built in and the signature must name the exact version. The admin sets the channel (stable / beta)
or holds a machine at its version. A machine applies an update while it is not sharing, or while sharing once nobody
has watched it for 10 minutes or inside the nightly window 03:00–05:00 (its local time), whichever comes first (it
shares again after the restart); server defaults `UPDATE_IDLE_MINUTES` / `UPDATE_WINDOW`, and the
admin can change both per machine (machine page → Health). If the new version does not report healthy within 90 s the
old one is restored and the new one is never tried again on that machine.

## Releasing (maintainers)

Tag `vX.Y.Z` (or `vX.Y.Z-beta.N`) with `sender/Cargo.toml` at the same version. The release workflow builds on
`windows-latest`, signs with the `SENDER_SIGNING_KEY` secret (minisign secret key; public key in
`sender/update-pubkey.txt`) and publishes the exe, its `.minisig` and `roomcast-sender-update.json`. A mirror for
`update_url` serves `latest/`, `beta/` and `v<version>/` folders with those three files.

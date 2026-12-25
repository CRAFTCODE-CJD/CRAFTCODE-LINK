<p align="center">
  <img src="src/renderer/assets/craftlink.png" width="104" alt="CRAFTCODE LINK logo">
</p>
<h1 align="center">CRAFTCODE LINK</h1>
<p align="center"><strong>Chat, talk, share your screen and play LAN games with friends.</strong></p>
<p align="center">
  Free &amp; open source · Windows x64 · MIT License<br>
  <a href="https://github.com/CRAFTCODE-CJD/CRAFTCODE-LINK/releases/latest"><strong>Download latest release</strong></a> ·
  <a href="README_RU.md">Русская версия</a> ·
  <a href="QA_REPORT.md">Test results</a>
</p>

LINK is a desktop messenger for small, trusted groups of friends. Create a local profile, exchange a contact card once and accept the friend request. The same contact can then receive messages, files, calls and game invitations. There is no mandatory LINK cloud account or central message-history service.

[What's new in 0.9.1](docs/RELEASE_0.9.1.md) · [Measured results and known limitations](QA_REPORT.md)

![Direct chat in CRAFTCODE LINK with a demonstration conversation](docs/media/readme/chat.webp)

*Illustrations were recorded on LINK 0.7.30 (Russian interface), using isolated demonstration profiles. They show the basic workflows; the current version includes additional controls described below and in Help.*

## Get started

1. Download **Setup-x64.exe** from [GitHub Releases](https://github.com/CRAFTCODE-CJD/CRAFTCODE-LINK/releases/latest), install LINK and create a local profile. Choose a name, photo and theme if you like. Alternatively, extract the complete Portable ZIP to a writable folder and run `CRAFTCODE-LINK.exe`.
2. Open **Friends → Copy contact card** and share the card privately with your friend. They open **Add friend**, paste the card and send a request. Accept it in **Requests**.
3. Open your friend's chat or use the phone button to start a call. For a group, use **+** in the group rail; for a game, open **Game LAN** and invite your friends.

Use **? → Help** for the searchable Russian and English guide and four short, built-in video walkthroughs with subtitles. They play locally on request. The optional first-steps guide helps new users get started.

## What you can do

| Feature | How it works |
| --- | --- |
| **Private conversations** | Text, emoji, photos, voice messages, round video messages, link previews, drag-and-drop and clipboard images. Search saved messages and file names locally; use a message's context menu to send a text reply with a quotation. Delivery and read marks reflect recipient acknowledgments. |
| **Offline messages and files** | Pending direct messages stay in your encrypted local queue until the relevant devices can connect. Recipients choose when to download attachments; large file offers require the original file to remain available. |
| **File transfers** | The File transfers window above Help brings together permitted offers and current or recent transfers across chats, rooms and Game LAN, with progress, speed and relevant actions. On compatible versions, a previously approved direct-chat download can resume after a disconnect or app restart, after checking the saved portion against its recorded integrity data. The original sender device and unchanged file must still be available. Media-room downloads support in-session pause/resume; they do not have persistent direct-chat download recovery. |
| **Voice and video calls** | Accept an invitation, choose your own microphone, camera and screen. Adjust each friend's voice and stream volume independently and set local digital output limits. Two-person video calls have a movable self-preview. |
| **Screen sharing** | Share an open window or screen, with system sound on supported Windows systems. Choose targets up to 1440p60 and a bitrate ceiling up to 32 Mbps. Compatible clients send screen and system sound only where viewing is requested; fullscreen shows speaking participants and receive statistics. Measured capture, encode and send rates help identify bottlenecks. Your own screen preview can pause in the background or be turned off without stopping the stream. |
| **Groups and channels** | Host a private group on your computer, create text/voice channels, set permissions, invite friends and customize the group picture and theme. Personal conversations remain accessible beside group channels in a wide window. |
| **Game LAN** | A separate virtual game network, invitation flow, participant list and match chat. Chat works even while the game adapter is off. |
| **Personalization** | Profile pictures, covers, themes, animated and static chat backgrounds, font size, message density, status, notification sounds and reduced motion. Silence a particular chat for yourself, and optionally reduce LINK notifications or hide names in Windows notifications while sharing. |

| Voice room and screen sharing | Group text channels |
| --- | --- |
| [![A live voice room and shared screen on demonstration profiles](docs/media/readme/call.webp)](docs/media/readme/call.webp) | [![Group channels and the persistent friends sidebar](docs/media/readme/group.webp)](docs/media/readme/group.webp) |

### Games and private playtests

Open **Games** to browse the library, choose a drive or switch to **Big screen**. Browse covers with the arrow keys or a controller’s D-pad and press down to reach the actions. In the main window, **Ctrl+K** finds a game, friend or group. Choosing a game opens its page. Both screenshots use demo profiles and games.

![Game library and filters](docs/media/readme/library-desktop.webp)

![Big screen mode](docs/media/readme/library-tv.webp)

1. Choose **Create game**, enter the version and artwork, select a ZIP or standalone game folder, and pick the EXE. Review the files for credentials, saves and source code before publishing.
2. Select individual friends or a group. Recipients need a confirmed connection to the publisher. Allow disk space for the original, temporary extraction and the publisher’s block cache.
3. Players choose **Install** and a folder. LINK checks the signed manifest and file contents. **Play** requires separate confirmation. The signature identifies the publisher. Games run with the Windows user’s permissions, so only run games you trust.
4. Updates reuse verified local blocks. Repacking game assets may still require downloading nearly the entire game. Rolling back does not guarantee save compatibility.
5. Players can opt in to sharing verified blocks. The publisher must be online to authorize downloads. Revoking access stops new transfers and leaves installed copies on other devices.
6. In **Games → Storage & network**, choose **Check cache** and review the estimate. **Clear cache** verifies each duplicate before deleting it. Saves and rollback versions stay on disk. Repairing damaged files later may require the publisher to be online.

Click a local photo thumbnail in chat to open it. Scroll to zoom, use the arrows to browse, and press Esc to close.

### Example: start a call and keep chatting

Accept a friend's call, return to their private chat while the room stays connected, and switch back to the call.

![A real LINK interface demonstration of accepting a call and switching to chat](docs/media/readme/call-demo.gif)

Choose **Watch** on the participant's card to receive their screen and system audio; **Stop watching** leaves the voice conversation connected. This selective delivery is available between compatible clients, while older clients retain their original behavior. In compatible direct rooms, LINK can restore an explicitly watched host screen after an authenticated reconnect to the same room and device, while the view remains open and the host is still sharing it. This does not automatically open cameras or other participants' screens.

Screen sharing adjusts quality to real network and encoder conditions; screen-audio degradation alone is not a reason to add an extra video quality limit. For demanding high-frame-rate shares, LINK can choose an efficient codec from the already negotiated native formats, when local capabilities confirm it. See **Settings → Stream → Preview my screen** for Auto, Always and Off; the setting affects only the local presentation of your own screen. 1440p60 is a target, not a guarantee. A media room supports up to eight people including the host; two- and three-person media scenarios have the most extensive coverage. Larger media rooms are experimental. The host forwards streams and must be reachable.

## Play together · Windows beta

For a private playtest, invite friends to a LINK room. Select **Play together → Choose game**, pick the game window and decide whether to share game audio. Guests can watch without installing the game or receiving its files.

Press **Shift + Backquote** (above Tab) in the selected game. The panel and in-game overlay let you invite a friend to the room and show the roster; **F** toggles full screen. In exclusive full screen, the panel may be unavailable; use Play together in the room instead. The host can press **Ctrl + Shift + F9** to stop system input. Stop sharing and leave the call separately.

Remote control in Remote Play 2.0 uses system input only: a controller, keyboard and mouse become ordinary Windows devices through HIDMaestro, and the game needs no modification or **SDK**. The old window method with eight keys and the LINK receiver were fully removed; legacy clients receive a refusal and must update Remote Play. While the system driver is not installed, the panel honestly shows **NEEDS_INSTALL** and grants no control. In the Play together window, **Install system input** starts the verified installer with an administrator (UAC) prompt without changing the GameInputSvc service and refreshes the status to **READY**. Once installed, **Remove input driver** in My devices runs the bundled uninstaller with the same UAC confirmation. The mouse sends relative movement: pointer capture keeps a drag active over window toolbars, but on the desktop or in File Explorer a long drag is limited by the window size and physical mouse travel. Pointer lock is intended for games only and is not enabled for desktop control.

**Play together is in beta.** Under **Customize** you can create local game profiles, remap a button and tune stick dead zones. The last selected profile is remembered. Choose the appropriate profile when you change games.

Check the live controller diagram or the 104/105-key keyboard in **Settings → Stream → Test controls**. **Button layout** opens the same local test. Changing the diagram does not remap inputs. Press Esc to return.

Before a call, guests can select **Settings → Stream → Restart for gaming** to request shorter buffering for all incoming video for one launch. Restart normally if video stutters or audio drifts. [Demo](src/renderer/assets/tutorials/play.mp4) · [Test coverage (history, Russian)](docs/REMOTE_PLAY_QA_RU.md) · [SDK removal, RP-07](docs/RP-07_SDK_REMOVAL_RU.md).

## Play together with Game LAN

1. Open **Game LAN**, create a room and invite confirmed LINK friends.
2. Each player joins and chooses **Enable Windows game network**, confirming the Windows prompt. Only the game adapter needs this additional permission; ordinary chat and calls do not require administrator rights.
3. One player creates a LAN match in the game. The others refresh the game's LAN list or use its direct IPv4 option, if available.

![Game LAN room, match chat and participants](docs/media/readme/lan.webp)

The following example shows creating a room, accepting an invitation and chatting. The game adapter is not enabled in the demonstration.

![A real LINK demonstration of creating a Game LAN room and inviting a friend](docs/media/readme/lan-demo.gif)

LINK uses Wintun and a bounded game-traffic filter. Game LAN membership is separate from media room membership; leaving a call does not leave your match. The adapter does not provide general access to a friend's physical network or Windows shares. Game traffic is relayed by the organizer's LINK device.

Compatibility depends on the game, its transport, game version and the network. The virtual LAN is **not** a substitute for Steam/EOS/EA accounts, platform matchmaking or DRM. The [game compatibility and troubleshooting matrix](docs/LAN_COMPATIBILITY_RU.md) distinguishes completed test matches from discovery-only and untested scenarios. **Test game connection** confirms the adapter-to-adapter path, not game compatibility by itself.

## How connections and privacy work

- **Local profiles, not a central chat server.** LINK normally discovers friends over HyperDHT (UDP), or over an explicitly selected local network. Confirmed friends connect over authenticated, encrypted device-to-device transports (Noise IK or TLS 1.3). Your computer does not need to be online for two other friends who have added each other to communicate.
- **Calls and VPN changes.** WebRTC negotiates media paths. Read-only Windows route notifications and interface observations help LINK check active media and direct-profile control connections. LINK keeps healthy routes, and may reconnect to the same admitted device and room when a verified alternative becomes available. In compatible LINK calls, a local fallback can carry media over the existing authenticated contact connection. LINK can test a separate direct route without disturbing that fallback; experimental automatic media migration back to direct is disabled. Neither mechanism substitutes for a missing connection between profiles. A deployable WSS/TURN fallback exists, but **no public project relay is configured in the official release**. Some NATs, VPNs and blocked networks still require an alternative route. Manual IP rooms, selected virtual local networks and Jabber are additional connection options.
- **Private data.** Direct chat history stays on the participants' devices and is protected using the local OS-backed storage. Compare the identity code under **Conversation security** through an independent trusted channel. Network intermediaries may still see connection metadata. Group text history is served by its owner; group/media room hosts have access to data they relay. Group messages and forwarded guest media are **not end-to-end encrypted against the host**.
- **Consent and control.** The local user controls capture, file saving, invitations and access. Block contacts, set availability (including Invisible) and choose discovery and notification preferences. Quiet mode suppresses some LINK notices, not other software or all private content on a shared desktop. LINK does not change your firewall, router or VPN settings automatically.

Read the [security model](SECURITY.md), [privacy guide (RU)](docs/PRIVACY_RU.md) and [relay deployment guide](docs/RELAY_DEPLOYMENT_EN.md). LINK is under active development; it has not received an independent security audit.

0.7.32 adds more robust codec selection, frame-pipeline diagnostics, quicker measured video-quality recovery and local-preview controls. On an isolated two-client WebRTC test, a generated QHD scene reached roughly **56–57 decoded FPS at 2560×1440** with normally negotiated H.264, including with the local preview off. A separate controlled 5 Mbps bottleneck reduced picture quality; after restoring the route, QHD returned and the final measured receive rate was about 54 FPS. These are generated-source tests, not physical game-capture or real WAN/VPN benchmarks. The real Windows window test was limited to 1920×1040; the matched candidate's H.264 result was not confirmed. Physical QHD60 and extended calls on real networks remain field tests. See [QA report](QA_REPORT.md) for precise results and limits.

## Data, limits and updates

| Item | Current behavior |
| --- | --- |
| Files from disk | Up to 64 GiB per attachment in direct chats, media rooms and Game LAN on compatible versions. Keep the sender online while downloading and large source files unchanged. Offline encrypted copies (up to 256 MiB per file) and recordings have separate quotas. |
| Hosted groups | Up to 32 members and 24 channels; group file storage is limited to 32 MiB per file, 64 files and 256 MiB total. Larger files up to 64 GiB are shared separately while the sender and group owner are online. Downloads can be paused and resumed. The owner's running LINK hosts the saved group history and files. |
| Storage | New installations normally create `CRAFTCODE LINK Data` beside the application; upgrades keep the previous location. In **Settings → Storage** you can choose a different location, open folders, clean cache and explicitly delete verified unfinished downloads. Clearing a private chat can optionally remove its downloaded copies. Ordinary media room and Game LAN chats belong to the current session. Uninstall lets you keep the profile; separately saved downloads remain. If unresolved cleanup records remain, complete profile deletion stops rather than guessing which files to delete. |
| Another PC | Export/import a password-protected `.cclprofile` to retain your identity and contacts. It creates a new device identity. Live cross-device history synchronization and Android are not released. |
| Updates | **Open updates** appears above Help when a new release is available and is also always accessible from Help. The manager shows progress and speed, resumes interrupted downloads and verifies SHA-256. From 0.7.32, online update checks also authenticate the publisher's signed metadata from the official `.linkupdate` header before offering a newer official release. Installation is a separate confirmed action. |

The release includes Setup, Portable, signed offline update, source archive and checksums. Finish calls and file transfers before installing an update; active Game LAN sessions show a separate leave confirmation. The Windows application and installer do not yet have a CRAFTCODE Authenticode signature; the offline package signature and SHA-256 checksums are separate mechanisms. Windows may present a SmartScreen warning. Use official release files, and verify checksums. Use **Repair** in the installed app's Windows maintenance wizard or the matching official Setup if critical files are inconsistent.

## Build from source

The desktop application uses Electron, Node.js and WebRTC, with native Go helpers for Windows audio, the virtual game network, local media fallback and read-only route observation. The UI is built with HTML, CSS and JavaScript modules.

For Windows x64 development, install Node.js 24 LTS and Go 1.25 or newer. For the native game capture module and Windows packages, install Visual Studio C++ Build Tools with the Windows SDK (10.0.22621 or later). From the repository root in PowerShell:

```powershell
npm ci
Push-Location native/peer-turn
go mod download
go mod verify
Pop-Location
npm run build:audio
npm run build:play
npm run build:wgc
npm run build:peer-turn
node scripts/build-route-watch.cjs x64
npm run check
npm test
npm start
```

Run `npm run pack:win` to produce the Portable application in `out/`. Before packaging, run `npm run build:hidmaestro` to build the bundled self-contained HIDMaestro installer into `bin/hidmaestro/CraftCodeLink.HIDMaestro.Installer.exe` together with `uninstall-hidmaestro.ps1`; `package-win` refuses to build without these files. Use `BUILD-WINDOWS.cmd` or the [release build guide (RU)](docs/GITHUB_RELEASE_RU.md) for a Windows installer and a verified public release. The application code is licensed under [MIT](LICENSE); see [third-party notices](THIRD_PARTY_NOTICES.md) for dependencies and bundled components.

## Project resources

| Document | Purpose |
| --- | --- |
| [QA report](QA_REPORT.md) | Verified tests, measurements, blocked and untested cases, including exact release checks. |
| [Game LAN compatibility (RU)](docs/LAN_COMPATIBILITY_RU.md) | Tested game modes and connection diagnostics. |
| [Profile migration and Android plan (RU)](docs/MULTI_DEVICE_RU.md) | Current profile portability and future multi-device work. |
| [Development roadmap (RU)](docs/DEVELOPMENT_ROADMAP_RU.md) | Planned improvements, acceptance criteria and research references. |
| [Help and first-run guide (RU)](docs/HELP_AND_FIRST_RUN_RU.md) | User walkthroughs and how to keep them up to date. |
| [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) | Development, verification and responsible security reporting. |

Issues and contributions are welcome. When reporting a connection problem, include the LINK version and a description of the scenario; review and anonymize diagnostic reports before sharing them publicly. The in-app connection timeline helps compare events after a VPN change without exposing addresses or keys in that timeline.

If you would like to support development, the optional coffee link is available in the application's Help screen.

Reading this from an extracted Windows package? The [online project page](https://github.com/CRAFTCODE-CJD/CRAFTCODE-LINK#readme) contains the visual examples and linked documentation; the in-app Help is available offline.

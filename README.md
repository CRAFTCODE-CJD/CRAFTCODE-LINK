<p align="center">
  <img src="src/renderer/assets/craftlink.png" width="104" alt="CRAFTCODE LINK logo">
</p>
<h1 align="center">CRAFTCODE LINK</h1>
<p align="center"><strong>Chat, share your screen and play games with friends on Windows.</strong></p>
<p align="center">
  Free &amp; open source · Windows x64 · <a href="LICENSE">MIT License</a><br>
  <a href="https://github.com/CRAFTCODE-CJD/CRAFTCODE-LINK/releases/latest"><strong>Download latest release</strong></a> ·
  <a href="README_RU.md">Русская версия</a> ·
  <a href="docs/RELEASE_0.9.2.md">What’s new in 0.9.2</a> ·
  <a href="QA_REPORT.md">Test results</a>
</p>

LINK is a desktop messenger for small, trusted groups of friends. Create a local profile, exchange a contact card once and accept the friend request. The same contact can then receive messages, files, calls and game invitations. There is no mandatory LINK cloud account or central message-history service.

[Get started](#get-started) · [Play together](#play-together) · [Game LAN](#game-lan) · [Game library](#games-and-private-playtests) · [Build from source](#build-from-source)

| What do you want to do? | Where to start |
| --- | --- |
| Share one local game | **Play together** (beta). The game runs on one PC. Friends watch and can request controls. |
| Play a LAN match | **Game LAN**. Each player runs a compatible copy of the game on their own PC. |
| Send a build to testers | **Games**. Share a private release with selected friends and publish updates. |

![Selecting two files to send in a direct chat in LINK 0.9.2](src/renderer/assets/tutorials/chat.jpg)

*Screenshots and demos use isolated demo profiles. Some examples show the Russian interface in LINK 0.7.30. See the in-app guide for the current controls.*

## Get started

1. Download **Setup-x64.exe** from [GitHub Releases](https://github.com/CRAFTCODE-CJD/CRAFTCODE-LINK/releases/latest), install LINK and create a local profile. Choose a name, photo and theme if you like. Alternatively, extract the complete Portable ZIP to a writable folder and run `CRAFTCODE-LINK.exe`.
2. Open **Friends → Copy contact card** and share the card privately with your friend. They open **Add friend**, paste the card and send a request. Accept it in **Requests**.
3. Open your friend’s chat or select the phone icon to call. Use **+** in the group sidebar to create a group.

Open **Settings → Updates and help** for updates, connection checks and the built-in guide. The **?** button also opens Help. Six short video walkthroughs with subtitles play locally on request. The first-steps guide is optional.

## What you can do

| Feature | How it works |
| --- | --- |
| **Private conversations** | Send text, emoji, photos, voice messages and round video messages. Paste or drag images, preview links and reply with a quote from the context menu. Check marks show delivery and read receipts. Use **Ctrl + F** to search messages and file names in a direct chat, room or Game LAN. |
| **Offline messages and files** | Pending direct messages stay in your encrypted local queue until the relevant devices can connect. Recipients choose when to download attachments; large file offers require the original file to remain available. |
| **File transfers** | Select up to 12 files at once. **File transfers** above Help shows progress, speed and recent transfers. Direct chats can resume an approved download after a disconnect or restart once LINK verifies the saved part. Keep the original file unchanged and the sending device online. Media rooms support pause and resume within the current session. |
| **Voice and video calls** | Call back missed direct LINK calls from **Chats**. Each participant chooses their own microphone, camera and screen. Adjust voice and stream volume independently, set local output limits and move your self-preview in a video call. |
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

### Calls and chat

Click a local photo thumbnail in chat to open it. Scroll to zoom, use the arrows to browse, and press Esc to close.

Accept a friend's call, return to their private chat while the room stays connected, and switch back to the call.

![A real LINK interface demonstration of accepting a call and switching to chat](docs/media/readme/call-demo.gif)

Choose **Watch** on the participant's card to receive their screen and system audio; **Stop watching** leaves the voice conversation connected. This selective delivery is available between compatible clients, while older clients retain their original behavior. In compatible direct rooms, LINK can restore an explicitly watched host screen after an authenticated reconnect to the same room and device, while the view remains open and the host is still sharing it. This does not automatically open cameras or other participants' screens.

In a one-to-one call, choose **Help board** on your friend’s card for shared notes. The guest accepts the invitation and the owner confirms edits. Access is confined to the board.

Open **Stream** next to chat for sharing settings. Move the pointer to the bottom of the video. Full screen shows resolution and frame rate below the presenter’s name. Pin the controls to keep them visible. LINK attempts to recover local playback of a regular screen share automatically. Select **Restore audio** next to the volume slider to retry manually. Video and voice continue. If the presenter’s source has no sound, check it on their device.

LINK adapts screen quality to network and encoder conditions. Actual resolution and frame rate may fall below 1440p60. **Settings → Stream → Preview my screen** affects only your own preview. A media room supports up to eight people including the host. Most tests cover two or three participants. Larger media rooms are experimental. The room host normally forwards streams and must be reachable.

## Play together

![The host choosing a guest seat, mouse and keyboard access in LINK 0.9.2](src/renderer/assets/tutorials/play.jpg)

**Windows beta.** Share game controls only for local games without anti-cheat. LINK cannot identify every protected game or guarantee compatibility with anti-cheat software. Before playing online, revoke controls (**Ctrl + Shift + F9**), stop sharing and leave the room. Pausing keeps player seats reserved.

Press **Shift + Backquote** in the room or during a full-screen stream to open the Play together panel over the dimmed view. This pauses guest controls. Dismiss with Esc and select **Resume**.

Open **Play together** next to **Chat** in a LINK room. As a guest, request a seat (P1–P8) and choose keys, mouse, both or a controller. The host can decline or suggest a different seat. You see the final offer and accept it while watching. Changing tabs keeps your chat draft.

As host, select **Choose window**, pick a game or application, and decide whether to share audio. Select **Review** on a request to check the seat and controls. You can also offer a turn directly. Guests can watch without installing the game or receiving its files. The host must return to the selected window before play. Enable **Play options → Use player preferences** to suggest free seats when requests overlap. If the game is on a guest’s PC, they can select **Offer to host**. The room creator selects **Hand over**.

A green border indicates control. With both apps updated and keys granted, **Esc** goes to the selected window. Press **Ctrl + Shift + F8** as the guest to return the turn or **Ctrl + Shift + F9** as the host to stop control. Press **F** to toggle full screen. Stop sharing and leave the call separately.

Minimizing the game releases input and keeps seats reserved. If sharing stopped, select **Resume sharing** and pick the same window. Press **P** to pause input and select **Resume** to return. During an outage, LINK can reserve seats for up to two minutes and attempts to reconnect each player when the game host returns on the same device. Keep the room open and wait for a fresh frame and the green border. Changing windows or revoking control requires a new invitation.

Under **Customize** you can create local game profiles, remap a button, tune stick dead zones and show a small live controller during your turn. The last selected profile is remembered. Choose the appropriate profile when you change games.

Check the live controller diagram or the 104/105-key keyboard in **Settings → Stream → Test controls**. **Button layout** in an invitation opens the same local test. Changing the diagram does not remap inputs. Press Esc to return.

For hotseat play, add players in the game and turn on **Take turns** in LINK. Select trusted friends. They can take and return an available turn with **Ctrl + Shift + F8**. Only one guest controls the window at a time. The host and viewers see a second pointer. For simultaneous play, the host can use a controller while the guest uses keys if the game supports that combination. A guest controller can map to the granted keys. Games that require Raw Input may ignore window messages.

**XInput controller** requires ViGEmBus 1.21.442.0 x64 already installed on the host. The public release does not install a controller driver. Both parties confirm the invitation. The virtual controller is system-wide. Windows assigns an XInput number independently of LINK seats P1–P8. If unavailable, choose **Use keys**.

### Help in one window

Choose **Help a friend → Control one window** in your friend’s menu. On a regular stream, select **Share control**. Pick a window, choose **Mouse and keys** and enable **Allow typing until paused**. In supported editors and web fields, the guest can type Russian and English letters, printable ASCII, Space and Backspace. Enter adds a line in a multiline editor or runs a search in a recognized search field. Recognized password fields are excluded.

For Google Chrome, also enable **Search in the Chrome address bar**. The guest can click the address bar, type search terms and press Enter. Direct URLs are excluded. If LINK cannot recognize Chrome search mode, use a search field on the page. Suggestions can reveal history. Share only trusted pages without private information. Use **Ctrl + Shift + F** for full screen or **Ctrl + Shift + P** to pause while typing. Pausing revokes typing permission.

Before a call, guests can select **Settings → Stream → Restart for gaming** to request shorter buffering for all incoming video for one launch. Restart normally if video stutters or audio drifts. [Demo](src/renderer/assets/tutorials/play.mp4) · [Test coverage (Russian)](docs/REMOTE_PLAY_QA_RU.md).

## Game LAN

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

See [QA results and limitations](QA_REPORT.md) for codec and network measurements. Synthetic scenes and local tests cannot predict sustained 1440p60 capture or latency in a particular game over the internet.

## Data, limits and updates

| Item | Current behavior |
| --- | --- |
| Files from disk | Up to 256 GiB per attachment in direct chats, media rooms and Game LAN. For files over 64 GiB, update all participating clients, including the host. Keep the sender online and the source file unchanged. Encrypted offline copies (up to 256 MiB per file) and recordings have separate quotas. |
| Hosted groups | Up to 32 members and 24 channels. Group storage holds up to 64 files of up to 32 MiB each, 256 MiB total. Larger files up to 256 GiB are shared separately on compatible versions while the sender and group owner are online. Downloads can be paused and resumed. The owner’s running LINK hosts the saved group history and files. |
| Transfer speed | **Settings → Storage → Shared speed limit** caps combined uploads and downloads across chats. Turn on **File transfers → Prioritize files** for faster transfers during calls. Turn it off if voice or video breaks up. |
| Storage | New installations normally create `CRAFTCODE LINK Data` beside the application; upgrades keep the previous location. In **Settings → Storage** you can choose a different location, open folders, clean cache and explicitly delete verified unfinished downloads. Clearing a private chat can optionally remove its downloaded copies. Ordinary media room and Game LAN chats belong to the current session. Uninstall lets you keep the profile; separately saved downloads remain. If unresolved cleanup records remain, complete profile deletion stops rather than guessing which files to delete. |
| Another PC | Export/import a password-protected `.cclprofile` to retain your identity and contacts. It creates a new device identity. Live cross-device history synchronization and Android are not released. |
| Updates | Go to **Settings → Updates and help**. **Open updates** also appears above Help when a new release is available. LINK checks signed release metadata, shows download speed and progress, resumes interrupted downloads and verifies SHA-256. Select **Install** to confirm. |

The release includes Setup, Portable, signed offline update, source archive and checksums. Finish calls and file transfers before installing an update; active Game LAN sessions show a separate leave confirmation. The Windows application and installer do not yet have a CRAFTCODE Authenticode signature; the offline package signature and SHA-256 checksums are separate mechanisms. Windows may present a SmartScreen warning. Use official release files, and verify checksums. Use **Repair** in the installed app's Windows maintenance wizard or the matching official Setup if critical files are inconsistent.

## Build from source

The desktop application uses Electron, Node.js and WebRTC, with native Go helpers for Windows audio, the virtual game network, local media fallback and read-only route observation. The UI is built with HTML, CSS and JavaScript modules.

For Windows x64 development, install Node.js 24 LTS and Go 1.25 or newer. For the native game capture module and Windows packages, install Visual Studio C++ Build Tools with the Windows SDK (10.0.22621 or later). From the repository root in PowerShell:

```powershell
npm ci
Push-Location native/play
go mod download
go mod verify
Pop-Location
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

Run `npm run pack:win` to produce the Portable application in `out/`. Use `BUILD-WINDOWS.cmd` or the [release build guide (RU)](docs/GITHUB_RELEASE_RU.md) for a Windows installer and a verified public release. The application code is licensed under [MIT](LICENSE); see [third-party notices](THIRD_PARTY_NOTICES.md) for dependencies and bundled components.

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

# CRAFTCODE LINK QA

## Unreleased development checkpoint — after 0.7.30 (2026-12-03)

The [development roadmap](docs/DEVELOPMENT_ROADMAP_RU.md) records the agreed working milestones 0.7.31–0.8.0. These are local development changes, not separate published versions. The stable GitHub release remains 0.7.30.

- PASS: new friend connection status separates availability of each discovery route from confirmed connections to friends. Per-contact outcomes distinguish wait, network restrictions and timeout without claiming that the person left LINK. The retry action rechecks the current profile and policy; it opens the relevant existing settings if discovery is off or paused. Eight model/rendering tests and RU/EN Chromium integration passed, including keyboard/ARIA, local network while the OS reports offline, and existing connected friends when discovery is unavailable. No VPN settings changed.
- PASS: the application observes Electron's resume event even if interface bindings remain unchanged. Discovery preserves policy, coalesces the OS and DHT wakeup events, and refreshes the selected LAN-only path without enabling internet discovery. An isolated two-client actual media route test (`LINK_QA_MEDIA_ROUTE=1 node tests/private-chat-desktop.cjs`) preserved the working ICE generation during interface bursts, simulated OS resume and a brief interruption. A delayed path failure recovered in 9,350 ms (+2,093 audio bytes and +4 decoded frames); reverting the route restored media in 6,440 ms, with ICE generation reused and the same remote track. The revised test accepts native pair re-selection without SDP generation changes only when the nominated pair, fixture traffic, audio and actual decoded frames prove recovery. A previous diagnostic run demonstrated +475,594 received audio bytes and +811 frames during the old test's false timeout (its required generation change did not occur). The anonymized timeline records the resume separately from interface changes.
- PASS: recovery completion requires fresh transport proof after the outage/latest attempt and stable connected ICE, not just a Chromium connection-state event. Tests cover pre-outage stats, pair changes, current matching pong, invalidation of stale provider operations, and a distinct network notification after an expired observation window. The 43-test focused regression suite passed. No public media relay was added.
- PASS: retested the actual local LINK bridge with the revised recovery logic (`LINK_QA_LINK_MEDIA=1`). Two clients received non-silent audio and decoded video (29,226 video bytes and 25 decoded frames during the checked interval), retained one ICE generation through simultaneous adapter changes, preserved keyboard fallback, and under 4% simulated datagram loss received another 33,005 audio bytes and 60 decoded video frames. Leaving closed both local bridges and revoked their credentials.
- PASS: separate configurable digital incoming voice and stream ceilings. Original default curves are sample-for-sample unchanged; limits are local only and the final master bus retains its fixed ceiling. Eleven targeted tests and actual Chromium `OfflineAudioContext` rendering passed. With a loud synthetic source the measured peak was approximately 0.35481 at voice −9 dBFS, 0.12589 at −18 dBFS, 0.70458 at system −3 dBFS, and 0.25119 at −12 dBFS. RU/EN settings retain both values after reload and support a keyboard-accessible reset. No captured microphone or forwarded track is modified. Digital levels are not physical headphone SPL measurements.
- PASS: local conversation text/file-name search uses bounded batches of encrypted history, without a plaintext disk index or network query. Twenty-three targeted chat tests and the real two-client Electron private testnet scenario passed. In a saved 265-row conversation, search found and focused a message outside the last 128 rows, navigated to recent messages, paged results without duplicates, worked in both languages and cancelled/cleared excerpts on Escape and history removal. Changing identity or clearing history invalidates stale requests. Existing message, attachment, read and offline flows also passed.
- PASS (internal opt-in mechanism, not enabled by ordinary UI): per-viewer screen subscription and system-audio demand were exercised twice in a three-client Electron/WebRTC scenario. Without a viewer, no screen/system payload arrived; explicit selection produced actual audio/video bytes and decoded frames; unsubscribe disconnected senders and stopped decoded progress while voice continued. Selecting another source stopped unwatched guest upload, camera/voice remained independent, legacy endpoints kept their existing behavior, and room exit released resources. Forty-eight targeted tests passed before the additional recovery patch. Explicit viewing controls, atomic camera/screen UI switching and production activation remain pending.
- PASS: Help and first-run verification in both languages with the final renderer. Re-recorded `chat` (20.50 s, now with local search and message jump), `call` (15.50 s) and `group` (13.50 s) with paired subtitles generated from the recorded frame markers and updated posters. The unchanged `lan` example is 14.00 s. All four videos decoded in the real application, and both caption tracks covered their respective example durations. Reviewed the recorded frames from isolated demonstration profiles and checked media metadata; no user installation was captured. A transient Windows compositor capture error in the first recording attempt was corrected by a bounded capture retry and cleanup-safe loop; the successful repeat passed.
- PASS: final syntax check of 347 JavaScript files and all 502 Node tests (zero failed, skipped or cancelled), with the test concurrency limited to four to avoid contention with desktop QA. All native helpers, protocol fixtures and local regression scenarios already present in the suite remain covered. This is a source checkpoint, not a packaged/public release test.
- NOT TESTED: actual physical sleep/wake, two-PC simultaneous real VPNs, international NATs, physical A/V hardware and sustained QHD WAN streaming. The test emits the application's normal power event and uses private UDP mappings; it does not suspend the computer or modify its routes, firewall or VPN. The unified transfer manager, message replies/reactions/pins, further gameplay compatibility, SFU research, multi-device synchronization, Android release and Authenticode remain roadmap tasks.

## 0.7.30 — network transitions, route observation and installation consistency (2026-12-03)

- PASS: discovery unit scenarios preserve in-flight DHT dials/lookups on soft interface changes, coalesce storms, distinguish wakeup and actual binding replacement, retain manual retry and enrolled virtual LAN adapters, and respect strict/invisible/paused policy. The 21-test discovery suite and private HyperDHT integration passed; no OS routes were changed.
- PASS: `LINK_QA_MEDIA_ROUTE=1 node tests/private-chat-desktop.cjs` uses two isolated Electron clients, authenticated profile signalling and user-space UDP mappings. Simultaneous adapter-event bursts kept the same ICE generation and delivered non-silent audio/decoded video. A 900 ms simulated route interruption recovered without replacing the ICE generation. No real VPN or firewall settings were changed.
- PASS: the same scenario simulated a mapping failure 13 seconds after an adapter notification, without a second event at failure time. The existing call recovered through another nominated mapping after 9,107 ms and received decoded media while preserving its remote track and room membership. Returning to the original mapping (tunnel-removal model) restored voice and video after 6,478 ms. The technical report showed anonymous connection timeline entries. These are isolated loopback measurements, not guaranteed WAN/VPN latency.
- PASS: `LINK_QA_LINK_MEDIA=1 node tests/private-chat-desktop.cjs` verified the actual local LINK fallback on two accepted profile devices with direct ICE deliberately unavailable. Both clients observed adapter-change bursts; the nominated relay pair and ICE generation stayed unchanged, decoded voice and frames continued, and each side retained just one active helper. Keyboard fallback retry and 4% simulated datagram loss remained functional (32,522 additional audio bytes and 60 decoded frames in the loss interval); leaving revoked access and closed both helpers.
- PASS: the mixed ordinary LINK room scenario preserved a real direct pair for one guest and a nominated fallback pair for the other. The host forwarded non-silent decoded voice in both directions and both guests' screens (4 additional frames and 4,724/4,206 additional bytes in the sampling intervals). Technical report omitted bridge addresses/credentials and named the actual LINK route. The remaining direct voice continued after the relay guest left and both relay helpers closed.
- PASS: `LINK_QA_HELP=1 node tests/private-chat-desktop.cjs` exercised RU/EN timeline and installation-consistency help, optional profile-scoped first-run persistence, keyboard and responsive layout, and decoded all four bundled tutorial videos with unchanged shown actions.
- PASS: focused tests cover bounded route observation, transient loss, busy data channel, urgent ICE failure, stale async negotiations, actual outage duration rather than call age, event privacy/bounds and optional local relay behavior. Version inventory tests detect stale metadata, mixed executable/helpers, malformed catalog and redirected paths; native maintenance tests validate staged files and rollback behavior. Runtime consistency diagnostics do not establish publisher authenticity.
- PASS: the full local Node suite completed 473/473 tests, including the built development media helper. The clean release build completed 472 tests with one native-helper test skipped before packaging; the native helper was exercised in the exact Portable media tests below. The [source CI run](https://github.com/CRAFTCODE-CJD/CRAFTCODE-LINK/actions/runs/46990140031) passed source privacy, native helpers, Windows installer build and actual update, repair and uninstall using the previous published 0.7.29 installer.
- PASS: the [stable release v0.7.30](https://github.com/CRAFTCODE-CJD/CRAFTCODE-LINK/releases/tag/v0.7.30) contains six verified assets from commit `aa9c008da4e7fb047279b9fff75d14242a217827`. Independent read-only audit matched 527 Git blobs in Source.zip, all 880 Setup and Portable payload files, 24 critical component hashes, embedded maintenance inventory, and the RSA-PSS offline signature and embedded installer. All six uploaded assets were downloaded again and matched their original SHA-256 values. The Setup SHA-256 is `9e8291f3d10553c3b1bea92a1a0ef3d6da63d6baa42b3c2f195e69a33b70abb6`. History privacy check covered 38 commits and trees; no local profile data or private report values were found in the publication audit.
- PASS: repeated all three media scenarios using the exact published Portable payload. The healthy route survived simultaneous adapter changes and a short interruption with the same ICE generation; delayed mapping failure recovered in 9,155 ms (+2,093 audio bytes and +2 decoded frames), and route return in 6,571 ms. The local LINK bridge delivered +17,612 video bytes and +24 decoded frames, then +32,522 audio bytes and +61 decoded frames under 4% datagram loss, with both bridges closed at exit. The three-client mixed room forwarded non-silent voice in both directions and decoded both guests' screens; the remaining direct participant continued after relay departure. No bridge addresses or credentials appeared in the technical report.
- PASS: the published Portable launched normally with integrity `ok`, and a separate isolated copy with deliberately stale version metadata displayed `mismatch/build-version` without exposing paths. Exact Setup maintenance helper refused stale staging before modifying the old files and restored all 880 files in repeated repairs while preserving the demonstration profile. Local dummy-profile purge was BLOCKED by the running-application guard; the user's installed app was not stopped.
- PASS: after publication, an isolated copy of 0.7.29 reported 0.7.30 available and its actual in-app updater downloaded all 128,708,318 installer bytes from GitHub with matching SHA-256. A fresh 0.7.30 reported current and integrity `ok`. The previous client also verified the published 128,708,792-byte signed offline package, displayed publisher confirmation and honored Cancel. Neither test started an installer on the user's system.
- PASS: the [exact published installer workflow](https://github.com/CRAFTCODE-CJD/CRAFTCODE-LINK/actions/runs/46992697668) independently downloaded and verified the released Setup SHA-256 on its Windows runner; actual upgrade from 0.7.29 with the application in the tray, registered repair of inconsistent files and default uninstall retaining the profile all passed. The [tag workflow](https://github.com/CRAFTCODE-CJD/CRAFTCODE-LINK/actions/runs/46991754849) also passed. The published release files were not changed after validation.
- NOT TESTED: switching real VPN clients on two computers, simultaneous international VPN sessions, and sustained high-resolution streaming on an actual WAN. The development scenario does not change Windows VPN, firewall or router settings, and does not infer a live route solely from bound UDP ports or interface names.

## 0.7.29 — peer media fallback without a public relay (2026-11-30)

- PASS: [stable release v0.7.29](https://github.com/CRAFTCODE-CJD/CRAFTCODE-LINK/releases/tag/v0.7.29) is published as the latest release, with six assets. The source archive matches 516 Git blobs plus its manifest, and all 877 installer payload files match Portable byte-for-byte, including the new helper and dependency notices. The signed offline package contains the exact Setup binary. All six uploaded assets were downloaded from the draft and matched their SHA-256 values before publication. The independent archive-content/private-term scan and the 36-commit tagged history scan passed; local profiles and the untracked mobile worktree were not included. The installer itself does not yet have an Authenticode signature.
- PASS: actual published 0.7.28 Portable discovered the new version through the in-app updater, downloaded the full 128,686,522-byte Setup and verified SHA-256 `0333cb7a383ddb1e6ce8ff83163f9e704ae1b1bd3a5c6cde9f6b9bfa4a66aafd`. Actual 0.7.29 reports the current release. The downloaded public signed offline package was accepted by 0.7.28 through its native picker and publisher confirmation; installation was cancelled on the isolated test desktop. The user's installed application and profile were not changed.
- PASS: the two-client and mixed three-client media scenarios also ran against the exact release Portable application's resources and native helper. In the two-client test, 4% simulated loss still delivered 32,200 new audio bytes and 60 decoded frames. The mixed test verified the technical report lists the LINK route without addresses or credentials once the asynchronous report had populated, forwarded decoded voice/video between the guests, and released both relay helpers while direct voice continued. Only the test harness's wait for the asynchronous report was adjusted for the repeated test; no released bytes or tag were changed. The test processes and temporary profiles ended; the approval system refused deletion of one ignored temporary Portable extraction (399 MB), which was retained without bypassing the refusal.
- PASS: the [main Windows source and installer workflow](https://github.com/CRAFTCODE-CJD/CRAFTCODE-LINK/actions/runs/46329278989) and the [tagged version workflow](https://github.com/CRAFTCODE-CJD/CRAFTCODE-LINK/actions/runs/46330081282) both completed successfully, including upgrade from the pinned published 0.7.28 installer, registered repair and uninstall.
- PASS: the [exact published asset workflow](https://github.com/CRAFTCODE-CJD/CRAFTCODE-LINK/actions/runs/46330709126) downloaded the public Setup asset, verified its SHA-256 against the expected digest and completed the actual 0.7.28 → 0.7.29 installation, repair and uninstall tests on Windows. The published installer was not rebuilt or replaced after release.

- PASS: on Windows, `LINK_QA_LINK_MEDIA=1 node tests/private-chat-desktop.cjs` with the locally built `bin/link-peer-turn.exe` uses two isolated LINK profiles on a private HyperDHT network. The QA harness suppresses direct ICE candidates, without changing firewall rules, VPN, routes, or the ordinary LINK signalling path. Both clients automatically negotiate their session-owned local TURN adapters using normal call actions. No `allow-loopback-in-peer-connection` switch is used. Synthetic capture sources generate non-silent decoded voice in both directions and 480×270 video at 15 fps; the selected ICE pair uses relay candidates on both devices (local TURN/TCP). One 1.8-second window produced 21,766 new received video bytes and 25 decoded frames.
- PASS: the same app test drops one in 25 outgoing media datagrams in each direction (4% simulated loss). In a 4.2-second observation the receiver continued to receive audio (32,361 additional bytes) and video (60 additional decoded frames). Both test shapers report dropped packets. Leaving revokes the media credentials and both adapters close. An out-of-room or wrong-profile request cannot receive credentials.
- PASS: a repeat of the app test includes the new keyboard-accessible «Резервное подключение» action in call diagnostics, while maintaining actual decoded voice/video. Another loss interval produced 32,361 new audio bytes and 61 decoded frames. The direct video bitrate settings remain unchanged; on this fallback the aggregate outbound screen bitrate per endpoint is limited to 28 Mbit/s (divided between active screen tracks), leaving room for voice and protocol overhead. This is an upper limit, not measured WAN throughput.
- PASS: `LINK_QA_LINK_MEDIA=1 LINK_QA_LINK_MEDIA_ROOM=1 node tests/private-chat-desktop.cjs` uses three profiles in one ordinary LINK room. The first guest has a real direct, non-relay ICE pair; the third participant uses the automatic relay pair. Non-silent decoded guest-to-guest audio is forwarded in both directions via the host, and screens from both guests are decoded on the other device (6,438 and 2,739 additional video bytes, three additional frames each in the short sampling interval). The direct guest creates no local relay. After the relay guest leaves, its two helpers close while the direct guest continues receiving voice. The newly added exact report-text assertion is not part of this completed run.
- PASS: separate HyperDHT lane tests cover exact datagram contents, independent AEAD keys, duplicates, malformed fragments, bounded pending packets/rates, wrong device/wire, and permission revocation. Native TURN tests cover paired destinations, allocation and queue quotas and shutdown; no arbitrary outbound sockets or virtual game network are opened. Main-process tests cover approved room/device binding, key exchange and closure during startup.
- PASS: `node --test --test-concurrency=1 tests/*.test.cjs tests/*.test.mjs` completed 444/444 tests. The first concurrent run had one failure in the pre-existing storage partial-copy recovery test; its isolated rerun and the complete serial rerun passed. The storage implementation was not changed as part of this feature.
- PASS: `LINK_QA_HELP=1 node tests/private-chat-desktop.cjs` validates the changed RU/EN connectivity help, keyboard navigation, widths 900/1100/1440, persistence of first-run choice, and decoded playback/subtitles of all four existing tutorials. The tutorials do not show this diagnostics action and remain current.
- The first version supports LINK direct-profile calls/host rooms when both endpoints have an active HyperDHT connection. It is not a replacement for an unavailable profile connection. NOT TESTED: the original two-PC international/VPN failure, larger rooms, 1440p60 sustained on a wide area network, and completed game matches while using this fallback. Hosted group voice, Jabber and ordinary IP rooms retain their existing media paths. The development tests did not change the installed application, firewall or VPN.

## 0.7.28 Windows release (2026-11-30)

This release contains the 30 November network recovery, contact actions, LAN diagnostics, help and optional relay implementation below. It intentionally ships with an empty `src/relay-endpoints.json`; no hosted relay or default TURN service is available yet. The release process builds from reviewed Git blobs, includes the deployment kit in the source archive and requires the publisher's existing offline-update signature. Previous-release update verification uses the published 0.7.27 Windows installer as its baseline.

- PASS: the [stable release v0.7.28](https://github.com/CRAFTCODE-CJD/CRAFTCODE-LINK/releases/tag/v0.7.28) has six assets. The immutable tagged build verified all 498 Git blobs, 410 tests and 313 JavaScript syntax checks. The Source ZIP contains exactly those blobs plus its file manifest; all application source bytes inside Portable and the embedded NSIS payload match. An independent pass verified the archived source with the private-term and forbidden-content rules, with no mobile worktree data included. The final Git history, index, pre-push and release note checks passed. Demonstration posters and sampled frames were inspected for private images or text; none of the four tutorials has an audio track.
- PASS: all six uploaded assets were downloaded again and their SHA-256 digests matched the original files. The setup contains 127,010,670 bytes, SHA-256 `360fd4e85df83862ba2d0577f93019022dd0f99565f35f689205ad28bbbb9284`. The offline package signature verifies with the client-pinned issuer key; its enclosed executable is identical to Setup. This application-level signature is separate from Windows Authenticode.
- PASS: the actual published 0.7.27 Portable on an isolated Windows desktop discovered 0.7.28 through the application's update manager, downloaded all 127,010,670 setup bytes with matching SHA-256, and reached the ready-to-install state. Actual 0.7.28 reported the current version. The published signed offline package was downloaded and accepted by the old client up to its explicit install confirmation; installation was cancelled in these local dialog tests. The user's installed application and profile were not changed. The public latest-release endpoint resolves to `v0.7.28`.
- PASS: actual packaged RU/EN help, search, keyboard focus, responsive layout, reduced motion, four decoded tutorial videos and both caption languages. The shipped relay endpoint list is empty. Updater fixtures separately passed 23 tests, including resumed HTTP downloads after interruption.
- PASS: [GitHub Windows source/installer workflow](https://github.com/CRAFTCODE-CJD/CRAFTCODE-LINK/actions/runs/46319680031) upgraded a clean test installation from the pinned 0.7.27 setup and tested registered repair and uninstall. The first exact-asset dispatch could not fetch the draft installer (HTTP 403, integration permission); no installer ran in that attempt. The [post-publication exact-asset workflow](https://github.com/CRAFTCODE-CJD/CRAFTCODE-LINK/actions/runs/46320799639) downloaded the actual published setup, verified its SHA-256 and successfully exercised the same 0.7.27 → 0.7.28 installer, repair and uninstall scenarios. No published binary was replaced.

## Development — automatic fallback relay (2026-11-30)

- No public server exists yet and `src/relay-endpoints.json` remains empty. The installed application, actual VPN, Windows routes and firewall were not changed. No release was published. The implementation and deployment kit are ready for the next infrastructure step; this is not a claim that existing users now have a hosted fallback service.
- PASS: `node --test tests/*.test.cjs tests/*.test.mjs` — 410 tests. `node scripts/check.cjs` — 313 JavaScript files. `node --test tests/direct-relay.test.cjs tests/relay-server.test.cjs` separately passes 14 cases across the new client and server protocol.
- PASS: two real DirectService instances with the UDP/DHT path unavailable register on a loopback WebSocket server, send and accept a signed friend request, exchange exact private text, explicitly download 8,388,645 bytes with matching SHA-256 and enter an authorized TLS room through Noise. The file exceeds the relay's burst budget: the client paces all outgoing relay channels together at 1 MiB/s, keeping ordinary downloads below the server's 2 MiB/s per-device abuse cap. Captured relay transport contains no test message plaintext. WSS tests verify a trusted certificate and reject an untrusted certificate. These simulate UDP unavailability at the transport dependency; they do not change the operating system firewall.
- PASS: closing control drops its data channels, re-registration restores the same friend identities, multiple certified devices share one friend, block removes all channels, internet consent revocation stops the relay and invisible mode preserves only an already authorized room. A cancelled lookup cannot start a delayed dial. TURN credentials are excluded from general state, and URLs are restricted to the configured endpoint allowlist.
- PASS: relay protocol cases exercise challenge/audience replay, forged device certificates, duplicate-device replacement, hidden directory state, channel ownership, ticket reuse, bounded malformed frames, connection limits, global traffic limits and bounded slow-reader queues. TURN issuance has HMAC verification, expiry and session caching; possession of a self-created identity is not Sybil protection.
- PASS: `LINK_QA_TURN=1 node tests/private-chat-desktop.cjs` with a compiled `tests/fixtures/turn` executable supplied in `LINK_QA_TURN_BINARY`. Two isolated Electron clients use normal friendship/call actions and the guarded main-process TURN IPC. The harness supplies local credentials at the service boundary and forces relay-only candidates over a TCP-only Pion TURN v5.1.3 fixture. The receiver's nominated candidate is `relay` with `relayProtocol=tcp`, adding 10,143 received audio bytes and 18 decoded video frames during the 1.2-second observation. Non-silent audio is checked; no page errors. A request before the call and a request from the wrong owner both return no credentials. WSS credential retrieval and media transport are verified in separate fixtures, not a deployed coturn chain.
- PASS: RU/EN discovery UI, including fallback ready/retry and keyboard retry, via `LINK_QA_FRIEND_DISCOVERY=1 node tests/room-chat-browser.cjs` (also `LINK_QA_LANG=en`). Help explains the automatic paths and explicitly states that this build has no public server. The four existing tutorials remain accurate because card exchange, friendship and call acceptance actions did not change.
- PASS: deployment configuration safety tests on Linux/WSL cover public address/domain validation, refusal to overwrite or place secrets in the checkout, symlinks and certificate path boundaries. See `docs/RELAY_DEPLOYMENT_RU.md` / `docs/RELAY_DEPLOYMENT_EN.md` for exact deployment commands and acceptance criteria. Docker/HAProxy/coturn integration and public certificate issuance are NOT TESTED here.
- BLOCKED: public deployment and two real VPNs/international networks, because no project VPS/domain is available. NOT TESTED: public TURN/TLS/SNI on TCP 443, the deployed coturn allocation after credential expiry, large-scale traffic/abuse, long call continuity during VPN changes. Current local media evidence cannot establish these properties.
- Test processes and temporary profiles were closed/removed. Automatic approval review denied deletion of the ignored `out/qa-turn-tcp.exe` fixture binary (7.4 MB), stating only `blocked by policy`; it remains outside the Git payload. No alternate deletion method was used.
- PASS: the publication scanner's path/content and private-term rules passed over 83 changed/new source, test, documentation and deployment files. No files were staged or published. Separate review of the client lifecycle and access revocation found no material additional defect; this is not an independent cryptographic audit.

## Development — network recovery, contacts and LAN probes (2026-11-30)

- No release or change to the installed application. All clients below use isolated demonstration profiles; the user's VPN, Windows routes and firewall were not changed.
- PASS: `node --test tests/*.test.cjs tests/*.test.mjs` — 391 tests; `node scripts/check.cjs` — 302 JavaScript files. This covers monotonic contact heartbeats, route-change retries, authorized room handover, cancellation/revocation, bounded connection failure diagnostics and five-sample LAN probes.
- PASS: `node tests/direct-dht.cjs` — real private HyperDHT/Noise contacts tolerate a 12-second discovery delay, recover after a publication failure, authenticate a changed device and preserve a running LAN chat when a participant becomes invisible.
- PASS control and reproduced limitation: `node tests/direct-nat.cjs`. Direct peers establish signed friendship, mutual presence and exchange the exact encrypted chat payload. With two destination-dependent UDP mappings, both publish successfully and discover the current device key, but holepunching fails with `HOLEPUNCH_ABORTED` and no contact link opens. The product reports a generic NAT/direct-connect problem; it does not infer both NAT types from this generic error. The fixture models DHT datagrams and NAT negotiation, not native UDX payload forwarding.
- PASS: two Electron clients using `LINK_QA_MEDIA_ROUTE=1 node tests/private-chat-desktop.cjs`. A healthy media route keeps its ICE generation on an adapter event. When the fixture drops the old mapping (356 packets), the same call receives audio and decoded frames over a new mapping after 7.276 seconds; the verification interval adds 2,093 voice bytes and 7 decoded frames, with non-silent output. This is an isolated route test, not a real VPN benchmark.
- PASS: LAN probes use five separate nonces, calculate mean/min/max from received answers and report packet loss. Real loopback tests cover busy-port fallback, denied bind retry, duplicate/stale/foreign answers, burst arrivals and cancellation. RU/EN UI tests cover the normal action, keyboard, pending state, report copying, 900/1280 widths and help.
- PASS: two Electron clients exercise friend-request cancellation, a new request, acceptance and removal; the menus are reachable from the sidebar, DM list and profile. Four tutorial videos/posters and affected RU/EN subtitles were regenerated with demonstration identities. See `docs/HELP_AND_FIRST_RUN_RU.md` for help verification.
- NOT TESTED: the reported pair of real VPNs and the reported international media call. Their exact root cause is not established from symptoms alone. There is no built-in public relay for LINK profile connections and no default TURN service for media. Discovery success and chat delivery cannot establish that a media route exists. A deployment with reachable authenticated relays is required to cover networks where direct connectivity is impossible; a UDP-only relay does not cover networks blocking UDP entirely.
- PASS: live read-only discovery check from the development PC, using an ephemeral key and a separate UDP socket, without the user's profile: all three default bootstrap nodes replied and a random lookup received 20 closest-node responses. VPN state was not changed or independently established; this is not a two-VPN connection test. No evidence supports a country restriction in the LINK/HyperDHT code under test. See the [official architecture](https://github.com/holepunchto/hyperdht).
- PASS: RU/EN discovery-status and keyboard-retry UI checks, including specific double-NAT and generic direct-connect failures. Four refreshed tutorials decoded in Electron with both subtitle languages; help and keyboard checks passed at 900/1100/1440 widths. The publication privacy scanner's path/content rules passed on the 52 modified/new files; nothing was staged or published.

### Remaining usage notes

- Stream viewing should require a viewer action and a per-viewer video/system-audio subscription. Hiding a player alone would still consume network and decoding resources.
- Add a configurable digital output ceiling for voice and stream audio. The existing fixed limiter does not expose this setting; a digital level is not a calibrated headphone sound-pressure measurement.
- Reproduce intermittent distorted audio/video while recording receiver loss concealment, jitter, audio queue health and decoded-frame timing. A successful route-recovery test does not establish that this separate distortion issue is fixed.

## 0.7.27 Windows screen sharing

- REPRODUCED on the 0.7.26 release payload. Two isolated Electron clients shared a deterministic, full-frame moving texture at 1280×720 and 30 FPS through a local UDP test network. On a clear path the viewer remained at 320×180 and 30 FPS for the last 12 seconds. During congestion the viewer fell to 160×90 and 2.1 FPS. Capture rate stayed above 30 FPS.
- PASS with two isolated Electron clients running the 0.7.26 and 0.7.27 sender policies in separate runs. A generated tactical map and stereo tone used the same VP8 path. The network ran clear for 22 s, then 42 s at 1.6 Mbit/s per direction, 45 ms base delay each way, up to 18 ms jitter, every 97th datagram lost and a 110 ms queue limit, then clear for 70 s. Delivered datagrams remained in order on the controlled path. Run `node tests/stream-network-desktop.cjs --audio --ordered --game-scene` with an unbundled Electron runtime.

| Receiver measurement | 0.7.26 | 0.7.27 |
| --- | ---: | ---: |
| First full 1280×720 on the clear path (2 s sampling) | 14.1 s | Within 2 s |
| End of congestion, decoded size and rate | 320×180 at 11.4 FPS | 640×360 at 19.9 FPS |
| Frames decoded in all 42 s of congestion | 320 | 810 |
| Completed freezes during congestion | 9, totalling 9.79 s | 5, totalling 2.03 s |
| Contrast of 2 px HUD stripes on decoded picture during congestion (0–1) | 0.00 | 0.49 |
| First 720p sample after lifting limits | 40.2 s | 22.1 s |
| Three consecutive samples at ≥25 FPS after lifting limits, measured from first qualifying interval | 16.1 s | 24.1 s |
| Final 12 s after recovery | 720p at 30 FPS | 720p at 30 FPS |

- PASS with a full-frame panning texture and deliberate packet reordering on 0.7.27. The clear path carried 1280×720 at 29.9 FPS. On the weak path the receiver decoded 799 frames in 42 s, ending at 320×180 and 20.1 FPS. Four freezes totalled 3.07 s. The fixture reordered 2,132 packets during that phase. After recovery the receiver reached 720p again in 48.3 s and finished at 30 FPS. Non-silent audio arrived in every phase of both types of run.
- PASS for received 2560×1440, with the new Auto bitrate ceiling in the two-client tactical-map test (run with --qhd60 --game-scene --ordered --audio). At the default negotiated VP8 codec, the clear route ended at 39.4 decoded FPS with 41.6 captured FPS. At 1.6 Mbit/s the receiver ended at 480×270 and 19.3 FPS, with 7 freezes totalling 3.10 s during the weak phase. Once the limit was lifted, full resolution returned in 48.4 s and reception settled at 46.7 FPS. Chromium reported a CPU limitation at the end. Sustained 55 FPS was not reached on VP8. The animation requested 60 FPS throughout.
- EXPERIMENT with hardware H.264 and the same QHD scene and network. NVIDIA reported an active hardware encode session. The clear phase ended at 38.6 FPS. The weak phase ended at 640×360 and 20 FPS, with 7.60 s of freezes. During recovery the receiver regained full size in 58.5 s, finishing at 56.6 FPS but accumulating 8.09 s of freezes (VP8: 1.43 s). The production client retains normal codec negotiation. Use --prefer-h264 only in the desktop test to reproduce this comparison.
- PASS for an independent clear-route control with generated I420 frames, a moving marker and resolution targets. In the final 12 s of the 2560×1440 test, the generator wrote 60.0 frames/s, WebRTC accepted 54.1 and the viewer decoded 52.1, with no completed freezes. Reproduce with --qhd60 --frame-source --game-scene --audio --startup-only. This simpler scene isolates parts of the path and does not benchmark game capture.
- LIMITATION on real Windows window capture. A 2560×1440 Direct3D test window presented at a measured 60.0 FPS. With the window positioned outside the visible area of a 1920×1080 desktop, the capture source provided 16.7–17.8 FPS and the viewer decoded 16.7–17.8 FPS at full resolution. The route had no packet loss. An experimental WGC texture switch gave 17.4–18.2 FPS on this setup and is not enabled by the application. A visible game on a physical 1440p monitor remains untested.
- A trace of 367 warmed-up capture cycles in that off-desktop Direct3D test measured a median capture operation of 27 ms (90th percentile 32 ms) and a median scheduled frame interval of 55 ms (90th percentile 65 ms). This locates the cadence limit before the encoder for this window placement.
- PASS on the distributed Windows packages. Both directions between 0.7.26 and 0.7.27 delivered 1280×720 at approximately 30 decoded FPS with non-silent audio. On 0.7.27 a separate 22 s synthetic A/V run decoded 660 frames with 17 output marker pairs. Median picture minus audio was −16 ms, the 95th percentile of absolute skew was 82 ms. Physical display and speaker delay were not measured.
- PASS after publication. The isolated packaged 0.7.26 client discovered 0.7.27 and downloaded all 126,942,147 installer bytes with SHA-256 a8236c7106744a60e8fdffcbb5780ce7258bc5344002d8275a1833cef5d697e6. It also verified the public signed offline package. The packaged 0.7.27 client reported it was current. First-run help, keyboard navigation and all four tutorials and their Russian and English captions passed on the released payload.
- PASS on a clean Windows runner using the exact publicly downloaded Setup binary above. The update, locked staging directory, registered repair, cancellation and uninstall paths passed. [Released installer test](https://github.com/CRAFTCODE-CJD/CRAFTCODE-LINK/actions/runs/43388654354).
- NOT TESTED across two residential connections in this comparison. Content, hardware, viewer preferences and available bandwidth affect results.

## 0.7.26 Windows installer and repair

- PASS on a disposable Windows Server 2025 runner. The released 0.7.25 installer normally updated the released 0.7.23 application from its tray state. Re-running Setup repaired a missing file, and default uninstall retained the test profile. [Windows run](https://github.com/CRAFTCODE-CJD/CRAFTCODE-LINK/actions/runs/43375045904).
- REPRODUCED with the published 0.7.25 installer. Holding the staging directory open without delete sharing left the 0.7.25 files installed, the registry on 0.7.23, and Setup reporting exit code 1. Releasing the handle distinguished this cleanup failure from a failure to copy the payload. [Windows reproduction](https://github.com/CRAFTCODE-CJD/CRAFTCODE-LINK/actions/runs/43375864297/job/131722088237).
- PASS with the exact Windows 0.7.26 release installer (SHA-256 ec4670797c34507b531662a106cab59b36cacae59bae5de1f3080a39ba7cfe43). Holding the staging directory open during an update from 0.7.23 completed with exit code 0 and both versions at 0.7.26. Cancelling the maintenance dialog kept the running client and test profile. A second run restored a removed program file to its original digest through the Repair button. Default uninstall removed the application and retained the profile. [Windows release test](https://github.com/CRAFTCODE-CJD/CRAFTCODE-LINK/actions/runs/43378907784/job/131731830026).
- PASS after publication. The packaged 0.7.25 client detected 0.7.26 through the update manager and downloaded all 126,937,599 installer bytes with the released SHA-256. The same client verified the public signed offline package and reached installation confirmation. The 0.7.26 client reported it was current.
- PASS in Russian and English. Desktop tests opened Help, found the repair instructions, exercised the keyboard and decoded all four bundled tutorials with subtitles. The installer runs outside the screens shown in those tutorials.

## 0.7.25 Generals gameplay after joining a visible host

- PASS after publication. The packaged 0.7.23 client used the public GitHub release, downloaded all 126,898,453 installer bytes and offered installation. Its SHA-256 matched the published installer. The packaged 0.7.25 client reported it was current. The 0.7.23 client also verified the signed public offline package and offered installation. The operator cancelled at confirmation to preserve the running Windows installation.

- PASS. Two real Zero Hour game clients joined the same lobby with the unmodified port filter from the 0.7.14 public source tree. Each then displayed only its own completed loading bar. Both reached the first base and displayed the disconnect countdown. At the sampled instant the two filters had rejected 283 and 308 outgoing UDP 8088 packets. Switching only the two filter instances to the current rules before the countdown expired restored the same match. Both clients continued to process player commands, and selling the guest's last base produced a victory and a defeat. This A/B used the two isolated Wine clients and LINK services described below.
- NOT TESTED. The disconnect on the players' original Windows PCs. Their historical reports identify 0.7.14 and contain no gameplay port trace for that match.
- Two Zero Hour clients also reached the match result with the primary TLS connections deliberately backlogged before the host started the game. During play the guest received all 849 sampled game packets from the host and the host all 459 from the guest via the alternate Noise connection. Neither endpoint recorded a queue or adapter drop in this sample. A file-sharing error in the test recorder subsequently stopped the test bridge while the result was on screen.
- PASS on the final 0.7.25 source. The repeat kept both primary TLS connections open and congested from before Play through the final statistics on both clients. The alternate Noise connection delivered all 1,121 outbound UDP 8088 packets from the host and all 588 from the guest. Both send queues and both adapters recorded zero drops. Both statistics screens showed two units trained by each player. The test bridge shut down normally.
- PASS. Three LINK services exchanged UDP 8088 commands between all player pairs over private HyperDHT and TLS connections. With the preferred link to the third player congested, the previous transport delivered 160 of 240 commands. With the same load the updated transport delivered 240 of 240 over both tested combinations of primary and alternate paths, without duplicates. Brief congestion across both paths delivered 30 of 30 commands. Holding both paths for 600 ms expired 10 commands for the affected recipient and counted all 10 losses.

## 0.7.24 game LAN, chat and updates

- PASS. Two Windows game clients in separate Wine prefixes and Linux network namespaces finished a Generals match and a Zero Hour match using the TheSuperHackers weekly-2026-11-06 builds with installed game assets. The LINK room services relayed UDP 8086 for lobby discovery and UDP 8088 during play. In Zero Hour, six host announcements reached the guest adapter while the game listened on a second interface and its game list stayed empty. Correcting the guest's saved LAN IP via the LINK settings writer made the same host visible. After the guest sold its last base, the two clients showed victory and defeat. The classic Generals clients reached the final statistics for both players. BLOCKED for the original Zero Hour binary at its request for a game disc. NOT TESTED on two physical Windows PCs with Wintun.
- PASS. A file of 4 GiB + 37 bytes transferred between two LINK services and a file of 257 MiB + 37 bytes transferred between two Electron clients by drag and drop. Each downloaded copy matched its source SHA-256. The desktop test checked receiver consent before downloading. A disk-full simulation checked partial-file cleanup and immediate retry.
- PASS. The same emoji picker displayed full-width search and category controls above a multi-column grid in private messages, rooms, group channels and game LAN. The desktop checks browsed a large category and inserted a search result with Enter.

- PASS. In Russian and English desktop tests, the update button appeared above Help when an update was available. Keyboard activation, Escape, reopening during a download, progress, speed and retry after interruption were checked.
- PASS. With a temporary Windows profile and a signed offline package, cancelling installation kept the organizer in the same game LAN. Confirming closed the LAN before the installer launch hook ran. A room created or replaced during confirmation required a fresh decision. Host and guest tests checked the different messages and waited for adapter shutdown. An active media call kept its connection.
- PASS. The updater queried the public GitHub release and found version 0.7.23 and its installer size of 126,891,102 bytes from an older version. Separately, a controlled 0.7.24 release fixture exercised the updater from the published 0.7.23 source archive and the new updater. Both detected the upgrade and verified the downloaded bytes against the expected SHA-256.
- NOT TESTED in these checks. Installing the update end to end on Windows with a live Wintun adapter. The desktop checks intercepted the installer launch.

## Windows 0.7.20 game LAN

- PASS. The host selects a free game subnet when another adapter or VPN covers the original range. Mixed 0.7.14 and current room implementations accepted invitations with either version hosting and retained the same addresses.
- PASS. Two isolated game endpoints can exchange traffic through an organizer in chat-only mode. Chat-only seats cannot inject or receive game traffic. Revoking consent clears pending packets and learned permissions. Regression cases exercise repeated discovery replies, broadcast flooding, malformed advertisements and reserved services.
- PASS. Godot clients completed a match and agreed on the score. OpenArena answered LAN discovery and the next game challenge. A real SuperTuxKart 1.5 server answered a guest's discovery request through the organizer and completed the ENet connection handshake on the advertised non-default port. See the [game compatibility and troubleshooting guide](docs/LAN_COMPATIBILITY_RU.md) for the precise scope of each test.
- NOT TESTED. A full match between two physical Windows PCs using the released Portable, licensed cloud-only matchmaking and legacy non-IP games.

## Windows 0.7.19 release, 2026-11-13

- PASS. The main window loaded and the renderer reached trusted IPC on Windows from both a normal path and a path containing a literal percent escape, a hash and Cyrillic text. Desktop tests that need an external bootstrap now reject a bundled executable before opening a window.

- PASS. Storage settings send the active profile folder and the selected downloads folder to the Windows folder opener, including after a profile move and restart. Tested keyboard activation and Russian and English layouts at 800 pixels with the OS opener intercepted.
- PASS. After the original 0.7.14 helper authenticated, a missing Wintun DLL produced no diagnostic frame. The same experiment on Windows with the 0.7.19 helper returned `driver-file:2`. A simulated denied Windows launch was visible in the game chat and the diagnostics were copied by keyboard with both adapters off. A virtual clock verified that time spent in the Windows approval prompt no longer consumes the driver startup timeout.

- PASS. Russian and English group navigation at 1426, 940 and 740 pixels. Checked the friends column, channel selection, direct messages, keyboard drawers and return to the current group call. Three isolated desktop clients exchanged voice and screen data while switching between pages.
- PASS. Two desktop profiles exchanged the same cropped avatar pixels. Cancel, keyboard zoom and pan, profile cards, presence and reopening the app were checked. A group owner also cropped a group photo and the other two members received it.
- PASS. Checked per-profile themes and wallpapers, group theme restoration, the chat preview and still backgrounds with reduced motion enabled in LINK or Windows. The welcome card uses its selected preview palette for all three actions.
- PASS. Three isolated Windows profiles exercised incoming calls, decline, caller cancellation during confirmation, guest and host switching, and rejoining after a client restart. Confirmed received audio and decoding. Checked the call cards with keyboard input, seven palettes, both reduced-motion options and the Russian and English interfaces. A separate local Jabber server exercised incoming and outgoing calls.
- PASS. The Game LAN invitation and join request showed the correct sender. Accepting a game invitation kept a two-person voice call running. Accepting group invitations, explicit ownership transfer, and subsequent file delivery from the new owner were exercised on three profiles.
- PASS. All 327 automated tests passed on Windows, along with the Python packaging tests and Go tests for loopback audio, the game network and installer maintenance.
- PASS. Four offline tutorials decoded in Electron. Verified the Russian and English captions, keyboard navigation, manual playback, posters and first-run guide. Both the call tutorial and the LAN tutorial show the recipient accepting an invitation.
- NOT TESTED. A game match on the two players’ physical PCs.

## Windows 0.7.16 design test build, 2026-11-13

- PASS. On the Friends screen, exercised filters and keyboard navigation in Russian and English at 1426 and 740 pixels. Checked the four themes, the current section after opening a direct conversation and the offline indicator after a contact disconnects.
- PASS. Two isolated desktop clients stayed in a call while sending a direct message. Checked input, emoji and keyboard focus across direct, room, group and LAN chats. In a narrow conversation, Enter on Close profile and Escape both restored focus to Contact profile.
- PASS. Voice room layouts held one, two, three and five participants with the sidebar open at 800 × 600. Screen sharing delivered bytes and decoded frames. The LAN chat and transfers ran on isolated clients, including a byte-for-byte comparison of the downloaded file.
- PASS. All 325 automated unit tests passed on Windows. Three help videos were recorded on demonstration profiles. Their posters use frames from the action shown in each example.
- NOT TESTED. A game match on the users’ two physical PCs.

## Windows 0.7.15 test build, 2026-11-13

- PASS. All 325 Node tests passed on Windows with two concurrent test workers. In the initial unrestricted parallel run, two Windows PowerShell inventory subprocesses timed out. Both passed in the complete rerun. No tests were skipped.
- PASS. Two isolated LINK profiles on a private six-node HyperDHT network rediscovered each other after a simulated route failure and retried a call. A separate anonymous public-network probe found 20 responding nodes on this connection. A fresh node, given only six recently responsive routing endpoints and no default bootstrap nodes, also found 20 respondents. This tests discovery on this network.
- PASS. Verified friend introductions, withdrawal, and stale-card rejection in a local room. Checked group permissions and renaming, contact status, durable acknowledgements while changing chats, compact attachment layouts, LAN launcher controls and discovery states with isolated clients and Russian and English UI. Voice and video notes decoded and transferred files matched in the room/LAN flow.
- PASS. LAN forwarding tests delivered lobby traffic and both directions of addressed UDP 8088 gameplay frames. The launcher UI was checked without starting a game or enabling a Windows adapter.
- PASS. Built-in Help opened from the desktop client, the optional guide and keyboard actions worked, and all three tutorial videos decoded. The chat and call videos and posters were refreshed.
- NOT TESTED. A complete Generals match and recovery on the two players’ actual internet connections. Their November 11 archive records no enabled game adapter. The November 12 diagnosis reports no responding DHT nodes on one connection. It does not isolate a particular provider, router, or regional policy.
- NOT IMPLEMENTED. A production fallback for this LINK profile when all UDP routes are unavailable. A TCP/443 relay requires a reachable service and an independently verified encrypted client-to-client connection. The separate Android preview was not part of this Windows work.

## Published Windows 0.7.14

On 13 November the public Portable ZIP matched the SHA-256 on GitHub. All 175 files under `src` matched the release tag. The original Windows game helper started from a path containing spaces, Cyrillic and a hash, and completed the first authenticated handshake step. The bundled x64 Wintun DLL had a valid WireGuard LLC signature. Two isolated Electron clients running the extracted application code accepted a LAN invitation and exchanged files with matching hashes. On the same source, a Godot server and 16 clients completed a scored match over real UDP sockets with simulated adapters. Activating Wintun on two physical PCs, accepting UAC and playing across the two users’ networks remain NOT TESTED.


## Камера и видеозвонки

**PASS.** Три настоящих Electron-клиента с изолированными демонстрационными профилями прошли 19 сценариев. Тестовые устройства Chromium передавали видео и голос в обе стороны, счётчики принятых байтов и декодированных кадров увеличивались. Проверены выбор камеры, предпросмотр, отдельное локальное разрешение, перемещение и смена мест собственного видео, клавиатура, изменение размера окна, третий участник и переключение между камерой и экраном. Русский и английский интерфейсы проверены при ширине 1440 и 800 пикселей.

Отмена разрешения, закрытие предпросмотра, выход и отзыв права передачи освобождают захват. Отсутствующая и занятая камера, скрытие окна и потеря управляющего соединения проверены подстановкой этих событий. Получение и остановка дорожек выполнялись настоящими средствами Chromium. Камера сама по себе не включает микрофон или системный звук. Передача камеры и экрана одним участником выполняется по очереди.

Обнаружено восстановление прежней привязки видеопотока после replaceTrack и setParameters в Chromium. LINK повторно связывает камеру с голосом перед согласованием дорожек и после изменения параметров. Фактическое согласование проверено по SDP, экран сохраняет общую привязку с системным звуком. Сохранённая секундная задержка просмотра экрана отключается при переходе на камеру. Сценарии и счётчики сохранены в `0714-live-camera.json`. Физические веб-камеры и слышимая синхронность на двух реальных ПК — **NOT TESTED**.

## Хранилище и удаление программы

Новая установка создаёт `CRAFTCODE LINK Data` рядом с EXE. В AppData остаётся небольшая служебная запись расположения и блокировки запуска. Ранее созданный профиль открывается по прежнему адресу. В настройках можно перенести его на другой диск и выбрать папку новых скачиваний.

| Проверка | Статус | Результат |
| --- | --- | --- |
| Свежая упакованная Windows-сборка | PASS | Отдельная копия EXE создала профиль рядом с программой. Проверены фактический путь, служебный состав AppData, штатные настройки хранилища, создание локального профиля и игровой комнаты с выключенным адаптером. |
| Перенос существующего профиля | PASS | Два последовательных переноса через настройки и перезапуск сохранили личность, друзей, зашифрованную очередь и настройки Chromium. Проверены русский и английский интерфейсы при ширине 1440 и 800 пикселей. |
| Папка загрузок | PASS | Два клиента передали 65 555 байт в выбранную папку с совпадением SHA-256. После смены папки очистка диалога удалила зарегистрированную загрузку из прежнего расположения. |
| Ошибочный выбор и повторное действие | PASS | Отклонены неподходящая вложенная папка, чужая непустая папка, изменившееся назначение и устаревшее подтверждение. Проверены отмена, повторный выбор и параллельное открытие выбора папки. |
| Недоступное назначение и нехватка места | PASS на моделях отказа | Исходный профиль продолжает открываться после исчезновения папки назначения до переноса. Нехватка места проверена до подтверждения и во время копирования. Реальный диск не заполнялся и физически не отключался. |
| Прерывание копирования | PASS | Проверены восстановление на нескольких стадиях, совпадение содержимого перед удалением исходников и безопасная отмена собственных частичных копий. Подменённые, изменённые и неизвестные файлы сохраняются. |
| Удаление и переустановка | PASS для файлового компонента Windows | Обновление и переустановка сохраняют данные рядом с EXE. Выбор сохранения профиля очищает кэш. Явное удаление профиля очищает принадлежащее ему хранилище. Проверены отказ при недоступном диске и блокировка одновременного запуска. |
| Чистота выпуска | PASS | Setup, Portable и handoff прекращают сборку при обнаружении пользовательских данных, ключей или перенаправленных каталогов в её составе. Проверены обе реализации проверки, Python и Node. |

Полный набор после изменений хранилища прошёл 290 тестов без ошибок и пропусков. Файловый компонент Windows прошёл 39 основных и 55 вложенных проверок. Один старый тест симлинков пропущен из-за прав среды. Независимые проверки настоящих junction выполнены успешно.

Копирование выполняется до открытия основного окна. Полоса хода копирования пока отсутствует, перед перезапуском это время ожидания объясняется в настройках и справке. Старые незавершённые копии без журнала принадлежности и изменённые пользователем файлы учитываются отдельно. Полный сценарий мастера NSIS с одновременным запуском приложения и очистка реального игрового адаптера остаются **NOT TESTED**.

## Трансляция экрана

11 ноября 2026 года. Два изолированных клиента на одной Windows передавали экран с синхронными световыми и звуковыми метками через WebRTC. Стереозвук поступал порциями по 10 мс на вход штатного тракта. Последняя точка измерения — выход микшера зрителя. В таблице приведено отставание звука и 95-й процентиль абсолютного расхождения.

| Проверка | Пар меток | Кадров | Отставание у отправителя, медиана | Отставание у зрителя, медиана | Расхождение у зрителя, P95 |
|---|---:|---:|---:|---:|---:|
| Упакованная 0.7.13, 5 мин | 240 | 8 994 | 41 мс | 32 мс | 112 мс |
| Изменённый тракт 0.7.14, 5 мин | 241 | 8 991 | 38 мс | 23 мс | 64 мс |
| 0.7.13, повтор за 2 мин | 95 | 3 563 | 44 мс | 64 мс | 112 мс |
| 0.7.14, повтор за 2 мин | 96 | 3 564 | 34 мс | 8 мс | 57 мс |
| 0.7.14, контрольный повтор за 5 мин | 240 | 8 979 | 35 мс | 31 мс | 80 мс |
| 0.7.14, после добавления камеры, 2 мин | 97 | 3 582 | 37 мс | 23 мс | 88 мс |

Последний повтор после добавления камеры завершился успешно. Все три счётчика принятых дорожек росли. Диагностика показала пять опустошений очереди и сброс 4 мс при переполнении. Предыдущая попытка, выполнявшаяся одновременно с другим медийным испытанием, остановилась на проверке роста счётчиков. Причина того единичного сбоя не установлена, в сообщение проверки добавлены значения предыдущего и текущего измерения.

Итоговый набор исходников прошёл 308 автоматических тестов, проверку синтаксиса 267 JavaScript-файлов, два Python-теста упаковки и тесты трёх нативных компонентов Windows. Независимый просмотр 419 файлов исходников, вложенного исходного архива FFmpeg и 170 кадров обучающих роликов не выявил подтверждённых утечек пользовательских данных. Перед сборкой Source.zip дополнительно проверяются приватные файлы, ключи и перенаправленные каталоги.

У 0.7.13 в пятиминутном прогоне исходящий тон появился через 56 мс после контрольной метки, а кадр источника появился через 15 мс. Медианный возраст начала блока PCM при чтении составил 29 мс. В отдельной проверке импульса ограничитель добавлял 288 отсчётов при 48 кГц. В 0.7.14 на двух ступенях системного звука действует ограничение пика без этих 6 мс ожидания на каждой. Голос и окончательный микс проходят своё ограничение. Проверка стереоимпульса после исправления дала нулевую задержку этой ступени и пики в пределах −3 дБ. На результат у зрителя также влияют приём и декодирование обеих дорожек, загрузка компьютера и устройство вывода. Проверка физического дисплея и колонок на двух ПК — **NOT TESTED**.

В контрольном пятиминутном повторе максимум очереди отправителя составил 39 мс. Зарегистрированы 17 опустошений очереди и сброс 17 мс при переполнении. Симулятор источника также пропускал порции под нагрузкой. Эти счётчики доступны в диагностике трансляции. Оценка задержки устройства вывода составила 42 мс. Сам акустический выход этим стендом не измерялся.

## Личные сообщения, файлы и запись

- **PASS.** После перезапуска отправителя офлайн-очередь доставила текст, файл, изображение, голосовое сообщение и видеокружок. Получатель сам запустил сохранение файла. Одна галочка означает доставку, две появляются после сообщения о прочтении. Клиент прежней версии подтверждает доставку.
- **PASS.** От нажатия кнопки загрузки до сохранения 2 МиБ с проверкой содержимого на локальном TLS-соединении прошло 4,141 с на 0.7.13 и 0,376 с на 0.7.14. Проверены оба направления обмена между этими версиями. Скорость через интернет зависит от маршрута.
- **PASS.** Отказ в доступе к микрофону и камере смоделирован в открытом диалоге двух клиентов. После повтора оба вида записи отправлены, сохранены и воспроизведены. Для видео проверены декодированные кадры. Windows-параметры и физические устройства друга — **NOT TESTED**.
- **PASS.** Браузер отрисовал все 3 944 последовательности каталога локальным цветным шрифтом. Форма голосового сообщения проверена на записи с тишиной и тоном. У изображения, кружка и аудио проверены размеры и действия в обычном и узком окне.
- **PASS.** В общий чат LAN отправлены файл, изображение, голосовое сообщение и видеокружок при выключенном игровом адаптере. Три TLS-участника передали 98 321 байт с совпадением SHA-256 через организатора. В отдельных двух Electron-клиентах проверены запись, сохранение и декодирование настоящих медиа. Проверены отмена, выход во время передачи, подпись, перетаскивание, вставка изображения и оба варианта очистки истории.
- **PASS.** Фон переключён через настройки между dots, mesh и plain во всех четырёх чатах. Тема dusk и выбранный фон восстановились после перезагрузки интерфейса. Общий плеер декодировал 82-секундную запись. Непрерывная запись голосового сообщения в течение всего нового лимита 10 минут — **NOT TESTED**.

## Игровая LAN и безопасность

- В присланных отчётах 49 исходящих ответов на одном ПК соответствуют 49 входящим на другом. RTT проверки UDP составлял 120 мс. Принадлежность конкретному запросу, адрес игры внутри ответа и факт входа эти счётчики 0.7.13 не фиксировали.
- **PASS на стенде.** Два экземпляра MTDS на изолированных рабочих столах открыли игровой список и вошли в одно 3D-лобби через Join. Для поиска сопоставлены 9 запросов и 9 ответов. Игра объявила адрес 127.0.0.1. После замены адреса внутри подтверждённого ответа на адрес участника LINK приняла UDP-порт 28844 для этой пары. К серверу прошли 7 247 пакетов игры и обратно 4 405. Между клиентами работали соединения LINK и тестовый ввод пакетов. Два физических адаптера Windows — **NOT TESTED**.
- **PASS.** Исправлено квадратичное копирование при приёме незавершённого сообщения до подтверждения личности. Для больших блоков личных вложений проверяются тип сообщения, согласованная версия, размер и разрешение получателя. Испытания проводились на временных профилях.
- **PASS.** Повтор после ужесточения проверки ответов поиска завершился входом двух MTDS в одну карту. Сопоставлены 8 ответов, передано 6 852 пакета игры к серверу и 4 023 обратно. Неполный ответ, ответ на неизвестный запрос и пересылка третьему участнику отвергнуты. Автоматические права на UDP возникают только для подтверждённой пары игроков.

## Шифрование и локальная история

- **PASS.** Настоящий посредник с двумя TLS-соединениями не прошёл проверку подписи приветствия, связанной с текущим каналом. Отдельно проверены Noise IK и штатная цепочка DirectService с приватной сетью HyperDHT. Содержимое тестового сообщения отсутствует в записанных зашифрованных байтах транспорта.
- **PASS.** Повреждённая метка AES-GCM и перестановка зашифрованного сообщения между диалогами отвергнуты. История, очередь и локальный признак прослушанности проверены после перезапуска. При очистке удаляются зарегистрированные скачанные копии после проверки содержимого.
- **PASS.** Два Electron-клиента показали совпадающий код безопасности. Проверены копирование, локальное подтверждение, повторное открытие, сброс отметки, клавиатура, узкое окно и закрытие при удалении друга. Независимый обзор выявил гонку добавления устройства между показом списка и подтверждением. Теперь старый или неполный список отклоняется до сохранения отметки. Регрессия прошла на настоящем TLS-соединении.
- Сверка открытых корневых ключей относится к личным диалогам LINK. Принадлежность устройств, групповой сервер, резервный Jabber и границы защиты Windows описаны в SECURITY.md. Отдельный отзыв устройства, обновление ключей каждого сообщения по Double Ratchet и защита от полностью скомпрометированного устройства остаются дальнейшими этапами.

## Справка, первый запуск и перенос профиля

- **PASS.** В двух изолированных Electron-клиентах проверены необязательные первые шаги, сохранение пропуска, повтор через справку, поиск RU/EN, Esc, ширины 900/1100/1440 и уменьшение движения. Три встроенных учебных MP4 получили декодированные кадры. Запись показывает демонстрационные профили и чат LAN с выключенным адаптером.
- **PASS.** Независимая проверка состояния приветствия охватила смену профиля, выход, повторный запуск, уже выбранное оформление и отказ хранилища. Управление фокусом и остановка видео дополнительно проверены при переходах между справкой и обучением.
- **PASS.** Перенос профиля через штатный зашифрованный файл сохранил личность и друзей, создал новый ключ устройства. На настоящем TLS-соединении друг увидел один контакт с двумя устройствами. Неверный пароль и повреждённый файл отклонены. История и очередь остаются на исходном устройстве. Текущие границы и дальнейшая работа описаны в docs/MULTI_DEVICE_RU.md.
- **NOT TESTED.** Перенос между физическими ПК и работа Android-клиента. Мобильное приложение и синхронизация личной истории между собственными устройствами ещё требуют реализации.

## Проверка исходного состава для публикации

На отдельной чистой копии выполнена установка 74 пакетов из package-lock.json через npm ci, проверка синтаксиса 248 JavaScript-файлов и 235 тестов без ошибок и пропусков. Тесты native/loopback, native/game-lan и installer/care прошли на Windows. Использованы официальные Node 24.22.1 и Go 1.27.3 с проверенными SHA-256 архивов, отдельными кешами и конфигурацией npm. Локальные out/build-tools и пользовательский npm-конфиг в этой проверке не использовались.

Первый запуск Check Windows source на GitHub обнаружил три сбоя очистки загрузок в каталоге Windows с коротким именем 8.3. Причина воспроизведена локально. Проверки сохранённого пути и журнала незавершённых загрузок теперь используют одинаковое каноническое имя каталога. Два новых теста проверяют настоящие короткие имена Windows, старые записи о загрузках, изменённые файлы, перенаправленный каталог и чужие временные файлы. После исправления прошли 237 тестов без пропусков и проверка синтаксиса 249 JavaScript-файлов. Результат повторного запуска на GitHub доступен во вкладке Actions соответствующего коммита. Интерактивная установка поверх текущего пользовательского сеанса остаётся **NOT TESTED**.

# CRAFTCODE LINK 0.7.13

## Проверка безопасности на Windows x64

Полный набор тестов прошёл 214 из 214, без пропусков. В контрольном запросе к реестру npm проверены 59 производственных пакетов и поставляемая версия Electron. На момент проверки реестр не вернул известных уязвимостей для этих версий.

| Сценарий | Статус | Результат |
| --- | --- | --- |
| Отзыв поиска во время открытия сети | PASS | До исправления локальный UDP-запрос получал подписанную карточку и имя после включения строгого режима. После исправления ответов 0, после явного включения поиска получен 1 ответ с проверенной подписью. |
| Подмена принятого вложения | PASS | Замена временного файла в доступной для записи папке отклонена. Проверена контрольная сумма содержимого обычной загрузки. На Windows NTFS принятый файл получил метку интернет-зоны. |
| Заполнение групп чужими предложениями | PASS | Воспроизведено исчерпание списка одним контактом. Новые лимиты сохраняют место для своих групп, приглашений других друзей и предложений других участников. |
| Устройство друга вне списка данного профиля | PASS | Раньше дополнительное устройство со своим действительным сертификатом могло получить историю группы или прислать вызов после заполнения списка устройств. Повтор той же попытки с вызовом и приглашением LAN в одном буфере отклонён. Второе зарегистрированное устройство прошло обычный сценарий. |
| Подмена приглашения в игровую LAN | PASS | Два друга предложили один идентификатор комнаты. Второй отправитель не смог воспользоваться действием принятия, показанным для первого. |
| Перенаправление диагностической датаграммы | PASS | При занятом диагностическом порте посторонний UDP-сокет получил 1 пакет до исправления и 0 после. Контрольный матч прошёл с 16 игровыми клиентами. |
| Сторонняя страница видеоплеера | PASS | На локальном HTTPS-стенде Chromium отправил 3 STUN-пакета до исправления. После исправления отправлено 0, подключений TURN/TCP тоже 0. Разрешённый видеоисточник дал 3 декодированных кадра. |
| Заголовок плеера и уведомления | PASS | Сторонняя страница не смогла заменить заголовок окна. Разделители строк в имени контакта больше не создают дополнительные строки в уведомлении. |
| Два физических ПК, Wintun с повышением прав и публичный YouTube | NOT TESTED | Проверки этого выпуска использовали изолированные профили, локальные соединения и тестовый медиаисточник. |

## 0.7.12

11 ноября 2026 года. Проверки чата и групп выполнены в изолированных профилях на одном ПК Windows x64. Клиенты устанавливали соединения LINK через закрытый тестовый DHT. Для проверки записи использовались тестовые микрофон и камера.

Полный набор автоматических тестов прошёл 203 из 203. Проверка синтаксиса прошла для 224 файлов JavaScript.

| Сценарий | Статус | Наблюдение |
| --- | --- | --- |
| Голосовые сообщения и видеокружки | PASS | Два клиента записали, передали и сохранили вложения. Голосовая запись заняла 19 702 байта, кружок — 98 084 байта. Проигрыватель декодировал четыре видеокадра. Проверены круглая маска, ободок перемотки и изменение скорости. |
| Картинки, файлы, подписи и эмодзи | PASS | Отмена вставки оставила чат пустым. PNG из буфера и файл из проводника пришли собеседнику с подписями. Сохранённое содержимое совпало. Оба языка прошли поиск в локальном каталоге из 3 944 эмодзи, выбор мышью и клавишей Enter. |
| Очистка личной переписки | PASS | Закрытие диалога подтверждения сохранило историю. Снятая галочка сохранила скачанные файлы. Последующая очистка всех диалогов с галочкой удалила на этом ПК полученные документ, фото, голос и кружок. Исходники отправителя сохранились. Для старых загрузок нужна сохранившаяся привязка файла к чату. Очистка общего канала группы сохраняет пользовательские скачанные копии. |
| Видео и ссылки | PASS | На стенде воспроизведены MP4, M4A, Ogg/Opus, MP3, WAV и открыты GIF и AVIF. По запросу пользователя настоящий YouTube вернул название, автора и JPEG 320 × 180, 11 314 байт. Карточка открыла отдельное окно проигрывателя LINK. |
| Воспроизведение ролика YouTube из интернета | BLOCKED | После нажатия Play сервис потребовал вход для проверки бота. Декодированных кадров — 0. |
| Группа, личная тема и смена владельца | PASS | Владелец выбрал PNG и тему. Все три клиента показали фото группы. Служба приняла изменение темы от администратора и отклонила попытку обычного участника. В личном разделе восстановилась тема пользователя. После передачи, завершения старого сервера и перезапуска нового остались оформление, история и файл в 163 871 байт с совпавшим SHA-256. В интерфейсе RU и EN дополнительно проверен переход из голосового канала на главную и обратно. |
| Профиль, статусы и приветствие | PASS | На главной проверены выбор темы, пропуск, открытие профиля, перезапуск и второй профиль. Аватар и описание получили подтверждённые друзья. Два клиента переключали «В сети», «Отошёл», «Занят» и «Невидимый». В действующем матче скрытый участник продолжал получать сообщения, после выхода маршрут освободился. Со старыми профилями 0.5.4 проверены дружба, видимость и ответ на вызов. |
| Переходы между людьми, каналами и звонком | PASS | Два ранее незнакомых участника группы обменялись карточками и подтвердили дружбу. Подмена карточки отклонена. Личное сообщение открывалось из списка участников, возврат сохранял голосовую связь. Блокировка закрывала диалог. При выходе ведущего медиакомнаты оставшиеся участники вновь получали декодированный голос. |
| Микрофон и сохранённая громкость | PASS | На тестовом входе получен голосовой RTP у обоих собеседников. Проверены запоминание собственного mute и освобождение дорожки при отзыве права. Установка ползунка друга на 58% в голосовом канале обновила запись его профиля. Отдельный тест хранилища проверил чтение этой настройки после открытия базы. |
| Общий входящий звук после снятия заглушения | PASS | После таймаута в первом прогоне проверка повторена дважды. Семь последовательных отсчётов дали RMS 0,14347 при полном уровне, 0,06197 при громкости друга 43% и 0,03098 при громкости комнаты 50%. При заглушении все семь отсчётов были ниже 0,0001. После включения вернулся уровень 0,03070. Гость также сохранил свой микс после перезапуска и в комнате третьего друга. |
| Поиск и данные игровой LAN | PASS | При занятом порте старая версия показала «проверка недоступна», новая привязала другой порт. В обе стороны между 0.7.11 и новой службой прошли приглашение, broadcast и адресный ответ. На стенде проверены игровой запрос на 14001, ответ с временного порта и обмен на 7777. Одних старых счётчиков недостаточно, чтобы установить, отправила ли каждая игра запрос или ответ. Конфигурация конкретной сборки проверена отдельно ниже. |
| Игровой матч и IP-сокеты | PASS | Тестовый сервер Godot и 16 отдельных ENet-клиентов подтвердили итоговый счёт после 30 последовательных RPC на участника. Через IP-режим Valve GameNetworkingSockets 1.6.1 передано по 65 536 байт зашифрованных надёжных сообщений в каждую сторону. Реальные сокеты ядра проверены в изолированных сетевых пространствах WSL, вход и выход пакетов адаптера LINK подключались к стенду. |
| Проверка диапазонов UDP | PASS | Два изолированных сетевых узла обменялись точными данными на 7777, 7831 и 7876 после разрешения диапазона. Проверены обе границы, запрет служебных портов внутри диапазона и сохранение прежних разрешений после ошибки. |
| Сборка пользователя MTDS V2 1.01 Steam, UE 5.7 | PASS для прямого входа | В копии исходной игры оба драйвера относятся к Steam. При старте карты с ?listen и закрытом Steam исходная конфигурация не открыла порт. При выборе Null и IpNetDriver тот же EXE открыл UDP. Для проверки достаточно отдельного MTDS_V2/Config/Windows/WindowsEngine.ini. Оригинальные EXE и основной архив игры совпадали по содержимому у обоих игроков. |
| MTDS через настоящий транспорт LINK | PASS на одном ПК | Два процесса Shipping без Steam подключились по IP. В лобби клиент получил L_Lobby, состояния игрока и лобби. На игровой карте L_WaveDemo получены класс волнового режима, контроллер и персонаж. Для карты передано 2463 дейтаграммы к ведущему и 1385 к гостю. Концы виртуальных адаптеров подключались к loopback. Приём данных проверен в обе стороны. |
| EOS Integration Kit 4.85 в UE 5.6.1 | PASS для прямого IP | Собраны модули из e918aa5 и запущены два игровых процесса с подключённым плагином. Сервер и клиент через LINK подтвердили один и тот же 128-битный код в игровом вызове. На обеих сторонах работал IpNetDriver. |
| Облачные Create / Find / Join EOS | BLOCKED | У тестового проекта нет настроенного продукта и развёртывания Epic. При инициализации EIK сообщил об отсутствии настроек продукта. Этот прогон не подтверждает поиск лобби, авторизацию или передачу через облачный EOS P2P. |
| Игра пользователя и оборудование | NOT TESTED | Поиск игры и матч на двух физических ПК, физическая задержка экрана и динамиков, работа SteamID/Steam Datagram Relay и облачной авторизации EOS с аккаунтами игроков остаются отдельными проверками. Последний пятиминутный замер синхронизации относился к 0.7.11. |

Параметры стенда и размеры образцов сохранены в `QA_EVIDENCE.json`. Сценарии можно воспроизвести из исходного архива по `WORK_HANDOFF_RU.md`.

# CRAFTCODE LINK 0.7.11

11 ноября 2026 года, Windows x64. В двух временных клиентах LINK измерены вспышка в кадре и стереотон, созданные по общим часам. Отмечаются момент отрисовки источника, звуковой сигнал до отправки, декодированный кадр у зрителя и сигнал после последнего ограничителя в его микшере. Помощник захвата Windows заменён источником PCM, который независимо выдаёт порции по 10 мс. Клиенты используют штатные очереди, WebRTC и проигрыватель. Отрицательный сдвиг означает, что зритель получает звук позже картинки.

| Сценарий | Статус | Измерение |
| --- | --- | --- |
| 0.7.10 на том же стенде, пять минут | PASS | 240 пар вспышек и тонов, 8 819 декодированных кадров. У отправителя звук отставал от отрисованной картинки на 82 мс по медиане. У зрителя на выходе микшера медиана отставания составила 96 мс, 95-й процентиль модуля расхождения — 120 мс. |
| Готовая сборка 0.7.11 на том же стенде, пять минут | PASS | Найдены все 240 пар. Зритель декодировал 8 857 кадров и получил 7 208 515 байт звука экрана. Отставание у отправителя уменьшилось с 82 до 38 мс по медиане, на выходе микшера зрителя — с 96 до 39 мс. В 95% пар расхождение укладывалось в 80 мс. |
| Медиана в пределах одного кадра при 30 кадрах/с | FAIL | Получены 39 мс при допуске 34 мс. В том же прогоне выполнен второй критерий — 95% пар в пределах 95 мс. При одновременной нагрузке от нескольких тестовых клиентов получены 104 мс по медиане и 192 мс для 95% пар. |
| Причина на стороне отправителя | PASS | На 0.7.10 после искусственной задержки запуска на 130 мс очередь продолжала отдавать старые сэмплы. Через защищённый тракт до исходящей звуковой дорожки тон шёл 152 мс по медиане, после изменения порядка запуска и ограничения очереди — 61 мс на том же стенде. |
| Звуковой выход зрителя | PASS | Тон в микшере выбранной трансляции обнаружен и при нулевом уровне в статистике WebRTC. В готовой сборке измеренное отставание составило 31 мс до последней ступени микшера и 39 мс на выходе. |
| Переключение источников и буферов | PASS по доставке | Получены 3 495 кадров и 78 контрольных импульсов. При возврате из ручного буфера в «Авто» расхождение одной пары достигало 294 мс. Старый отправитель 0.7.10 с новым зрителем под нагрузкой дал отставание в 127 мс уже до отправки. |
| Калибровка измерения | PASS | При изменении времени источника на +120 и −120 мс обнаружены оба направления. Возраст тона на выходе отправителя изменился на 240 мс. Независимые голос, байты звука экрана и декодированные кадры проверяются отдельно. |
| Потеря связи и пересылка | PASS | Три клиента восстановили передачу после 3,3 с без UDP-пакетов. Зритель повторно декодировал 115 кадров пересылаемого экрана и получил 97 148 байт его звука за 4 с. При пересылке ведущий оставил обе входящие видеодорожки под управлением WebRTC. |
| Периодические сетевые задержки | Ограничение | При искусственной задержке пакетов на 420 мс каждые 1,9 с в одном из первых пятисекундных окон звук отстал на 330 мс по медиане в режиме «Авто». В проверенном окне с буфером 1 с отставание составило 20 мс. |
| Физические устройства | NOT TESTED | Расхождение между светом монитора и звуком из колонок, запись Windows с настоящего источника и передача между двумя ПК через интернет. |

# CRAFTCODE LINK 0.7.10

11 ноября 2026 года. Windows x64. Клиенты для проверки запускались отдельно на одном ПК. В проверках доставки использовались временные профили LINK, локальная сеть обнаружения и настоящий WebRTC. При работе с медиа источники изображения и звука были синтетическими.

| Статус | Сценарий | Результат |
| --- | --- | --- |
| PASS | Навигация, личные и групповые чаты | На русском и английском проверены широкое и узкое окно, группы, открытие профиля из диалога, общие группы, роли, список присутствующих до входа, меню файлов, вход в голосовой канал одним нажатием и возврат из чата в звонок. |
| PASS | Звонок и перезапуск | В трёх клиентах личные сообщения с другом вне комнаты доставлялись во время разговора. Отказ и отмена сохранили соединение. Ответ с переходом открыл другую комнату. После аварийного завершения тестового гостя заработал вход в прежнюю комнату с сохранённой громкостью и выбранным состоянием микрофона. |
| PASS | Голос, экран и вложения | Принят голос в обе стороны. Два экрана переключались с клавиатуры. Во время просмотра работали чат и громкость участника. Хост мог дать и отозвать слово. Содержимое переданных 2 097 179 байт совпало, голосовое сообщение и видеокружок воспроизвелись. |
| PASS | Синхронизация | За 300,9 с декодировано 8 999 кадров. Звук отставал на 150 мс в первых десяти окнах измерения и на 130 мс в последних, по медиане. Для 95% окон модуль медианы был в пределах 160 мс. При переходах Авто → 2 с → Авто максимальный модуль медианы составил 200 мс. Контрольная искусственная задержка звука обнаружена по вспышке и тону. |
| PASS | Уведомления | Два скрытых клиента Electron проверили звуковой сигнал личного сообщения из трея. В активном диалоге лишнего сигнала нет. В Chromium проверены повтор входящего звонка, остановка при ответе и отказе, отключение групп звуков и режим «Не беспокоить». |
| PASS | Настройки интерфейса | Поиск настройки с клавиатуры, размер текста 12–24 px и предпросмотр, уменьшение движения, выбор порядка сортировки в раскрывающемся списке. Ползунок громкости комнаты на 50% снизил измеренную амплитуду с 0,06155 до 0,03080 с сохранением индивидуальной настройки собеседника. |
| NOT TESTED | Окружение пользователя | Остались матч в пользовательской сборке Unreal на двух физических ПК, реальные устройства захвата и воспроизведения через интернет, физическое отключение питания и интерактивная установка поверх работающей версии. |

Команды и измерения выпуска находятся в QA_EVIDENCE.json. Ниже сохранены отчёты предыдущих версий.

# CRAFTCODE LINK 0.7.9

10 ноября 2026 года, Windows x64. Проверки выполнялись в отдельных временных профилях. В трёхоконных сценариях клиенты устанавливали настоящие соединения через частную сеть обнаружения на одном ПК.

| Статус | Сценарий | Что проверено |
| --- | --- | --- |
| PASS | Автоматические проверки | 186 из 186 тестов прошли в полном параллельном прогоне. Включены потеря подтверждения передачи, отзыв доступа, отказ при подмене файла, смена ведущего и сброс локального хранилища. |
| PASS | Группа, каналы и роли | Владелец создал группу через интерфейс. Два друга приняли приглашения. Обычному участнику закрытый канал был недоступен. После назначения администратором друг смог переименовать канал. Сервер проверил права ещё раз при получении команды. |
| PASS | Передача группы и файлов | Друг предложил файл, владелец отдельно принял его. Оба участника подтвердили смену владельца. Процесс прежнего владельца закрыли. Третий участник отправил сообщение и скачал все 163 871 байт с нового сервера. SHA-256 совпал. После перезапуска нового владельца сохранились история и файл. Отдельный тест моделирует потерю последнего сообщения о передаче и перезапуск обоих компьютеров. |
| PASS | Голосовой канал и экран | Владелец группы оставался вне звонка, два участника передавали речь в обе стороны. Приём подтвердили увеличением числа байтов и длительности декодированного звука, а также ненулевой амплитудой. Тестовый экран 480 × 270 дал растущие счётчики декодированных кадров и полученных байтов. После выхода ведущего медиасоединения оставшиеся участники продолжили разговор. |
| PASS | Чужой звонок во время разговора | Участник отправил личное сообщение другу вне комнаты и получил ответ при работающем голосе. Проверены отказ, отмена вызывающим, подтверждённый переход гостя, предупреждение организатору и переход организатора. Неудачный предварительный вход с неверным отпечатком сертификата сохранил исходную комнату. |
| PASS | Возврат, микрофон и уровни звука | Аварийно завершён только процесс тестового гостя. После повторного запуска того же профиля гость вернулся одним нажатием в живую комнату. Значения 43% для голоса и 71% для показа сохранились и при другом организаторе. Тест измерил изменение уровня и тишину после местного заглушения. Захват в ожидании не начинался. |
| PASS | Синхронизация экрана и звука | Изменение буфера, смена источника и возврат в автоматический режим. 3430 декодированных кадров в измеренных окнах. Максимальное по модулю расхождение медиан коротких окон составило 360 мс, независимая пара «вспышка и тон» дала до 327 мс. Инструмент отличил ошибочную метку видео от настоящей задержки звука. Причина прежней задержки до двух секунд приведена в отчёте 0.7.7. |
| PASS | Совместимость звонка | В отдельных тестовых клиентах ведущие на 0.5.4 и 0.7.8 приняли звонки от 0.7.9. Получены байты и декодированные сэмплы голоса. Локальная регулировка изменила измеренную громкость, заглушение дало тишину. |
| PASS | Поддержка автора | В справке проверены «Угостить кофе», показ локального QR-кода и адрес, переданный системному браузеру. Декодированное содержимое предоставленного QR-кода совпало с адресом страницы автора на Boosty с параметром qr=true. |
| NOT TESTED | Реальное оборудование и внешние сервисы | Физическое отключение питания, матч пользовательской сборки Unreal, сложные маршруты между разными провайдерами, оплата на Boosty и установка поверх работающей пользовательской версии. |

## Результаты версии 0.7.8

10 ноября 2026 года, Windows x64. Тестовые клиенты получили свои локальные профили и временные файлы.

| Статус | Сценарий | Наблюдение |
|---|---|---|
| PASS | Из переписки в звонок и обратно | Два клиента Electron 45.2.3 на частной сети обменялись карточкой друга и сообщением. Получатель отклонил первый вызов и принял следующий. Оба вошли в медиакомнату, тестовый голос поступил на принимающую сторону по RTP. Из комнаты открывается диалог. После завершения встречи оба вернулись к прежней истории. |
| PASS | Уведомление и ссылка | Вызов системного уведомления перехвачен внутри скрытых тестовых клиентов. Проверены имя отправителя, отсутствие текста сообщения в баннере и переход в нужный диалог по нажатию. Автоматическое появление карточки YouTube не вызвало сетевого запроса. Кнопка описания получила метаданные тестового ролика, нажатие на карточку передало исходный адрес обработчику браузера. Проверены группировка уведомлений, «Не беспокоить» и недействительные уведомления. |
| PASS | Фото и голос в комнате | Два клиента выбрали и передали фото подтверждённого друга. За окно наблюдения принятые байты голоса выросли с 9826 до 11919, время декодированного звука — с 3,05 до 3,31 с. Контур реагировал на звук и гас в тишине и при выключенном микрофоне. Проверены сокращённая анимация, удаление фотографии и выход. В светлой теме контраст проверенных подписей и полей в двух чатах составил не менее 6,39:1. В смешанной комнате с четырьмя одноимёнными участниками гость по коду получил список без данных личных профилей. |
| PASS | Вложения в личном диалоге | На двух изолированных клиентах документ (2 097 183 Б) после отмены и повтора совпал с источником. На стороне получателя декодированы фото 80 × 48, голосовое сообщение (19 702 Б) и 4 кадра видеокружка (85 468 Б). Для всех четырёх вложений совпали SHA-256. Проверены отказ камеры, отзыв, явное скачивание и сохранение плеера при новом сообщении. |
| PASS | Обновление в трее | Со скрытым окном настоящий таймер вызвал проверку, а тестовый ответ GitHub показал новую версию. Скачивание началось по нажатию. Проверены лимит запросов, строгий режим, повреждённый установщик, отмена запуска, блокировка при входе в сеанс и повторная проверка сохранённого предложения после перезапуска. |
| PASS | Регрессия | 173 автоматических теста прошли, проверен синтаксис 170 файлов JavaScript. В личной истории проверены 265 сообщений в трёх страницах. После очистки локальная база уменьшилась с 540 672 до 53 248 Б. |
| PASS | Комната и LAN | В русском и английском интерфейсах проверены отправка, получение и побайтное совпадение файла 2097179 Б, воспроизведение тестовых голосового и видеосообщения после получения, управление микшером и распознавание ссылок в обоих чатах. При ширине окна от 620 до 1920 пикселей проверенные панели укладывались в доступную ширину. |
| PASS | История 0.7.7 и связь с 0.5.4 | База, записанная реальным кодом 0.7.7, открылась в новом клиенте. Сохранились ключи, дружба, непрочитанное сообщение, доставленная запись и очередь. Службы 0.7.8 и 0.5.4 в отдельной сети подтвердили дружбу и вызов в обе стороны. |
| PASS | Синхронизация показа | После изменений голосового микшера проверены 3 клиента и настоящие WebRTC-потоки с синтетическими источниками. За измеренные переходы декодировано 3458 кадров. Максимальное по модулю расхождение в коротком окне — 190 мс, независимая пара «вспышка — звук» — 150 мс. |
| BLOCKED | Живой публичный выпуск | GitHub вернул HTTP 403 и нулевой остаток лимита публичного API на тестовом сетевом адресе. Публичная загрузка будущего установщика проверяется после размещения выпуска владельцем. |
| NOT TESTED | Окружение пользователя | Показ баннера поверх конкретной игры, реальные камера и микрофон на двух физических ПК, матч пользовательской сборки Unreal, пятичасовой прогон этой версии. |

## Результаты версии 0.7.7

10 ноября 2026 года, Windows x64. Все участники проверки созданы в отдельных тестовых профилях.

| Статус | Сценарий | Что измерено |
|---|---|---|
| PASS | Рассинхрон в плеере | Два экземпляра Electron, вход в комнату через интерфейс, синтетические экран и PCM, штатный звуковой тракт LINK. При переходе «Авто → 2 с → Авто» максимум из 52 медиан коротких окон в 0.7.6 составил 2020 мс. С исправлением два прогона дали 130 и 310 мс. В последнем принятом окне зафиксированы 1474 декодированных кадра, 384939 Б видео, 333058 Б голоса и 1184224 Б звука показа с начала приёма. |
| PASS | Подтверждение причины | В 0.7.6 при выборе буфера видео быстро набирало заданную задержку, звук Opus менял свою задержку постепенно. На трёх клиентах расхождение достигало 1950 мс по меткам и 1912 мс по паре «вспышка — звук». Исправление меняет задержку видео вслед за измеренной задержкой звука выбранного показа. Для контроля введены отдельно ошибочная метка видео и физическая задержка тестового звука. |
| PASS | Личные диалоги | Два экземпляра Electron с частной сетью, отдельными профилями и защищённым хранилищем Windows. Дружба по карточке, открытие из двух списков, текст и эмодзи, очередь до появления друга, подтверждение записи у получателя, перезапуск, непрочитанные и сохранение фокуса. Очистка у одного участника сохраняет историю у другого. |
| PASS | Длинная история и очистка | В интерфейсе на английском проверено 265 сообщений и переход по трём страницам. После удаления всех сообщений размер базы снизился с 540672 до 49152 Б. В службе проверено 540 сообщений в двух диалогах, независимая очистка и чтение после перезапуска. В базе остаются служебные страницы и сведения для защиты от повторной доставки. |
| PASS | Комната и игровая LAN | Chrome 157, русский и английский интерфейс, окна от 620 до 1920 пикселей. Клавиатурой проверены вкладки разговора и микшера. Через канал WebRTC переданы и побайтно сверены 2097179 Б. После явной отправки и скачивания получатель воспроизвёл голосовое и видеосообщение. Чат комнаты и чат игровой LAN заканчиваются с выходом из своей сессии. Проверены местная очистка LAN, одинаковые имена игроков и сообщение во время подтверждения очистки. |
| PASS | Регрессия кода | Синтаксис 150 файлов JavaScript, 157 автоматических тестов. Среди них отказ при заполненном диске, повтор доставки после очистки, два устройства профиля, отсутствие доступа после блокировки и сохранение работоспособности друзей при повреждении сообщения. |
| PASS | Друг со старой версией | Из установщика 0.5.4 извлечена служба друзей и запущена в частной тестовой сети вместе с 0.7.7. Они подтвердили дружбу, показали присутствие, приняли сигнал вызова в обе стороны и обработали отказ. Личное сообщение осталось в очереди отправителя. Голос и экран между этими версиями в этом сценарии не измерялись. |
| NOT TESTED | Живые сеансы | Матч пользовательской сборки Unreal на двух физических ПК отложен. Причина отдельного исторического замера 720 мс в автоматическом режиме не установлена. Пятичасовой прогон ниже относится к версии 0.7.6. |

## Результаты версии 0.7.6

10 ноября 2026 года. Проверки выполнены на Windows x64. Базовый архив исходников 0.7.5 сверён со всеми 211 записями его манифеста. Продолжена локальная рабочая версия 0.7.6.

| Статус | Сценарий | Что проверено |
|---|---|---|
| PASS | Воспроизведение после разрыва звонка | В двух экземплярах Electron старый кадр и два звуковых потока оставались привязанными после потери TLS. При повторе после исправления плеер и микшер освободили их в состоянии восстановления. После автоматического возврата получено 31 930 Б нового видео, декодировано 24 кадра, принято 10 943 Б голоса. Использованы синтетические источники. |
| PASS | Переключение двух трансляций | Windows, Chrome 157, 480 080 мс. Проведено 48 измерений сразу после переключения и после стабилизации. В этих окнах декодирован 5 601 кадр, поступали голос и звук показа. Максимальный модуль медианы разницы задержек звука и видео в четырёхсекундном окне — 240 мс при пороге 400 мс. Все три клиента освободили соединения, входы микшера и тестовые дорожки. Причина исторического измерения 720 мс остаётся открытой. |
| PASS | Пятичасовой сеанс в Electron 45.2.3 | Windows, три клиента, 18 000 043 мс, 300 циклов, 1 920 контрольных точек. Максимальный промежуток между ними 10 041 мс. Декодировано 537 158 кадров основного показа, получено 1 200 500 112 Б видео, 144 884 950 Б голоса и 432 855 333 Б звука показа. Максимальный модуль медианы расхождения в измеренных окнах — 240 мс. После выхода в каждом клиенте ноль соединений, источников микшера и активных тестовых дорожек. Код завершения 0. |
| PASS | Готовые комплекты и обновление с 0.7.5 | Все 718 файлов установщика и Portable ZIP совпали по SHA-256. Временная установка в Windows, обновление, повторное восстановление и удаление прошли с сохранением постороннего файла. Профиль сохранился до отдельной команды очистки. Проверялся помощник из установщика, файл Uninstall.exe заменён тестовой копией. |
| PASS | Краткий обрыв в игровой LAN | Три экземпляра службы LINK восстановили связь и согласовали состав комнаты и готовность адаптеров. Гость, пропустивший закрытие LAN, при восстановлении освободил тестовый адаптер. Проверены добровольный выход, возврат с прежнего устройства, второе устройство того же профиля и устаревшие ответы. При смене игрового адреса LINK освобождает прежнюю привязку. |
| PASS | Матч на Windows с локальными тестовыми интерфейсами | Поиск и ответ на UDP 14001, последующий обмен на 7777. Один сервер Godot и 16 клиентов закончили матч через организатора LINK. Все клиенты получили итоговую таблицу после 30 последовательных сообщений от каждого. |
| PASS | Вложения при разрыве связи | На Windows Chrome передал 4 194 341 байт после замены канала WebRTC. Скачивание продолжилось с байта 589 824, SHA-256 совпал. Отозванная во время обрыва вторая загрузка отменилась после восстановления. Проверены сохранение завершённой копии, передача через организатора и минутный тайм-аут для прежних клиентов. |
| PASS | Перенос профиля друга | В частной тестовой DHT два участника подтвердили дружбу. Друг с прежней идентичностью и новым ключом устройства вновь появился в сети, получил вызов и отклонил его. |
| PASS | Файл 32 МиБ на диске Windows | Два клиента Chrome, штатные кнопки вложений и хранилище LINK, тестовые выбор файла и сигнализация. После обрыва на 1 179 648 Б получатель сохранил все 33 554 432 Б. Содержимое побайтно совпало. Второй файл был отозван при обрыве. На диске осталась только завершённая копия, временные фрагменты и записи журнала удалены. |
| PASS | Неполная установка и конфликт при удалении | До исправления тесты воспроизвели завершение установки без файла запуска приложения и потерю EXE после конфликта имён при удалении. После исправления в обоих случаях помощник остановился до изменения целевой папки. |
| BLOCKED | Пользовательская сборка UE, Wintun | Нужны два Windows-ПК с одинаковой сборкой игры. Критерий — обнаружение через штатный поиск игры и вход в матч. Обновление поверх включённого адаптера и удаление устройства после выхода требуют отдельного прогона с Wintun. |
| NOT TESTED | Физические устройства и домашние сети | Камера, микрофон, вывод уведомления в центр Windows и маршруты через пользовательский VPN проверяются на соответствующем оборудовании. |

Пятичасовой прогон завершился после упаковки приложения. Суммарный RSS Electron при первом и последнем замерах составил 1 075 и 1 253 МиБ, пик 1 311 МиБ. Разница медиан после прогрева +12 МиБ. Размер профиля вырос на 41 219 Б. Сводка приведена в QA_EVIDENCE.json. Команда `node tests/run-endurance.cjs 300` сохраняет результат каждого запуска в отдельной папке.

Установщик Windows x64 без подписи Authenticode. Обновление и восстановление на временной копии проверяются командой из WORK_HANDOFF_RU.md. Для проверки через зарегистрированную установку и трей в отдельной учётной записи Windows предусмотрен сценарий tests/windows-installer-update.ps1.

## Результаты версии 0.7.5

10 ноября 2026 года. Канонические исходники 0.7.4 перед изменениями сверены с FILES.sha256. Настольный стенд использовал Electron 45.2.3 под Linux. Файлы скачивались на локальные диски отдельных тестовых профилей.

## Исправления и проверки

| Статус | Сценарий | Результат |
|---|---|---|
| PASS | Автоматические проверки | 135 модульных тестов, синтаксис 139 файлов JS, 33 общие настольные проверки, 18 сценариев прямых контактов, 9 сценариев XMPP и 150 сочетаний экранов и размеров окна. Сквозные сценарии контактов повторены на исходниках из собранного Windows-пакета под Linux. Пройдены Go-тесты вспомогательных компонентов установщика, игровой сети и системного звука. |
| PASS | Загрузка через новый WebRTC-канал | Два настоящих соединения Chromium последовательно передали один файл размером 4 194 341 Б. Продолжение с байта 589 824, загруженный префикс сохранён. Создана одна операция записи, совпал SHA-256 всего содержимого. |
| PASS | Восстановление из приложения | Между двумя экземплярами LINK при загрузке 32 МиБ принудительно закрыт канал файлов после 32 двоичных сообщений. Приложение само открыло новый канал. Полученная копия на диске совпала по SHA-256. За 2.35 с приёма декодировано ещё 36 кадров, получено 14472 Б голоса. Скорость локального стенда не описывает домашнюю сеть. |
| PASS | Уборка незавершённых загрузок | До правки воспроизведены остаточный .part и потеря состояния передачи. Теперь проверены отзыв файла, изменившийся источник, обрыв с истекшей минутой, молчащий открытый канал, пауза пользователя и запоздалое событие старого канала. Проверка с принудительным завершением отдельного процесса и следующим запуском удалила только зарегистрированный фрагмент. Проверены сохранённый файл, чужой фрагмент и перенаправленный каталог. |
| PASS | Запись в чате | Позднее подтверждение закрытого окна записи отклонено. При скрытии окна Electron тестовые дорожки записи завершились, отправки не было. Отдельные голосовое и видеосообщение получены из другого клиента и декодированы. В проверке используются устройства стенда. |
| PASS | Игровая LAN | Друг отменил заявку через интерфейс, у создателя она исчезла. Проверены повторный запрос, отказ, допуск, выход и возврат прежнего участника. Закрытие комнаты отзывает открытые запросы. Проверены билеты и идентичность устройства на поздних ответах. |
| PASS | Матч и совместимость | Один игровой хост Godot и 16 клиентов в LAN на стендовых UDP-интерфейсах. Каждый клиент получил 30 последовательных RPC. Пара LINK 0.7.5 и 0.7.4 передала 16 МиБ с проверкой SHA-256. |
| PASS | Обновление из файлов комнаты | При ошибочном коде скачивание не предлагалось. После ввода правильного кода тестовый установочный файл 12 МиБ скачан и проверен. Кнопка «Установить» ждала действия пользователя. Исполнение тестового файла в этой проверке не требовалось. |

## Сеансы с двумя трансляциями и голосом

Стенд переключал показ между двумя источниками. Каждые 20 секунд проверялся четырёхсекундный интервал с декодированием картинки и анализом двух звуковых маркеров. Итоговые счётчики относятся к основному источнику. RSS включает общие страницы процессов и расход трёх клиентов.

| Статус | Прогон | Результат |
|---|---|---|
| PASS | Три минуты | 180 с реального времени. Основной показ — 5 369 декодированных кадров, 12 037 848 Б видео, 1 448 356 Б голоса, 4 327 393 Б звука показа. Наибольшее измеренное расхождение — 80 мс. Суммарный RSS дочерних процессов стенда от первого до последнего замера 1223 → 1468 МиБ, пик 1476 МиБ. Профиль 1 855 246 → 1 855 241 Б. После выхода во всех трёх клиентах по нулю соединений, входов микшера и активных тестовых дорожек. |
| FAIL | Первая попытка восьмиминутного прогона | На 100 с измерено расхождение 720 мс при пороге менее 400 мс. За контрольное окно декодировано 119 кадров, пришло 32 326 Б голоса и 96 532 Б звука показа. Исходный журнал не содержал раздельной задержки двух буферов. Причина скачка остаётся открытой. |
| PASS | Повтор с раздельной диагностикой | 480 с реального времени. Основной показ — 14 353 декодированных кадров, 33 344 310 Б видео, 3 863 655 Б голоса, 11 542 958 Б звука показа. Наибольшее измеренное расхождение — 70 мс. Суммарный RSS дочерних процессов стенда от первого до последнего замера 1218 → 945 МиБ, пик 1473 МиБ. Профиль 1 855 246 → 1 855 241 Б. После выхода во всех трёх клиентах по нулю соединений, входов микшера и активных тестовых дорожек. |
| PASS | Сохранение результатов | Отдельный прогон 120 с завершился с кодом 0. Проверены конечный маркер, оба звука, декодированные кадры, освобождение ресурсов и сохранённый status.json. Модельная проверка отвергает даже одну недостающую миллисекунду для пятичасового результата. |

В повторе изменение медианы суммарного RSS после прогрева составило -519 МиБ.

## Открытые проверки

| Статус | Долг | Условие закрытия |
|---|---|---|
| OPEN | Редкий рассинхрон показа и звука при переключении источников | Получить повтор с раздельными задержками сети, буферов и декодированного содержимого, установить причину, воспроизвести исправление. Порог проверки сохранён. |
| BLOCKED | Матч в указанной сборке UE через настоящий Wintun | Два Windows-ПК с этой сборкой должны обнаружить сессию и войти через штатный список. Отдельно проверяются обновление поверх работающего адаптера и его удаление в Windows. |
| BLOCKED | Исторический пятичасовой прогон 0.5.6 | В доступной среде нет исходных final.log и exit-code. Отчёт 0.5.6 подтверждает 300 из 18 000 секунд. |
| NOT TESTED | Пятичасовой сеанс 0.7.5, текущие домашние VPN-маршруты, физические камера и микрофон, уведомления Windows | Эти результаты требуют самостоятельных измерений. |

Сборка Windows x64 не подписана сертификатом издателя. Ручные сценарии приведены в WINDOWS_TEST_RU.md. Для продолжения частичной передачи нужны та же комната, то же вложение и доступный автор. Если вся комната завершена, следующая загрузка начинается заново. Старые временные файлы без записи в журнале не удаляются автоматически.


---

# CRAFTCODE LINK 0.7.4 · игровая LAN и вложения в чате

10 ноября 2026 года. База — исходники 0.7.3, сверенные с FILES.sha256 до изменений. Настольные проверки выполнены в Electron 45.2.3 под Linux с отдельными профилями.

| Статус | Сценарий и результат |
|---|---|
| PASS | 123 модульных теста. Синтаксическая проверка 133 файлов JavaScript. |
| PASS | Игровая сеть появляется у подключённого подтверждённого друга. В четырёх экземплярах LINK проверены первый запрос, отказ, повторная попытка, одобрение, выход и возврат с того же устройства без нового приглашения. Включение игрового адаптера остаётся отдельным действием. |
| PASS | В обычной комнате LINK подтверждены добровольный выход третьего участника и возврат без окна у создателя. Для альтернативного Jabber-пути проверены первое одобрение и повторный вход через ту же учётную запись и ресурс. Тест Jabber использовал локальный XMPP-стенд. |
| PASS | Эмодзи из панели попало в текст чата. В настоящем Chromium с тестовыми камерой и микрофоном записаны отдельные аудио- и видеосообщения. Предпросмотр до отправки и отмена пройдены. Второй клиент скачал и декодировал обе записи, открыл PNG в переписке. Проверен путь, переданный команде показа файла в Проводнике. |
| PASS | В карточке архива в чате отображалось имя автора. Третий участник скачал через создателя файл другого гостя размером 2 097 169 байт. Полученный файл побайтно совпал с оригиналом. |
| PASS | 33 общих настольных проверки и 150 сочетаний экранов и размеров окна. Исправлено наложение раскрытого списка файлов на переписку. |
| PASS | Диагностика проверена реальными UDP-сокетами на двух адресах loopback. Получены ответ, тайм-аут при отключении второго узла и ответ после повторного открытия сокета. Это проверка логики диагностики без драйвера Windows. |
| PASS | Стенд с 17 участниками, тестовым интерфейсом и настоящими процессами Godot. Хост игры занимал гостевое место, 16 клиентов получили по 30 упорядоченных RPC. Проверены широковещательные запросы UDP 14001, ответы и последующий UDP-обмен на 7777 между двумя гостями через организатора. |
| BLOCKED | Вход двух Windows-ПК в матч указанной демосборки через Wintun. На стенде нет двух Windows-систем с Wintun и запущенной демоверсией. |
| NOT TESTED | Физическая камера, микрофон, драйверы и звук пользователей, работа окна Проводника, диалоги UAC и SmartScreen на настоящей Windows. Сборка без подписи издателя. |

## Почему конкретная демоверсия требует отдельной проверки

Проверен предоставленный архив MTDS_V2_1_01_steam.zip размером 1 099 533 398 байт. Извлечены настройки упакованного проекта. В DefaultEngine.ini выставлены DefaultPlatformService=Steam, SteamDevAppId=480 и основной GameNetDriver класса SteamSocketsNetDriver. Резервный драйвер тоже указан из модуля SteamSockets. Эти строки описывают конфигурацию сборки. Они не показывают, дошёл ли конкретный запрос поиска между вашими компьютерами. Параметр MULTIHOME сам по себе не переключает сборку на IpNetDriver.

Для проверки установите 0.7.4 на оба ПК, включите адаптеры и в «Игровая LAN» запустите «Проверить игровой канал» в обе стороны. По окончании можно скопировать диагностику. Для собственного UE-проекта испытывайте отдельно LAN-сборку с OnlineSubsystemNull и IpNetDriver и сборку со Steam. Инструкция для проекта и порядок проверки приведены в WINDOWS_TEST_RU.md. Игра и материалы шаблона в комплект LINK не входят.

## Доступ и хранение

Список сетей доступен взаимным контактам онлайн. Создатель может отключить запросы. В LAN возврат предоставляется устройству, которое уже участвовало и само вышло. В обычной комнате LINK учитываются действующие правила доступа создателя. Заполненная или завершённая комната недоступна. Удаление или блокировка контакта отзывает его право вернуться.

Вложения используют существующий канал передачи файлов комнаты. Получатель выбирает «Скачать», сохранение завершается после проверки SHA-256. Загрузка у исходного отправителя может проходить через создателя комнаты. Автоматической раздачи скачанного файла нет. Картинки PNG, JPEG, WebP и записи WebM до 8 МиБ можно посмотреть в чате. Длинная запись останавливается через 60 секунд, камера для видеосообщения запрашивается отдельно. Выбранные файлы на ПК автора остаются на своих местах. Записанные в LINK исходники сообщений хранятся в памяти до снятия с публикации или выхода. Скачанные файлы остаются в загрузках получателя.

---

# CRAFTCODE LINK 0.7.3 · игровая LAN, комнаты и уведомления

10 ноября 2026. Сверены исходники 0.7.2 по FILES.sha256. В этом выпуске меняется в том числе маршрутизация пакетов поиска. Обновите организатора игровой LAN и обоих игроков.

| Статус | Сценарий | Результат |
|---|---|---|
| PASS | Причина сбоя поиска в маршрутизаторе LINK | Идентичная широковещательная дейтаграмма на UDP 14001 отброшена маршрутизатором из поставки 0.7.2 и принята в 0.7.3. UDP 7777 оставался разрешён и раньше. |
| PASS | Путь поиска через комнату | Клиент и игровой хост занимали два гостевых места у третьего участника. Через настоящий транспорт LINK прошли запросы на 255.255.255.255 и широковещательный адрес подсети, широковещательный ответ и ответ на временный порт, затем обмен на 7777. Полезная нагрузка совпала, на каждой стороне учтено по два локальных и два входящих пакета поиска. Это транспортный тест с синтетическим содержимым. |
| PASS | Матч на 17 местах | Игровой сервер Godot на месте 2 и 16 процессов клиентов ENet. Все клиенты получили итог матча после 30 упорядоченных RPC каждый. Чат дошёл до всех игроков. Вход восемнадцатого отклонён. Стенд использовал лабораторные UDP-интерфейсы. |
| PASS | Политика восстановления | Подтверждённый остаток устройства требует отдельного действия. В модели проверены самостоятельное освобождение, отмена, чужое имя, отсутствие признака владельца, повторная проверка и предельное ожидание. Восстановление ограничено текущей комнатой. Оба варианта сетевого помощника собраны для Windows x64 и ARM64. |
| PASS | Три экземпляра Electron | На Linux прошли звонок с полученными аудио- и видеоданными, игровой чат, восстановление с моделируемой ошибкой Windows, отмена ожидающего включения, подтверждение закрытия LAN и отсутствие вывода скрытого окна при звонке. |
| PASS | Навигация и макет | 150 сочетаний экранов и размеров окна, от 800×560 до 1440×900, включая проверку при высоте 500 px. Дополнительно сняты 46 состояний в двух размерах. На проверяемых контейнерах горизонтального переполнения не выявлено. |
| PASS | Уведомления | Проверены независимые действия звонка, заявки и матча, устаревшее нажатие, отключённые уведомления, режим «Не беспокоить» и резервное тихое уведомление при отказе системного API. Системная оболочка заменена стендом. |
| BLOCKED | Матч в пользовательской сборке UE через два адаптера Windows | Для подтверждения нужен поиск и вход через штатный список игры на двух Windows-ПК. Конкретная сборка игры, Windows, Wintun и UAC на этом стенде недоступны. |
| BLOCKED | Восстановление реального оставшегося устройства, установка поверх активной LAN и Центр уведомлений Windows | Реальные PnP, UAC, Restart Manager и визуальная доставка через оболочку требуют Windows. На ПК пользователя причина записи «занято» без снимка состояния не установлена. |
| NOT TESTED | Собственные порты поиска, нестандартные плагины поиска, онлайн-лобби и разные версии одной игры | Этот выпуск проверяет типовой путь IPv4/UDP. |

### Две минуты на проверку поиска

1. Поставьте 0.7.3 на оба ПК и на ПК организатора, если это третий человек. Вступите в одну **игровую LAN**. Включите игровую сеть на обоих устройствах. Дождитесь статуса «В игровой сети» у обоих.
2. Запустите одинаковые сборки игры. Один игрок создаёт LAN-сессию, другой открывает список LAN-сессий и нажимает поиск. Вводить адрес хоста в игре не требуется.
3. При пустом списке откройте «Как подключиться в игре». Сравните счётчики UDP 14001 перед поиском и после него. Рост локального счётчика означает, что LINK увидел пакет игры. Рост встречного означает, что LINK получил пакет от участника. Только найденная сессия и успешный вход подтверждают работу самой игры.
4. Если игре требуется конкретный интерфейс, закройте её на обоих ПК. На каждом выберите «Выбрать и запустить игру…», укажите установленный игровой EXE и подтвердите запуск. LINK передаст поддерживаемый Unreal параметр -MULTIHOME с адресом этого игрока. Повторите создание и поиск. Параметр действует в этом запуске и зависит от сетевой подсистемы игры.
5. При сообщении об оставшемся устройстве используйте «Восстановить подключение». Сессия другого экземпляра LINK и совпадение имени с чужим устройством обрабатываются отдельно. Для обращения за поддержкой команда ./CHECK-GAME-LAN.ps1 -InspectOnly читает состояние без изменения сети.

# CRAFTCODE LINK 0.7.2 · видео в полном экране, файлы и обновления

Дата проверки 10 ноября 2026 года. Использованы настольные экземпляры Electron на Linux. Движущееся изображение генерировалось на стенде, WebRTC передавал настоящие пакеты. Скорость измерялась по монотонным часам от нажатия «Скачать» до появления «Сохранено». Предварительное хеширование у отправителя выполнялось до начала замера.

| Статус | Проверка | Наблюдение |
|---|---|---|
| PASS | Полноэкранный плеер зрителя | Открыт штатной кнопкой. После наведения и закрепления в шторке отображались 320 × 180 и 16,5 FPS, направление «приём». Значения совпали с основной панелью выбранного источника. Кнопка выхода вернула оконный режим. |
| PASS | Смена битрейта с буфером 2000 мс | Автор изменил лимит с 4 до 8 Мбит/с. Новый лимит появился у действующего RTP-отправителя. Число повторных applyConstraints равно нулю. Зритель продолжил декодировать кадры с прежней целью буфера. Проверено с получателями 0.7.2 и 0.7.0. |
| PASS | Профили качества | На движущемся тестовом изображении у зрителя получены 1067 × 600 при 30 FPS, 1280 × 720 при 40,1 FPS, 1920 × 1080 при 30 и 55,2 FPS. Это отдельные интервалы на стенде. |
| PASS | Файлы во время трансляции | Контрольная сумма принятых файлов совпала с исходной. Канал 0.7.2 согласовал двоичную передачу между создателем и гостем. Для получателя 0.7.0 автоматически выбран прежний протокол. Проверены оба направления с 0.7.0, по 16 МиБ. Третий участник получил файл от гостя через создателя комнаты. |
| PASS | Обновление из комнаты | В настоящем интерфейсе код с посторонним хешем скрыл загрузку. Подходящий код позволил скачать тестовый файл. После скачивания появилась отдельная кнопка «Установить». В тестах проверены запрет отката, изменение байтов, проверка SHA-256 частной копии и очистка после ошибки. |
| PASS | Автоматические проверки | Синтаксис 127 файлов, 115 из 115 тестов. |
| BLOCKED | Прежний обрыв на домашних ПК | Нет синхронных отчётов обеих сторон за время обрыва. На стенде при смене битрейта разрыв не воспроизведён. |
| NOT TESTED | Домашний Wi-Fi и интерфейс установщика Windows | Пропускная способность между двумя физическими ПК и запуск установщика кнопкой обновления на Windows требуют отдельной проверки. |

### Скорость передачи

Каждая строка — отдельный запуск на одном компьютере, с активным голосом и показом. Маршрут WebRTC проходил через loopback. Генератор подготовил файл на диске. Приёмник записал его в отдельную папку, затем тест повторно вычислил SHA-256 сохранённого файла.

| Размер | Обе стороны | Время | Скорость |
|---|---:|---:|---:|
| 256 МиБ | 0.7.1 | 16,48 с | 15,53 МиБ/с |
| 256 МиБ | 0.7.2 | 14,45 с | 17,72 МиБ/с |
| 1 ГиБ | 0.7.1 | 63,51 с | 16,12 МиБ/с |
| 1 ГиБ | 0.7.2 | 44,24 с | 23,15 МиБ/с |

В прежнем протоколе у запроса создателя к гостю мог отсутствовать идентификатор получателя. Исправлены формирование запроса и приём от прежнего создателя. Для двоичной передачи ограничены размер диапазона, число запросов в очереди и размер сообщения. Отправитель продолжает после освобождения буфера WebRTC. При передаче от гостя гостю через создателя действует совместимый протокол.

Для эксплуатации получение кода выпуска и установщика должно происходить по независимо проверяемым источникам. Принципы защиты обновлений приведены в https://theupdateframework.io/docs/security/ . Переключение очереди WebRTC описано в https://developer.mozilla.org/en-US/docs/Web/API/RTCDataChannel/bufferedAmountLowThreshold .

# CRAFTCODE LINK 0.7.1 · поиск друзей и игровая LAN

Обновление сетевого помощника и интерфейса. Базовая версия 0.7.0. Исправления относятся к тому ПК, на котором установлена 0.7.1.

| Статус | Что проверено | Результат |
|---|---|---|
| PASS | Автотесты на Linux | Проверка синтаксиса 122 файлов JavaScript, 112 из 112 тестов. Шесть новых сценариев проверяют отмену, опоздавшее подключение, ошибки настройки, повторные нажатия и ожидание завершения предыдущего помощника. Для протокола управления использованы настоящие TCP-сокеты на loopback. |
| PASS | Поиск друзей после обновления | Два тестовых профиля записаны кодом 0.5.4. Новая версия прочитала ключи, контакты, избранное и выбор интернет-поиска. На частной сети HyperDHT оба участника появились в сети и состоялся вызов по прежней карточке. Использован тестовый заменитель шифрования ОС. Отдельно проверены сбой первого открытия, пустой ответ, повтор и отмена. |
| PASS | Альтернативный профиль | Настольный тест на локальном сервере XMPP проверил вход, появление контактов, текстовые сообщения и приглашения. |
| PASS | Обновление 0.5.4 → 0.7.0 | Движок обслуживания с файлами обоих опубликованных установщиков сохранил пользовательские файлы и профиль при обновлении и восстановлении. |
| NOT TESTED | Фактическая пара пользователей | Доступ к публичным узлам из их сетей и состояние контактов на их ПК неизвестны. Стенд не воспроизводит настройки их провайдеров или VPN. |
| PASS | Канал управления нативного помощника | Два теста Go проверили реакцию на остановку родителя во время настройки и возможность закончить очистку до закрытия канала. Эти тесты используют net.Pipe и не создают системных устройств. |
| PASS | Интерфейс Electron | В работающем приложении при имитации ожидания UAC сообщение доставлено другому участнику. Проверены отмена и выход во время включения. Отдельный звонок на троих продолжился. Получены аудиобайты, видеобайты и декодированные кадры. Побайтно сверена загрузка 134 217 745 байт. |
| PASS | Игровой транспорт на стенде | 17 участников, 16 клиентов, 480 последовательных вызовов. Итоговые данные совпали у всех. В этом прогоне переданы 1 338 датаграмм с локальными UDP-интерфейсами. |
| BLOCKED | Драйвер в Windows 10/11 | На стенде Linux нет Windows и системного диалога повышения прав. Создание и исчезновение адаптера, число системных профилей после повторного входа, поведение при аварийном завершении, обновлении, удалении и активном VPN требуют проверки на Windows. |
| NOT TESTED | Другие условия | Обесточивание ПК, многочасовой прогон этой версии и передача между домашними сетями через аппаратные VPN-адаптеры. |

### Как работает исправление

При временном сбое интернет-поиска LINK повторяет попытку с увеличивающимся интервалом до минуты. Ручная команда «Обновить связь» повторяет поиск по уже разрешённым маршрутам. Отсутствие ответивших узлов отображается отдельно от присутствия друга. Раннее чтение состояния до загрузки политики больше не перезаписывает сохранённый выбор сетей. В Jabber при входе публикуется присутствие подтверждённым контактам и при обнаружении нового устройства отправляется ответ.

Вход в комнату и чат доступны с выключенным адаптером. После явного включения помощник запрашивает фиксированный GUID, проверяет выданный Windows GUID до назначения IP и настраивает адрес только в активной конфигурации. Он прекращает включение при занятой идентичности, имени или подсети. Приложение допускает отмену и прекращает текущую попытку при выходе из LAN. При штатном завершении помощник заканчивает сеанс и освобождает свой адаптер. Для задержавшегося завершения предусмотрено ограничение ожидания, а повторный запуск заново проверяет занятость.

При обновлении старые записи сетевой истории остаются под управлением Windows. Общий пакет драйвера Wintun может оставаться в системном хранилище. LINK не удаляет драйверы других программ. Установщик и собственный помощник в этой сборке без подписи издателя CRAFTCODE.

### Проверка на Windows

В поставку включён CHECK-GAME-LAN.ps1. На изолированной Windows с доступом на чтение сетевой конфигурации он сравнивает два последовательных цикла включения и выхода, фактический GUID, исчезновение помощника и адаптера, основные маршруты, DNS, другие адаптеры и список профилей после первого цикла. Он выводит результаты в консоль. Файл WINDOWS_TEST_RU.md описывает проверки со сторонним VPN и удалением.

---

## Архив результатов 0.7.0

# CRAFTCODE LINK 0.7.0 — отчёт проверки

Проверена экспериментальная сборка для Windows x64 на базе 0.6.4. Стенд использовал Linux, отдельные процессы Electron и локальные сетевые маршруты. Для игрового прогона запущены сервер и 16 клиентских процессов Godot.

| Статус | Проверка | Результат |
|---|---|---|
| PASS | Синтаксис и автоматические тесты | 120 файлов JavaScript. 103 из 103 тестов. |
| PASS | Карточка LINK и две сессии | Дружба установлена через интерфейс. Приглашение в LAN получил и принял нужный ПК, запрос на втором устройстве того же профиля исчез. Чат матча работал во время звонка. Завершение LAN сохранило звонок на троих. |
| PASS | Игра на 17 мест | На уровне приложения 17 участников, 18-му отказано. Сервер Godot на месте 2, остальные 16 клиентов обменялись с ним 480 последовательными RPC. Все получили одинаковую итоговую таблицу. Использовались настоящий ENet/UDP, сетевой код LINK и локальные тестовые интерфейсы вместо Windows-драйвера. |
| PASS | Файл одного гостя для другого | Гость прикрепил файл до прихода третьего человека. Новый участник скачал 134 217 745 байт через создателя комнаты. В этом прогоне использованы пауза и продолжение. Содержимое сохранённого файла побайтно совпало с исходным. Скачанные данные не становятся новым источником раздачи. |
| PASS | Обработка файлов | Автотесты проверили уникальные имена при совпадении, отказ при несовпадении SHA-256 и изменении исходника, очистку при отмене, недопустимые имена и ссылку на внешний каталог. |
| PASS | Комната комментатора | Зрителю отключены кнопки микрофона и показа. Разрешение дало возможность включить микрофон вручную. Отзыв отключил его. Отдельный тест передал хосту дорожки клиента в обход UI и проверил блокировку воспроизведения и пересылки. |
| PASS | Контроль доступа | Хост отклонил запрос от друга со старым адресом комнаты после ограничения аудитории. Проверены неверное и просроченное приглашения в LAN, ограничения источника и адресата UDP, портов, фрагментации, размера пакета и трафика ответов. |
| PASS | Регрессии LINK и Jabber | Выполнены desktop-проверки прямых звонков и тестовый XMPP-сценарий. Получены увеличивающиеся байты микрофона, видео и декодированные кадры. Проверка XMPP использовала локальный стенд. |
| BLOCKED | Живой Windows, UAC и Wintun | В среде проверки нет Windows. Сетевой помощник собран для Windows x64 и arm64. Проверить реальную установку адаптера, совместимость с другими VPN и его исчезновение после штатного или аварийного завершения здесь нельзя. |
| NOT TESTED | Совместимость игр и качество WAN | Совместимость с конкретными играми, автообнаружение на физических ПК и матч 8×8 через домашние сети требуют отдельной проверки. Транспорт этой версии передаёт игровые UDP-пакеты в существующих каналах LINK. При потерях в сети задержка может увеличиваться. |
| NOT TESTED | Длительная сессия | Новый пятичасовой прогон 0.7.0, внезапное отключение питания во время записи, внешний аудит безопасности и установка через графический мастер на физической Windows в этот прогон не входили. |

**Что исправилось при испытаниях.** Изначально полка файлов пересоздавала кнопку «Пауза» при записи очередного блока. В большом прогоне её не удавалось надёжно нажать. Теперь кнопки сохраняют положение и фокус, отдельно обновляется процент. Повторный прогон с реальным нажатием и проверкой содержимого прошёл.

**Повторение.** Из папки SOURCE выполните npm run check, npm test, node tests/game-match.cjs и node tests/direct-desktop.cjs. Для расширенного файлового теста задайте переменную окружения LINK_QA_LARGE=1. Для игрового теста нужен Godot 4 в PATH, для настольного — Playwright и Electron. Сценарии UAC, VPN и конкретных игр перечислены в WINDOWS_TEST_RU.md.

**Границы хранения.** Завершённые загрузки принадлежат пользователю. При обычной отмене и выходе временные файлы удаляются. После внезапного обесточивания в папке загрузок возможен остаточный .part. Пакет Wintun может оставаться в системном хранилище драйверов. Установщик LINK и собственный помощник в этом выпуске не подписаны сертификатом CRAFTCODE.

---

## Архив результатов 0.6.4 и предыдущих версий

# CRAFTCODE LINK 0.6.4 · комнаты друзей и плеер

База — 0.6.3. Снимки интерфейса сделаны в запущенных экземплярах Electron. Сетевые сценарии выполнены под Linux x64 с изолированными профилями и тестовыми источниками звука и изображения.

## PASS

| Сценарий | Наблюдение |
| --- | --- |
| Переход LINK между двумя открытыми комнатами | Пока хозяин решал, входящий участник оставался в своей комнате. Отказ хозяина и отмена перехода пользователем сохранили его комнату. После одобрения и подтверждения три экземпляра показали трёх участников. Повторный запрос в собственную текущую комнату исчез из списка. Трансляция в целевой комнате продолжилась. |
| Доступ к комнате | Сводка отправляется подтверждённым контактам по действующей связи. В ней только технический идентификатор входа, число участников и версия приложения. Код приглашения, список людей и имена других участников в сводку не входят. Проверены истечение срока, изменение статуса, блокировка и устаревший запрос. В режиме «Не беспокоить» создатель снимает комнату со списка, а после выключения публикует её снова. |
| Два устройства одного друга | Один человек остаётся одной строкой в контактах. Запрос из каталога адресуется конкретному устройству создателя и конкретной открытой комнате. |
| Альтернативный вход Jabber | На локальном XMPP-стенде проверен запрос из каталога после открытия другой комнаты. После подтверждения пользователь вошёл в комнату друзей. Все три экземпляра увидели обновлённый состав. Работает и прежний запрос через контакт-гостя. |
| Живой плеер | Два одновременных показа, локальный предпросмотр, выбор источника и смена профиля 1440p/720p. Встроенная и полноэкранная панели скрываются, нижняя зона и клавиатура возвращают управление. Закрепление удерживает панель при уходе указателя. Подпись состояния собственного показа видна при просмотре своего источника. |
| Медиа на приёмнике | В тесте LINK голос вырос с 7 418 до 18 977 Б, видео — с 5 042 до 8 396 Б, декодированные кадры — с 14 до 45. Отдельный аудиостенд передал оба тестовых сигнала по RTP, подтвердил изменение громкости отправляемого системного звука и голосовую связь без цифрового возврата собственного тона. |
| Интерфейс и регрессия | 97/97 модульных тестов, проверка синтаксиса 110 JS-файлов, 150 проверок компоновки и 36 проверок desktop live-media. Для изменённых экранов проверены снимки в 1424×900 и 800×560. |
| Версия друга | Сравнение учитывает числовые компоненты. Невалидная строка, неподтверждённый контакт или офлайн-запись не дают подсказку. Повышенный номер от друга имеет только информационное значение. |

## BLOCKED

У стенда нет реальной сессии Windows, физической игры и системного окна согласия. Переход в настройки рамки на Windows и поведение конкретного драйвера требуют проверки на целевой системе. Готовая сборка использует штатный захват Electron. У него нет публичного управления IsBorderRequired отдельной активной сессии Windows Graphics Capture. Поэтому живой переключатель системной рамки не реализован. На поддерживаемой версии доступен переход к разрешениям Windows.

## NOT TESTED

Пятичасовой прогон этой версии, передача через физические домашние сети или VPN и запуск бинарника установщика в настоящем Windows-сеансе не проводились. Количественный прирост пропускной способности или качества кодека в этом выпуске не заявляется.

## Принятые решения

- У комнаты один владелец сеанса. Выход создателя завершает комнату для всех. Гость может уйти и снова попроситься в работающую комнату. Во время смены комнаты локальный микрофон и демонстрация предыдущего звонка завершаются.
- Общий каталог сервера не требуется. В списке видны доступные через подтверждённых друзей-создателей комнаты. Старые версии LINK не объявляют комнату; прямые приглашения остаются доступны.
- Файлы можно передавать по частям между добровольно согласившимися участниками. Для будущего обновления требуется подписанный издателем манифест с версией, сроком действия, размером и хешем артефакта и защита от отката. Источник файла не определяет доверие. В этот выпуск вошла только подсказка о более новой версии друга, доступная между клиентами с поддержкой объявления. Торрент-раздача файлов и запуск обновлений от контактов не включены.

## Технические источники

[Microsoft · GraphicsCaptureSession.IsBorderRequired](https://learn.microsoft.com/en-us/uwp/api/windows.graphics.capture.graphicscapturesession.isborderrequired) · [Electron · desktopCapturer](https://www.electronjs.org/docs/latest/api/desktop-capturer) · [Microsoft · открытие системных параметров](https://learn.microsoft.com/en-us/windows/apps/develop/launch/launch-settings) · [BitTorrent · BEP 3](https://www.bittorrent.org/beps/bep_0003.html) · [The Update Framework · подписанные метаданные](https://theupdateframework.io/docs/metadata/)

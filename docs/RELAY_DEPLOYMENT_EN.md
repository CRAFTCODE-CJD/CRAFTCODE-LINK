# LINK fallback relay deployment

**Status: deployment kit prepared; no public service is provisioned.** The project currently has no relay VPS/domains. Keep `src/relay-endpoints.json` empty until the external acceptance tests pass. Shipping code alone does not enable fallback on installed clients. Do not use demonstration domains or an unrelated public TURN service in a release.

This kit targets a Linux IPv4 VPS with Docker Engine, Compose v2 and Python 3.10+. End users receive a tested endpoint in the application and obtain short-lived TURN credentials automatically after device-key authentication. They do not configure a router or enter server credentials. It provides a fallback path for chat, invitations and WebRTC; it does not guarantee every VPN, network or LAN game works.

## Architecture and operator prerequisites

Two DNS names share one public IPv4. HAProxy routes TCP 443 by TLS ClientHello SNI: the relay name goes to Node TLS 8443, the TURN name to coturn TLS 5349. Missing SNI defaults to TURN; unknown nonempty SNI is rejected. A single SAN certificate covers both names. TLS terminates at Node/coturn, not HAProxy. See [HAProxy SNI documentation](https://docs.haproxy.org/3.2/configuration.html#7.3.5-req.ssl_sni).

Clients may also use TURN UDP 3478. Public UDP ports 49160–49359 carry relay allocations with identical port mapping through Docker. This starter kit does not support IPv6 peer egress: publish A records only, without an HTTP CDN proxy. The VPS requires public IPv4, an egress allowance, clock synchronization, monitoring and provider spending alerts. Two vCPUs and 2 GB RAM are an initial sizing estimate, not a measured capacity claim.

The owner must separately authorize inbound TCP 443, TCP 80 for ACME, UDP 3478 and UDP 49160–49359 at the VPS/provider firewall. The kit does not change firewall rules automatically. Node 8443 and coturn 5349 remain internal. Private files are generated outside the repository; the Dockerfile context allowlist includes only `package*.json` and `src`.

## Provisioning

Run these commands from the repository checkout **on the VPS**, replacing the example names/email and `PUBLIC_IPV4`:

```sh
sudo python3 -B deploy/relay/configure.py \
  --state-dir /var/lib/craftcode-link-relay \
  --relay-domain relay.example.org \
  --turn-domain turn.example.org \
  --public-ip PUBLIC_IPV4 \
  --email operator@example.org
```

Initialization rejects repository paths, symbolic-link ancestors and existing state. It generates a 256-bit TURN shared secret without starting services. Never erase existing state just to rerun initialization. All four image references in `operator.env` are pinned to upstream `@sha256:…` manifest digests retrieved on 2026-11-30. Before production, verify provenance, vulnerabilities and architecture: pinning alone is not a security review. When upgrading, pull the upstream image, inspect `RepoDigests`, update the verified digest and repeat acceptance tests. [Docker immutable digests](https://docs.docker.com/reference/cli/docker/image/pull/#pull-an-image-by-digest-immutable-identifier).

```sh
sudo docker compose --env-file /var/lib/craftcode-link-relay/operator.env \
  -f deploy/relay/compose.yaml config --quiet

# Read the ACME CA terms first: this passes Certbot --agree-tos.
sudo python3 -B deploy/relay/certificates.py

sudo docker compose --env-file /var/lib/craftcode-link-relay/operator.env \
  -f deploy/relay/compose.yaml build relay
sudo docker compose --env-file /var/lib/craftcode-link-relay/operator.env \
  -f deploy/relay/compose.yaml up -d edge relay turn
```

Certbot standalone HTTP-01 needs free, reachable TCP 80. Private certificate copies and TURN configuration are readable only by root and service GID 10001. Runtime services use UID/GID 10001, read-only filesystems and dropped capabilities. File-backed Compose secrets do not remap host ownership, so initialization sets it explicitly. [Certbot standalone](https://eff-certbot.readthedocs.io/en/stable/using.html#standalone), [Docker secrets](https://docs.docker.com/compose/how-tos/use-secrets/).

`https://relay.example.org/healthz` must return HTTP 200 with `{"ok":true,"protocol":1}`. This checks the HTTP process only, not TURN/media, firewall reachability or application delivery.

## Operations and privacy

Schedule `sudo python3 -B deploy/relay/certificates.py --renew` twice daily using the operator's scheduler and monitor its result. The helper installs no system timer. A changed certificate restarts Node/coturn and may interrupt active relay connections. A second independently tested node and client recovery are needed for maintenance without a single point of failure. A local test does not prove uninterrupted calls when toggling a VPN.

`docker compose … down` stops services while preserving private state. Keep encrypted, access-controlled backups of this directory. Never upload it to Git, images or diagnostic reports. Rotate `turn.secret` and `turnserver.conf` together, restart both services and test credential/ICE recovery; existing credentials become unusable. Never embed the shared secret in the client. Final deletion of state and firewall rules is an explicit operator action.

The relay sees connection IPs, registered public root/device IDs, timing and volume. It carries client-encrypted Noise data; media uses WebRTC DTLS-SRTP. It is not an anonymity service or an offline mailbox. Runtime coturn address/username logs and HAProxy connection logs are disabled. Node container logs are bounded. Collect aggregate metrics without IDs, ticket values, ICE credentials or content. Do not expose coturn CLI, admin endpoints, username-labeled metrics or the Docker socket.

The edge sees real IPs and has 512 total connections, 96 simultaneous connections and 60 new connections per 10 seconds per source IP. VPN/CGNAT exits may represent several users. Node sees the HAProxy container IP, so its per-IP ceiling is an aggregate 512, with 100 control clients and up to 200 paired channels. Node also enforces 300 combined connections (`maxClients × 3`), so that global limit may be reached before individual quotas. Its aggregate WebSocket upgrade budget has burst 256 and refill 32/s; HAProxy applies the real-IP limit. Do not trust arbitrary forwarded headers; `LINK_RELAY_TRUST_PROXY` is unnecessary here.

TURN defaults to 16 allocations per REST user, 100 total, 4 MiB/s per allocation and 25 MiB/s aggregate in each direction. These are small-beta limits, not capacity claims. Mesh rooms need multiple allocations/copies. Sustained 25 MiB/s egress is about 88 GiB/hour; size quotas for the actual budget. TURN permits UDP allocations over UDP or TLS/TCP, forbids TCP peer relaying and private/link-local/metadata/multicast/IPv6 peers, and rate-limits unauthorized UDP challenges. See the [official coturn configuration](https://github.com/coturn/coturn/blob/docker/4.19.2-r0/examples/etc/turnserver.conf).

Authenticated local profiles are cheap to create: signatures prove key possession, not abuse-resistant admission. A new control session changes the REST username, so `user-quota` is not a persistent profile quota. TURN REST credentials are not restricted to one friend. A malicious authenticated user may attempt public UDP egress abuse. Provider protection, global quotas, spending alerts and an abuse/load test remain necessary. Authentication is not a substitute for those controls.

## Release gate

Use PASS / BLOCKED / NOT TESTED separately; local protocol tests do not certify deployment. Required evidence:

- Valid TLS for both names, SNI/no-SNI routing, rejection of invalid/expired certificates, no public direct access to backend ports.
- Forged root/device certificates, replayed challenges/wrong audiences, cross-session/cross-device/reused/expired tickets rejected; bounded queues, floods and slow readers.
- Hidden devices absent from lookup; receiver friendship/blocking/consent checks still enforced; captured relay data contains no plaintext message/file.
- Normal two-profile flow: invitation/acceptance, chat, file with matching SHA-256, call invitation/decline/leave, concurrent devices and revocation.
- TURN UDP **and** TURN TLS 443 through HAProxy: selected relay ICE pair, increasing received bytes, decoded audio/video at both endpoints; `connected` alone is insufficient.
- At least 30 minutes across credential expiry; refresh/ICE recovery. Different VPNs on both peers, CGNAT, VPN/Wi-Fi changes, packet loss and short/long outages in an isolated authorized lab.
- Node/coturn restart, certificate renewal, unavailable/full relay, simultaneous reconnects behind one VPN, allocation exhaustion, sustained CPU/RAM/egress, SSRF/private-peer denial and release of all resources on logout.

Only after acceptance add the actual public endpoint to `src/relay-endpoints.json`, run publication/privacy checks and build the release. A static endpoint list is not remote configuration; disabling a compromised node needs an updated list/release. Adding a second node alone does not prove peers rendezvous on it. No new user screen is introduced by this deployment kit, so UI tutorial recordings remain unchanged; Help must describe the same service availability and limitations.

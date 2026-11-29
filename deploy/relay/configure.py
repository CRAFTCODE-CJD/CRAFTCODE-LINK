#!/usr/bin/env python3
"""Create private relay state on the operator's Linux VPS, outside source control.

This script does not install software, change the firewall or start services.
Existing state is never replaced; secret rotation is an explicit operator task.
"""
import argparse
import ipaddress
import json
import os
from pathlib import Path
import re
import secrets
import sys

HERE = Path(__file__).resolve().parent
REPOSITORY = HERE.parent.parent
SERVICE_GID = 10001


def domain(value):
    if (not isinstance(value, str) or len(value) > 253 or
            not re.fullmatch(r"(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}", value)):
        raise ValueError("Use a lowercase public DNS name, without a scheme or path")
    if value.endswith((".localhost", ".local", ".invalid", ".test", ".example")):
        raise ValueError("A public DNS name with a valid TLS certificate is required")
    return value


def state_path(value):
    candidate = Path(value).absolute()
    if any(part.is_symlink() for part in (candidate, *candidate.parents)):
        raise ValueError("State paths may not contain symbolic links")
    resolved = candidate.resolve()
    if resolved == REPOSITORY or REPOSITORY in resolved.parents:
        raise ValueError("Private relay state must be outside the repository")
    # This path becomes a Docker bind mount and an env-file value.
    if not re.fullmatch(r"/[A-Za-z0-9_./-]+", str(resolved)) or ".." in resolved.parts:
        raise ValueError("Use an absolute Linux path containing letters, digits, /, _, . or -")
    if resolved == Path("/"):
        raise ValueError("The filesystem root cannot be a state directory")
    return resolved


def protect(path, mode, service=False):
    path.chmod(mode)
    if os.name == "posix" and os.geteuid() == 0 and service:
        os.chown(path, 0, SERVICE_GID)


def write_new(path, content, mode=0o640, service=True):
    with path.open("x", encoding="utf-8", newline="\n") as output:
        output.write(content)
    protect(path, mode, service)


def initialize(state, relay_domain, turn_domain, public_ip, email):
    relay_domain, turn_domain = domain(relay_domain), domain(turn_domain)
    if relay_domain == turn_domain:
        raise ValueError("WSS and TURN need separate DNS names for TCP 443 routing")
    address = ipaddress.ip_address(public_ip)
    if address.version != 4 or not address.is_global:
        raise ValueError("An actual publicly routable IPv4 address is required")
    if not re.fullmatch(r"[^\s@<>\r\n]+@[^\s@<>\r\n]+\.[^\s@<>\r\n]+", email):
        raise ValueError("A valid operator email is required for certificate expiry notices")
    state = state_path(state)
    if state.exists():
        raise ValueError("State already exists; refusing to overwrite keys or configuration")
    state.mkdir(mode=0o710, parents=True)
    protect(state, 0o710, True)
    for name in ("certs", "acme", "acme-work", "acme-logs"):
        folder = state / name
        folder.mkdir(mode=0o750 if name == "certs" else 0o700)
        protect(folder, 0o750 if name == "certs" else 0o700, name == "certs")
    secret = secrets.token_hex(32)
    write_new(state / "turn.secret", secret + "\n")
    replacements = {
        "@RELAY_DOMAIN@": relay_domain,
        "@TURN_DOMAIN@": turn_domain,
        "@PUBLIC_IPV4@": str(address),
        "@TURN_SECRET@": secret,
    }
    for name in ("haproxy.cfg", "turnserver.conf"):
        content = (HERE / (name + ".in")).read_text(encoding="utf-8")
        for token, value in replacements.items():
            content = content.replace(token, value)
        if re.search(r"@[A-Z_]+@", content):
            raise ValueError("Unresolved configuration placeholder")
        write_new(state / name, content)
    # Upstream manifest digests checked on 2026-11-30. Re-audit before deployment.
    write_new(state / "operator.env", "\n".join((
        f"LINK_RELAY_STATE={state}",
        f"RELAY_DOMAIN={relay_domain}",
        f"TURN_DOMAIN={turn_domain}",
        "NODE_IMAGE=node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530",
        "HAPROXY_IMAGE=haproxy:3.2-alpine@sha256:7816a9801a6846b912bc37e48529808e2fa87c3c47992441940f68e393ebcfeb",
        "COTURN_IMAGE=coturn/coturn:4.19.2-r0@sha256:ccdbc51e6f072130b0fc9eebda21f8d026d0a25581746c52557e887818011a3f",
        "CERTBOT_IMAGE=certbot/certbot:v5.10.0@sha256:c5698da859429ccee0fcc299a8000368198222d1f9e789ab6e388b491e8ce06d",
        "",
    )), mode=0o600, service=False)
    write_new(state / "deployment.json", json.dumps({
        "version": 1, "relayDomain": relay_domain, "turnDomain": turn_domain,
        "publicIpv4": str(address), "email": email,
    }, indent=2) + "\n", mode=0o600, service=False)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--state-dir", default="/var/lib/craftcode-link-relay")
    parser.add_argument("--relay-domain", required=True)
    parser.add_argument("--turn-domain", required=True)
    parser.add_argument("--public-ip", required=True)
    parser.add_argument("--email", required=True)
    args = parser.parse_args()
    if sys.platform != "linux" or os.geteuid() != 0:
        parser.error("Run on the Linux VPS as root to assign private-file permissions")
    os.umask(0o077)
    try:
        initialize(args.state_dir, args.relay_domain, args.turn_domain, args.public_ip, args.email)
    except (ValueError, OSError) as error:
        parser.exit(1, f"Configuration stopped: {error}\n")
    print("Private state created. No service started and no firewall rule changed.")


if __name__ == "__main__":
    main()

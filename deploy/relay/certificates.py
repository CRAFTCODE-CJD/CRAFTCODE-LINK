#!/usr/bin/env python3
"""Issue/renew a SAN certificate, then copy it with narrow service permissions.

Run only on the deployment VPS. Renewal restarts relay/TURN if the certificate
changed; schedule a maintenance window because live relay connections may drop.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

from configure import HERE, domain, protect, state_path


def publish(source, destination):
    # Certbot's live symlinks must resolve inside this deployment's ACME archive.
    state = destination.parent.parent
    archive = state / "acme" / "archive"
    if any(part.is_symlink() for part in (archive, *archive.parents, destination, *destination.parents)):
        raise ValueError("Certificate directories may not be symbolic links")
    source = source.resolve(strict=True)
    if archive not in source.parents or not source.is_file():
        raise ValueError("Certificate source is outside this deployment's ACME archive")
    content = source.read_bytes()
    if not content or len(content) > 131072:
        raise ValueError("Unexpected certificate file size")
    fd, temp = tempfile.mkstemp(prefix=".new-", dir=destination.parent)
    temporary = Path(temp)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
        protect(temporary, 0o640, True)
        os.replace(temporary, destination)
    finally:
        temporary.unlink(missing_ok=True)


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest() if path.is_file() else None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--state-dir", default="/var/lib/craftcode-link-relay")
    parser.add_argument("--renew", action="store_true")
    args = parser.parse_args()
    if sys.platform != "linux" or os.geteuid() != 0:
        parser.error("Run on the Linux deployment VPS as root")
    os.umask(0o077)
    state = state_path(args.state_dir)
    config = json.loads((state / "deployment.json").read_text(encoding="utf-8"))
    relay, turn = domain(config["relayDomain"]), domain(config["turnDomain"])
    compose = ["docker", "compose", "--env-file", str(state / "operator.env"),
               "-f", str(HERE / "compose.yaml")]
    command = compose + ["run", "--rm", "--service-ports", "certbot"]
    if args.renew:
        command += ["renew", "--cert-name", "link-relay", "--non-interactive"]
    else:
        command += ["certonly", "--standalone", "--non-interactive", "--agree-tos",
                    "--email", config["email"], "--cert-name", "link-relay",
                    "-d", relay, "-d", turn]
    subprocess.run(command, check=True)
    cert = state / "certs" / "fullchain.pem"
    key = state / "certs" / "privkey.pem"
    previous = (digest(cert), digest(key))
    publish(state / "acme" / "live" / "link-relay" / "fullchain.pem", cert)
    publish(state / "acme" / "live" / "link-relay" / "privkey.pem", key)
    if args.renew and previous != (digest(cert), digest(key)):
        subprocess.run(compose + ["restart", "relay", "turn"], check=True)
    print("Certificate files ready. No private key contents were printed.")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, subprocess.CalledProcessError) as error:
        print(f"Certificate operation stopped: {error}", file=sys.stderr)
        sys.exit(1)

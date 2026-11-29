"""Offline safety checks. Run: python3 -B -m unittest discover -s deploy/relay."""
from pathlib import Path
import tempfile
import unittest

import configure
import certificates


class ConfigurationSafety(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="link-relay-config-test-")
        self.addCleanup(self.temp.cleanup)
        self.state = Path(self.temp.name) / "state"

    def create(self, **overrides):
        values = dict(state=self.state, relay_domain="relay.example.org",
                      turn_domain="turn.example.org", public_ip="8.8.8.8",
                      email="operator@example.org")
        values.update(overrides)
        configure.initialize(**values)

    def test_private_secret_is_not_in_operator_env_or_metadata(self):
        self.create()
        secret = (self.state / "turn.secret").read_text().strip()
        self.assertRegex(secret, r"^[a-f0-9]{64}$")
        self.assertIn("static-auth-secret=" + secret, (self.state / "turnserver.conf").read_text())
        for name in ("operator.env", "deployment.json", "haproxy.cfg"):
            self.assertNotIn(secret, (self.state / name).read_text())
        images = [line for line in (self.state / "operator.env").read_text().splitlines() if "_IMAGE=" in line]
        self.assertEqual(len(images), 4)
        for image in images:
            self.assertRegex(image, r"@sha256:[a-f0-9]{64}$")
        self.assertEqual((self.state / "turn.secret").stat().st_mode & 0o777, 0o640)
        self.assertEqual(self.state.stat().st_mode & 0o777, 0o710)

    def test_existing_state_is_never_overwritten(self):
        self.create()
        secret = (self.state / "turn.secret").read_bytes()
        with self.assertRaises(ValueError):
            self.create()
        self.assertEqual((self.state / "turn.secret").read_bytes(), secret)

    def test_secret_is_unique_across_deployments(self):
        self.create()
        another = Path(self.temp.name) / "other"
        self.create(state=another)
        self.assertNotEqual((self.state / "turn.secret").read_bytes(), (another / "turn.secret").read_bytes())

    def test_rejects_domains_and_ips_that_could_inject_configuration(self):
        for value in ("relay.example.org\nno-auth", "https://relay.example.org", "x.local", "x..org"):
            with self.subTest(value=value), self.assertRaises(ValueError):
                self.create(relay_domain=value)
        for value in ("127.0.0.1", "169.254.169.254", "10.0.0.1", "::1", "8.8.8.8\nno-auth"):
            with self.subTest(value=value), self.assertRaises(ValueError):
                self.create(public_ip=value)
        self.assertFalse(self.state.exists())

    def test_rejects_repository_and_symlink_state_paths(self):
        with self.assertRaises(ValueError):
            configure.state_path(configure.REPOSITORY / "private-relay")
        alias = Path(self.temp.name) / "alias"
        alias.symlink_to(Path(self.temp.name), target_is_directory=True)
        with self.assertRaises(ValueError):
            configure.state_path(alias / "state")

    def test_rendered_turn_is_authenticated_bounded_and_rejects_private_peers(self):
        self.create()
        turn = (self.state / "turnserver.conf").read_text()
        self.assertNotRegex(turn, r"@[A-Z_]+@")
        active = [line for line in turn.splitlines() if line and not line.startswith("#")]
        self.assertIn("use-auth-secret", active)
        self.assertNotIn("no-auth", active)
        self.assertNotIn("allow-loopback-peers", active)
        self.assertIn("no-tcp-relay", active)
        for prefix in ("127.0.0.0", "169.254.0.0", "10.0.0.0", "172.16.0.0", "192.168.0.0"):
            self.assertTrue(any(line.startswith("denied-peer-ip=" + prefix) for line in active))
        for key in ("user-quota", "total-quota", "max-bps", "bps-capacity", "max-allocate-lifetime"):
            self.assertRegex(turn, rf"(?m)^{key}=[1-9][0-9]*$")

    def test_certificate_publication_rejects_escaping_symlinks(self):
        self.create()
        outside = Path(self.temp.name) / "outside.pem"
        outside.write_text("private material")
        archive = self.state / "acme" / "archive"
        archive.mkdir()
        source = archive / "forged.pem"
        source.symlink_to(outside)
        with self.assertRaises(ValueError):
            certificates.publish(source, self.state / "certs" / "privkey.pem")
        source.unlink()
        source.write_text("valid test key")
        target = self.state / "certs" / "privkey.pem"
        target.symlink_to(outside)
        with self.assertRaises(ValueError):
            certificates.publish(source, target)
        self.assertEqual(outside.read_text(), "private material")

    def test_certificate_publication_is_private_and_atomic(self):
        self.create()
        archive = self.state / "acme" / "archive"
        archive.mkdir()
        source = archive / "privkey1.pem"
        source.write_text("test key")
        target = self.state / "certs" / "privkey.pem"
        certificates.publish(source, target)
        self.assertEqual(target.read_text(), "test key")
        self.assertEqual(target.stat().st_mode & 0o777, 0o640)
        source.write_text("replacement test key")
        certificates.publish(source, target)
        self.assertEqual(target.read_text(), "replacement test key")
        self.assertEqual(list(target.parent.glob(".new-*")), [])


if __name__ == "__main__":
    unittest.main()

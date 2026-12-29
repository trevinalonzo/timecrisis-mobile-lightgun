import os
import shutil
import ssl
import stat
import tempfile
import time
import unittest

from tests.support import server

LEGACY_CERT_SHA = "f3022a35008c6f8b7a76da5f123f0c828e609618d2cf9a2768a02347f9207e9f"
LEGACY_KEY_SHA = "3a40af4c84ef058401938c6c0f8f9677050bf75ee1450d5f976d0003c0c6ddd3"


def sha256(path):
    import hashlib
    h = hashlib.sha256()
    with open(path, "rb") as f:
        h.update(f.read())
    return h.hexdigest()


def read_bytes(path):
    with open(path, "rb") as f:
        return f.read()


class TLSLifecycleTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="tc-tls-")
        self.cert_dir = os.path.join(self.tmp, "phone")

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_generate_short_lived_ip_san_private_perms(self):
        host = "192.168.1.50"
        res = server.ensure_keypair(self.cert_dir, host)
        self.assertEqual(res.status, "generated")
        self.assertEqual(stat.S_IMODE(os.stat(self.cert_dir).st_mode), 0o700)
        self.assertEqual(stat.S_IMODE(os.stat(res.cert_path).st_mode), 0o644)
        self.assertEqual(stat.S_IMODE(os.stat(res.key_path).st_mode), 0o600)
        decoded = server._cert_decode(res.cert_path)
        self.assertTrue(server.san_contains(decoded, host))
        self.assertTrue(server.san_contains(decoded, "127.0.0.1"))
        self.assertTrue(server.san_contains(decoded, "localhost"))
        nb, na = server._cert_times(decoded)
        self.assertAlmostEqual(na - nb, 30 * 86400, delta=120)
        self.assertGreater(na - time.time(), 7 * 86400)
        self.assertTrue(server.cert_key_match(res.cert_path, res.key_path))
        self.assertIn("IP Address:%s" % host, res.san)

    def test_reuse_when_valid(self):
        host = "127.0.0.1"
        r1 = server.ensure_keypair(self.cert_dir, host)
        cert1 = read_bytes(r1.cert_path)
        key1 = read_bytes(r1.key_path)
        m1 = os.stat(r1.cert_path).st_mtime_ns
        time.sleep(0.02)
        r2 = server.ensure_keypair(self.cert_dir, host)
        self.assertEqual(r2.status, "reused")
        self.assertEqual(read_bytes(r2.cert_path), cert1)
        self.assertEqual(read_bytes(r2.key_path), key1)
        self.assertEqual(os.stat(r2.cert_path).st_mtime_ns, m1)

    def test_regenerate_on_san_change(self):
        r1 = server.ensure_keypair(self.cert_dir, "192.168.1.50")
        cert1 = read_bytes(r1.cert_path)
        r2 = server.ensure_keypair(self.cert_dir, "192.168.1.99")
        self.assertEqual(r2.status, "generated")
        decoded = server._cert_decode(r2.cert_path)
        self.assertTrue(server.san_contains(decoded, "192.168.1.99"))
        self.assertFalse(server.san_contains(decoded, "192.168.1.50"))
        self.assertNotEqual(cert1, read_bytes(r2.cert_path))

    def test_regenerate_on_near_expiry(self):
        r1 = server.ensure_keypair(self.cert_dir, "127.0.0.1")
        now = time.time() + 29 * 86400
        r2 = server.ensure_keypair(self.cert_dir, "127.0.0.1", now=now)
        self.assertEqual(r2.status, "generated")
        ok, _dec, reason = server.keypair_status(r2.cert_path, r2.key_path,
                                                 "127.0.0.1")
        self.assertTrue(ok, reason)
        # Simulate a near-expiry validation failure without waiting 30 days.
        ok2, _d2, reason2 = server.keypair_status(
            r2.cert_path, r2.key_path, "127.0.0.1", now=now + 29 * 86400)
        self.assertFalse(ok2)
        self.assertIn("expir", reason2)

    def test_regenerate_on_bad_key_perms(self):
        r1 = server.ensure_keypair(self.cert_dir, "127.0.0.1")
        os.chmod(r1.key_path, 0o644)
        r2 = server.ensure_keypair(self.cert_dir, "127.0.0.1")
        self.assertEqual(r2.status, "generated")
        self.assertEqual(stat.S_IMODE(os.stat(r2.key_path).st_mode), 0o600)

    def test_regenerate_on_cert_key_mismatch(self):
        r1 = server.ensure_keypair(self.cert_dir, "127.0.0.1")
        other_dir = os.path.join(self.tmp, "other")
        r_other = server.ensure_keypair(other_dir, "127.0.0.1")
        shutil.copyfile(r_other.key_path, r1.key_path)
        os.chmod(r1.key_path, 0o600)
        self.assertFalse(server.cert_key_match(r1.cert_path, r1.key_path))
        r2 = server.ensure_keypair(self.cert_dir, "127.0.0.1")
        self.assertEqual(r2.status, "generated")
        self.assertTrue(server.cert_key_match(r2.cert_path, r2.key_path))

    def test_regenerate_on_corrupt_cert(self):
        r1 = server.ensure_keypair(self.cert_dir, "127.0.0.1")
        with open(r1.cert_path, "wb") as f:
            f.write(b"not a certificate\n")
        r2 = server.ensure_keypair(self.cert_dir, "127.0.0.1")
        self.assertEqual(r2.status, "generated")
        self.assertTrue(server.cert_key_match(r2.cert_path, r2.key_path))

    def test_override_pair_used_as_is(self):
        r1 = server.ensure_keypair(self.cert_dir, "127.0.0.1")
        cert_bytes = read_bytes(r1.cert_path)
        key_bytes = read_bytes(r1.key_path)
        other_dir = os.path.join(self.tmp, "override-unused")
        r2 = server.ensure_keypair(other_dir, "10.0.0.5", cert=r1.cert_path,
                                   key=r1.key_path)
        self.assertEqual(r2.status, "override")
        self.assertEqual(r2.cert_path, r1.cert_path)
        self.assertEqual(read_bytes(r1.cert_path), cert_bytes)
        self.assertEqual(read_bytes(r1.key_path), key_bytes)
        self.assertFalse(os.path.exists(other_dir))
        # Override SAN is reported but not modified/regenerated.
        self.assertFalse(server.san_contains(server._cert_decode(r1.cert_path),
                                             "10.0.0.5"))

    def test_override_requires_both(self):
        r1 = server.ensure_keypair(self.cert_dir, "127.0.0.1")
        with self.assertRaises(server.TLSError):
            server.ensure_keypair(self.cert_dir, "127.0.0.1",
                                  cert=r1.cert_path, key=None)
        with self.assertRaises(server.TLSError):
            server.ensure_keypair(self.cert_dir, "127.0.0.1",
                                  cert=None, key=r1.key_path)

    def test_override_missing_or_corrupt_fails_closed(self):
        missing = os.path.join(self.tmp, "nope.pem")
        with self.assertRaises(server.TLSError):
            server.ensure_keypair(self.cert_dir, "127.0.0.1",
                                  cert=missing, key=missing)
        bad_cert = os.path.join(self.tmp, "bad_cert.pem")
        bad_key = os.path.join(self.tmp, "bad_key.pem")
        with open(bad_cert, "w") as f:
            f.write("garbage")
        with open(bad_key, "w") as f:
            f.write("garbage")
        with self.assertRaises(server.TLSError):
            server.build_ssl_context(bad_cert, bad_key)

    def test_build_ssl_context_tls12_minimum(self):
        r1 = server.ensure_keypair(self.cert_dir, "127.0.0.1")
        ctx = server.build_ssl_context(r1.cert_path, r1.key_path)
        self.assertEqual(ctx.minimum_version, ssl.TLSVersion.TLSv1_2)

    def test_legacy_certs_untouched(self):
        cert = os.path.join(os.path.dirname(os.path.dirname(__file__)),
                            "certs", "cert.pem")
        key = os.path.join(os.path.dirname(os.path.dirname(__file__)),
                           "certs", "key.pem")
        if os.path.exists(cert) and os.path.exists(key):
            self.assertEqual(sha256(cert), LEGACY_CERT_SHA)
            self.assertEqual(sha256(key), LEGACY_KEY_SHA)


if __name__ == "__main__":
    unittest.main()

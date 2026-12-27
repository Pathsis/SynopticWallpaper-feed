import hashlib
import hmac
import importlib.util
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("auth-codes.py")
spec = importlib.util.spec_from_file_location("auth_codes", SCRIPT)
auth_codes = importlib.util.module_from_spec(spec)
spec.loader.exec_module(auth_codes)


class AuthCodesTest(unittest.TestCase):
    def test_normalization_and_hash_are_stable(self):
        self.assertEqual("SWTEST23456789", auth_codes.normalize_code(" sw-test-2345-6789 "))
        self.assertEqual(auth_codes.hash_code("sw test 2345 6789"), auth_codes.hash_code("SW-TEST-2345-6789"))
        self.assertEqual(64, len(auth_codes.hash_code("SW-TEST-2345-6789")))

    def test_generated_sql_contains_hashes_not_plaintext_codes(self):
        with tempfile.TemporaryDirectory() as tmp:
            csv_path = Path(tmp) / "codes.csv"
            proc = subprocess.run(
                [
                    sys.executable, str(SCRIPT), "--count", "2", "--days", "365",
                    "--max-devices", "1", "--note", "o'neil", "--csv", str(csv_path),
                ],
                check=True, capture_output=True, text=True
            )
            rows = csv_path.read_text(encoding="utf-8").strip().splitlines()
            self.assertEqual(3, len(rows))  # header + 2 codes
            codes = [row.split(",")[0] for row in rows[1:]]
            self.assertEqual(2, len(set(codes)))
            for code in codes:
                self.assertTrue(code.startswith("SW-"))
                self.assertNotIn(code, proc.stdout)
                self.assertIn(auth_codes.hash_code(code), proc.stdout)
            self.assertIn("o''neil", proc.stdout)
            self.assertEqual(2, proc.stdout.count("INSERT INTO activation_codes"))

    def test_email_prebinding_requires_secret_and_hashes_email(self):
        with tempfile.TemporaryDirectory() as tmp:
            csv_path = Path(tmp) / "codes.csv"
            env = {k: v for k, v in os.environ.items() if k not in ("AUTH_EMAIL_SECRET", "AUTH_JWT_SECRET")}
            missing = subprocess.run(
                [sys.executable, str(SCRIPT), "--email", "Buyer@Example.com", "--csv", str(csv_path)],
                env=env, capture_output=True, text=True,
            )
            self.assertNotEqual(0, missing.returncode)
            self.assertIn("AUTH_EMAIL_SECRET", missing.stderr)

            env["AUTH_EMAIL_SECRET"] = "test-email-secret"
            proc = subprocess.run(
                [sys.executable, str(SCRIPT), "--email", " Buyer@Example.com ", "--days", "365",
                 "--csv", str(csv_path)],
                env=env, check=True, capture_output=True, text=True,
            )
            expected = hmac.new(
                b"test-email-secret", b"synoptic-email:buyer@example.com", hashlib.sha256
            ).hexdigest()
            self.assertIn(expected, proc.stdout)
            self.assertNotIn("buyer@example.com", proc.stdout)
            rows = csv_path.read_text(encoding="utf-8").strip().splitlines()
            self.assertIn("email", rows[0])
            self.assertIn("buyer@example.com", rows[1])
            self.assertIn(expected, proc.stdout)

            multi = subprocess.run(
                [sys.executable, str(SCRIPT), "--email", "buyer@example.com", "--count", "2",
                 "--csv", str(csv_path)],
                env=env, capture_output=True, text=True,
            )
            self.assertNotEqual(0, multi.returncode)

    def test_license_days_is_activation_based(self):
        with tempfile.TemporaryDirectory() as tmp:
            csv_path = Path(tmp) / "codes.csv"
            proc = subprocess.run(
                [sys.executable, str(SCRIPT), "--count", "1", "--license-days", "14",
                 "--csv", str(csv_path)],
                check=True, capture_output=True, text=True,
            )
            self.assertIn(", NULL, 14, NULL, NULL,", proc.stdout)
            bad = subprocess.run(
                [sys.executable, str(SCRIPT), "--count", "1", "--license-days", "14", "--days", "30",
                 "--csv", str(csv_path)],
                capture_output=True, text=True,
            )
            self.assertNotEqual(0, bad.returncode)


if __name__ == "__main__":
    unittest.main()

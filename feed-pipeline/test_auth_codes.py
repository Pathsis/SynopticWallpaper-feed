import importlib.util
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


if __name__ == "__main__":
    unittest.main()

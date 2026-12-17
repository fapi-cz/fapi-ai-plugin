import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "plugins/fapi/skills/fapi-bulk-discount-codes/scripts"))
from create_discount_codes import ApiError, FapiApi, create_batch, parse_args


class FakeApi(FapiApi):
    def __init__(self, failures=()):
        super().__init__("https://api.fapi.cz", "Basic secret", sleep=lambda seconds: None)
        self.failures = list(failures)
        self.created = []

    def request(self, method, path, body=None):
        if method == "GET":
            return {"discount_codes": list(self.created)}
        if self.failures:
            failure = self.failures.pop(0)
            if failure == "timeout":
                self.created.append({**body, "id": len(self.created) + 1})
                raise TimeoutError("timed out")
            raise failure
        discount = {**body, "id": len(self.created) + 1}
        self.created.append(discount)
        return discount


def arguments(output, *extra):
    return parse_args([
        "--name", "Prosincová nabídka", "--count", "3", "--prefix", "prosinec-",
        "--amount", "CZK=500", "--including-vat", "--form-id", "12", "--form-id", "12",
        "--maximum-use", "1", "--end-date", "2026-12-31", "--output", str(output), *extra,
    ])


class BulkDiscountCodesTest(unittest.TestCase):
    def test_creates_single_use_codes_and_writes_csv(self):
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "codes.csv"
            api = FakeApi(failures=[ApiError(400, "Discount code is already taken. Please select another code.")])

            result = create_batch(api, arguments(output))

            self.assertEqual({"requested": 3, "created": 3, "remaining": 0, "csv": str(output)}, result)
            self.assertEqual(3, len(api.created))
            first = api.created[0]
            self.assertRegex(first["code"], r"^PROSINEC-[A-Z2-9]{10}$")
            self.assertEqual("range_and_maximum_use", first["validity_type"])
            self.assertEqual({"CZK": 500.0}, first["discount_amounts"])
            self.assertEqual([12], first["assign_form_ids"])
            self.assertTrue(first["including_vat"])
            rows = output.read_text().splitlines()
            self.assertEqual(["code,id"] + [f"{item['code']},{item['id']}" for item in api.created], rows)

    def test_resumes_after_unconfirmed_creation_without_duplicates(self):
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "codes.csv"
            api = FakeApi(failures=["timeout"])

            interrupted = create_batch(api, arguments(output))
            resumed = create_batch(api, arguments(output))

            self.assertEqual(0, interrupted["created"])
            self.assertIn("Connection failed", interrupted["error"])
            self.assertEqual(0, resumed["remaining"])
            self.assertEqual(3, len(api.created))
            self.assertEqual(4, len(output.read_text().splitlines()))

    def test_rejects_resume_with_different_settings(self):
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "codes.csv"
            create_batch(FakeApi(), arguments(output))

            with self.assertRaisesRegex(ValueError, "different settings"):
                create_batch(FakeApi(), arguments(output, "--begin-date", "2026-12-01"))

    def test_percent_discount_needs_no_vat_choice(self):
        with tempfile.TemporaryDirectory() as directory:
            api = FakeApi()
            args = parse_args([
                "--name", "Jarní sleva", "--count", "1", "--percent", "15", "--form-id", "7",
                "--unlimited-use", "--output", str(Path(directory) / "codes.csv"),
            ])

            create_batch(api, args)

            self.assertEqual("always", api.created[0]["validity_type"])
            self.assertEqual(15, api.created[0]["percent_discount"])
            self.assertNotIn("maximum_use", api.created[0])


if __name__ == "__main__":
    unittest.main()

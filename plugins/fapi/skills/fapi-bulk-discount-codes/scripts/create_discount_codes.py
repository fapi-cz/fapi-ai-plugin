import argparse
import base64
import csv
import json
import os
import re
import secrets
import sys
import time
from datetime import date
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

MAX_COUNT = 500
MAX_RATE_LIMIT_RETRIES = 5
MAX_DUPLICATE_RETRIES = 5
CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
SUFFIX_LENGTH = 10
DEFAULT_API_URL = "https://api.fapi.cz"


class ApiError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(f"HTTP {status}: {message}")
        self.status = status
        self.message = message


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Create a batch of FAPI discount codes through the FAPI API.")
    parser.add_argument("--name", required=True)
    parser.add_argument("--count", type=int, required=True)
    parser.add_argument("--prefix", default="")
    discount = parser.add_mutually_exclusive_group(required=True)
    discount.add_argument("--percent", type=float)
    discount.add_argument("--amount", action="append", metavar="CURRENCY=AMOUNT")
    vat = parser.add_mutually_exclusive_group()
    vat.add_argument("--including-vat", dest="including_vat", action="store_true", default=None)
    vat.add_argument("--excluding-vat", dest="including_vat", action="store_false")
    parser.add_argument("--form-id", type=int, action="append", required=True)
    uses = parser.add_mutually_exclusive_group(required=True)
    uses.add_argument("--maximum-use", type=int)
    uses.add_argument("--unlimited-use", action="store_true")
    parser.add_argument("--begin-date")
    parser.add_argument("--end-date")
    parser.add_argument("--output", required=True, help="CSV file with the created codes; reused to resume a batch.")
    parser.add_argument("--api-url", default=os.environ.get("FAPI_API_URL", DEFAULT_API_URL))
    return parser.parse_args(argv)


def parse_date(value: str | None, field: str) -> str | None:
    if value is None:
        return None
    try:
        return date.fromisoformat(value).isoformat()
    except ValueError:
        raise ValueError(f"{field} must be a YYYY-MM-DD date.") from None


def discount_payload(args: argparse.Namespace) -> dict:
    name = args.name.strip()
    if name == "" or len(name) > 255:
        raise ValueError("Provide a descriptive batch name of at most 255 characters.")
    if any(form_id <= 0 for form_id in args.form_id):
        raise ValueError("Sales form IDs must be positive.")
    if args.maximum_use is not None and args.maximum_use <= 0:
        raise ValueError("maximum-use must be a positive integer.")

    begin_date = parse_date(args.begin_date, "begin-date")
    end_date = parse_date(args.end_date, "end-date")
    if begin_date is not None and end_date is not None and begin_date > end_date:
        raise ValueError("begin-date must be on or before end-date.")

    has_range = begin_date is not None or end_date is not None
    if args.maximum_use is None:
        validity_type = "range" if has_range else "always"
    else:
        validity_type = "range_and_maximum_use" if has_range else "maximum_use"

    payload = {
        "name": name,
        "validity_type": validity_type,
        "begin_date": begin_date,
        "end_date": end_date,
        "assign_form_ids": sorted(set(args.form_id)),
    }
    if args.maximum_use is not None:
        payload["maximum_use"] = args.maximum_use

    if args.percent is not None:
        if not 0 < args.percent <= 100 or round(args.percent, 1) != args.percent:
            raise ValueError("percent must be greater than 0, at most 100 and have at most one decimal place.")
        return {**payload, "type": "percent", "percent_discount": args.percent, "including_vat": False}

    if args.including_vat is None:
        raise ValueError("Confirm --including-vat or --excluding-vat for a fixed-amount discount.")
    amounts = {}
    for item in args.amount:
        currency, separator, amount = item.partition("=")
        if separator == "" or not re.fullmatch(r"[A-Z]{3}", currency):
            raise ValueError("Use --amount CURRENCY=AMOUNT, for example --amount CZK=500.")
        amounts[currency] = float(amount)
    if any(amount < 0 for amount in amounts.values()) or not any(amount > 0 for amount in amounts.values()):
        raise ValueError("Provide non-negative amounts with at least one positive amount.")
    return {**payload, "type": "cash", "discount_amounts": amounts, "including_vat": args.including_vat}


def authorization() -> str:
    value = os.environ.get("FAPI_API_AUTHORIZATION")
    if value:
        return value
    username = os.environ.get("FAPI_USERNAME")
    api_key = os.environ.get("FAPI_API_KEY")
    if not username or not api_key:
        raise ValueError("FAPI API credentials are not available in this environment.")
    return "Basic " + base64.b64encode(f"{username}:{api_key}".encode()).decode("ascii")


class FapiApi:
    def __init__(self, api_url: str, auth: str, sleep=time.sleep):
        self.api_url = api_url.rstrip("/")
        self.auth = auth
        self.sleep = sleep

    def request(self, method: str, path: str, body: dict | None = None) -> dict:
        data = None if body is None else json.dumps(body).encode()
        for retries in range(MAX_RATE_LIMIT_RETRIES + 1):
            request = Request(f"{self.api_url}{path}", data=data, method=method, headers={
                "Accept": "application/json",
                "Authorization": self.auth,
                "Content-Type": "application/json",
            })
            try:
                with urlopen(request, timeout=30) as response:
                    return json.loads(response.read())
            except HTTPError as error:
                if error.code == 429 and retries < MAX_RATE_LIMIT_RETRIES:
                    self.sleep(float(error.headers.get("Retry-After") or 1))
                    continue
                raise ApiError(error.code, error_message(error)) from None
        raise AssertionError("unreachable")

    def create(self, payload: dict) -> dict:
        return self.request("POST", "/discount-codes/", payload)

    def find_by_code(self, code: str) -> dict | None:
        listed = self.request("GET", "/discount-codes")
        return next((item for item in listed.get("discount_codes", []) if item.get("code") == code), None)


def error_message(error: HTTPError) -> str:
    try:
        return str(json.loads(error.read()).get("message", error.reason))
    except (ValueError, AttributeError):
        return str(error.reason)


def random_code(prefix: str) -> str:
    return prefix + "".join(secrets.choice(CODE_ALPHABET) for _ in range(SUFFIX_LENGTH))


def load_state(path: Path, settings: dict) -> dict:
    if not path.exists():
        return {"settings": settings, "pending": None, "created": []}
    state = json.loads(path.read_text())
    if state["settings"] != settings:
        raise ValueError(f"{path} belongs to a batch with different settings. Use a new --output file.")
    return state


def save(state_path: Path, output: Path, state: dict) -> None:
    state_path.write_text(json.dumps(state))
    with output.open("w", newline="") as file:
        writer = csv.writer(file)
        writer.writerow(["code", "id"])
        writer.writerows((item["code"], item["id"]) for item in state["created"])


def create_batch(api: FapiApi, args: argparse.Namespace) -> dict:
    if not 1 <= args.count <= MAX_COUNT:
        raise ValueError(f"Provide a count from 1 to {MAX_COUNT}.")
    if not re.fullmatch(r"[A-Za-z0-9_-]{0,10}", args.prefix):
        raise ValueError("The prefix may contain up to 10 ASCII letters, digits, hyphens or underscores.")

    prefix = args.prefix.upper()
    payload = discount_payload(args)
    output = Path(args.output)
    state_path = output.with_suffix(output.suffix + ".state.json")
    state = load_state(state_path, {"count": args.count, "prefix": prefix, "payload": payload})

    if state["pending"] is not None:
        existing = api.find_by_code(state["pending"])
        if existing is not None:
            state["created"].append({"code": existing["code"], "id": existing["id"]})
        state["pending"] = None
        save(state_path, output, state)

    duplicates = 0
    while len(state["created"]) < args.count:
        code = random_code(prefix)
        state["pending"] = code
        save(state_path, output, state)
        try:
            created = api.create({**payload, "code": code})
        except ApiError as error:
            if error.status == 400 and "already taken" in error.message and duplicates < MAX_DUPLICATE_RETRIES:
                duplicates += 1
                state["pending"] = None
                continue
            return summary(args.count, state, output, str(error))
        except OSError as error:
            return summary(args.count, state, output, f"Connection failed: {error}")
        duplicates = 0
        state["created"].append({"code": created["code"], "id": created["id"]})
        state["pending"] = None
        save(state_path, output, state)

    return summary(args.count, state, output, None)


def summary(count: int, state: dict, output: Path, error: str | None) -> dict:
    result = {"requested": count, "created": len(state["created"]), "remaining": count - len(state["created"]),
              "csv": str(output)}
    if error is not None:
        result["error"] = error
    return result


def main(argv: list[str]) -> int:
    args = parse_args(argv)
    try:
        result = create_batch(FapiApi(args.api_url, authorization()), args)
    except (ValueError, OSError, ApiError) as error:
        result = {"error": str(error)}
    print(json.dumps(result, ensure_ascii=False))
    return 0 if result.get("remaining") == 0 else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

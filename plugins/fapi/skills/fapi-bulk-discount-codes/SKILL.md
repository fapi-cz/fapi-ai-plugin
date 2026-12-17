---
name: fapi-bulk-discount-codes
description: Create up to 500 FAPI discount codes in one batch with a script that calls the FAPI API directly. Use when a customer requests hromadné slevové kódy, including single-use codes, reuse limits, or percentage and fixed-amount promotions with expiry.
---

# Create a batch of FAPI discount codes

Run [the batch script](scripts/create_discount_codes.py) once in the shell. It calls the FAPI API `POST /discount-codes/` for each code and writes the created codes to a CSV file. Do not create the codes one by one with MCP tools.

## Gather the batch settings

Use the settings the customer already supplied and ask for the missing ones together.

- Resolve the target sales forms to IDs with `forms_list` or `forms_show`. A code is usable on its assigned forms. Creating these assignments enables discount codes on those forms.
- Accept a count from 1 to 500. For a larger request, ask for a count within the limit.
- Get the percentage (up to one decimal place) or amounts by currency. For a fixed amount, confirm whether it includes VAT and check the target forms' currencies.
- Confirm the per-code usage limit and expiry: `--maximum-use 1` for single use, a higher number for multiple uses, or `--unlimited-use`. Set `--end-date` for expiry and `--begin-date` when the customer specifies a start date.
- Use a descriptive batch name that reflects the promotion. If requested, set a code prefix of up to 10 ASCII letters, digits, hyphens, or underscores. The script adds a unique random suffix.

Run the batch after the customer authorizes creation with the resolved settings.

## Run

The script reads the FAPI API credentials from the environment: `FAPI_API_AUTHORIZATION` in Fapilot, otherwise `FAPI_USERNAME` and `FAPI_API_KEY`. Never print, ask for, or write the credentials. If the script reports that credentials are not available, tell the customer that bulk creation is not available in this environment.

```bash
python3 scripts/create_discount_codes.py \
  --name 'Prosincová nabídka' \
  --count 100 \
  --prefix PROSINEC- \
  --amount CZK=500 --including-vat \
  --form-id 123 \
  --maximum-use 1 \
  --end-date 2026-12-31 \
  --output /mnt/data/prosincova-nabidka.csv
```

For a percentage discount use `--percent 15` instead of `--amount` and the VAT option. Repeat `--form-id` and `--amount` for more forms or currencies.

The script prints one JSON line with `requested`, `created`, `remaining` and `csv`. It retries rate-limited requests and replaces a randomly generated code that is already taken.

## Deliver

For `remaining: 0`, give the customer the CSV file and a short summary of the batch settings. Do not paste all the codes into the reply.

If `error` is present, report the number created, the number remaining and the reason. To resume an interrupted batch, run the same command with the same `--output`. The script keeps its progress next to the CSV, verifies any code whose creation was not confirmed and creates only the remaining codes.

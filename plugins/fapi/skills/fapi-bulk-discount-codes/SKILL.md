---
name: fapi-bulk-discount-codes
description: Create up to 500 FAPI discount codes in one batch with the discount_codes_generate MCP tool. Use when a customer requests hromadné slevové kódy, including single-use codes, reuse limits, or percentage and fixed-amount promotions with expiry.
---

# Create a batch of FAPI discount codes

Create the whole batch with one `discount_codes_generate` call. FAPI generates the random codes, assigns them to the sales forms and returns them. Do not create the codes one by one with `discount_codes_create`.

## Gather the batch settings

Use the settings the customer already supplied and ask for the missing ones together.

- Resolve the target sales forms to IDs with `forms_list` or `forms_show` and pass them in `assignFormIds`. A code is usable on its assigned forms. FAPI enables discount codes on those forms.
- Accept a `count` from 1 to 500. For a larger request, ask for a count within the limit or create several batches with the customer's consent.
- Get the percentage (`type: "percent"`, `percentDiscount`, with at most one decimal place) or amounts by currency (`type: "cash"`, `discountAmounts`, for example `{ "CZK": 500 }`). For a fixed amount, confirm whether it includes VAT (`includingVat`) and check the target forms' currencies.
- Confirm the per-code usage limit and expiry:
  - single use: `validityType: "maximum_use"`, `maximumUse: 1`;
  - limited reuse: a higher `maximumUse`;
  - with expiry: `validityType: "range_and_maximum_use"` with `endDate`, or `range` without a usage limit; add `beginDate` when the customer specifies a start date;
  - unlimited: `validityType: "always"`.
- Use a descriptive batch `name` that reflects the promotion. Each code is named `{name} - {code}`. If requested, set a `prefix` of up to 10 ASCII letters, digits, hyphens or underscores. FAPI appends 8 random characters. The whole code name, including the prefix and random characters, must fit 255 characters.

Create the batch after the customer authorizes creation with the resolved settings.

## Create

```json
{
	"count": 100,
	"name": "Prosincová nabídka",
	"prefix": "PROSINEC-",
	"assignFormIds": [123],
	"type": "cash",
	"discountAmounts": { "CZK": 500 },
	"includingVat": true,
	"validityType": "range_and_maximum_use",
	"maximumUse": 1,
	"endDate": "2026-12-31"
}
```

The tool returns `generated_count` and `discount_codes` with each code's `id`, `code` and settings.

## Deliver

Summarize the batch settings and the number of generated codes. Do not paste a long list of codes into the reply. When the customer wants the codes as a file, write them to a CSV with a `code` column in the shell, for example `/mnt/data/prosincova-nabidka.csv`, and give the customer that file.

If the tool returns an error, report its message. When FAPI rejects the settings, it creates no codes; correct them and call the tool again. When the tool reports that FAPI did not confirm the requested number of codes, or the call ends without a clear result, check the existing codes with `discount_codes_list` before retrying so the customer does not get a duplicate batch.

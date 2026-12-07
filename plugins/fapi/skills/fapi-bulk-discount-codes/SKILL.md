---
name: fapi-bulk-discount-codes
description: Create up to 500 FAPI discount codes in one batch through the connected FAPI MCP tools. Use when a customer requests hromadné slevové kódy, including single-use codes, reuse limits, or percentage and fixed-amount promotions with expiry.
---

# Create a batch of FAPI discount codes

Run [the batch script](scripts/create-discount-codes.cjs) once through the selected account's authenticated FAPI MCP connection. It creates each code and waits for the response before moving to the next one.

## Gather the batch settings

Use the settings the customer already supplied and ask for the missing ones together.

- Confirm the FAPI account and resolve the target sales forms to IDs with `forms_list` or `forms_show` on that account. A code is usable on its assigned forms. Creating these assignments enables discount codes on those forms.
- Accept a count from 1 to 500. For a larger request, ask for a count within the limit.
- Get the percentage (up to one decimal place) or amounts by currency. For a fixed amount, confirm whether it includes VAT and check the target forms' currencies. Use `percentDiscount: 15` for 15% or `discountAmounts: { CZK: 500 }` for 500 Kč.
- Confirm the per-code usage limit and expiry. Set `maximumUse` to `1` for single use, a positive integer for multiple uses, or `null` for unlimited use. Set `endDate` to the expiry in `YYYY-MM-DD` or `null` for no expiry. Set `beginDate` when the customer specifies a start date.
- Use a descriptive batch name. If requested, set a code prefix of up to 10 ASCII letters, digits, hyphens, or underscores. The script adds a unique random suffix.

Run the batch after the customer authorizes creation with the resolved settings.

## Run and wait

Use a host with programmatic access to the authorized `discount_codes_list`, `discount_codes_create`, and `discount_codes_update` tools. Use the same connection for the form lookup and all batch calls. If the host exposes only individual model tool calls, report that programmatic MCP access is required for this workflow.

In Codex, invoke the bundled script through `functions.exec` with local OpenSSL for the random suffixes. Fill in the verified tool namespace, installed script path, and batch settings. Use a new `batchId` for a new batch.

```javascript
// @exec: {"yield_time_ms": 1000}
const config = {
  connector: 'mcp__fapi',
  batchId: 'prosincova-nabidka',
  name: 'Prosincová nabídka',
  count: 100,
  prefix: 'PROSINEC-',
  discountAmounts: { CZK: 500 },
  includingVat: true,
  assignFormIds: [123],
  endDate: '2026-12-31',
  maximumUse: 1,
};

const source = await tools.exec_command({
  cmd: "cat '<installed skill directory>/scripts/create-discount-codes.cjs'",
  max_output_tokens: 8000,
});
if (source.exit_code !== 0) throw new Error(source.output);
const script = { exports: {} };
new Function('module', source.output)(script);

const result = await script.exports(config, {
  callTool: (name, args) => tools[`${config.connector}__${name}`](args),
  randomHex: async (bytes) => {
    const result = await tools.exec_command({
      cmd: `openssl rand -hex ${bytes}`,
      max_output_tokens: 2500,
    });
    if (result.exit_code !== 0) throw new Error(result.output);
    return result.output.trim();
  },
  sleep: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
  load,
  store,
});
store(`fapi-bulk-discount-result:${config.batchId}`, result);
const { codes, ...summary } = result;
text({ ...summary, verified: codes.length });
```

If the run yields a cell ID, keep waiting with `functions.wait`. A rate-limit response pauses the script for one second before retrying the same operation. After five retries for one operation, the script returns an incomplete batch so the customer can see its progress.

For `remaining: 0`, deliver the verified code and ID pairs from `load('fapi-bulk-discount-result:<batchId>').codes`. If the run is interrupted, resume after the previous run stops, in the same conversation with the same settings and `batchId`. The script saves the plan before creating any codes and reconciles it with FAPI on resume. Report any persistent failure with the number verified, the number remaining, and the reason.

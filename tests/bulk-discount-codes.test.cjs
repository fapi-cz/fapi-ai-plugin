'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');

const source = readFileSync(
  join(__dirname, '../plugins/fapi/skills/fapi-bulk-discount-codes/scripts/create-discount-codes.cjs'),
  'utf8',
);
const script = { exports: {} };
new Function('module', source)(script);
const createDiscountCodes = script.exports;

const config = {
  connector: 'mcp__fapi',
  batchId: 'prosincova-nabidka',
  count: 3,
  name: 'Prosincová nabídka',
  prefix: 'prosince-',
  endDate: null,
  maximumUse: 1,
  assignFormIds: [42],
  percentDiscount: 15,
};

function fixture({ beforeCreate, interruptAfterSaveAt } = {}) {
  const plans = new Map();
  const discounts = new Map();
  const formsByCodeId = new Map();
  const createAttempts = [];
  const sleeps = [];
  let nextRandom = 0;

  const runtime = {
    load: (key) => structuredClone(plans.get(key)),
    store: (key, value) => plans.set(key, structuredClone(value)),
    randomHex: async (bytes) =>
      Array.from({ length: bytes / 10 }, () => (++nextRandom).toString(16).padStart(20, '0')).join(''),
    sleep: async (milliseconds) => sleeps.push(milliseconds),
    async callTool(name, input) {
      if (name === 'discount_codes_list') {
        return { structuredContent: { result: { discount_codes: [...discounts.values()] } } };
      }
      if (name === 'discount_codes_update') {
        assert.equal(formsByCodeId.has(input.id), false);
        formsByCodeId.set(input.id, input.assignFormIds);
        return { structuredContent: { discount_code_id: input.id } };
      }

      assert.equal(name, 'discount_codes_create');
      createAttempts.push(input);
      const error = beforeCreate?.(createAttempts.length);
      if (error) return error;
      assert.equal(discounts.has(input.code), false, 'a code must be created at most once');
      const id = discounts.size + 1;
      const record = {
        id,
        code: input.code,
        name: input.name,
        type: input.type,
        validity_type: input.validityType,
        maximum_use: input.maximumUse ?? null,
        including_vat: input.includingVat,
        begin_date: input.beginDate,
        end_date: input.endDate,
        percent_discount: input.percentDiscount ?? null,
        discount_amounts: input.discountAmounts ?? null,
      };
      discounts.set(input.code, record);
      if (id === interruptAfterSaveAt) throw new Error('Connection interrupted after save');
      formsByCodeId.set(id, input.assignFormIds);
      return { structuredContent: { discount_code_id: id, discount_code: record } };
    },
  };

  return { runtime, discounts, formsByCodeId, createAttempts, sleeps };
}

test('creates exactly 500 unique single-use percentage codes and rejects 501 before contacting FAPI', async () => {
  const { runtime, createAttempts } = fixture();
  await assert.rejects(createDiscountCodes({ ...config, count: 501 }), /count from 1 to 500/);

  const result = await createDiscountCodes({ ...config, count: 500 }, runtime);
  assert.equal(result.remaining, 0);
  assert.equal(result.codes.length, 500);
  assert.equal(new Set(result.codes.map(({ code }) => code)).size, 500);
  assert.equal(createAttempts.length, 500);
  assert.ok(
    createAttempts.every(
      ({ percentDiscount, validityType, maximumUse }) =>
        percentDiscount === 15 && validityType === 'maximum_use' && maximumUse === 1,
    ),
  );
});

test('rejects values that FAPI storage would round or truncate before contacting MCP', async () => {
  await assert.rejects(createDiscountCodes({ ...config, percentDiscount: 15.26 }), /one decimal place/);
  await assert.rejects(createDiscountCodes({ ...config, name: 'A'.repeat(256) }), /255 characters/);
  await assert.rejects(createDiscountCodes({ ...config, maximumUse: 2 ** 31 }), /2147483647/);

  const { runtime, createAttempts } = fixture();
  const result = await createDiscountCodes({ ...config, count: 1, percentDiscount: 15.2 }, runtime);
  assert.equal(result.remaining, 0);
  assert.equal(createAttempts[0].percentDiscount, 15.2);
});

test('sets fixed amounts, VAT, forms, dates and usage limits for all supported validity modes', async () => {
  const { runtime, createAttempts } = fixture();
  const cash = {
    ...config,
    count: 1,
    percentDiscount: undefined,
    discountAmounts: { CZK: 500, EUR: 20 },
    includingVat: true,
    assignFormIds: [42, 43],
  };
  const expiry = '2026-12-31';
  for (const [validityType, maximumUse, endDate] of [
    ['always', null, null],
    ['range', null, expiry],
    ['maximum_use', 1, null],
    ['range_and_maximum_use', 3, expiry],
  ]) {
    const beginDate = endDate === null ? null : '2026-12-01';
    const result = await createDiscountCodes(
      { ...cash, batchId: validityType, maximumUse, beginDate, endDate },
      runtime,
    );
    assert.equal(result.remaining, 0);
    const payload = createAttempts.at(-1);
    assert.equal(payload.validityType, validityType);
    assert.equal(payload.maximumUse, maximumUse ?? undefined);
    assert.equal(payload.beginDate, beginDate);
    assert.equal(payload.endDate, endDate);
    assert.deepEqual(payload.assignFormIds, [42, 43]);
    assert.deepEqual(payload.discountAmounts, { CZK: 500, EUR: 20 });
    assert.equal(payload.includingVat, true);
  }
  await assert.rejects(createDiscountCodes({ ...cash, endDate: '2026-02-30' }, runtime), /valid calendar date/);
});

test('waits one second on both forms of rate-limit error and retries the same code', async () => {
  const { runtime, createAttempts, sleeps } = fixture({
    beforeCreate(attempt) {
      if (attempt === 1)
        return { isError: true, content: [{ type: 'text', text: 'FAPI API request failed with status 429.' }] };
      if (attempt === 2) throw Object.assign(new Error('Connector rate limit'), { status: 429 });
    },
  });
  const result = await createDiscountCodes(config, runtime);
  assert.equal(result.remaining, 0);
  assert.deepEqual(sleeps, [1000, 1000]);
  assert.deepEqual(
    createAttempts.slice(0, 3).map(({ code }) => code),
    Array(3).fill(result.codes[0].code),
  );
  assert.equal(createAttempts.length, 5);
});

test('returns a partial batch after five rate-limit retries and resumes with the same planned code', async () => {
  const { runtime, createAttempts, sleeps } = fixture({
    beforeCreate: (attempt) => (attempt >= 2 && attempt <= 7 ? { isError: true, status: 429 } : undefined),
    interruptAfterSaveAt: 2,
  });
  const limited = await createDiscountCodes(config, runtime);
  assert.equal(limited.remaining, 2);
  assert.deepEqual(sleeps, Array(5).fill(1000));

  const interrupted = await createDiscountCodes(config, runtime);
  assert.equal(interrupted.remaining, 2);
  assert.equal(interrupted.failedCode, limited.failedCode);
  assert.match(interrupted.error, /Connection interrupted/);

  const resumed = await createDiscountCodes(config, runtime);
  assert.equal(resumed.remaining, 0);
  assert.deepEqual(
    resumed.codes.map(({ id }) => id),
    [1, 2, 3],
  );
  assert.equal(resumed.codes[1].code, limited.failedCode);
  assert.equal(createAttempts.length, 9);
  assert.deepEqual(await createDiscountCodes(config, runtime), resumed);
  await assert.rejects(createDiscountCodes({ ...config, maximumUse: 2 }, runtime), /bound to different settings/);
});

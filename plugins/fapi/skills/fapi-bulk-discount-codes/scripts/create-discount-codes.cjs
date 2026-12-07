'use strict';

const maxCount = 500;
const maxUsesPerCode = 2_147_483_647;
const maxRateLimitRetries = 5;
const codeBytes = 10;

function parseDate(value, field) {
  if (value === null) return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new Error(`${field} must be a YYYY-MM-DD date or null.`);
  }
  const date = new Date(`${value}T00:00:00Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new Error(`${field} must be a valid calendar date.`);
  }
  return value;
}

function discountInput(config) {
  const { name, percentDiscount, discountAmounts, assignFormIds, maximumUse, includingVat } = config;
  if (typeof name !== 'string' || name.trim() === '' || [...name.trim()].length > 255) {
    throw new Error('Provide a descriptive batch name of at most 255 characters.');
  }
  if (!Array.isArray(assignFormIds) || assignFormIds.length === 0 || !assignFormIds.every(isPositiveInteger)) {
    throw new Error('Provide at least one positive sales form ID.');
  }
  if (maximumUse !== null && (!isPositiveInteger(maximumUse) || maximumUse > maxUsesPerCode)) {
    throw new Error(`Provide a maximumUse between 1 and ${maxUsesPerCode}, or null for unlimited use.`);
  }
  if ((percentDiscount === undefined) === (discountAmounts === undefined)) {
    throw new Error('Provide exactly one of percentDiscount and discountAmounts.');
  }
  if (includingVat !== undefined && typeof includingVat !== 'boolean') {
    throw new Error('includingVat must be a boolean.');
  }

  const beginDate = parseDate(config.beginDate ?? null, 'beginDate');
  const endDate = parseDate(config.endDate, 'endDate');
  if (beginDate !== null && endDate !== null && beginDate > endDate) {
    throw new Error('beginDate must be on or before endDate.');
  }
  const hasDateRange = beginDate !== null || endDate !== null;
  let validityType = hasDateRange ? 'range' : 'always';
  if (maximumUse !== null) validityType = hasDateRange ? 'range_and_maximum_use' : 'maximum_use';

  const input = {
    name: name.trim(),
    validityType,
    beginDate,
    endDate,
    includingVat: includingVat ?? false,
    assignFormIds: [...new Set(assignFormIds)].sort((first, second) => first - second),
  };
  if (maximumUse !== null) input.maximumUse = maximumUse;

  if (percentDiscount !== undefined) {
    if (!Number.isFinite(percentDiscount) || percentDiscount <= 0 || percentDiscount > 100) {
      throw new Error('percentDiscount must be greater than 0 and at most 100.');
    }
    if (Math.round(percentDiscount * 10) / 10 !== percentDiscount) {
      throw new Error('percentDiscount must have at most one decimal place.');
    }
    return { ...input, type: 'percent', percentDiscount };
  }

  if (typeof includingVat !== 'boolean') throw new Error('Confirm includingVat for the fixed discount.');
  const amounts = Object.entries(discountAmounts ?? {});
  if (
    !amounts.some(([, amount]) => amount > 0) ||
    !amounts.every(([currency, amount]) => /^[A-Z]{3}$/.test(currency) && Number.isFinite(amount) && amount >= 0)
  ) {
    throw new Error('Provide non-negative amounts by currency with at least one positive amount.');
  }
  return { ...input, type: 'cash', discountAmounts: Object.fromEntries(amounts.sort()) };
}

function isPositiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function isRateLimited(error) {
  return (
    [error?.status, error?.statusCode, error?.code].some((code) => code === 429 || code === '429') ||
    /^429\b|\b(?:status(?:\s+code)?|HTTP(?:\s+status)?)\s*[:=]?\s*429\b|\btoo many requests\b|\brate[\s_-]*limit(?:ed|ing|_|\b)/i.test(
      `${error?.message ?? error} ${error?.code ?? ''}`,
    )
  );
}

async function callWithRetry(runtime, name, args) {
  for (let retries = 0; ; retries += 1) {
    try {
      const response = await runtime.callTool(name, args);
      if (response?.isError || !response?.structuredContent) {
        const data = response?.structuredContent;
        const error = new Error(data?.message ?? response?.content?.[0]?.text ?? 'Missing FAPI MCP response.');
        error.statusCode = data?.statusCode ?? data?.status ?? response?.statusCode ?? response?.status;
        error.code = data?.code ?? response?.code;
        throw error;
      }
      return response.structuredContent;
    } catch (error) {
      if (!isRateLimited(error) || retries >= maxRateLimitRetries) throw error;
      await runtime.sleep(1000);
    }
  }
}

function matchesDiscount(discount, code, input) {
  if (
    !isPositiveInteger(discount?.id) ||
    discount.code !== code ||
    discount.name !== input.name ||
    discount.type !== input.type ||
    discount.validity_type !== input.validityType ||
    discount.begin_date !== input.beginDate ||
    discount.end_date !== input.endDate ||
    discount.maximum_use !== (input.maximumUse ?? null) ||
    discount.including_vat !== input.includingVat
  ) {
    return false;
  }

  if (input.type === 'percent') return discount.percent_discount === input.percentDiscount;
  const storedAmounts = discount.discount_amounts ?? {};
  const amounts = Object.entries(input.discountAmounts);
  return (
    Object.keys(storedAmounts).length === amounts.length &&
    amounts.every(([currency, amount]) => storedAmounts[currency] === amount)
  );
}

async function generateCodes(count, prefix, existing, randomHex) {
  const codes = new Set();
  while (codes.size < count) {
    const blockSize = Math.min(count - codes.size, 100);
    const hex = (await randomHex(blockSize * codeBytes)).toUpperCase();
    const codeLength = codeBytes * 2;
    if (hex.length !== blockSize * codeLength || !/^[0-9A-F]+$/.test(hex)) {
      throw new Error('The random code generator returned invalid data.');
    }
    for (let offset = 0; offset < hex.length; offset += codeLength) {
      const code = prefix + hex.slice(offset, offset + codeLength);
      if (!existing.has(code)) codes.add(code);
    }
  }
  return [...codes];
}

module.exports = async function createDiscountCodes(config, runtime) {
  const { connector, batchId, count, prefix = '' } = config;
  if (!isPositiveInteger(count) || count > maxCount) throw new Error('Provide a count from 1 to 500.');
  if (
    typeof connector !== 'string' ||
    connector.trim() === '' ||
    typeof batchId !== 'string' ||
    batchId.trim() === ''
  ) {
    throw new Error('Provide the authorized connector and a batch ID.');
  }
  if (typeof prefix !== 'string' || !/^[A-Za-z0-9_-]{0,10}$/.test(prefix)) {
    throw new Error('The prefix may contain up to 10 ASCII letters, digits, hyphens or underscores.');
  }

  const input = discountInput(config);
  const canonicalPrefix = prefix.toUpperCase();
  const signature = JSON.stringify({ connector, count, prefix: canonicalPrefix, input });
  const key = `fapi-bulk-discount-plan:${batchId}`;
  let plan = await runtime.load(key);
  if (plan && plan.signature !== signature) throw new Error('This batch ID is already bound to different settings.');

  const listed = (await callWithRetry(runtime, 'discount_codes_list', {})).result?.discount_codes;
  if (!Array.isArray(listed)) throw new Error('Unexpected FAPI discount code list.');
  const existing = new Map(listed.map((discount) => [discount.code, discount]));
  if (!plan) {
    const codes = await generateCodes(count, canonicalPrefix, existing, runtime.randomHex);
    plan = { signature, codes, verified: {} };
    await runtime.store(key, plan);
  }

  const codes = [];
  for (const code of plan.codes) {
    try {
      const prior = existing.get(code);
      const verifiedId = plan.verified[code];
      if (verifiedId !== undefined && prior?.id !== verifiedId) {
        throw new Error('The previously verified code is missing or has changed ID.');
      }
      const discount =
        prior ?? (await callWithRetry(runtime, 'discount_codes_create', { ...input, code })).discount_code;
      if (!matchesDiscount(discount, code, input)) {
        throw new Error('The FAPI record does not match the requested discount.');
      }
      if (prior && verifiedId === undefined) {
        const repaired = await callWithRetry(runtime, 'discount_codes_update', {
          id: discount.id,
          assignFormIds: input.assignFormIds,
        });
        if (repaired.discount_code_id !== discount.id) throw new Error('Could not verify the form assignments.');
      }
      plan.verified[code] = discount.id;
      await runtime.store(key, plan);
      codes.push({ code, id: discount.id });
    } catch (error) {
      return {
        batchId,
        count,
        codes,
        remaining: count - codes.length,
        failedCode: code,
        error: String(error?.message ?? error),
      };
    }
  }
  return { batchId, count, codes, remaining: 0 };
};

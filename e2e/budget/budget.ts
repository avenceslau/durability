import * as v from 'valibot';

const httpOk = 200;
const billingTimeoutMs = 10_000;

const cents = v.pipe(v.number(), v.safeInteger(), v.minValue(1));

const settings = v.strictObject({
  workersCents: v.exactOptional(cents),
  durableObjectsCents: v.exactOptional(cents),
});

export type Limits = v.InferInput<typeof settings>;

const policyList = v.object({
  success: v.literal(true),
  errors: v.pipe(v.array(v.unknown()), v.empty()),
  result: v.array(
    v.object({
      account_id: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
      product_id: v.picklist(['workers', 'durable_objects']),
      action: v.picklist(['usage_block', 'notification']),
      enabled: v.boolean(),
      threshold_cents: cents,
    })
  ),
});

export async function checkBudget(
  limits: Limits,
  account: string,
  token: string,
  request = fetch
) {
  const { workersCents, durableObjectsCents } = v.parse(settings, limits);

  if (workersCents === undefined && durableObjectsCents === undefined) {
    return;
  }

  const response = await request(
    `https://api.cloudflare.com/client/v4/accounts/${account}/billing/spend-policies`,
    {
      headers: { Authorization: `Bearer ${token}` },
      redirect: 'error',
      signal: AbortSignal.timeout(billingTimeoutMs),
    }
  );

  if (response.status !== httpOk) {
    throw new Error('Cannot read spend policies');
  }

  const { result } = v.parse(policyList, await response.json());

  // account_id is Cloudflare's internal number, not the account tag in the URL.
  if (new Set(result.map((policy) => policy.account_id)).size !== 1) {
    throw new Error('Missing or inconsistent account policies');
  }

  const products = {
    workers: workersCents,
    durable_objects: durableObjectsCents,
  };

  for (const [product, maximum] of Object.entries(products)) {
    if (maximum === undefined) {
      continue;
    }

    const blocks = result.filter(
      (policy) =>
        policy.product_id === product &&
        policy.enabled &&
        policy.action === 'usage_block'
    );

    const [block] = blocks;

    if (blocks.length !== 1 || !block) {
      throw new Error(`Missing or ambiguous ${product} block`);
    }

    if (block.threshold_cents > maximum) {
      throw new Error(`No verified ${product} limit`);
    }
  }
}

import { afterEach, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { parseDateRange } from './dates.js';
import { collectMovements } from './stripe.js';
import type { ResolvedIntegrationRules } from './config.js';
import { buildPreview } from './preview.js';
import { createPayoutFixture } from './test/payout-fixture.js';
import {
  balance,
  chargeFixture,
  checkoutLine,
  createStripeFixture,
  page,
} from './test/stripe-fixture.js';

const range = parseDateRange('2026-01-01', '2026-02-01');
const cleanups: (() => Promise<void>)[] = [];

describe('application metadata allocation', () => {
  const rules = {
    'arbitrary-label': {
      applicationId: 'ca_example',
      events: [
        {
          matchOn: [{ keys: ['event_code'], pattern: 'event-example' }],
          categoryId: 'conference-category-id',
        },
        {
          matchOn: [{ keys: ['event_code'], pattern: 'another-event' }],
          categoryId: 'other-category-id',
        },
      ],
    },
  };
  async function purchase(
    options: Parameters<typeof createPayoutFixture>[0] = {},
    mappings: ResolvedIntegrationRules = rules,
  ) {
    const server = await createPayoutFixture({
      noCheckout: true,
      charge: {
        application: 'ca_example',
        metadata: { event_code: 'event-example' },
      },
      ...options,
    });
    cleanups.push(server.close);
    const movements = await collectMovements(
      server.stripe,
      { payout: 'po_first' },
      mappings,
    );
    return { purchase: movements[0]?.purchase, requests: server.requests };
  }

  it.each([
    [
      'snake-case keys',
      { event_id: 'conference-2026', from_app: 'vendor' },
      {},
      true,
    ],
    [
      'alternative keys across sources',
      { eventId: 'conference-2026' },
      { fromApp: 'vendor' },
      true,
    ],
    ['missing condition', { event_id: 'conference-2026' }, {}, false],
    [
      'mismatched condition',
      { event_id: 'conference-2026', from_app: 'other' },
      {},
      false,
    ],
    [
      'exact metadata key spelling',
      { Event_id: 'conference-2026', from_app: 'vendor' },
      {},
      false,
    ],
    [
      'case-sensitive values',
      { event_id: 'Conference-2026', from_app: 'vendor' },
      {},
      false,
    ],
    [
      'untrimmed values',
      { event_id: 'conference-2026', from_app: ' vendor ' },
      {},
      false,
    ],
  ])(
    'matches all conditions using %s',
    async (_label, metadata, intentMetadata, expectedMatch) => {
      const result = await purchase(
        { charge: { application: 'ca_example', metadata }, intentMetadata },
        {
          multi: {
            applicationId: 'ca_example',
            events: [
              {
                matchOn: [
                  { keys: ['event_id', 'eventId'], pattern: 'conference-*' },
                  { keys: ['from_app', 'fromApp'], pattern: 'vendor' },
                ],
                categoryId: 'conference-category-id',
              },
            ],
          },
        },
      );
      if (expectedMatch) {
        expect(result.purchase).toMatchObject({
          issues: [],
          lines: [
            {
              integration: {
                applicationId: 'ca_example',
                categoryId: 'conference-category-id',
              },
            },
          ],
        });
      } else {
        expect(result.purchase?.lines).toEqual([]);
        expect(result.purchase?.issues.length).toBeGreaterThan(0);
      }
    },
  );

  it.each([
    [{ event_id: 'conference-2026', eventId: 'conference-2027' }, {}],
    [{ event_id: 'conference-2026' }, { eventId: 'conference-2027' }],
    [{ event_id: 'conference-2026' }, { event_id: 'conference-2027' }],
  ])(
    'requires review for conflicting alias values',
    async (metadata, intentMetadata) => {
      const result = await purchase(
        { charge: { application: 'ca_example', metadata }, intentMetadata },
        {
          aliases: {
            applicationId: 'ca_example',
            events: [
              {
                matchOn: [
                  { keys: ['event_id', 'eventId'], pattern: 'conference-*' },
                ],
                categoryId: 'conference-category-id',
              },
            ],
          },
        },
      );
      expect(result.purchase?.lines).toEqual([]);
      expect(result.purchase?.issues.join(' ')).toMatch(/conflicting/i);
    },
  );

  it('skips a partially matching event and records the actual alias used by the next event', async () => {
    const result = await purchase(
      {
        charge: {
          application: 'ca_example',
          metadata: { eventId: 'conference-2026' },
        },
      },
      {
        ordered: {
          applicationId: 'ca_example',
          events: [
            {
              matchOn: [
                { keys: ['event_id', 'eventId'], pattern: 'conference-*' },
                { keys: ['from_app'], pattern: 'vendor' },
              ],
              categoryId: 'wrong-category',
            },
            {
              matchOn: [{ keys: ['event_id', 'eventId'], pattern: '*' }],
              categoryId: 'fallback-category',
            },
          ],
        },
      },
    );
    expect(result.purchase).toMatchObject({
      issues: [],
      lines: [
        {
          integration: {
            matchedOn: [{ key: 'eventId', value: 'conference-2026' }],
            categoryId: 'fallback-category',
          },
        },
      ],
    });
  });

  it('accepts identical values across aliases and sources', async () => {
    const result = await purchase(
      {
        charge: {
          application: 'ca_example',
          metadata: { event_id: 'event-example', eventId: 'event-example' },
        },
        intentMetadata: { event_id: 'event-example' },
      },
      {
        aliases: {
          applicationId: 'ca_example',
          events: [
            {
              matchOn: [{ keys: ['event_id', 'eventId'], pattern: 'event-*' }],
              categoryId: 'conference-category-id',
            },
          ],
        },
      },
    );
    expect(result.purchase?.issues).toEqual([]);
    expect(result.purchase?.lines[0]?.integration?.categoryId).toBe(
      'conference-category-id',
    );
  });

  it('suggests separate AND conditions for business metadata without event fields', async () => {
    const options = {
      charge: {
        application: 'ca_missing',
        metadata: {
          from_app: 'com.example.vendor',
          device_charge_description: 'Vendor payment',
          email: 'private-email-value',
        },
      },
    };
    const result = await purchase(options);
    const hint = result.purchase?.integrationConfigHint;
    expect(hint).toMatchObject({
      needsMetadataSelection: false,
      rule: {
        applicationId: 'ca_missing',
        events: [
          {
            matchOn: [
              {
                keys: ['device_charge_description'],
                pattern: 'Vendor payment',
              },
              { keys: ['from_app'], pattern: 'com.example.vendor' },
            ],
          },
        ],
      },
    });
    expect(result.purchase?.issues.join(' ')).not.toContain(
      'private-email-value',
    );
    const event = hint?.rule.events[0];
    if (!event) throw new Error('Expected a suggested event');
    const matched = await purchase(options, {
      suggested: {
        applicationId: 'ca_missing',
        events: [
          {
            matchOn: event.matchOn,
            categoryId: 'vendor-category',
          },
        ],
      },
    });
    expect(matched.purchase?.issues).toEqual([]);
    expect(matched.purchase?.lines[0]?.integration?.categoryId).toBe(
      'vendor-category',
    );
  });

  it('uses application ID and a configurable metadata key without interpreting the rule label', async () => {
    const result = await purchase();
    expect(result.purchase).toMatchObject({
      issues: [],
      lines: [
        {
          productId: null,
          amount: 15000,
          currency: 'nzd',
          integration: {
            applicationId: 'ca_example',
            matchedOn: [{ key: 'event_code', value: 'event-example' }],
            categoryId: 'conference-category-id',
          },
        },
      ],
    });
  });

  it('reads event identifiers from PaymentIntent metadata when absent from the charge', async () => {
    const result = await purchase({
      charge: { application: 'ca_example', metadata: {} },
      intentMetadata: { event_code: 'event-example' },
    });
    expect(result.purchase?.lines[0]?.integration?.categoryId).toBe(
      'conference-category-id',
    );
  });

  it('provides a usable config fragment for a missing application without exposing customer metadata', async () => {
    const result = await purchase({
      charge: {
        application: 'ca_missing',
        metadata: {
          plan: 'plan-example',
          email: 'private-email-value',
          ip_address: 'private-ip-value',
          member_id: 'private-member-value',
          order_id: 'private-order-value',
        },
      },
      intentMetadata: {
        plan: 'plan-example',
        customer_name: 'private-name-value',
      },
    });
    const issue = result.purchase?.issues[0] ?? '';
    expect(issue).toContain('ca_missing');
    expect(issue).toContain('ch_payment');
    expect(issue).toContain('pi_payment');
    expect(issue).toContain('plan-example');
    expect(issue).not.toMatch(
      /private-|email|ip_address|member_id|order_id|customer_name/,
    );
    const fragment = issue.split('Add under stripe.integrations: ')[1];
    expect(fragment).toBeDefined();
    expect(parseYaml(fragment ?? '')).toEqual({
      'replace-with-integration-label': {
        applicationId: 'ca_missing',
        events: [
          {
            matchOn: [{ keys: ['plan'], pattern: 'plan-example' }],
            'actual-group': 'replace-with-actual-group-name',
            'actual-category-name': 'replace-with-actual-category-name',
          },
        ],
      },
    });
    expect(result.purchase?.lines).toEqual([]);
  });

  it.each(['ca_missing', null])(
    'includes PaymentIntent-only business metadata when the charge application is %s',
    async (application) => {
      const result = await purchase({
        charge: { application, metadata: {} },
        intentApplication: 'ca_missing',
        intentMetadata: { plan: 'intent-plan-example' },
      });
      const issue = result.purchase?.issues[0] ?? '';
      expect(issue).toContain('ca_missing');
      expect(issue).toContain('"keys":["plan"]');
      expect(issue).toContain('"pattern":"intent-plan-example"');
    },
  );

  it.each([
    [
      'conflicting metadata values',
      { plan: 'charge-plan' },
      { plan: 'intent-plan' },
    ],
    [
      'blank and populated metadata values',
      { plan: ' ' },
      { plan: 'intent-plan' },
    ],
    [
      'empty and populated metadata values',
      { plan: '' },
      { plan: 'intent-plan' },
    ],
    ['no business metadata', { email: 'private-email-value' }, {}],
  ])(
    'does not guess a selector for %s',
    async (_label, metadata, intentMetadata) => {
      const result = await purchase({
        charge: { application: 'ca_missing', metadata },
        intentMetadata,
      });
      const issue = result.purchase?.issues[0] ?? '';
      expect(issue).toContain('"keys":["replace-with-metadata-key"]');
      expect(issue).toContain('"pattern":"replace-with-metadata-value"');
      expect(issue).not.toContain('private-email-value');
      expect(result.purchase?.lines).toEqual([]);
    },
  );

  it('includes config details when an existing application has an unmapped event', async () => {
    const result = await purchase({
      charge: {
        application: 'ca_example',
        metadata: { event_code: 'unmapped-event' },
      },
    });
    const issue = result.purchase?.issues[0] ?? '';
    expect(issue).toContain('ca_example');
    expect(issue).toContain('"keys":["event_code"]');
    expect(issue).toContain('"pattern":"unmapped-event"');
    expect(result.purchase?.lines).toEqual([]);
  });

  it('keeps metadata values safely quoted in the suggested YAML', async () => {
    const value = 'plan: "quoted"\nstripe: {}';
    const result = await purchase({
      charge: { application: 'ca_missing', metadata: { plan: value } },
    });
    const issue = result.purchase?.issues[0] ?? '';
    const yaml = issue.split('Add under stripe.integrations: ')[1];
    expect(yaml).toBeDefined();
    const fragment = parseYaml(yaml ?? '');
    expect(
      fragment['replace-with-integration-label'].events.map(
        (event: { matchOn: { pattern: string }[] }) =>
          event.matchOn[0]?.pattern,
      ),
    ).toEqual(['plan: \\"quoted\\"\nstripe: \\{\\}']);
    expect(issue).not.toContain('\n');
  });

  it.each([
    'event-*',
    'event?[1]',
    'event{one,two}',
    '!(event)',
    'event "quoted"',
    'event\\name',
  ])('suggests a literal pattern for event metadata %s', async (value) => {
    const options = {
      charge: { application: 'ca_missing', metadata: { plan: value } },
    };
    const result = await purchase(options);
    const fragment = parseYaml(
      result.purchase?.issues[0]?.split('Add under stripe.integrations: ')[1] ??
        '',
    );
    const matchOn =
      fragment['replace-with-integration-label'].events[0].matchOn;
    const mappings = {
      suggested: {
        applicationId: 'ca_missing',
        events: [{ matchOn, categoryId: 'suggested-category' }],
      },
    };
    const matched = await purchase(options, mappings);
    expect(matched.purchase).toMatchObject({
      issues: [],
      lines: [
        {
          integration: {
            matchedOn: [{ key: 'plan', value }],
            categoryId: 'suggested-category',
          },
        },
      ],
    });
    const other = await purchase(
      {
        charge: {
          application: 'ca_missing',
          metadata: { plan: `${value}-other` },
        },
      },
      mappings,
    );
    expect(other.purchase?.lines).toEqual([]);
    expect(other.purchase?.issues.length).toBeGreaterThan(0);
  });

  it('does not invent an application ID when none is available', async () => {
    const result = await purchase({
      charge: { metadata: { plan: 'plan-example' } },
    });
    const issue = result.purchase?.issues[0] ?? '';
    expect(issue).toContain('no Stripe application ID');
    expect(issue).toContain('ch_payment');
    expect(issue).toContain('pi_payment');
    expect(issue).not.toContain('Add under stripe.integrations:');
  });

  it.each([-15000, -1000])(
    'allocates an integration refund of %i from its original payment',
    async (amount) => {
      const server = await createPayoutFixture({
        noCheckout: true,
        charge: {
          application: 'ca_example',
          metadata: { event_code: 'event-example' },
        },
        balances: [
          balance({
            id: 'txn_refund',
            type: 'refund',
            source: 're_payment',
            amount,
            fee: 0,
            net: amount,
          }),
        ],
      });
      cleanups.push(server.close);
      const report = buildPreview(
        await collectMovements(server.stripe, range, {
          refund: {
            applicationId: 'ca_example',
            events: [
              {
                matchOn: [{ keys: ['event_code'], pattern: 'event-*' }],
                categoryId: 'conference-category-id',
              },
            ],
          },
        }),
        {
          version: 1,
          actual: {
            accountId: 'bank-account-id',
            feesCategoryId: 'fees-category-id',
          },
          products: {},
        },
        range,
      );
      expect(report).toMatchObject({
        needsReview: false,
        movements: [
          {
            entries: [
              { kind: 'refund', categoryId: 'conference-category-id', amount },
            ],
          },
        ],
      });
    },
  );

  it.each([
    [
      'unknown application',
      {
        charge: {
          application: 'ca_unrelated',
          metadata: { event_code: 'event-example' },
        },
      },
    ],
    [
      'unknown event',
      {
        charge: {
          application: 'ca_example',
          metadata: { event_code: 'unmapped' },
        },
      },
    ],
    [
      'unmapped prototype property',
      {
        charge: {
          application: 'ca_example',
          metadata: { event_code: 'toString' },
        },
      },
    ],
    ['missing event', { charge: { application: 'ca_example', metadata: {} } }],
    [
      'conflicting event metadata',
      { intentMetadata: { event_code: 'another-event' } },
    ],
    ['conflicting applications', { intentApplication: 'ca_unrelated' }],
    [
      'ambiguous Checkout links',
      { noCheckout: false, checkoutSessionCount: 2 },
    ],
  ])('does not guess for %s', async (_label, options) => {
    const result = await purchase(options);
    expect(result.purchase?.lines).toEqual([]);
    expect(result.purchase?.issues.length).toBeGreaterThan(0);
  });

  it.each(['event_code', 'other_key'])(
    'rejects matches in multiple integrations using metadata key %s',
    async (key) => {
      const result = await purchase(
        {
          intentMetadata: {
            event_code: 'event-example',
            other_key: 'another-event',
          },
        },
        {
          ...rules,
          'another-label': {
            applicationId: 'ca_example',
            events: [
              {
                matchOn: [{ keys: [key], pattern: '*' }],
                categoryId: 'conference-category-id',
              },
            ],
          },
        },
      );
      expect(result.purchase?.lines).toEqual([]);
      expect(result.purchase?.issues.join(' ')).toMatch(/ambiguous|multiple/i);
    },
  );

  it.each([
    ['exact before glob', ['event-example', 'event-*', '*'], 0],
    ['glob before exact', ['event-*', 'event-example', '*'], 0],
    ['catch-all before exact', ['*', 'event-example', 'event-*'], 0],
    ['overlapping globs', ['event-?xample', 'event-*', '*'], 0],
    ['skips nonmatching patterns', ['other-*', 'event-*', '*'], 1],
    ['catch-all fallback', ['other-*', '*'], 1],
    ['case-sensitive patterns', ['EVENT-*', '*'], 1],
  ])(
    'uses the first matching pattern: %s',
    async (_label, patterns, selected) => {
      const result = await purchase(
        {},
        {
          ordered: {
            applicationId: 'ca_example',
            events: patterns.map((pattern, index) => ({
              matchOn: [{ keys: ['event_code'], pattern }],
              categoryId:
                index === selected ? 'selected-category' : 'other-category',
            })),
          },
        },
      );
      expect(result.purchase).toMatchObject({
        issues: [],
        lines: [
          {
            integration: {
              matchedOn: [{ key: 'event_code', value: 'event-example' }],
              categoryId: 'selected-category',
            },
          },
        ],
      });
    },
  );

  it.each([
    ['missing event', { charge: { application: 'ca_example', metadata: {} } }],
    [
      'conflicting event',
      { intentMetadata: { event_code: 'different-event' } },
    ],
    ['conflicting application', { intentApplication: 'ca_unrelated' }],
  ])('does not let a catch-all hide %s', async (_label, options) => {
    const result = await purchase(options, {
      fallback: {
        applicationId: 'ca_example',
        events: [
          {
            matchOn: [{ keys: ['event_code'], pattern: '*' }],
            categoryId: 'fallback-category',
          },
        ],
      },
    });
    expect(result.purchase?.lines).toEqual([]);
    expect(result.purchase?.issues.length).toBeGreaterThan(0);
  });

  it('keeps native Checkout allocation instead of replacing its product lines', async () => {
    const result = await purchase({ noCheckout: false });
    expect(result.purchase?.lines.map((line) => line.productId)).toEqual([
      'prod_membership',
      'prod_conference',
    ]);
    expect(
      result.requests.some((url) =>
        url.pathname.startsWith('/v1/payment_intents/'),
      ),
    ).toBe(false);
  });

  it.each(['ca_example', 'ca_missing'])(
    'does not hide PaymentIntent permission failures for %s',
    async (application) => {
      await expect(
        purchase({
          charge: { application, metadata: { event_code: 'event-example' } },
          paymentIntentFailure: true,
        }),
      ).rejects.toMatchObject({ statusCode: 403 });
    },
  );
});

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((close) => close()));
});

async function fixture(respond: Parameters<typeof createStripeFixture>[0]) {
  const server = await createStripeFixture(respond);
  cleanups.push(server.close);
  return server;
}

describe('Stripe read adapter', () => {
  it('allocates an application-fee refund using its Stripe reporting category without reading product lines', async () => {
    const server = await fixture((url) => {
      if (url.pathname === '/v1/balance_transactions') {
        return {
          body: page(
            [
              balance({
                type: 'adjustment',
                reporting_category: 'fee',
                description: 'Application fee refund for ch_payment',
                amount: 780,
                fee: 0,
                net: 780,
              }),
            ],
            url.pathname,
          ),
        };
      }
      return {
        status: 404,
        body: {
          error: { message: 'Unexpected product lookup for a fee refund' },
        },
      };
    });
    const movements = await collectMovements(server.stripe, range);
    const report = buildPreview(
      movements,
      {
        version: 1,
        actual: {
          accountId: 'stripe-account',
          feesCategoryId: 'configured-fee-category',
        },
        products: {},
      },
      range,
    );
    expect(report.needsReview).toBe(false);
    expect(report.movements[0]?.entries).toMatchObject([
      { kind: 'fee', amount: 780, categoryId: 'configured-fee-category' },
    ]);
    expect(report.totals[0]).toMatchObject({
      ledgerNet: 780,
      proposedNet: 780,
      unresolvedAbsolute: 0,
      difference: 0,
    });
  });

  it('paginates balances and Checkout lines, preserving recorded fees and purchase totals', async () => {
    const server = await fixture((url) => {
      switch (url.pathname) {
        case '/v1/balance_transactions':
          return {
            body: url.searchParams.has('starting_after')
              ? page(
                  [
                    balance({
                      id: 'txn_fee',
                      type: 'stripe_fee',
                      source: null,
                      amount: -50,
                      fee: 0,
                      net: -50,
                    }),
                  ],
                  url.pathname,
                )
              : page([balance()], url.pathname, true),
          };
        case '/v1/charges/ch_payment':
          return { body: chargeFixture };
        case '/v1/invoice_payments':
          return { body: page([], url.pathname) };
        case '/v1/checkout/sessions':
          return {
            body: page(
              [
                {
                  id: 'cs_payment',
                  payment_status: 'paid',
                  amount_total: 15000,
                  currency: 'nzd',
                },
              ],
              url.pathname,
            ),
          };
        case '/v1/checkout/sessions/cs_payment/line_items':
          return {
            body: url.searchParams.has('starting_after')
              ? page(
                  [checkoutLine('li_conf', 'prod_conference', 10000)],
                  url.pathname,
                )
              : page(
                  [checkoutLine('li_member', 'prod_membership', 5000)],
                  url.pathname,
                  true,
                ),
          };
        default:
          return {
            status: 404,
            body: { error: { message: 'Unexpected fixture route' } },
          };
      }
    });
    const movements = await collectMovements(server.stripe, range);
    expect(movements).toHaveLength(2);
    expect(movements[0]).toMatchObject({
      amount: 15000,
      fee: 465,
      net: 14535,
      purchase: {
        amount: 15000,
        currency: 'nzd',
        issues: [],
        lines: [
          { id: 'li_member', productId: 'prod_membership', amount: 5000 },
          { id: 'li_conf', productId: 'prod_conference', amount: 10000 },
        ],
      },
    });
    const first = server.requests[0];
    expect(first?.searchParams.get('created[gte]')).toBe('1767225600');
    expect(first?.searchParams.get('created[lt]')).toBe('1769904000');
    expect(
      server.requests.some(
        (url) => url.searchParams.get('starting_after') === 'txn_charge',
      ),
    ).toBe(true);
    expect(
      server.requests.some(
        (url) => url.searchParams.get('starting_after') === 'li_member',
      ),
    ).toBe(true);
    const lookup = server.requests.find(
      (url) => url.pathname === '/v1/invoice_payments',
    );
    expect(lookup?.searchParams.get('payment[payment_intent]')).toBe(
      'pi_payment',
    );
  });

  it.each(['exclusive', 'inclusive'])(
    'resolves a renewal through invoice lines with %s tax and discounts',
    async (taxBehavior) => {
      const server = await fixture((url) => {
        switch (url.pathname) {
          case '/v1/balance_transactions':
            return {
              body: page(
                [balance({ amount: 1100, fee: 30, net: 1070 })],
                url.pathname,
              ),
            };
          case '/v1/charges/ch_payment':
            return {
              body: { ...chargeFixture, amount: 1100, amount_captured: 1100 },
            };
          case '/v1/invoice_payments':
            return {
              body: page(
                [
                  {
                    id: 'inpay_renewal',
                    status: 'paid',
                    amount_paid: 1100,
                    currency: 'nzd',
                    invoice: 'in_renewal',
                  },
                ],
                url.pathname,
              ),
            };
          case '/v1/invoices/in_renewal':
            return {
              body: {
                id: 'in_renewal',
                object: 'invoice',
                total: 1100,
                amount_due: 1100,
                amount_paid: 1100,
                amount_remaining: 0,
                currency: 'nzd',
                status: 'paid',
                pre_payment_credit_notes_amount: 0,
                post_payment_credit_notes_amount: 0,
              },
            };
          case '/v1/invoices/in_renewal/lines':
            return {
              body: page(
                [
                  {
                    id: 'il_membership',
                    object: 'line_item',
                    currency: 'nzd',
                    amount: 1100,
                    subtotal: 1200,
                    discount_amounts: [{ amount: 200 }],
                    taxes: [{ amount: 100, tax_behavior: taxBehavior }],
                    pretax_credit_amounts: [{ amount: 200, type: 'discount' }],
                    pricing: {
                      type: 'price_details',
                      price_details: {
                        price: 'price_membership',
                        product: 'prod_membership',
                      },
                    },
                  },
                ],
                url.pathname,
              ),
            };
          default:
            return {
              status: 404,
              body: {
                error: {
                  message: 'Unexpected route; renewals must use invoice',
                },
              },
            };
        }
      });
      const movements = await collectMovements(server.stripe, range);
      expect(movements[0]?.purchase).toMatchObject({
        amount: 1100,
        issues: [],
        lines: [{ amount: 1100, productId: 'prod_membership' }],
      });
    },
  );

  it('resolves refunds through the original charge rather than treating refund amounts as purchases', async () => {
    const server = await fixture((url) => {
      switch (url.pathname) {
        case '/v1/balance_transactions':
          return {
            body: page(
              [
                balance({
                  type: 'refund',
                  source: 're_refund',
                  amount: -1000,
                  fee: 0,
                  net: -1000,
                }),
              ],
              url.pathname,
            ),
          };
        case '/v1/refunds/re_refund':
          return { body: { id: 're_refund', charge: 'ch_payment' } };
        case '/v1/charges/ch_payment':
          return { body: chargeFixture };
        case '/v1/invoice_payments':
          return { body: page([], url.pathname) };
        case '/v1/checkout/sessions':
          return {
            body: page(
              [
                {
                  id: 'cs_payment',
                  payment_status: 'paid',
                  amount_total: 15000,
                  currency: 'nzd',
                },
              ],
              url.pathname,
            ),
          };
        case '/v1/checkout/sessions/cs_payment/line_items':
          return {
            body: page(
              [checkoutLine('li_member', 'prod_membership', 15000)],
              url.pathname,
            ),
          };
        default:
          return {
            status: 404,
            body: { error: { message: 'Unexpected route' } },
          };
      }
    });
    const movements = await collectMovements(server.stripe, range);
    expect(movements[0]).toMatchObject({
      amount: -1000,
      purchase: { amount: 15000, lines: [{ amount: 15000 }] },
    });
  });

  it('leaves a missing payment source unresolved without dropping its ledger entry', async () => {
    const server = await fixture((url) => ({
      body: page([balance({ source: null })], url.pathname),
    }));
    expect(await collectMovements(server.stripe, range)).toMatchObject([
      { id: 'txn_charge', purchase: null, amount: 15000 },
    ]);
  });

  it('propagates API errors instead of returning an empty successful period', async () => {
    const server = await fixture(() => ({
      status: 401,
      body: {
        error: {
          type: 'invalid_request_error',
          message: 'Synthetic authentication failure',
        },
      },
    }));
    await expect(collectMovements(server.stripe, range)).rejects.toThrow();
  });

  it('paginates invoice associations before deciding whether a payment is unambiguous', async () => {
    const server = await fixture((url) => {
      if (url.pathname === '/v1/balance_transactions')
        return { body: page([balance()], url.pathname) };
      if (url.pathname === '/v1/charges/ch_payment')
        return { body: chargeFixture };
      if (url.pathname === '/v1/invoice_payments') {
        return {
          body: url.searchParams.has('starting_after')
            ? page(
                [
                  {
                    id: 'inpay_second',
                    invoice: 'in_second',
                    status: 'paid',
                    amount_paid: 10000,
                  },
                ],
                url.pathname,
              )
            : page(
                [
                  {
                    id: 'inpay_first',
                    invoice: 'in_first',
                    status: 'paid',
                    amount_paid: 5000,
                  },
                ],
                url.pathname,
                true,
              ),
        };
      }
      return {
        status: 404,
        body: { error: { message: 'Unexpected fixture route' } },
      };
    });
    const movements = await collectMovements(server.stripe, range);
    expect(movements[0]?.purchase?.issues.join(' ')).toMatch(
      /multiple invoice/i,
    );
    expect(
      server.requests.some(
        (url) => url.searchParams.get('starting_after') === 'inpay_first',
      ),
    ).toBe(true);
  });

  it.each([
    ['full invoice', {}, [], false],
    [
      'partial invoice',
      { amount_paid: 10000, amount_remaining: 5000 },
      [],
      true,
    ],
    [
      'credit-adjusted invoice',
      { pre_payment_credit_notes_amount: 100 },
      [],
      true,
    ],
    [
      'credit grants',
      {},
      [{ type: 'credit_balance_transaction', amount: 100 }],
      true,
    ],
  ])(
    'paginates invoice lines and flags %s correctly',
    async (_name, invoiceOverrides, credits, review) => {
      const server = await fixture((url) => {
        switch (url.pathname) {
          case '/v1/balance_transactions':
            return { body: page([balance()], url.pathname) };
          case '/v1/charges/ch_payment':
            return { body: chargeFixture };
          case '/v1/invoice_payments':
            return {
              body: page(
                [
                  {
                    id: 'inpay_full',
                    invoice: 'in_full',
                    amount_paid: 15000,
                    currency: 'nzd',
                    status: 'paid',
                  },
                ],
                url.pathname,
              ),
            };
          case '/v1/invoices/in_full':
            return {
              body: {
                id: 'in_full',
                status: 'paid',
                currency: 'nzd',
                total: 15000,
                amount_due: 15000,
                amount_paid: 15000,
                amount_remaining: 0,
                pre_payment_credit_notes_amount: 0,
                post_payment_credit_notes_amount: 0,
                ...invoiceOverrides,
              },
            };
          case '/v1/invoices/in_full/lines': {
            const second = url.searchParams.has('starting_after');
            return {
              body: page(
                [
                  {
                    id: second ? 'il_second' : 'il_first',
                    subtotal: second ? 10000 : 5000,
                    currency: 'nzd',
                    discount_amounts: [],
                    taxes: [],
                    pretax_credit_amounts: credits,
                    pricing: {
                      price_details: {
                        product: second ? 'prod_conference' : 'prod_membership',
                      },
                    },
                  },
                ],
                url.pathname,
                !second,
              ),
            };
          }
          default:
            return {
              status: 404,
              body: { error: { message: 'Unexpected fixture route' } },
            };
        }
      });
      const movements = await collectMovements(server.stripe, range);
      expect(movements[0]?.purchase?.lines.map((line) => line.amount)).toEqual([
        5000, 10000,
      ]);
      expect((movements[0]?.purchase?.issues.length ?? 0) > 0).toBe(review);
    },
  );
});

import { describe, expect, it } from 'vitest';
import { type IntegrationConfig } from './config.js';
import { parseDateRange } from './dates.js';
import { buildPreview, type Movement, type Purchase } from './preview.js';

const config: IntegrationConfig = {
  version: 1,
  actual: { accountId: 'stripe-account', feesCategoryId: 'stripe-fees' },
  products: { prod_membership: 'membership', prod_conference: 'conference' },
};
const range = parseDateRange('2026-01-01', '2026-02-01');
const purchase: Purchase = {
  amount: 15000,
  currency: 'nzd',
  issues: [],
  lines: [
    {
      id: 'li_member',
      productId: 'prod_membership',
      amount: 5000,
      currency: 'nzd',
    },
    {
      id: 'li_conf',
      productId: 'prod_conference',
      amount: 10000,
      currency: 'nzd',
    },
  ],
};

function movement(overrides: Partial<Movement> = {}): Movement {
  return {
    id: 'txn_payment',
    sourceId: 'ch_payment',
    created: range.gte,
    availableOn: range.gte + 86400,
    type: 'charge',
    reportingCategory: 'charge',
    status: 'available',
    currency: 'nzd',
    amount: 15000,
    fee: 465,
    net: 14535,
    purchase,
    ...overrides,
  };
}

describe('preview allocation and reconciliation', () => {
  it('splits a mixed basket and its recorded fee while conserving the ledger net', () => {
    const report = buildPreview([movement()], config, range);
    expect(report.needsReview).toBe(false);
    expect(report.movements[0]?.entries).toMatchObject([
      {
        kind: 'income',
        amount: 5000,
        categoryId: 'membership',
        productId: 'prod_membership',
      },
      {
        kind: 'income',
        amount: 10000,
        categoryId: 'conference',
        productId: 'prod_conference',
      },
      { kind: 'fee', amount: -465, categoryId: 'stripe-fees' },
    ]);
    expect(report.totals).toEqual([
      {
        currency: 'nzd',
        gross: 15000,
        fees: 465,
        ledgerNet: 14535,
        proposedNet: 14535,
        unresolved: 0,
        unresolvedAbsolute: 0,
        difference: 0,
      },
    ]);
  });

  it('retains an unknown product as an uncategorised component, not a guessed category', () => {
    const report = buildPreview(
      [movement()],
      { ...config, products: { prod_membership: 'membership' } },
      range,
    );
    expect(report.needsReview).toBe(true);
    expect(report.movements[0]?.entries[1]).toMatchObject({
      kind: 'unresolved',
      amount: 10000,
      categoryId: null,
    });
    expect(report.movements[0]?.issues.join(' ')).toContain('prod_conference');
    expect(report.totals[0]).toMatchObject({
      difference: 0,
      unresolved: 10000,
    });
  });

  it.each([
    ['missing products', null],
    ['currency mismatch', { ...purchase, currency: 'usd' }],
    ['incomplete basket', { ...purchase, lines: purchase.lines.slice(0, 1) }],
    [
      'ambiguous invoice',
      { ...purchase, issues: ['Invoice has partial payments'] },
    ],
  ])('preserves gross as unresolved for %s', (_name, original) => {
    const report = buildPreview(
      [movement({ purchase: original })],
      config,
      range,
    );
    expect(report.needsReview).toBe(true);
    expect(report.movements[0]?.entries).toMatchObject([
      { kind: 'unresolved', amount: 15000 },
      { kind: 'fee', amount: -465 },
    ]);
    expect(report.totals[0]?.difference).toBe(0);
  });

  it('reverses all product lines for a full refund, using the refund ledger fee', () => {
    const report = buildPreview(
      [
        movement({
          id: 'txn_refund',
          type: 'refund',
          amount: -15000,
          fee: 0,
          net: -15000,
        }),
      ],
      config,
      range,
    );
    expect(report.needsReview).toBe(false);
    expect(report.movements[0]?.entries).toMatchObject([
      { kind: 'refund', amount: -5000, categoryId: 'membership' },
      { kind: 'refund', amount: -10000, categoryId: 'conference' },
    ]);
  });

  it('does not infer the product for a partial mixed-category refund even when an amount matches', () => {
    const report = buildPreview(
      [
        movement({
          type: 'refund',
          amount: -5000,
          fee: 0,
          net: -5000,
        }),
      ],
      config,
      range,
    );
    expect(report.needsReview).toBe(true);
    expect(report.movements[0]?.entries).toMatchObject([
      { kind: 'unresolved', amount: -5000 },
    ]);
  });

  it('allocates a partial refund when every original product maps to one category', () => {
    const report = buildPreview(
      [
        movement({
          type: 'refund',
          amount: -1000,
          fee: -30,
          net: -970,
        }),
      ],
      {
        ...config,
        products: { prod_membership: 'income', prod_conference: 'income' },
      },
      range,
    );
    expect(report.needsReview).toBe(false);
    expect(report.movements[0]?.entries).toMatchObject([
      { kind: 'refund', amount: -1000, categoryId: 'income' },
      { kind: 'fee', amount: 30, categoryId: 'stripe-fees' },
    ]);
  });

  it.each([
    [780, 0, 780, [780]],
    [-780, 0, -780, [-780]],
    [780, 30, 750, [780, -30]],
  ])(
    'allocates a fee adjustment of %i with recorded fee %i to the configured fee category',
    (amount, fee, net, expectedAmounts) => {
      const report = buildPreview(
        [
          movement({
            type: 'adjustment',
            reportingCategory: 'fee',
            amount,
            fee,
            net,
            purchase: null,
          }),
        ],
        config,
        range,
      );
      expect(report.needsReview).toBe(false);
      expect(report.movements[0]?.entries).toMatchObject(
        expectedAmounts.map((value) => ({
          kind: 'fee',
          amount: value,
          categoryId: 'stripe-fees',
        })),
      );
      expect(report.totals[0]).toMatchObject({
        ledgerNet: net,
        proposedNet: net,
        unresolvedAbsolute: 0,
        difference: 0,
      });
    },
  );

  it.each([
    ['payout', -14535, 'transfer'],
    ['payout_failure', 14535, 'transfer'],
    ['payout_cancel', 14535, 'transfer'],
    ['stripe_fee', -50, 'fee'],
    ['stripe_fx_fee', -30, 'fee'],
    ['adjustment', 20, 'unresolved'],
  ])(
    'represents %s without treating it as product income',
    (type, amount, kind) => {
      const report = buildPreview(
        [movement({ type, amount, fee: 0, net: amount, purchase: null })],
        config,
        range,
      );
      expect(report.movements[0]?.entries).toMatchObject([{ kind, amount }]);
      expect(report.needsReview).toBe(kind === 'unresolved');
    },
  );

  it('keeps currencies separate and does not cancel unresolved inflows against outflows', () => {
    const report = buildPreview(
      [
        movement({
          id: 'txn_unknown1',
          type: 'adjustment',
          amount: 20,
          fee: 0,
          net: 20,
        }),
        movement({
          id: 'txn_unknown2',
          type: 'adjustment',
          amount: -20,
          fee: 0,
          net: -20,
        }),
        movement({
          id: 'txn_usd',
          type: 'stripe_fee',
          currency: 'usd',
          amount: -10,
          fee: 0,
          net: -10,
        }),
      ],
      config,
      range,
    );
    expect(report.totals).toMatchObject([
      { currency: 'nzd', unresolved: 0, unresolvedAbsolute: 40, ledgerNet: 0 },
      { currency: 'usd', ledgerNet: -10 },
    ]);
    expect(report.needsReview).toBe(true);
  });

  it('flags pending funds and a ledger arithmetic mismatch explicitly', () => {
    const report = buildPreview(
      [movement({ status: 'pending', net: 14534 })],
      config,
      range,
    );
    expect(report.needsReview).toBe(true);
    expect(report.movements[0]?.issues.join(' ')).toMatch(/pending/i);
    expect(report.totals[0]?.difference).toBe(-1);
  });

  it('rejects duplicate IDs rather than double counting ledger activity', () => {
    expect(() => buildPreview([movement(), movement()], config, range)).toThrow(
      /duplicate/i,
    );
  });

  it('rejects unsafe monetary data and totals', () => {
    expect(() =>
      buildPreview([movement({ amount: 1.5 })], config, range),
    ).toThrow(/integer/i);
    const large = movement({
      type: 'adjustment',
      amount: Number.MAX_SAFE_INTEGER,
      fee: 0,
      net: Number.MAX_SAFE_INTEGER,
    });
    expect(() =>
      buildPreview([large, { ...large, id: 'txn_other' }], config, range),
    ).toThrow(/integer/i);
  });

  it('returns an empty report when Stripe has no ledger activity in the interval', () => {
    expect(buildPreview([], config, range)).toMatchObject({
      needsReview: false,
      movements: [],
      totals: [],
    });
  });

  it('does not add the original purchase amount to its own line total during validation', () => {
    const amount = 5_000_000_000_000_000;
    const report = buildPreview(
      [
        movement({
          amount,
          fee: 0,
          net: amount,
          purchase: {
            amount,
            currency: 'nzd',
            issues: [],
            lines: [
              {
                id: 'li_large',
                amount,
                currency: 'nzd',
                productId: 'prod_membership',
              },
            ],
          },
        }),
      ],
      config,
      range,
    );
    expect(report.needsReview).toBe(false);
    expect(report.totals[0]?.ledgerNet).toBe(amount);
  });

  it('gives embedded fees distinct IDs even on a standalone fee movement', () => {
    const report = buildPreview(
      [
        movement({
          type: 'stripe_fee',
          amount: -100,
          fee: 10,
          net: -110,
          purchase: null,
        }),
      ],
      config,
      range,
    );
    const entries = report.movements[0]?.entries ?? [];
    expect(entries.map((entry) => entry.amount)).toEqual([-100, -10]);
    expect(new Set(entries.map((entry) => entry.id)).size).toBe(2);
  });

  it('preserves the resolver reason when ambiguous invoices provide no allocatable lines', () => {
    const report = buildPreview(
      [
        movement({
          purchase: {
            ...purchase,
            lines: [],
            issues: ['Multiple invoice payments require review.'],
          },
        }),
      ],
      config,
      range,
    );
    expect(report.movements[0]?.issues.join(' ')).toContain(
      'Multiple invoice payments',
    );
  });
});

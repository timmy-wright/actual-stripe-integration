import { afterEach, describe, expect, it } from 'vitest';
import { parseDateRange } from './dates.js';
import { collectMovements } from './stripe.js';
import {
  balance,
  chargeFixture,
  checkoutLine,
  createStripeFixture,
  page,
} from './test/stripe-fixture.js';

const range = parseDateRange('2026-01-01', '2026-02-01');
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((close) => close()));
});

async function fixture(respond: Parameters<typeof createStripeFixture>[0]) {
  const server = await createStripeFixture(respond);
  cleanups.push(server.close);
  return server;
}

describe('Stripe read adapter', () => {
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

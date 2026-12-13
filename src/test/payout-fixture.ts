import {
  balance,
  chargeFixture,
  checkoutLine,
  createStripeFixture,
  page,
} from './stripe-fixture.js';

export function payout(overrides: Record<string, unknown> = {}) {
  return {
    id: 'po_first',
    object: 'payout',
    amount: 14535,
    arrival_date: 1767571200,
    automatic: true,
    balance_transaction: 'txn_payout',
    created: 1767484800,
    currency: 'nzd',
    reconciliation_status: 'completed',
    status: 'paid',
    trace_id: { status: 'supported', value: 'TESTREF123' },
    ...overrides,
  };
}

export async function createPayoutFixture(
  options: {
    payouts?: ReturnType<typeof payout>[];
    balances?: ReturnType<typeof balance>[];
    laterPageFailure?: boolean;
    noCheckout?: boolean;
    checkoutSessionCount?: number;
    charge?: Partial<typeof chargeFixture> & {
      application?: string | null;
      metadata?: Record<string, string>;
    };
    intentMetadata?: Record<string, string>;
    intentApplication?: string;
    paymentIntentFailure?: boolean;
    checkoutLines?: ReturnType<typeof checkoutLine>[];
  } = {},
) {
  return createStripeFixture((url) => {
    switch (url.pathname) {
      case '/v1/payouts':
        return url.searchParams.has('starting_after')
          ? options.laterPageFailure
            ? {
                status: 403,
                body: {
                  error: {
                    type: 'invalid_request_error',
                    message: 'Fixture page failed',
                  },
                },
              }
            : { body: page([], url.pathname) }
          : {
              body: page(
                options.payouts ?? [payout()],
                url.pathname,
                options.payouts?.length !== 0,
              ),
            };
      case '/v1/products':
        return {
          body: page(
            [
              {
                id: 'prod_membership',
                object: 'product',
                name: 'Membership',
                active: true,
              },
              {
                id: 'prod_conference',
                object: 'product',
                name: 'Conference',
                active: true,
              },
            ],
            url.pathname,
          ),
        };
      case '/v1/balance_transactions':
        return {
          body: url.searchParams.has('starting_after')
            ? page([], url.pathname)
            : page(
                options.balances ?? [
                  balance({ created: 1767139200 }),
                  balance({
                    id: 'txn_payout',
                    type: 'payout',
                    source: url.searchParams.get('payout'),
                    amount: -14535,
                    fee: 0,
                    net: -14535,
                  }),
                ],
                url.pathname,
                true,
              ),
        };
      case '/v1/charges/ch_payment':
        return { body: { ...chargeFixture, ...options.charge } };
      case '/v1/refunds/re_payment':
        return {
          body: { id: 're_payment', object: 'refund', charge: 'ch_payment' },
        };
      case '/v1/payment_intents/pi_payment':
        return options.paymentIntentFailure
          ? {
              status: 403,
              body: {
                error: {
                  type: 'invalid_request_error',
                  message: 'Fixture permission denied',
                },
              },
            }
          : {
              body: {
                id: 'pi_payment',
                object: 'payment_intent',
                status: 'succeeded',
                amount: 15000,
                currency: 'nzd',
                application:
                  options.intentApplication ??
                  options.charge?.application ??
                  null,
                metadata: options.intentMetadata ?? {},
              },
            };
      case '/v1/invoice_payments':
        return { body: page([], url.pathname) };
      case '/v1/checkout/sessions':
        return {
          body: page(
            Array.from(
              {
                length: options.noCheckout
                  ? 0
                  : (options.checkoutSessionCount ?? 1),
              },
              (_, index) => ({
                id: index === 0 ? 'cs_payment' : `cs_other_${index}`,
                payment_status: 'paid',
                amount_total: 15000,
                currency: 'nzd',
              }),
            ),
            url.pathname,
          ),
        };
      case '/v1/checkout/sessions/cs_payment/line_items':
        return {
          body: page(
            options.checkoutLines ?? [
              checkoutLine('li_member', 'prod_membership', 5000),
              checkoutLine('li_conference', 'prod_conference', 10000),
            ],
            url.pathname,
          ),
        };
      default:
        return {
          status: 404,
          body: { error: { message: 'Unexpected fixture route' } },
        };
    }
  });
}

import { createServer } from 'node:http';
import { once } from 'node:events';
import Stripe from 'stripe';

type FixtureResponse = { status?: number; body: unknown };

export async function createStripeFixture(
  respond: (url: URL) => FixtureResponse,
) {
  const requests: URL[] = [];
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'application/json');
    if (request.method !== 'GET') {
      response.writeHead(405);
      response.end(
        JSON.stringify({ error: { message: 'Fixture accepts GET only' } }),
      );
      return;
    }
    const url = new URL(request.url ?? '/', 'http://localhost');
    requests.push(url);
    const result = respond(url);
    response.writeHead(result.status ?? 200);
    response.end(JSON.stringify(result.body));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Expected local TCP fixture address');
  }
  const stripe = new Stripe('sk_test_fixture_only', {
    host: '127.0.0.1',
    port: address.port,
    protocol: 'http',
    maxNetworkRetries: 0,
    telemetry: false,
  });
  return {
    stripe,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  };
}

export function page(data: unknown[], url: string, hasMore = false) {
  return { object: 'list', data, has_more: hasMore, url };
}

export function balance(overrides: Record<string, unknown> = {}) {
  return {
    id: 'txn_charge',
    object: 'balance_transaction',
    amount: 15000,
    fee: 465,
    net: 14535,
    created: 1767225600,
    available_on: 1767312000,
    currency: 'nzd',
    description: null,
    exchange_rate: null,
    fee_details: [],
    reporting_category: 'charge',
    source: 'ch_payment',
    status: 'available',
    type: 'charge',
    ...overrides,
  };
}

export const chargeFixture = {
  id: 'ch_payment',
  object: 'charge',
  amount: 15000,
  amount_captured: 15000,
  amount_refunded: 0,
  captured: true,
  paid: true,
  status: 'succeeded',
  currency: 'nzd',
  payment_intent: 'pi_payment',
};

export function checkoutLine(id: string, product: string, amount: number) {
  return {
    id,
    object: 'item',
    amount_subtotal: amount,
    amount_total: amount,
    amount_discount: 0,
    amount_tax: 0,
    quantity: 1,
    currency: 'nzd',
    price: { id: `price_${id}`, object: 'price', product },
  };
}

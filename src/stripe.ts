import Stripe from 'stripe';
import type { ResolvedNameConfig } from './actual.js';
import type { IdConfig } from './config.js';
import { type DateRange } from './dates.js';
import {
  type Movement,
  type ProductLine,
  type Purchase,
  sumAmounts,
} from './preview.js';

export function createStripeClient(secretKey: string): Stripe {
  return new Stripe(secretKey, {
    apiVersion: '2026-11-18.endive',
    timeout: 30_000,
    maxNetworkRetries: 2,
    telemetry: false,
  });
}

export type StripeProduct = Pick<Stripe.Product, 'id' | 'name' | 'active'>;

export async function listStripeProducts(
  stripe: Stripe,
): Promise<StripeProduct[]> {
  const products: StripeProduct[] = [];
  for await (const product of stripe.products.list({ limit: 100 })) {
    products.push({
      id: product.id,
      name: product.name,
      active: product.active,
    });
  }
  return products;
}

export function resolveStripeProducts(
  config: ResolvedNameConfig,
  products: StripeProduct[],
): IdConfig {
  const mappings = new Map<string, string>();
  const issues: string[] = [];
  for (const [name, category] of Object.entries(config.products)) {
    const matches = products.filter((product) => product.name === name);
    if (matches.length === 0) {
      issues.push(
        `products[${JSON.stringify(name)}]: Stripe product name not found.`,
      );
    }
    for (const product of matches) mappings.set(product.id, category);
  }
  if (issues.length > 0)
    throw new Error(`Stripe configuration invalid:\n${issues.join('\n')}`);
  return {
    version: 1,
    actual: config.actual,
    products: Object.fromEntries(mappings),
  };
}

function objectId(
  value: string | { id: string } | null | undefined,
): string | null {
  return typeof value === 'string' ? value : (value?.id ?? null);
}

async function invoicePurchase(
  stripe: Stripe,
  payment: Stripe.InvoicePayment,
  purchase: Purchase,
): Promise<Purchase> {
  const invoice = await stripe.invoices.retrieve(
    objectId(payment.invoice) ?? '',
  );
  if (
    payment.status !== 'paid' ||
    payment.amount_paid !== purchase.amount ||
    payment.currency !== purchase.currency ||
    invoice.currency !== purchase.currency ||
    invoice.status !== 'paid' ||
    invoice.total !== purchase.amount ||
    invoice.amount_due !== invoice.total ||
    invoice.amount_paid !== invoice.total ||
    invoice.amount_remaining !== 0 ||
    invoice.pre_payment_credit_notes_amount !== 0 ||
    invoice.post_payment_credit_notes_amount !== 0
  ) {
    purchase.issues.push(
      'Invoice does not represent one unambiguous full payment (partial payment, credit, or currency mismatch).',
    );
  }
  for await (const line of stripe.invoices.listLineItems(invoice.id, {
    limit: 100,
  })) {
    if (
      line.pretax_credit_amounts?.some((credit) => credit.type !== 'discount')
    ) {
      purchase.issues.push(
        'Invoice contains non-discount pretax credits requiring review.',
      );
    }
    // Stripe's subtotal excludes all taxes; add inclusive tax once, too.
    const amount = sumAmounts([
      line.subtotal,
      ...(line.discount_amounts?.map((discount) => -discount.amount) ?? []),
      ...(line.taxes?.map((tax) => tax.amount) ?? []),
    ]);
    purchase.lines.push({
      id: line.id,
      productId: objectId(line.pricing?.price_details?.product),
      amount,
      currency: line.currency,
    });
  }
  return purchase;
}

async function readPurchase(
  stripe: Stripe,
  chargeId: string,
): Promise<Purchase> {
  const charge = await stripe.charges.retrieve(chargeId);
  const purchase: Purchase = {
    amount: charge.amount_captured,
    currency: charge.currency,
    lines: [],
    issues: [],
  };
  if (!charge.paid || !charge.captured || charge.status !== 'succeeded') {
    purchase.issues.push('Charge is not a successfully captured payment.');
  }
  const paymentIntentId = objectId(charge.payment_intent);
  if (!paymentIntentId) {
    purchase.issues.push('Charge has no PaymentIntent for catalogue lookup.');
    return purchase;
  }

  const payments: Stripe.InvoicePayment[] = [];
  for await (const payment of stripe.invoicePayments.list({
    payment: { type: 'payment_intent', payment_intent: paymentIntentId },
    limit: 100,
  })) {
    payments.push(payment);
  }
  if (payments.length > 0) {
    const payment = payments[0];
    if (payments.length !== 1 || !payment) {
      purchase.issues.push(
        'PaymentIntent is associated with multiple invoice payments.',
      );
      return purchase;
    }
    return invoicePurchase(stripe, payment, purchase);
  }

  const sessions: Stripe.Checkout.Session[] = [];
  for await (const session of stripe.checkout.sessions.list({
    payment_intent: paymentIntentId,
    limit: 100,
  })) {
    sessions.push(session);
  }
  const session = sessions[0];
  if (!session || sessions.length !== 1) {
    purchase.issues.push(
      'Payment has no unique Checkout Session or invoice product allocation.',
    );
    return purchase;
  }
  if (
    session.payment_status !== 'paid' ||
    session.amount_total !== purchase.amount ||
    session.currency !== purchase.currency
  ) {
    purchase.issues.push(
      'Checkout totals, currency, or payment status do not match the captured payment.',
    );
  }
  for await (const line of stripe.checkout.sessions.listLineItems(session.id, {
    limit: 100,
  })) {
    const productLine: ProductLine = {
      id: line.id,
      productId: objectId(line.price?.product),
      amount: line.amount_total,
      currency: line.currency,
    };
    purchase.lines.push(productLine);
  }
  return purchase;
}

export async function collectMovements(
  stripe: Stripe,
  selection: DateRange | { payout: string },
): Promise<Movement[]> {
  const movements: Movement[] = [];
  const purchases = new Map<string, Promise<Purchase>>();
  const getPurchase = (id: string) => {
    let purchase = purchases.get(id);
    if (!purchase) {
      purchase = readPurchase(stripe, id);
      purchases.set(id, purchase);
    }
    return purchase;
  };

  for await (const balance of stripe.balanceTransactions.list({
    ...('payout' in selection
      ? { payout: selection.payout }
      : { created: { gte: selection.gte, lt: selection.lt } }),
    limit: 100,
  })) {
    const sourceId = objectId(balance.source);
    let purchase: Purchase | null = null;
    if (sourceId && ['charge', 'payment'].includes(balance.type)) {
      purchase = await getPurchase(sourceId);
    } else if (
      sourceId &&
      ['refund', 'payment_refund'].includes(balance.type)
    ) {
      const refund = await stripe.refunds.retrieve(sourceId);
      const chargeId = objectId(refund.charge);
      if (chargeId) {
        purchase = await getPurchase(chargeId);
      }
    }
    movements.push({
      id: balance.id,
      sourceId,
      created: balance.created,
      availableOn: balance.available_on,
      type: balance.type,
      status: balance.status,
      currency: balance.currency,
      amount: balance.amount,
      fee: balance.fee,
      net: balance.net,
      purchase,
    });
  }
  return movements;
}

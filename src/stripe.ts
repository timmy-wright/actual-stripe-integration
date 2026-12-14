import Stripe from 'stripe';
import picomatch from 'picomatch';
import type { ResolvedNameConfig } from './actual.js';
import type { ResolvedConfig, ResolvedIntegrationRules } from './config.js';
import { type DateRange } from './dates.js';
import {
  type Movement,
  type IntegrationAllocation,
  type IntegrationConfigHint,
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
): ResolvedConfig {
  const mappings = new Map<string, string>();
  const issues: string[] = [];
  for (const [name, category] of Object.entries(config.products)) {
    const matches = products.filter((product) => product.name === name);
    if (matches.length === 0) {
      issues.push(
        `${config.version === 3 ? 'stripe.' : ''}products[${JSON.stringify(name)}]: Stripe product name not found.`,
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
    ...(config.integrations ? { integrations: config.integrations } : {}),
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

function metadataValue(metadata: Stripe.Metadata | null, key: string) {
  const value =
    metadata && Object.hasOwn(metadata, key) ? metadata[key] : undefined;
  return typeof value === 'string' ? value : undefined;
}

function integrationConfigHint(
  reason: IntegrationConfigHint['reason'],
  applicationId: string,
  charge: Stripe.Charge,
  intent: Stripe.PaymentIntent,
): IntegrationConfigHint {
  const businessKeys = [
    'event_id',
    'eventId',
    'event_code',
    'event_name',
    'eventName',
    'plan',
    'plan_id',
    'planId',
    'product',
    'product_id',
    'productId',
    'price',
    'price_id',
    'priceId',
    'device_charge_description',
    'deviceChargeDescription',
    'from_app',
    'fromApp',
  ];
  const candidates = new Map<string, { key: string; value: string }>();
  const valuesByKey = new Map<string, Set<string>>();
  function businessMetadata(metadata: Stripe.Metadata | null) {
    const values = new Map<string, string>();
    for (const key of businessKeys) {
      const value = metadataValue(metadata, key);
      if (value !== undefined) {
        values.set(key, value);
        const distinctValues = valuesByKey.get(key) ?? new Set<string>();
        distinctValues.add(value);
        valuesByKey.set(key, distinctValues);
        if (value.trim()) {
          candidates.set(JSON.stringify([key, value]), { key, value });
        }
      }
    }
    return Object.fromEntries(values);
  }
  const metadata = {
    charge: businessMetadata(charge.metadata),
    paymentIntent: businessMetadata(intent.metadata),
  };
  const needsMetadataSelection =
    candidates.size === 0 ||
    [...valuesByKey.values()].some((values) => values.size > 1);
  const conditions = needsMetadataSelection
    ? [
        {
          key: 'replace-with-metadata-key',
          value: 'replace-with-metadata-value',
        },
      ]
    : [...candidates.values()];
  const rule = {
    applicationId,
    events: [
      {
        matchOn: conditions.map(({ key, value }) => ({
          keys: [key],
          // Suggested patterns must match only the observed metadata value.
          pattern: value.replace(/[\\*?[\]{}()!+@"|]/g, '\\$&'),
        })),
        'actual-group': 'replace-with-actual-group-name',
        'actual-category-name': 'replace-with-actual-category-name',
      },
    ],
  };
  const instruction = needsMetadataSelection
    ? 'Choose metadata keys and patterns from the candidates, or inspect the referenced payment if none are shown; replace all placeholders.'
    : 'Verify the suggested metadata conditions and replace the integration label and Actual category placeholders.';
  const message =
    reason === 'missing-integration'
      ? 'No configured integration matches the payment application'
      : 'No configured integration event matches the payment metadata for application';
  return {
    issue: `${message} ${JSON.stringify(applicationId)} (charge ${JSON.stringify(charge.id)}, PaymentIntent ${JSON.stringify(intent.id)}). Business metadata candidates: ${JSON.stringify(metadata)}. ${instruction} Add under stripe.integrations: replace-with-integration-label: ${JSON.stringify(rule)}`,
    paymentIntentId: intent.id,
    reason,
    rule,
    needsMetadataSelection,
  };
}

async function integrationPurchase(
  stripe: Stripe,
  charge: Stripe.Charge,
  paymentIntentId: string,
  purchase: Purchase,
  rules: ResolvedIntegrationRules,
): Promise<Purchase> {
  const chargeApplication = objectId(charge.application);
  const intent = await stripe.paymentIntents.retrieve(paymentIntentId);
  const intentApplication = objectId(intent.application);
  if (
    chargeApplication &&
    intentApplication &&
    chargeApplication !== intentApplication
  ) {
    purchase.issues.push(
      'Charge and PaymentIntent have conflicting applications.',
    );
    return purchase;
  }
  const applicationId = intentApplication ?? chargeApplication;
  if (!applicationId) {
    purchase.issues.push(
      `Payment has no Stripe application ID (charge ${JSON.stringify(charge.id)}, PaymentIntent ${JSON.stringify(intent.id)}); an integration mapping cannot be suggested.`,
    );
    return purchase;
  }
  const applicationRules = Object.values(rules).filter(
    (rule) => rule.applicationId === applicationId,
  );
  if (applicationRules.length === 0) {
    purchase.integrationConfigHint = integrationConfigHint(
      'missing-integration',
      applicationId,
      charge,
      intent,
    );
    purchase.issues.push(purchase.integrationConfigHint.issue);
    return purchase;
  }
  const matches: IntegrationAllocation[] = [];
  for (const rule of applicationRules) {
    for (const event of rule.events) {
      const matchedOn: IntegrationAllocation['matchedOn'] = [];
      for (const condition of event.matchOn) {
        const values = condition.keys.flatMap((key) => {
          const candidates = [
            metadataValue(charge.metadata, key),
            metadataValue(intent.metadata, key),
          ];
          return candidates.flatMap((value) =>
            value !== undefined ? [{ key, value }] : [],
          );
        });
        if (new Set(values.map(({ value }) => value)).size > 1) {
          purchase.issues.push(
            'Charge, PaymentIntent, or alternative keys have conflicting integration event metadata.',
          );
          return purchase;
        }
        const match = values[0];
        if (match && picomatch.isMatch(match.value, condition.pattern)) {
          matchedOn.push(match);
        }
      }
      if (matchedOn.length === event.matchOn.length) {
        matches.push({
          applicationId: rule.applicationId,
          matchedOn,
          categoryId: event.categoryId,
        });
        break;
      }
    }
  }
  const match = matches[0];
  if (matches.length !== 1 || !match) {
    if (matches.length === 0) {
      purchase.integrationConfigHint = integrationConfigHint(
        'unmatched-event',
        applicationId,
        charge,
        intent,
      );
      purchase.issues.push(purchase.integrationConfigHint.issue);
    } else {
      purchase.issues.push(
        'Multiple integration event mappings match the payment; allocation is ambiguous.',
      );
    }
    return purchase;
  }
  purchase.lines.push({
    id: charge.id,
    productId: null,
    amount: purchase.amount,
    currency: purchase.currency,
    integration: match,
  });
  return purchase;
}

async function readPurchase(
  stripe: Stripe,
  chargeId: string,
  integrations: ResolvedIntegrationRules,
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
  if (sessions.length === 0 && Object.keys(integrations).length > 0) {
    return integrationPurchase(
      stripe,
      charge,
      paymentIntentId,
      purchase,
      integrations,
    );
  }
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
  integrations: ResolvedIntegrationRules = {},
): Promise<Movement[]> {
  const movements: Movement[] = [];
  const purchases = new Map<string, Promise<Purchase>>();
  const getPurchase = (id: string) => {
    let purchase = purchases.get(id);
    if (!purchase) {
      purchase = readPurchase(stripe, id, integrations);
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
      reportingCategory: balance.reporting_category,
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

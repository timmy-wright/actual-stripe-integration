import { type IdConfig, type IntegrationRule } from './config.js';
import { type DateRange } from './dates.js';

export type IntegrationAllocation = {
  applicationId: string;
  matchedOn: { key: string; value: string }[];
  categoryId: string;
};

export type ProductLine = {
  id: string;
  productId: string | null;
  amount: number;
  currency: string;
  integration?: IntegrationAllocation;
};

export type IntegrationConfigHint = {
  issue: string;
  paymentIntentId: string;
  reason: 'missing-integration' | 'unmatched-event';
  rule: IntegrationRule;
  needsMetadataSelection: boolean;
};

export type Purchase = {
  amount: number;
  currency: string;
  lines: ProductLine[];
  issues: string[];
  integrationConfigHint?: IntegrationConfigHint;
};

export type Movement = {
  id: string;
  sourceId: string | null;
  created: number;
  availableOn: number;
  type: string;
  reportingCategory: string;
  status: string;
  currency: string;
  amount: number;
  fee: number;
  net: number;
  purchase: Purchase | null;
};

type Entry = {
  id: string;
  accountId: string;
  categoryId: string | null;
  productId: string | null;
  lineId: string | null;
  kind: 'income' | 'refund' | 'fee' | 'transfer' | 'unresolved';
  amount: number;
  integration?: Omit<IntegrationAllocation, 'categoryId'>;
};

type PreviewMovement = Omit<Movement, 'purchase'> & {
  createdAt: string;
  availableAt: string;
  entries: Entry[];
  issues: string[];
};

type CurrencyTotal = {
  currency: string;
  gross: number;
  fees: number;
  ledgerNet: number;
  proposedNet: number;
  unresolved: number;
  unresolvedAbsolute: number;
  difference: number;
};

export type PreviewReport = {
  mode: 'preview';
  accountId: string;
  range: { from: string; to: string; timeZone: 'UTC'; endExclusive: true };
  needsReview: boolean;
  movements: PreviewMovement[];
  totals: CurrencyTotal[];
};

export function sumAmounts(values: number[]): number {
  return values.reduce((total, value) => {
    if (!Number.isSafeInteger(value) || !Number.isSafeInteger(total + value)) {
      throw new Error(
        'Monetary values and totals must be safe integers in minor units.',
      );
    }
    return total + value;
  }, 0);
}

function allocate(movement: Movement, config: IdConfig): PreviewMovement {
  const { purchase, ...ledger } = movement;
  const entries: Entry[] = [];
  const issues: string[] = [];
  const add = (
    kind: Entry['kind'],
    amount: number,
    categoryId: string | null,
    componentId = 'gross',
    line?: ProductLine,
  ) => {
    entries.push({
      id: `${movement.id}:${componentId}`,
      accountId: config.actual.accountId,
      categoryId,
      productId: line?.productId ?? null,
      lineId: line?.id ?? null,
      kind,
      amount,
      ...(line?.integration
        ? {
            integration: {
              applicationId: line.integration.applicationId,
              matchedOn: line.integration.matchedOn,
            },
          }
        : {}),
    });
  };
  const unresolved = (reason: string) => {
    issues.push(reason);
    add('unresolved', movement.amount, null);
  };

  if (sumAmounts([movement.amount, -movement.fee]) !== movement.net) {
    issues.push('Ledger net does not equal amount minus recorded fee.');
  }
  if (movement.status !== 'available') {
    issues.push(
      `Balance funds are ${movement.status}; review before importing.`,
    );
  }

  if (['payout', 'payout_failure', 'payout_cancel'].includes(movement.type)) {
    add('transfer', movement.amount, null);
  } else if (
    ['stripe_fee', 'stripe_fx_fee'].includes(movement.type) ||
    (movement.type === 'adjustment' && movement.reportingCategory === 'fee')
  ) {
    // Stripe reports application-fee refunds as adjustments. Preserve the sign
    // so refunds credit the configured fee category instead of becoming income.
    add('fee', movement.amount, config.actual.feesCategoryId);
  } else if (
    ['charge', 'payment', 'refund', 'payment_refund'].includes(movement.type)
  ) {
    const isRefund = ['refund', 'payment_refund'].includes(movement.type);
    if (!purchase || purchase.lines.length === 0) {
      unresolved(
        purchase?.issues.join('; ') ||
          'No catalogue-backed product allocation was found.',
      );
    } else {
      sumAmounts([purchase.amount]);
      const lineTotal = sumAmounts(purchase.lines.map((line) => line.amount));
      const categories = purchase.lines.map(
        (line) =>
          line.integration?.categoryId ??
          (line.productId ? config.products[line.productId] : undefined),
      );
      if (purchase.issues.length > 0) {
        unresolved(purchase.issues.join('; '));
      } else if (
        purchase.currency !== movement.currency ||
        purchase.lines.some((line) => line.currency !== movement.currency)
      ) {
        unresolved(
          'Payment and settlement currencies differ; no FX allocation was inferred.',
        );
      } else if (
        purchase.amount <= 0 ||
        lineTotal !== purchase.amount ||
        new Set(purchase.lines.map((line) => line.id)).size !==
          purchase.lines.length ||
        (!isRefund && movement.amount !== purchase.amount) ||
        (isRefund &&
          (movement.amount >= 0 || -movement.amount > purchase.amount))
      ) {
        unresolved(
          'Product lines do not unambiguously reconcile to the payment amount.',
        );
      } else if (isRefund && -movement.amount !== purchase.amount) {
        const category = categories[0];
        if (category && categories.every((value) => value === category)) {
          add('refund', movement.amount, category);
        } else {
          unresolved(
            'Partial refund spans unknown or multiple categories; item allocation is ambiguous.',
          );
        }
      } else {
        purchase.lines.forEach((line, index) => {
          const category = categories[index] ?? null;
          if (!category) {
            issues.push(
              `Unmapped Stripe product: ${line.productId ?? '(missing product ID)'}.`,
            );
          }
          add(
            category ? (isRefund ? 'refund' : 'income') : 'unresolved',
            isRefund ? -line.amount : line.amount,
            category,
            `line:${line.id}`,
            line,
          );
        });
      }
    }
  } else {
    unresolved(`Unsupported balance activity: ${movement.type}.`);
  }

  if (movement.fee !== 0) {
    add('fee', -movement.fee, config.actual.feesCategoryId, 'recorded-fee');
  }

  return {
    ...ledger,
    createdAt: new Date(movement.created * 1000).toISOString(),
    availableAt: new Date(movement.availableOn * 1000).toISOString(),
    entries,
    issues,
  };
}

export function buildPreview(
  movements: Movement[],
  config: IdConfig,
  range: DateRange,
): PreviewReport {
  const ids = new Set<string>();
  const preview = movements.map((movement) => {
    if (ids.has(movement.id)) {
      throw new Error(`Duplicate Stripe balance transaction: ${movement.id}.`);
    }
    ids.add(movement.id);
    for (const value of [movement.amount, movement.fee, movement.net]) {
      sumAmounts([value]);
    }
    if (!/^[a-z]{3}$/.test(movement.currency)) {
      throw new Error(`Invalid currency on ${movement.id}.`);
    }
    if (movement.created < range.gte || movement.created >= range.lt) {
      throw new Error(
        `Balance transaction ${movement.id} is outside the requested date range.`,
      );
    }
    return allocate(movement, config);
  });
  const currencies = [
    ...new Set(preview.map((movement) => movement.currency)),
  ].sort();
  const totals = currencies.map((currency): CurrencyTotal => {
    const matching = preview.filter(
      (movement) => movement.currency === currency,
    );
    const entries = matching.flatMap((movement) => movement.entries);
    const unresolved = entries.filter((entry) => entry.kind === 'unresolved');
    const ledgerNet = sumAmounts(matching.map((movement) => movement.net));
    const proposedNet = sumAmounts(entries.map((entry) => entry.amount));
    return {
      currency,
      gross: sumAmounts(matching.map((movement) => movement.amount)),
      fees: sumAmounts(matching.map((movement) => movement.fee)),
      ledgerNet,
      proposedNet,
      unresolved: sumAmounts(unresolved.map((entry) => entry.amount)),
      unresolvedAbsolute: sumAmounts(
        unresolved.map((entry) => Math.abs(entry.amount)),
      ),
      difference: sumAmounts([ledgerNet, -proposedNet]),
    };
  });

  return {
    mode: 'preview',
    accountId: config.actual.accountId,
    range: {
      from: range.from,
      to: range.to,
      timeZone: 'UTC',
      endExclusive: true,
    },
    needsReview:
      preview.some((movement) => movement.issues.length > 0) ||
      totals.some((total) => total.difference !== 0),
    movements: preview,
    totals,
  };
}

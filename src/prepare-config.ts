import { writeFile } from 'node:fs/promises';
import type Stripe from 'stripe';
import { Document, isMap } from 'yaml';
import { parseConfig } from './config.js';
import { listStripeProducts, type StripeProduct } from './stripe.js';

export async function prepareConfig(
  stripe: Stripe,
  output: string,
): Promise<number> {
  const products = await listStripeProducts(stripe);
  if (products.length === 0) {
    throw new Error('No Stripe products found; no configuration was written.');
  }
  products.sort(
    (left, right) =>
      left.name.localeCompare(right.name) || left.id.localeCompare(right.id),
  );
  const byName = new Map<string, StripeProduct[]>();
  for (const product of products) {
    const matches = byName.get(product.name) ?? [];
    matches.push(product);
    byName.set(product.name, matches);
  }

  const document = new Document({
    version: 3,
    actual: {
      accountName: 'replace-with-actual-account-name',
      feesCategory: {
        'actual-group': 'replace-with-actual-group-name',
        'actual-category-name': 'replace-with-actual-fees-category-name',
      },
    },
    stripe: {
      products: Object.fromEntries(
        [...byName.keys()].map((name) => [
          name,
          {
            'actual-group': 'replace-with-actual-group-name',
            'actual-category-name': 'replace-with-actual-category-name',
          },
        ]),
      ),
    },
  });
  document.commentBefore =
    ' Generated from Stripe. Replace all placeholder Actual names before use.';
  for (const [name, matches] of byName) {
    const category = document.getIn(['stripe', 'products', name], true);
    if (!isMap(category)) {
      throw new Error(
        `Cannot generate mapping for Stripe product ${JSON.stringify(name)}.`,
      );
    }
    category.commentBefore = matches
      .map((product) => ` ${product.id}${product.active ? '' : ' (archived)'}`)
      .join('\n');
  }

  const yaml = document.toString();
  parseConfig(yaml);
  await writeFile(output, yaml, { flag: 'wx', mode: 0o600 });
  return byName.size;
}

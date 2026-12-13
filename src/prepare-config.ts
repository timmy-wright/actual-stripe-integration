import { writeFile } from 'node:fs/promises';
import type Stripe from 'stripe';
import { Document, isScalar } from 'yaml';
import { parseConfig } from './config.js';

export async function prepareConfig(
  stripe: Stripe,
  output: string,
): Promise<number> {
  const products: Pick<Stripe.Product, 'id' | 'name' | 'active'>[] = [];
  for await (const product of stripe.products.list({ limit: 100 })) {
    products.push({
      id: product.id,
      name: product.name,
      active: product.active,
    });
  }
  if (products.length === 0) {
    throw new Error('No Stripe products found; no configuration was written.');
  }
  products.sort((left, right) => left.id.localeCompare(right.id));

  const document = new Document({
    version: 1,
    actual: {
      accountId: 'replace-with-actual-stripe-account-id',
      feesCategoryId: 'replace-with-actual-fees-category-id',
    },
    products: Object.fromEntries(
      products.map((product) => [
        product.id,
        'replace-with-actual-category-id',
      ]),
    ),
  });
  document.commentBefore =
    ' Generated from Stripe. Replace all placeholder Actual IDs before use.';
  for (const product of products) {
    const category = document.getIn(['products', product.id], true);
    if (!isScalar(category)) {
      throw new Error(
        `Cannot generate mapping for Stripe product ${product.id}.`,
      );
    }
    category.comment = ` ${product.name}${product.active ? '' : ' (archived)'}`;
  }

  const yaml = document.toString();
  parseConfig(yaml);
  await writeFile(output, yaml, { flag: 'wx', mode: 0o600 });
  return products.length;
}

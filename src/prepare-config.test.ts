import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getProductMappings, parseConfig } from './config.js';
import { prepareConfig } from './prepare-config.js';
import { createStripeFixture, page } from './test/stripe-fixture.js';

const cleanups: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

async function outputFile() {
  const directory = await mkdtemp(join(tmpdir(), 'actual-stripe-config-'));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  return { directory, path: join(directory, 'config.yaml') };
}

async function fixture(respond: Parameters<typeof createStripeFixture>[0]) {
  const server = await createStripeFixture(respond);
  cleanups.push(server.close);
  return server;
}

describe('prepare-config', () => {
  it('creates qualified name-based YAML for every product page, safely encoding product names', async () => {
    const output = await outputFile();
    const server = await fixture((url) => {
      if (url.pathname !== '/v1/products') {
        return {
          status: 404,
          body: { error: { message: 'Unexpected fixture route' } },
        };
      }
      return {
        body: url.searchParams.has('starting_after')
          ? page(
              [
                {
                  id: 'prod_archived',
                  object: 'product',
                  active: false,
                  name: 'Conference\nversion: 999\nproducts: {}',
                },
              ],
              url.pathname,
            )
          : page(
              [
                {
                  id: 'prod_member',
                  object: 'product',
                  active: true,
                  name: 'Annual membership',
                },
              ],
              url.pathname,
              true,
            ),
      };
    });

    expect(await prepareConfig(server.stripe, output.path)).toBe(2);
    const yaml = await readFile(output.path, 'utf8');
    expect(parseConfig(yaml)).toEqual({
      version: 3,
      actual: {
        accountName: 'replace-with-actual-account-name',
        feesCategory: {
          'actual-group': 'replace-with-actual-group-name',
          'actual-category-name': 'replace-with-actual-fees-category-name',
        },
      },
      stripe: {
        products: {
          'Conference\nversion: 999\nproducts: {}': {
            'actual-group': 'replace-with-actual-group-name',
            'actual-category-name': 'replace-with-actual-category-name',
          },
          'Annual membership': {
            'actual-group': 'replace-with-actual-group-name',
            'actual-category-name': 'replace-with-actual-category-name',
          },
        },
      },
    });
    expect(yaml).toContain('prod_member');
    expect(yaml).toContain('prod_archived');
    expect(yaml).toContain(' (archived)');
    expect(
      server.requests.some(
        (url) => url.searchParams.get('starting_after') === 'prod_member',
      ),
    ).toBe(true);
    expect(
      server.requests.every((url) => !url.searchParams.has('active')),
    ).toBe(true);
  });

  it('groups Stripe products sharing a name into one mapping and retains their IDs in comments', async () => {
    const output = await outputFile();
    const server = await fixture((url) => ({
      body: page(
        [
          {
            id: 'prod_old',
            object: 'product',
            active: false,
            name: 'Membership',
          },
          {
            id: 'prod_new',
            object: 'product',
            active: true,
            name: 'Membership',
          },
        ],
        url.pathname,
      ),
    }));
    expect(await prepareConfig(server.stripe, output.path)).toBe(1);
    const yaml = await readFile(output.path, 'utf8');
    expect(Object.keys(getProductMappings(parseConfig(yaml)))).toEqual([
      'Membership',
    ]);
    expect(yaml).toContain('prod_old');
    expect(yaml).toContain('prod_new');
    expect(yaml).toContain('(archived)');
  });

  it('refuses to overwrite existing configuration', async () => {
    const output = await outputFile();
    await writeFile(output.path, 'existing user configuration\n');
    const server = await fixture((url) => ({
      body: page(
        [
          {
            id: 'prod_member',
            object: 'product',
            active: true,
            name: 'Membership',
          },
        ],
        url.pathname,
      ),
    }));
    await expect(prepareConfig(server.stripe, output.path)).rejects.toThrow(
      /exist|overwrite/i,
    );
    expect(await readFile(output.path, 'utf8')).toBe(
      'existing user configuration\n',
    );
  });

  it('does not create an invalid empty configuration when Stripe has no products', async () => {
    const output = await outputFile();
    const server = await fixture((url) => ({ body: page([], url.pathname) }));
    await expect(prepareConfig(server.stripe, output.path)).rejects.toThrow(
      /no.*products/i,
    );
    expect(await readdir(output.directory)).toEqual([]);
  });

  it('does not create a partial configuration when a later Stripe page fails', async () => {
    const output = await outputFile();
    const server = await fixture((url) =>
      url.searchParams.has('starting_after')
        ? {
            status: 403,
            body: {
              error: {
                type: 'invalid_request_error',
                message: 'Synthetic permission failure',
              },
            },
          }
        : {
            body: page(
              [
                {
                  id: 'prod_member',
                  object: 'product',
                  active: true,
                  name: 'Membership',
                },
              ],
              url.pathname,
              true,
            ),
          },
    );
    await expect(prepareConfig(server.stripe, output.path)).rejects.toThrow();
    expect(await readdir(output.directory)).toEqual([]);
  });
});

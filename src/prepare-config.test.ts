import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseConfig } from './config.js';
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
  it('creates valid YAML for every product page, including archived products and safe name comments', async () => {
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
      version: 1,
      actual: {
        accountId: 'replace-with-actual-stripe-account-id',
        feesCategoryId: 'replace-with-actual-fees-category-id',
      },
      products: {
        prod_archived: 'replace-with-actual-category-id',
        prod_member: 'replace-with-actual-category-id',
      },
    });
    expect(yaml).toContain('# Annual membership');
    expect(yaml).toContain('# Conference');
    expect(yaml).toContain('version: 999');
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

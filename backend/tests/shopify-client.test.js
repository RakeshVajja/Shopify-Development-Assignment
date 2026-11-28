import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TokenManager } from '../src/services/shopifyAuth.js';
import { ShopifyClient, assertNoUserErrors } from '../src/services/shopifyClient.js';
import { ShopifyApiError } from '../src/utils/errors.js';

const creds = { clientId: 'id', clientSecret: 'super-secret' };
const jsonRes = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

function tokenFetch(counter, expiresIn = 86399) {
  return async () => {
    counter.n++;
    return jsonRes(200, { access_token: `tok_${counter.n}`, scope: 'read_products', expires_in: expiresIn });
  };
}

test('TokenManager caches the token and refreshes when close to expiry', async () => {
  const counter = { n: 0 };
  let now = 1_000_000;
  const tm = new TokenManager({ shopDomain: 's.myshopify.com', credentials: creds, fetchImpl: tokenFetch(counter), now: () => now });
  assert.equal(await tm.getToken(), 'tok_1');
  assert.equal(await tm.getToken(), 'tok_1');
  assert.equal(counter.n, 1, 'second call served from cache');

  now += (86399 - 4 * 60) * 1000; // 4 minutes before expiry -> inside 5 min margin
  assert.equal(await tm.getToken(), 'tok_2');
  assert.equal(counter.n, 2);
  assert.deepEqual(tm.status().grantedScopes, ['read_products']);
});

test('TokenManager shares one in-flight request between concurrent callers', async () => {
  const counter = { n: 0 };
  const tm = new TokenManager({ shopDomain: 's.myshopify.com', credentials: creds, fetchImpl: tokenFetch(counter) });
  const tokens = await Promise.all([tm.getToken(), tm.getToken(), tm.getToken()]);
  assert.deepEqual(tokens, ['tok_1', 'tok_1', 'tok_1']);
  assert.equal(counter.n, 1);
});

test('TokenManager error does not leak the client secret', async () => {
  const tm = new TokenManager({ shopDomain: 's.myshopify.com', credentials: creds, fetchImpl: async () => jsonRes(400, { error: 'invalid_client super-secret' }) });
  await assert.rejects(tm.getToken(), (err) => err instanceof ShopifyApiError && err.kind === 'AUTH' && !err.message.includes('super-secret'));
});

function clientWith(responses, { tokenCounter = { n: 0 } } = {}) {
  const sent = [];
  const fetchImpl = async (url, init) => {
    if (String(url).includes('/oauth/')) return tokenFetch(tokenCounter)();
    sent.push(JSON.parse(init.body));
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return next;
  };
  const tm = new TokenManager({ shopDomain: 's.myshopify.com', credentials: creds, fetchImpl });
  const sleeps = [];
  const client = new ShopifyClient({ shopDomain: 's.myshopify.com', apiVersion: '2026-10', tokenManager: tm, fetchImpl, sleepImpl: async (ms) => sleeps.push(ms) });
  return { client, sent, sleeps, tokenCounter };
}

test('ShopifyClient uses the explicit API version endpoint', () => {
  const { client } = clientWith([]);
  assert.equal(client.endpoint, 'https://s.myshopify.com/admin/api/2026-10/graphql.json');
});

test('retries GraphQL THROTTLED using the cost extension, then succeeds', async () => {
  const throttled = jsonRes(200, {
    errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED' } }],
    extensions: { cost: { requestedQueryCost: 300, throttleStatus: { maximumAvailable: 2000, currentlyAvailable: 100, restoreRate: 100 } } },
  });
  const { client, sleeps } = clientWith([throttled, jsonRes(200, { data: { shop: { name: 'X' } } })]);
  const data = await client.graphql('{ shop { name } }');
  assert.equal(data.shop.name, 'X');
  assert.equal(sleeps.length, 1);
  assert.equal(sleeps[0], 2100, 'waits (300-100)/100 s + 100ms');
});

test('retries HTTP 429 honoring Retry-After, even for mutations', async () => {
  const { client, sleeps } = clientWith([jsonRes(429, {}, { 'Retry-After': '2' }), jsonRes(200, { data: { ok: true } })]);
  await client.graphql('mutation X { a }');
  assert.deepEqual(sleeps, [2000]);
});

test('gives up after max attempts when still throttled', async () => {
  const t = () => jsonRes(429, {});
  const { client } = clientWith([t(), t(), t(), t()]);
  await assert.rejects(client.graphql('{ shop { name } }'), (e) => e.kind === 'THROTTLED' && e.httpStatus === 503);
});

test('retries network errors for queries but NOT for non-idempotent mutations', async () => {
  const q = clientWith([new TypeError('fetch failed'), jsonRes(200, { data: { ok: 1 } })]);
  assert.deepEqual(await q.client.graphql('{ shop { name } }'), { ok: 1 });

  const m = clientWith([new TypeError('fetch failed'), jsonRes(200, { data: { ok: 1 } })]);
  await assert.rejects(m.client.graphql('mutation Create { productCreate { id } }'), (e) => e.kind === 'NETWORK');
  assert.equal(m.sent.length, 1, 'mutation sent exactly once');

  const idem = clientWith([new TypeError('fetch failed'), jsonRes(200, { data: { ok: 1 } })]);
  assert.deepEqual(await idem.client.graphql('mutation Set { x }', {}, { idempotent: true }), { ok: 1 });
});

test('re-authenticates once on HTTP 401', async () => {
  const tokenCounter = { n: 0 };
  const { client } = clientWith([jsonRes(401, {}), jsonRes(200, { data: { ok: 1 } })], { tokenCounter });
  await client.graphql('{ shop { name } }');
  assert.equal(tokenCounter.n, 2);
});

test('top-level GraphQL errors become GRAPHQL ShopifyApiError (502)', async () => {
  const { client } = clientWith([jsonRes(200, { errors: [{ message: 'Field x does not exist', extensions: { code: 'undefinedField' } }] })]);
  await assert.rejects(client.graphql('{ x }'), (e) => e.kind === 'GRAPHQL' && e.httpStatus === 502 && /does not exist/.test(e.message));
});

test('assertNoUserErrors converts userErrors to a 422 error', () => {
  assert.throws(
    () => assertNoUserErrors({ userErrors: [{ field: ['title'], message: "Title can't be blank" }] }, 'productCreate'),
    (e) => e.kind === 'USER_ERRORS' && e.httpStatus === 422 && e.details[0].message === "Title can't be blank",
  );
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/database/db.js';
import { ActorResolver } from '../src/webhooks/actor.js';

// Event shapes below mirror what the live 2026-10 API returned on the dev store.
function resolverWith(events, { enableEvents = true } = {}) {
  const db = openDatabase(':memory:');
  db.prepare(`INSERT INTO stores (id, store_name, shop_domain, token_reference, created_at, updated_at) VALUES (1,'s','s.myshopify.com','env:X','t','t')`).run();
  const registry = { clientFor: () => ({ graphql: async () => ({ node: { events: { nodes: events } } }) }) };
  return new ActorResolver({ db, registry, enableEvents });
}
const store = { id: 1, shop_domain: 's.myshopify.com' };
const at = '2026-11-28T07:19:39.576Z';
const args = (action) => ({ store, resourceType: 'COLLECTION', resourceId: '9', resourceGid: 'gid://shopify/Collection/9', action, eventTimeUtc: at });

test('Admin user action (attributeToUser + attributeToApp "Shopify Web") -> STAFF, not APP', async () => {
  const r = resolverWith([{ id: 'e1', action: 'create', createdAt: '2026-11-28T07:19:39Z', attributeToApp: true, attributeToUser: true, appTitle: 'Shopify Web', author: 'Jane Staff', message: 'Jane Staff created a new collection: <a href="x">C</a>.' }]);
  const a = await r.resolve(args('CREATED'));
  assert.equal(a.actorType, 'STAFF');
  assert.equal(a.actorName, 'Jane Staff');
  assert.equal(a.actorId, null);
  assert.match(a.note, /via Shopify Web/);
  assert.ok(!a.note.includes('<a'), 'HTML stripped from event message');
});

test('App-created resource -> APP with appTitle', async () => {
  const r = resolverWith([{ id: 'e2', action: 'create', createdAt: '2026-11-28T07:19:39Z', attributeToApp: true, attributeToUser: false, appTitle: 'MCaffeine Assignment Backend', author: 'MCaffeine Assignment Backend', message: 'created' }]);
  const a = await r.resolve(args('CREATED'));
  assert.equal(a.actorType, 'APP');
  assert.equal(a.actorName, 'MCaffeine Assignment Backend');
});

test('no matching event (e.g. updates, which Shopify does not log as Events) -> UNKNOWN', async () => {
  const r = resolverWith([{ id: 'e3', action: 'create', createdAt: '2026-11-28T07:19:39Z', attributeToApp: true, attributeToUser: false, appTitle: 'X', message: 'created' }]);
  const a = await r.resolve(args('UPDATED'));
  assert.equal(a.actorType, 'UNKNOWN');
  assert.equal(a.actorName, null);
});

test('event outside the time window is ignored', async () => {
  const r = resolverWith([{ id: 'e4', action: 'create', createdAt: '2026-11-28T06:00:00Z', attributeToApp: false, attributeToUser: true, author: 'Old', message: 'old' }]);
  assert.equal((await r.resolve(args('CREATED'))).actorType, 'UNKNOWN');
});

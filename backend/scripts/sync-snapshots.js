/**
 * Take baseline snapshots of all products and collections so the first
 * webhook after connecting can already show before/after values.
 *   npm run snapshots:sync
 */
import { scriptContext, fail } from './_context.js';
import { syncSnapshots } from '../src/services/snapshotService.js';

try {
  const { db, client, store } = await scriptContext();
  const counts = await syncSnapshots({ db, client, store });
  console.log('✔ Baseline snapshots stored:', counts);
} catch (err) {
  fail(err);
}

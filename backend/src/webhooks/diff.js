/**
 * Field-level diff between two canonical snapshots.
 *
 * Nested objects are flattened to dotted paths, e.g.
 *   variants.4412345.price
 * Arrays (tags, rules) are compared as whole values.
 * A path present on only one side is reported with `null` on the other side
 * (variant added / removed).
 */

function flatten(obj, prefix = '', out = {}) {
  for (const [key, value] of Object.entries(obj ?? {})) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) flatten(value, path, out);
    else out[path] = value;
  }
  return out;
}

const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

export function diffSnapshots(previous, current) {
  const before = flatten(previous);
  const after = flatten(current);
  const paths = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();

  const changedFields = [];
  const previousValues = {};
  const updatedValues = {};
  for (const path of paths) {
    if (!same(before[path], after[path])) {
      changedFields.push(path);
      previousValues[path] = before[path] ?? null;
      updatedValues[path] = after[path] ?? null;
    }
  }
  return { changedFields, previousValues, updatedValues };
}

/** Human-readable label for a flattened path, using variant titles where known. */
export function labelForPath(path, snapshot) {
  const m = /^variants\.(\d+)\.(.+)$/.exec(path);
  if (m) {
    const title = snapshot?.variants?.[m[1]]?.title;
    return `variant "${title ?? m[1]}" ${m[2].replace(/_/g, ' ')}`;
  }
  return path.replace(/_/g, ' ');
}

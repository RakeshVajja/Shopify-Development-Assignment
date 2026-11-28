/**
 * Read side of the Master Logs: filtering, pagination, detail, summary, CSV.
 * Every query is scoped by the caller's allowed store ids (tenant isolation).
 */
import { plain, plainAll, parseJson } from '../database/db.js';
import { Validator } from '../utils/validate.js';
import { toUtcIso, formatIst } from '../utils/time.js';
import { notFound } from '../utils/errors.js';

export const CATEGORIES = ['PRODUCTS', 'COLLECTIONS', 'THEMES_CODE'];
export const ACTIONS = ['CREATED', 'UPDATED', 'DELETED', 'DEPLOYED'];
export const ACTOR_TYPES = ['STAFF', 'STORE_OWNER', 'COLLABORATOR', 'APP', 'API_INTEGRATION', 'DEPLOYMENT_SYSTEM', 'UNKNOWN'];
const MAX_EXPORT_ROWS = 10_000;

const LIST_COLUMNS = `a.id, a.store_id, s.store_name, s.shop_domain, a.source_event_id, a.category, a.resource_type, a.resource_id,
  a.resource_gid, a.resource_name, a.action, a.description, a.actor_id, a.actor_name, a.actor_type, a.actor_source, a.actor_note,
  a.source, a.change_basis, a.changed_fields, a.is_simulated, a.event_timestamp_utc, a.event_time_source, a.received_at_utc`;

function hydrate(row) {
  if (!row) return row;
  const r = { ...row };
  r.changed_fields = parseJson(r.changed_fields);
  if ('previous_values' in r) r.previous_values = parseJson(r.previous_values);
  if ('updated_values' in r) r.updated_values = parseJson(r.updated_values);
  r.is_simulated = Boolean(r.is_simulated);
  // Delay between the event and our ingestion – makes late deliveries visible.
  r.ingestion_delay_ms = Date.parse(r.received_at_utc) - Date.parse(r.event_timestamp_utc);
  return r;
}

export class ActivityService {
  constructor({ db }) {
    this.db = db;
  }

  /** Build WHERE clause from validated filters + access scope. */
  buildFilter(query, access) {
    const v = new Validator(query);
    v.oneOf('category', query.category, CATEGORIES);
    v.oneOf('action', query.action, ACTIONS);
    v.oneOf('actorType', query.actorType, ACTOR_TYPES);
    const from = query.from ? toUtcIso(query.from) : null;
    const to = query.to ? toUtcIso(query.to) : null;
    if (query.from && !from) v.error('from', 'must be an ISO-8601 timestamp');
    if (query.to && !to) v.error('to', 'must be an ISO-8601 timestamp');
    if (query.storeId !== undefined && query.storeId !== '' && !/^\d+$/.test(String(query.storeId))) v.error('storeId', 'must be a numeric store id');
    v.string('q', query.q, { max: 200 });
    v.throwIfInvalid();

    const where = [];
    const params = [];
    if (!access.allStores) {
      if (access.storeIds.length === 0) where.push('1 = 0');
      else {
        where.push(`a.store_id IN (${access.storeIds.map(() => '?').join(',')})`);
        params.push(...access.storeIds);
      }
    }
    if (query.storeId) {
      where.push('a.store_id = ?');
      params.push(Number(query.storeId));
    }
    if (query.category) {
      where.push('a.category = ?');
      params.push(query.category);
    }
    if (query.action) {
      where.push('a.action = ?');
      params.push(query.action);
    }
    if (query.actorType) {
      where.push('a.actor_type = ?');
      params.push(query.actorType);
    }
    if (from) {
      where.push('a.event_timestamp_utc >= ?');
      params.push(from);
    }
    if (to) {
      where.push('a.event_timestamp_utc <= ?');
      params.push(to);
    }
    if (query.q) {
      // Search by resource name, resource ID / GID or description.
      const like = `%${String(query.q).replace(/[%_\\]/g, '\\$&')}%`;
      where.push(`(a.resource_name LIKE ? ESCAPE '\\' OR a.resource_id = ? OR a.resource_gid = ? OR a.description LIKE ? ESCAPE '\\')`);
      params.push(like, String(query.q).trim(), String(query.q).trim(), like);
    }
    return { sql: where.length ? `WHERE ${where.join(' AND ')}` : '', params };
  }

  list(query, access) {
    const page = Math.max(1, Number.parseInt(query.page ?? '1', 10) || 1);
    const pageSize = Math.min(100, Math.max(1, Number.parseInt(query.pageSize ?? '25', 10) || 25));
    const { sql, params } = this.buildFilter(query, access);

    const total = this.db.prepare(`SELECT COUNT(*) AS n FROM activities a ${sql}`).get(...params).n;
    const rows = this.db
      .prepare(
        `SELECT ${LIST_COLUMNS} FROM activities a JOIN stores s ON s.id = a.store_id ${sql}
         ORDER BY a.event_timestamp_utc DESC, a.id DESC LIMIT ? OFFSET ?`,
      )
      .all(...params, pageSize, (page - 1) * pageSize);

    return {
      data: rows.map(hydrate),
      pagination: { page, pageSize, total, totalPages: Math.max(1, Math.ceil(total / pageSize)) },
    };
  }

  get(id, access) {
    const row = plain(
      this.db
        .prepare(
          `SELECT ${LIST_COLUMNS}, a.previous_values, a.updated_values, a.delivery_id,
                  d.topic AS delivery_topic, d.delivery_id AS webhook_delivery_id, d.event_id AS shopify_event_id,
                  d.triggered_at_utc, d.processing_status, d.retry_count, d.api_version
           FROM activities a JOIN stores s ON s.id = a.store_id
           LEFT JOIN webhook_deliveries d ON d.id = a.delivery_id
           WHERE a.id = ?`,
        )
        .get(id),
    );
    if (!row || (!access.allStores && !access.storeIds.includes(row.store_id))) throw notFound('Activity not found');
    return hydrate(row);
  }

  summary(query, access) {
    const { sql, params } = this.buildFilter(query, access);
    const agg = this.db
      .prepare(
        `SELECT COUNT(*) AS total,
           SUM(a.category = 'PRODUCTS') AS products,
           SUM(a.category = 'COLLECTIONS') AS collections,
           SUM(a.category = 'THEMES_CODE') AS themes_code,
           SUM(a.actor_type = 'UNKNOWN') AS unknown_actors,
           SUM(a.change_basis = 'SNAPSHOT_DIFF' AND a.changed_fields IS NOT NULL AND a.changed_fields <> '[]') AS with_diff,
           SUM(a.is_simulated = 1) AS simulated,
           MAX(a.event_timestamp_utc) AS latest_event_utc
         FROM activities a ${sql}`,
      )
      .get(...params);

    const storeScope = access.allStores ? '' : `WHERE store_id IN (${access.storeIds.map(() => '?').join(',') || 'NULL'})`;
    const deliveries = plainAll(
      this.db
        .prepare(`SELECT processing_status, COUNT(*) AS n FROM webhook_deliveries ${storeScope} GROUP BY processing_status`)
        .all(...(access.allStores ? [] : access.storeIds)),
    );
    const out = {};
    for (const [k, v] of Object.entries(agg)) out[k] = v ?? (k === 'latest_event_utc' ? null : 0);
    out.deliveries = Object.fromEntries(deliveries.map((d) => [d.processing_status, d.n]));
    return out;
  }

  exportCsv(query, access) {
    const { sql, params } = this.buildFilter(query, access);
    const rows = this.db
      .prepare(
        `SELECT ${LIST_COLUMNS}, a.previous_values, a.updated_values FROM activities a JOIN stores s ON s.id = a.store_id ${sql}
         ORDER BY a.event_timestamp_utc DESC, a.id DESC LIMIT ${MAX_EXPORT_ROWS}`,
      )
      .all(...params)
      .map(hydrate);

    const header = [
      'activity_id', 'event_time_ist', 'event_time_utc', 'received_at_utc', 'store_name', 'shop_domain', 'category', 'action',
      'resource_type', 'resource_id', 'resource_name', 'actor_type', 'actor_name', 'actor_source', 'source', 'simulated',
      'change_basis', 'changed_fields', 'previous_values', 'updated_values', 'description',
    ];
    const lines = [header.join(',')];
    for (const r of rows) {
      lines.push(
        [
          r.id, formatIst(r.event_timestamp_utc), r.event_timestamp_utc, r.received_at_utc, r.store_name, r.shop_domain, r.category, r.action,
          r.resource_type, r.resource_id, r.resource_name, r.actor_type, r.actor_name ?? 'Unknown / not supplied by event source', r.actor_source,
          r.source, r.is_simulated, r.change_basis, JSON.stringify(r.changed_fields ?? []), JSON.stringify(r.previous_values),
          JSON.stringify(r.updated_values), r.description,
        ]
          .map(csvCell)
          .join(','),
      );
    }
    return { csv: lines.join('\r\n') + '\r\n', count: rows.length, truncated: rows.length === MAX_EXPORT_ROWS };
  }

  deliveries(query, access) {
    const pageSize = Math.min(100, Math.max(1, Number.parseInt(query.pageSize ?? '25', 10) || 25));
    const where = [];
    const params = [];
    if (!access.allStores) {
      where.push(`d.store_id IN (${access.storeIds.map(() => '?').join(',') || 'NULL'})`);
      params.push(...access.storeIds);
    }
    if (query.status) {
      where.push('d.processing_status = ?');
      params.push(String(query.status).toUpperCase());
    }
    const sql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    return plainAll(
      this.db
        .prepare(
          `SELECT d.id, d.store_id, s.shop_domain, d.source, d.delivery_id, d.event_id, d.topic, d.api_version, d.triggered_at_utc,
                  d.received_at, d.processed_at, d.processing_status, d.retry_count, d.error_summary
           FROM webhook_deliveries d JOIN stores s ON s.id = d.store_id ${sql}
           ORDER BY d.id DESC LIMIT ?`,
        )
        .all(...params, pageSize),
    );
  }
}

function csvCell(value) {
  if (value === null || value === undefined) return '';
  let s = String(value);
  // Neutralize spreadsheet formula injection.
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

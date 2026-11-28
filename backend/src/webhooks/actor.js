/**
 * Actor attribution.
 *
 * Shopify resource webhooks (products/update, collections/*) do NOT say who
 * made the change. We only attribute an actor when a source actually tells us:
 *
 *  1. APP_INSTRUMENTATION – this backend recorded that IT performed a mutation
 *     on the same resource shortly before the event (custom app instrumentation).
 *  2. SHOPIFY_EVENTS – the resource's Shopify Events (HasEvents.events) contain a
 *     matching event close to the webhook time; BasicEvent exposes
 *     attributeToApp/appTitle and attributeToUser/author. `author` is a display
 *     string, not a stable staff ID, and does not distinguish owner / staff /
 *     collaborator.
 *  3. Otherwise -> UNKNOWN (never "store owner" by assumption).
 */
import { logger } from '../utils/logger.js';

export const UNKNOWN_ACTOR = Object.freeze({ actorId: null, actorName: null, actorType: 'UNKNOWN', actorSource: 'NONE', note: 'Not supplied by event source' });

const INSTRUMENTATION_WINDOW_BEFORE_MS = 2 * 60 * 1000;
const INSTRUMENTATION_WINDOW_AFTER_MS = 15 * 1000;
const EVENTS_MATCH_WINDOW_MS = 2 * 60 * 1000;

const RESOURCE_EVENTS_QUERY = /* GraphQL */ `
  query ResourceEvents($id: ID!) {
    node(id: $id) {
      ... on HasEvents {
        events(first: 15, sortKey: CREATED_AT, reverse: true) {
          nodes {
            id
            action
            createdAt
            message
            appTitle
            attributeToApp
            attributeToUser
            ... on BasicEvent { author }
          }
        }
      }
    }
  }
`;

/** Event.message is a FormattedString containing HTML links; keep plain text only. */
const stripHtml = (s) => String(s ?? '').replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');

const ACTION_TO_EVENT ={ CREATED: ['create'], UPDATED: ['update', 'published', 'unpublished'], DELETED: ['destroy'] };

export class ActorResolver {
  constructor({ db, registry, enableEvents = true, appName = 'MCaffeine Assignment Backend' }) {
    this.db = db;
    this.registry = registry;
    this.enableEvents = enableEvents;
    this.appName = appName;
    this.eventsUnavailable = new Set(); // store ids where the Events lookup is denied
  }

  async resolve({ store, resourceType, resourceId, resourceGid, action, eventTimeUtc }) {
    const eventMs = Date.parse(eventTimeUtc);

    // 1) Our own API call log.
    const own = this.db
      .prepare(
        `SELECT operation, performed_at FROM app_mutations
         WHERE store_id = ? AND resource_type = ? AND resource_id = ? AND performed_at BETWEEN ? AND ?
         ORDER BY performed_at DESC LIMIT 1`,
      )
      .get(
        store.id,
        resourceType,
        String(resourceId),
        new Date(eventMs - INSTRUMENTATION_WINDOW_BEFORE_MS).toISOString(),
        new Date(eventMs + INSTRUMENTATION_WINDOW_AFTER_MS).toISOString(),
      );
    if (own) {
      return {
        actorId: `app:${this.appName}`,
        actorName: this.appName,
        actorType: 'APP',
        actorSource: 'APP_INSTRUMENTATION',
        note: `This backend called ${own.operation} at ${own.performed_at} (correlated by resource and time window).`,
      };
    }

    // 2) Shopify Events for the resource.
    if (this.enableEvents && resourceGid && !this.eventsUnavailable.has(store.id)) {
      try {
        const data = await this.registry.clientFor(store).graphql(RESOURCE_EVENTS_QUERY, { id: resourceGid });
        const events = data?.node?.events?.nodes ?? [];
        const wanted = ACTION_TO_EVENT[action] ?? [];
        const match = events.find(
          (e) => wanted.includes(e.action) && Math.abs(Date.parse(e.createdAt) - eventMs) <= EVENTS_MATCH_WINDOW_MS,
        );
        const message = stripHtml(match?.message);
        // Verified live: Admin actions arrive with attributeToUser=true AND
        // attributeToApp=true (appTitle "Shopify Web" = the surface used), so
        // the human flag must be checked first.
        if (match?.attributeToUser) {
          return {
            actorId: null, // Shopify Events expose no stable staff user ID
            actorName: match.author ?? null,
            actorType: 'STAFF',
            actorSource: 'SHOPIFY_EVENTS',
            note: `Shopify Event ${match.id}${match.appTitle ? ` via ${match.appTitle}` : ''}: "${message}". Admin user; owner/staff/collaborator not distinguishable from this source.`,
          };
        }
        if (match?.attributeToApp) {
          return {
            actorId: match.appTitle ? `app:${match.appTitle}` : null,
            actorName: match.appTitle ?? null,
            actorType: 'APP',
            actorSource: 'SHOPIFY_EVENTS',
            note: `Shopify Event ${match.id}: "${message}"`,
          };
        }
      } catch (err) {
        if (/access denied|not approved|scope/i.test(err.message)) this.eventsUnavailable.add(store.id);
        logger.warn('Shopify Events lookup failed; actor left unknown', { shop: store.shop_domain, reason: err.message });
      }
    }

    return { ...UNKNOWN_ACTOR };
  }
}

/**
 * Part 1.2 – create metafield definitions and populate them.
 *   product    custom.skin_type         single_line_text_field  -> "Oily" on Coffee Face Wash
 *   collection custom.collection_label  single_line_text_field  -> "Bestsellers" on a "Bestsellers" collection
 * Idempotent: existing definitions (TAKEN) and collections are reused.
 *   npm run metafields:setup
 *
 * The same can be done in Shopify Admin: Settings → Custom data → Products / Collections → Add definition.
 */
import { scriptContext, fail } from './_context.js';
import { assertNoUserErrors } from '../src/services/shopifyClient.js';

const DEFINITIONS = [
  { ownerType: 'PRODUCT', namespace: 'custom', key: 'skin_type', name: 'Skin type', description: 'Skin type the product is formulated for (shown as a badge on listing cards)' },
  { ownerType: 'COLLECTION', namespace: 'custom', key: 'collection_label', name: 'Collection label', description: 'Short label shown as a badge on collection cards' },
];

const DEFINE = `mutation Define($definition: MetafieldDefinitionInput!) {
  metafieldDefinitionCreate(definition: $definition) {
    createdDefinition { id namespace key ownerType }
    userErrors { field message code }
  }
}`;
const SET = `mutation SetMetafields($metafields: [MetafieldsSetInput!]!) {
  metafieldsSet(metafields: $metafields) {
    metafields { id namespace key value owner { ... on Product { title } ... on Collection { title } } }
    userErrors { field message code }
  }
}`;

try {
  const { client } = await scriptContext();

  for (const d of DEFINITIONS) {
    const res = (await client.graphql(DEFINE, { definition: { ...d, type: 'single_line_text_field' } })).metafieldDefinitionCreate;
    if (res.userErrors.some((e) => e.code === 'TAKEN')) console.log(`• Definition ${d.ownerType} ${d.namespace}.${d.key} already exists`);
    else console.log('✔ Created definition', assertNoUserErrors(res, 'metafieldDefinitionCreate').createdDefinition);
  }

  // Only ACTIVE catalogue products (excludes draft API-test products).
  const { products } = await client.graphql(`{ products(first: 50, query: "status:active AND vendor:MCaffeine") { nodes { id title } } }`);
  const faceWash = products.nodes.find((p) => /face wash/i.test(p.title));
  if (!faceWash) throw new Error('Could not find the "Coffee Face Wash" product to populate');

  let { collections } = await client.graphql(`{ collections(first: 5, query: "title:Bestsellers") { nodes { id title } } }`);
  let collection = collections.nodes.find((c) => c.title === 'Bestsellers');
  if (!collection) {
    const created = assertNoUserErrors(
      (await client.graphql(
        `mutation C($input: CollectionInput!) { collectionCreate(input: $input) { collection { id title } userErrors { field message } } }`,
        { input: { title: 'Bestsellers', descriptionHtml: '<p>Our most-loved coffee care essentials.</p>', products: products.nodes.map((p) => p.id) } },
      )).collectionCreate,
      'collectionCreate',
    );
    collection = created.collection;
    console.log('✔ Created collection', collection.title, collection.id, '(publish it to the Online Store in Admin to show it on the storefront)');
  }

  const set = assertNoUserErrors(
    (await client.graphql(SET, {
      metafields: [
        { ownerId: faceWash.id, namespace: 'custom', key: 'skin_type', type: 'single_line_text_field', value: 'Oily' },
        { ownerId: collection.id, namespace: 'custom', key: 'collection_label', type: 'single_line_text_field', value: 'Bestsellers' },
      ],
    })).metafieldsSet,
    'metafieldsSet',
  );
  for (const m of set.metafields) console.log(`✔ ${m.owner.title}: ${m.namespace}.${m.key} = ${m.value}`);
} catch (err) {
  fail(err);
}

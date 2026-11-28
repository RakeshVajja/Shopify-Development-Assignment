# Part 1: theme section, Admin configuration and storefront notes

## Files
| File | Purpose |
|---|---|
| `theme/sections/multipurpose-listing.liquid` | Section markup, Liquid data resolution, `{% schema %}` |
| `theme/snippets/multipurpose-listing-card.liquid` | One card snippet for product / collection / article / page |
| `theme/assets/multipurpose-listing.css` | Styles, all prefixed `.mpl` and driven by per-instance CSS variables |
| `theme/assets/multipurpose-listing.js` | `<multipurpose-listing>` custom element (vanilla JS) |
| `theme/sections/mcaffeine-hero.liquid` + `theme/assets/mcaffeine-hero.css` + `theme/assets/mcaffeine-hero-bg(-1200).jpg` | Extra (not required by the brief): branded homepage hero replacing Horizon's generic placeholder banner. Full-bleed lifestyle photo (hands holding roasted coffee beans) with a coffee-toned shade behind the copy. On desktop the photo fills the right ~64% beside a solid brown text panel; on mobile the text sits over a bottom shade. An `image_picker` lets the merchant swap in their own photo; the bundled 2400px/1200px JPEGs are the default (`srcset`). Heading is an `h2` because Horizon already outputs the home-page `h1`. Photo: "Coffee beans on person's hands" by Nathan Dumlao, [Unsplash](https://unsplash.com/photos/coffee-beans-on-persons-hands-edyXD3o5rYw), Unsplash License (free commercial use, no attribution required; credited here anyway). |
| `theme/blocks/metafield-badge.liquid` | Theme block (for theme-block themes like Horizon) that shows "Label: value" only when the value exists. Added to the product template's details with its value connected as a **dynamic source** to `{{ closest.product.metafields.custom.skin_type.value }}`, so Coffee Face Wash shows "Skin type: Oily" and other products show nothing. |
| `theme/templates/page.multipurpose-demo.json` | Example JSON template with four instances (one per content type) |
| `theme/templates/product.skin-type-demo.json` | Alternate product template: Horizon's product page plus a Multipurpose listing whose **Heading is a dynamic source** bound to `product.metafields.custom.skin_type`. Preview with `/products/<handle>?view=skin-type-demo`. |
| `theme/templates/collection.label-demo.json` | Alternate collection template: Horizon's collection page plus a Multipurpose listing whose **Heading is a dynamic source** bound to `collection.metafields.custom.collection_label`. Preview with `/collections/<handle>?view=label-demo`. |

The two `*-demo.json` templates reuse Horizon's own page sections (`product-information`, `main-collection`, …), so they are meant to be installed into a Horizon theme together with the files above. A local CSS/JS test harness (`theme/dev-harness/`) was used during development; it is gitignored and not part of the submission.

## Installing into the development store theme
Requires Shopify CLI (`npm i -g @shopify/cli`) and a login as a staff member of the store.

```bash
shopify theme pull --store mcaffeine-assignment-k40vjcgx.myshopify.com --path ./store-theme   # e.g. Dawn/Horizon copy
cp theme/sections/*.liquid store-theme/sections/
cp theme/snippets/*.liquid store-theme/snippets/
cp theme/blocks/*.liquid store-theme/blocks/
cp theme/assets/* store-theme/assets/
cp theme/templates/*.json store-theme/templates/
cd store-theme
shopify theme check                      # lint
shopify theme dev --store mcaffeine-assignment-k40vjcgx.myshopify.com    # live preview with hot reload
shopify theme push --unpublished         # upload as a new unpublished theme
shopify theme publish                    # make it the live theme when ready
```
Then go to **Online Store → Themes → Customize → Add section → "Multipurpose listing"**. To see all four types on one page, create a page in Admin and choose the template `page.multipurpose-demo`.

## Schema design decisions
- **Content-type selector**: `select` setting with products, collections, articles and pages.
- **Products**: `product_list` (limit 50). **Collections**: `collection_list` (limit 50). **Articles**: `article_list` (limit 50) for hand-picked articles, with a `blog` setting as fallback for "latest articles of a blog".
- **Pages**: there is **no `page_list` setting type** in Shopify (verified against the input-settings docs). Pages are added as repeatable **`page` blocks** (`max_blocks: 50`). Each block also has an optional `image_picker` and description, because the Liquid `page` object has no featured image.
- **Maximum items** (`range` 1–24), **items per row desktop** (`range` 2–6), **mobile items per view** (`select`: 1 card with peek / 1.5 / 2), **card spacing** (`range` 0–40 px), **background/text colour** (`color`, optional), **CTA text + URL**, toggles for **slider**, **arrows** and **View all** (with an optional URL; defaults to all products / all collections / the blog).
- `disabled_on: { groups: ["header","footer"] }`. The section is available on every template (JSON templates) and in custom section groups, but not in header/footer groups.
- Two presets, so the section appears in the "Add section" picker and the Pages variant comes pre-populated with blocks.

## How JSON templates reference sections
A JSON template (`templates/*.json`) is a list of section instances:

```json
{
  "sections": { "<instance-id>": { "type": "multipurpose-listing", "settings": { … }, "blocks": { … }, "block_order": [ … ] } },
  "order": ["<instance-id>", …]
}
```
`type` is the section filename without `.liquid`. Resource settings are stored as handles (e.g. `"blog": "news"`, `"products": ["coffee-face-wash"]`). Each instance has its own `section.id`, which the section uses for unique element ids (`MplTrack-{{ section.id }}`). That is why the section can appear several times on one template. Any template that is JSON (index, product, collection, page, blog, article, custom page templates) can include the section via the Theme Editor, because the schema has a `presets` entry. Liquid templates (legacy `.liquid`) cannot add sections dynamically.

## Metafields (Admin configuration)
Run `npm --prefix backend run metafields:setup` to create and populate everything through the Admin API, or do it manually:

1. **Product definition**: Settings → Custom data → Products → *Add definition* → Name `Skin type`, namespace and key `custom.skin_type`, type **Single line text**. Save.
2. Products → *Coffee Face Wash – Deep Cleanse* → Metafields → Skin type = **Oily** → Save.
3. **Collection definition**: Settings → Custom data → Collections → *Add definition* → `custom.collection_label`, **Single line text**.
4. Products → Collections → *Bestsellers* (create it if missing, add the four products, and make it available on the Online Store sales channel) → Collection label = **Bestsellers**.

The card snippet renders them as badges (`product.metafields.custom.skin_type.value`, `collection.metafields.custom.collection_label.value`). The "Show metafield badge" setting toggles them.

### Dynamic sources
In the Theme Editor, the database icon next to a text/heading setting connects it to a resource field or metafield of the template's resource. Example: add the section to the **product** template and set **Heading** to the dynamic source *Product → Skin type* (`{{ product.metafields.custom.skin_type.value }}`). The heading then reads "Oily" on Coffee Face Wash and is empty elsewhere. On a collection template, *Collection → Collection label* can drive the subheading. Dynamic sources only appear for setting types that accept them (text, richtext, url, image_picker…) and only on templates where the resource exists.

## Unavailable / unpublished / non-renderable content
- Deleted resources resolve to `blank`. Unpublished products or collections are not available to the Online Store, so the storefront returns an empty object. The loop checks `== blank` / missing `id` and **skips** the item. `max_items` counts rendered items only.
- Page blocks whose page was deleted are skipped. Articles with no image show a neutral fallback tile.
- If nothing renders, the section outputs **nothing on the live storefront** (no empty heading). In the Theme Editor (`request.design_mode`) it shows placeholder cards, so the merchant can still find and configure it.
- Sold-out products show a "Sold out" badge. `compare_at_price` is shown only when it is greater than `price`. "From" is shown when variant prices differ.

## Images and performance
- `image_url: width: 960 | image_tag: widths: '240,…,960', sizes: …` produces a responsive `srcset` served from Shopify's CDN (auto WebP/AVIF). `sizes` is computed from the per-row setting, so browsers download the right width. `width`/`height` attributes and a CSS `aspect-ratio` prevent layout shift.
- `loading="lazy"` on all card images. A listing section is usually below the fold.
- CSS and JS are separate cacheable assets, loaded `defer`. The JS is ~3 KB, has no dependencies, and uses no scroll-library or jQuery. Scroll and snap are native CSS (`scroll-snap-type`, `overscroll-behavior`). The JS only toggles button state.
- Duplicate `<script>` tags from several instances are harmless: the element is defined once (`customElements.get` guard).

## Accessibility
- `<section aria-labelledby>` with an `h2` (visually hidden if no heading). The list is `ul/li`, and the cards are `<article>` with a single link.
- Arrows are real `<button>`s with `aria-label` and `aria-controls`, 44 px targets, and `disabled` at the ends. If a focused arrow becomes disabled, focus moves to the other one.
- The track is focusable only when it overflows. ←/→ scroll one card, Home/End jump. Smooth scrolling is disabled under `prefers-reduced-motion`.
- Alt text comes from the image alt, falling back to the resource title. Decorative fallbacks are `aria-hidden`.

## Maintainability
- One snippet for all card types. All selectors are prefixed (`.mpl`, `.mpl-card`). Configuration flows through CSS custom properties, not generated CSS. No global JS state; each instance cleans up in `disconnectedCallback`, so Theme Editor re-renders (`shopify:section:load`) do not leak listeners.

## Testing done (and not done)
- **Done (local harness, development only):** the harness was checked in a browser at desktop width and at 375 px mobile emulation. Results: four instances on one page, the script loaded twice without errors, arrows disabled at start and end and enabled in between, each instance independent, no arrows when items fit, grid mode, missing-image fallback, focus hand-off, keyboard (Home / ArrowRight), mobile 85% card width with peek, and no page-level horizontal overflow.
- **Done live on the store (2026-11-28).** A copy of Horizon was pulled, the files added, and the result pushed as **"Horizon + Multipurpose listing"** (id `190985666634`). After testing it was **published as the live theme**; the original Horizon theme (id `190982684746`) is kept unpublished as a fallback.
  - `shopify theme check`: 0 issues in our files (7 pre-existing warnings in Horizon files).
  - **Homepage:** MCaffeine hero → "Coffee care bestsellers" (4 products with ₹ prices, compare-at strike-through, Sale badges top-left and the "Oily" metafield badge bottom-left) → "Shop by collection" (Bestsellers with image, description and "Bestsellers" badge, plus "Home page") → "From the journal" (the News article with date, excerpt and image) → "Learn more" (Our Coffee Care Story, Why Coffee?, FAQs, Contact).
  - **Header menu:** Home · Catalog · Contact · Our Story · Why Coffee? · FAQs. Each link opens its page.
  - **Carousel:** next pages to the end, then next is disabled and previous enabled. With arrows off the track stays swipeable; with the slider off cards wrap into a grid.
  - **Mobile (375 px):** cards are 85% wide with a peek, there is no page overflow, and images are lazy with a Shopify CDN `srcset`.
  - **Bug found and fixed on the real store:** the visually-hidden "Sale price"/"Regular price" labels escaped the scroll track and widened the mobile page to 941 px once compare-at prices existed. Fixed with `position: relative` on `.mpl__slide`.
  - **Theme Editor (tested on the unpublished theme before publishing, changes discarded):** the homepage listed 4 instances and a 5th was added via *Add section*; empty instances show placeholder cards; switching content type and picking a collection updated the preview live; slider and arrow toggles behaved as expected.
  - **Dynamic sources:** on `product.skin-type-demo` the Heading shows the connected **"Skin type"** source and reads "Oily" on Coffee Face Wash; on `collection.label-demo` it shows **"Collection label"** and reads "Bestsellers". Resources without a value fall back to a hidden heading.
- **Horizon compatibility fix:** Horizon has no `.page-width` class (it uses `.section.page-width-*` grids), so the section now uses its own container. That container picks up the theme's `--normal-page-width` when present, which keeps it portable between Dawn-style and Horizon-style themes.
- Storefront: `https://mcaffeine-assignment-k40vjcgx.myshopify.com` (storefront password required while the store is password-protected). Editor: `/admin/themes/190985666634/editor`.

## UI/UX review fixes (ui-ux-pro-max checklist, 2026-11-28)
Applied to "Horizon + Multipurpose listing" (before it was published) after a review against the `nextlevelbuilder/ui-ux-pro-max-skill` checklist:
- Removed Horizon's default "Products" row from the homepage, because it showed the same 4 products as the multipurpose listing.
- "View all" link: hit area increased from 22 px to 44 px tall (WCAG 2.2 target size), with no visual change.
- Hero at 990–1199 px: the photo starts at 46% and the copy is narrowed, so the text no longer overlaps the hands.
- Product page: skin-type metafield badge via the new theme block and a dynamic source.
- Theme settings (store-specific, `config/settings_data.json`): body text raised from 14 px to 16 px.
- Header group (store-specific): the generic "Welcome to our store" announcement was replaced.
- **Done afterwards in Shopify Admin:** store currency INR with `₹{{amount_no_decimals}}` formatting; Bestsellers made available on the Online Store; "Why Coffee?" and "FAQs" pages created; header menu links added.
- **Still open (store settings):** store name ("mcaffeine-assignment", Settings → General), logo upload, homepage meta description (Online Store → Preferences).

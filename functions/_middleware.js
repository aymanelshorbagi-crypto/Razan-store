// v95: no second images read for draft/unpriced products; deposit % read
// from public settings (fallback 25); stale FIELD_MASK comment removed.
// v77: + ?admin noindex, + server-rendered product summary section in the
// body (product URLs were modal-over-homepage duplicates for crawlers),
// + brand/sku in Product JSON-LD, + og/twitter image alt rewrite.
//
// Cloudflare Pages Function (middleware): dynamic Open Graph / Twitter /
// JSON-LD tags for product deep links (/?product=<id>) on razan-store.pages.dev.
//
// Why middleware: the store is a single static index.html, so WhatsApp /
// Facebook / Telegram crawlers (which do not run JS) always saw the generic
// store OG tags. This intercepts ONLY the root document when a product id is
// present, reads that one product from the public Firestore REST API with a
// field mask (light fields only), and rewrites the meta tags in flight with
// HTMLRewriter. Everything else passes through untouched — including
// /sitemap.xml, which is served by functions/sitemap.xml.js (more specific
// route wins; this middleware also explicitly skips non-root paths).
//
// Safety rules:
// - Draft products (status === "draft"), price <= 0, missing name, missing
//   document, Firestore error or timeout => the original page, unchanged.
//   (Mirrors the storefront's own isVisibleCatalogProduct check.)
// - Only https image URLs are used; data: URIs never go into OG tags.
// - All product text is escaped before it lands in an attribute or JSON-LD.
// - No secrets: razan_products is publicly readable by design (storefront
//   catalog), and only the masked fields below are requested.
//
// Upload: place this file at functions/_middleware.js in the Pages project
// root, next to the existing functions/sitemap.xml.js.

const PROJECT_ID = "razan-store-7585a";
const SITE_ORIGIN = "https://razan-store.pages.dev";
const DEFAULT_IMAGE = SITE_ORIGIN + "/og-image.jpg";
const FIRESTORE_TIMEOUT_MS = 2500;
// Light fields only. "images" is NOT in the first mask — a legacy product could carry
// megabytes of base64 there and the edge would pull it all just to find
// one https URL. It is fetched in a second masked read only when
// image/thumbnail yield no https URL (see fetchProduct).
const FIELD_MASK = [
  "name",
  "price",
  "status",
  "stock",
  "description",
  "image",
  "thumbnail",
];
// Mirrors FREE_SHIPPING_THRESHOLD in index.html — a code constant there,
// NOT a settings field, so it stays a constant here too. Update both
// together if the free-shipping threshold ever changes.
const FREE_SHIPPING_THRESHOLD = 1200;
const DEFAULT_DEPOSIT_PERCENT = 25;
const PRODUCT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests; no Workers APIs in this section)
// ---------------------------------------------------------------------------

export function escapeAttr(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function cleanText(value, maxLen) {
  const text = String(value == null ? "" : value)
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length <= maxLen) return text;
  return text.slice(0, maxLen - 1).trimEnd() + "…";
}

// Firestore REST typed value -> plain JS value (only the shapes we mask for).
function unwrapValue(v) {
  if (!v || typeof v !== "object") return undefined;
  if (typeof v.stringValue === "string") return v.stringValue;
  if (typeof v.integerValue === "string") return Number(v.integerValue);
  if (typeof v.doubleValue === "number") return v.doubleValue;
  if (typeof v.booleanValue === "boolean") return v.booleanValue;
  if (v.arrayValue && Array.isArray(v.arrayValue.values)) {
    return v.arrayValue.values.map(unwrapValue);
  }
  return undefined;
}

// Firestore REST document JSON -> plain product object, or null.
export function parseFirestoreProduct(doc) {
  if (!doc || typeof doc !== "object" || !doc.fields) return null;
  const f = doc.fields;
  return {
    name: unwrapValue(f.name),
    price: unwrapValue(f.price),
    status: unwrapValue(f.status),
    stock: unwrapValue(f.stock),
    description: unwrapValue(f.description),
    image: unwrapValue(f.image),
    images: unwrapValue(f.images),
    thumbnail: unwrapValue(f.thumbnail),
  };
}

export function pickHttpsImage(product) {
  const candidates = [];
  if (product) {
    candidates.push(product.image);
    if (Array.isArray(product.images)) candidates.push(...product.images);
    candidates.push(product.thumbnail);
  }
  for (const c of candidates) {
    if (typeof c !== "string" || c.length > 2048) continue;
    try {
      const u = new URL(c.trim());
      if (u.protocol === "https:") return u.href;
    } catch {
      // Not a URL (e.g. a data: URI or junk) — skip it.
    }
  }
  return null;
}

// Returns the tag set for a product, or null when the product must not be
// exposed in OG tags (draft / no price / no name) — caller serves the
// original page unchanged in that case.
export function buildOgTags(product, productId) {
  if (!product || typeof product !== "object") return null;
  const name = cleanText(product.name, 90);
  const price = Number(product.price);
  if (!name) return null;
  if (product.status === "draft") return null;
  if (!Number.isFinite(price) || price <= 0) return null;

  const url = SITE_ORIGIN + "/?product=" + encodeURIComponent(productId);
  const image = pickHttpsImage(product) || DEFAULT_IMAGE;
  const priceText = Number.isInteger(price) ? String(price) : price.toFixed(2);
  const desc = cleanText(product.description, 160);
  const description = desc
    ? cleanText(priceText + " ج.م — " + desc, 200)
    : cleanText(
        priceText +
          " ج.م — ديبوزت بسيط والباقي عند الاستلام، شحن لكل المحافظات. اطلبي من متجر رزان.",
        200
      );
  const title = name + " | RAZAN رزان";
  const availability =
    Number(product.stock) > 0
      ? "https://schema.org/InStock"
      : "https://schema.org/OutOfStock";

  const jsonLd = {
    "@context": "https://schema.org",
    "@type": "Product",
    name: name,
    description: description,
    image: image,
    url: url,
    sku: productId,
    brand: { "@type": "Brand", name: "RAZAN | رزان" },
    offers: {
      "@type": "Offer",
      url: url,
      priceCurrency: "EGP",
      price: price,
      availability: availability,
    },
  };

  return { title, description, image, url, price, priceText, availability, jsonLd, name, descText: desc };
}

// Extra tags that do not exist in the static HTML and are appended to <head>.
// Every interpolated value is attribute-escaped; the JSON-LD payload has
// "<" escaped so product text can never break out of the <script> element.
export function buildHeadSnippet(tags) {
  const json = JSON.stringify(tags.jsonLd)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026");
  return (
    '<meta property="product:price:amount" content="' +
    escapeAttr(tags.priceText) +
    '" />' +
    '<meta property="product:price:currency" content="EGP" />' +
    '<script type="application/ld+json">' +
    json +
    "</script>"
  );
}

// v77: a real, visible product summary injected before the footer on
// product URLs. Without it every ?product= URL served the identical
// homepage body (the product only appeared in a JS modal), so crawlers
// could treat product pages as duplicates of the homepage despite the
// canonical/OG rewrite. Same facts as the modal (name/price/description
// from Firestore + the store's real policy); all values escaped.
export function buildProductSummary(tags, depositPercent) {
  const desc = tags.descText
    ? '<p style="margin:8px 0;color:#6b5560;line-height:1.9">' +
      escapeAttr(tags.descText) +
      "</p>"
    : "";
  const stockLine =
    tags.availability === "https://schema.org/InStock"
      ? "متاح للطلب"
      : "غير متاح حاليًا";
  return (
    '<section id="seo-product-summary" dir="rtl" style="max-width:80rem;margin:0 auto;padding:24px 16px 8px;font-family:inherit">' +
    '<h2 style="font-size:22px;font-weight:800;color:#3d2c35;margin:0 0 6px">' +
    escapeAttr(tags.name) +
    " | متجر رزان RAZAN</h2>" +
    '<p style="margin:4px 0;font-size:18px;font-weight:800;color:#b76e79">السعر: ' +
    escapeAttr(tags.priceText) +
    " ج.م · " +
    stockLine +
    "</p>" +
    desc +
    '<img src="' +
    escapeAttr(tags.image) +
    '" alt="' +
    escapeAttr(tags.name) +
    '" loading="lazy" style="max-width:420px;width:100%;height:auto;border-radius:16px;margin:10px 0" />' +
    '<p style="margin:8px 0;color:#6b5560;line-height:1.9">' +
    (depositPercent > 0
      ? "أول طلب بعربون " + depositPercent + "% والباقي عند الاستلام بعد المعاينة، وبعد أول استلام ناجح الطلبات الجاية من غير عربون. "
      : "الدفع عند الاستلام بعد المعاينة. ") +
    "الشحن حسب المحافظة ويتأكد على واتساب بعد الطلب، ومجاني للطلبات من " +
    FREE_SHIPPING_THRESHOLD +
    " ج.م فأكثر. استبدال المقاس أو اللون خلال 14 يوم والمنتج بحالته.</p>" +
    '<p style="margin:8px 0"><a href="' +
    escapeAttr(tags.url) +
    '">اطلبي ' +
    escapeAttr(tags.name) +
    ' من متجر رزان</a> · <a href="' +
    SITE_ORIGIN +
    '/">كل منتجات رزان</a></p>' +
    "</section>"
  );
}

// ---------------------------------------------------------------------------
// Firestore read (public REST, masked, short timeout, short edge cache)
// ---------------------------------------------------------------------------

async function fetchProductFields(productId, fields) {
  const params = new URLSearchParams();
  for (const field of fields) params.append("mask.fieldPaths", field);
  const url =
    "https://firestore.googleapis.com/v1/projects/" +
    PROJECT_ID +
    "/databases/(default)/documents/razan_products/" +
    encodeURIComponent(productId) +
    "?" +
    params.toString();

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FIRESTORE_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { accept: "application/json" },
      // Public catalog data; a 2-minute edge cache keeps crawler bursts off
      // Firestore. Worst case a just-published product shows generic OG for
      // up to 2 minutes — the page itself is never cached by this.
      cf: { cacheTtl: 120, cacheEverything: true },
    });
    if (!res.ok) return null; // 404 = no such product; anything else = fall back
    return parseFirestoreProduct(await res.json());
  } catch {
    return null; // timeout / network / bad JSON — serve the page unchanged
  } finally {
    clearTimeout(timer);
  }
}

async function fetchProduct(productId) {
  const product = await fetchProductFields(productId, FIELD_MASK);
  if (!product) return null;
  // v95: buildOgTags will reject drafts / unpriced / unnamed products and
  // serve the generic page, so never spend the second images read on them
  // (a draft's images array can also be megabytes of legacy base64).
  if (
    product.status === "draft" ||
    !(Number(product.price) > 0) ||
    !cleanText(product.name, 90)
  ) {
    return product;
  }
  if (pickHttpsImage(product)) return product;
  // No https image in the light fields: one extra masked read for the
  // images array only, so OG still finds a photo on older products.
  const extra = await fetchProductFields(productId, ["images"]);
  if (extra && Array.isArray(extra.images)) product.images = extra.images;
  return product;
}

// Deposit percent lives in the public settings doc (razan_store/settings,
// depositPercent) and the admin can change it, so the summary reads it
// instead of hardcoding 25. One masked field, 5-minute edge cache, short
// timeout, any failure falls back to 25 — OG never breaks over settings.
// Clamp mirrors clampDepositPercent in index.html (0..50).
async function fetchDepositPercent() {
  const url =
    "https://firestore.googleapis.com/v1/projects/" +
    PROJECT_ID +
    "/databases/(default)/documents/razan_store/settings" +
    "?mask.fieldPaths=depositPercent";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FIRESTORE_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { accept: "application/json" },
      cf: { cacheTtl: 300, cacheEverything: true },
    });
    if (!res.ok) return DEFAULT_DEPOSIT_PERCENT;
    const doc = await res.json();
    const raw = doc && doc.fields ? unwrapValue(doc.fields.depositPercent) : undefined;
    if (raw == null || typeof raw === "boolean" || (typeof raw === "string" && !raw.trim())) {
      return DEFAULT_DEPOSIT_PERCENT;
    }
    const v = Number(raw);
    if (!Number.isFinite(v)) return DEFAULT_DEPOSIT_PERCENT;
    return Math.min(50, Math.max(0, v));
  } catch {
    return DEFAULT_DEPOSIT_PERCENT;
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Middleware entry point
// ---------------------------------------------------------------------------

export async function onRequest(context) {
  const { request } = context;

  // Only the root HTML document with a product id is rewritten. Every other
  // path (assets, /sitemap.xml, /404.html, ...) and every non-GET request
  // passes straight through.
  if (request.method !== "GET") return context.next();
  const url = new URL(request.url);
  if (url.pathname !== "/" && url.pathname !== "/index.html") {
    return context.next();
  }
  // v77: the admin view (?admin=1) is the same HTML behind Google
  // sign-in; keep it out of search indexes. robots.txt cannot block a
  // query string, so the noindex has to ride on the document itself.
  if (url.searchParams.has("admin")) {
    const adminResponse = await context.next();
    const adminType = adminResponse.headers.get("content-type") || "";
    if (!adminType.includes("text/html")) return adminResponse;
    return new HTMLRewriter()
      .on("head", {
        element(el) {
          el.append('<meta name="robots" content="noindex, nofollow" />', {
            html: true,
          });
        },
      })
      .transform(adminResponse);
  }
  const productId =
    url.searchParams.get("product") ||
    url.searchParams.get("productId") ||
    url.searchParams.get("p");
  if (!productId || !PRODUCT_ID_RE.test(productId)) return context.next();

  // Fetch the product and the static page in parallel so the rewrite adds
  // at most the Firestore round-trip, never a serial wait.
  const [product, depositPercent, response] = await Promise.all([
    fetchProduct(productId),
    fetchDepositPercent(),
    context.next(),
  ]);

  const tags = buildOgTags(product, productId);
  if (!tags) return response;
  const contentType = response.headers.get("content-type") || "";
  if (!contentType.includes("text/html")) return response;

  const setContent = (value) => ({
    element(el) {
      el.setAttribute("content", value);
    },
  });

  return new HTMLRewriter()
    .on("title", {
      element(el) {
        el.setInnerContent(tags.title);
      },
    })
    .on('link[rel="canonical"]', {
      element(el) {
        el.setAttribute("href", tags.url);
      },
    })
    .on('meta[name="description"]', setContent(tags.description))
    .on('meta[property="og:type"]', setContent("product"))
    .on('meta[property="og:title"]', setContent(tags.title))
    .on('meta[property="og:description"]', setContent(tags.description))
    .on('meta[property="og:url"]', setContent(tags.url))
    .on('meta[property="og:image"]', setContent(tags.image))
    // The static 1200x630 size hints describe og-image.jpg. Drop them only
    // for a real product photo; when the fallback default image is used
    // they are correct and stay.
    .on('meta[property="og:image:width"]', {
      element(el) {
        if (tags.image !== DEFAULT_IMAGE) el.remove();
      },
    })
    .on('meta[property="og:image:height"]', {
      element(el) {
        if (tags.image !== DEFAULT_IMAGE) el.remove();
      },
    })
    .on('meta[name="twitter:card"]', setContent("summary_large_image"))
    .on('meta[name="twitter:title"]', setContent(tags.title))
    .on('meta[name="twitter:description"]', setContent(tags.description))
    .on('meta[name="twitter:image"]', setContent(tags.image))
    .on('meta[property="og:image:alt"]', setContent(tags.name + " | متجر رزان RAZAN"))
    .on('meta[name="twitter:image:alt"]', setContent(tags.name + " | متجر رزان RAZAN"))
    .on("footer", {
      element(el) {
        el.before(buildProductSummary(tags, depositPercent), { html: true });
      },
    })
    .on("head", {
      element(el) {
        el.append(buildHeadSnippet(tags), { html: true });
      },
    })
    .transform(response);
}

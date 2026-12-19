const FALLBACK = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url>
    <loc>https://razan-store.pages.dev/</loc>
    <changefreq>daily</changefreq>
    <priority>1.0</priority>
  </url>
</urlset>
`;

export async function onRequestGet() {
  let body = FALLBACK;
  try {
    const res = await fetch(
      "https://razan-sitemap.aymanelshorbagi.workers.dev/sitemap.xml"
    );
    if (res.ok) body = await res.text();
  } catch {
  }
  return new Response(body, {
    headers: {
      "content-type": "application/xml; charset=utf-8",
      "cache-control": "public, max-age=3600",
    },
  });
}

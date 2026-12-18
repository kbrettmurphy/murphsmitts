/* The homepage needs only two random photos per public gallery category.
   Keep its data path independent of the full gallery/admin order API: no
   order-link metadata, no hidden objects, and no full catalogue to the client. */
const SECTIONS = [
  ["fielding-gloves", "Fielding glove"],
  ["catchers-mitts", "Catcher's mitt"],
  ["first-base-mitts", "First base mitt"],
  ["custom-color-relaces", "Custom color relace"],
  ["vintage", "Vintage glove"]
];
const PAGE_SIZE = 100;
// The cache is per Cloudflare location. Keep it deliberately short so newly
// uploaded, hidden, moved or deleted photos are reflected on the next expiry.
const CATALOG_TTL_SECONDS = 30;

function json(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...extra
    }
  });
}

function isPhotoName(name) {
  return typeof name === "string" && name.length > 0 &&
    name !== ".emptyFolderPlaceholder" && name !== "." && name !== ".." &&
    !name.includes("/") && !name.includes("\\");
}

export async function listSection(env, section) {
  const names = new Set();
  for (let offset = 0; offset < 5000; offset += PAGE_SIZE) {
    const request = {
      method: "POST",
      headers: {
        apikey: env.SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        prefix: section, limit: PAGE_SIZE, offset,
        sortBy: { column: "name", order: "desc" }
      })
    };
    let response;
    for (let attempt = 0; attempt < 4; attempt++) {
      response = await fetch(`${env.SUPABASE_URL.replace(/\/$/, "")}/storage/v1/object/list/gallery`, request);
      if (response.status !== 429 || attempt === 3) break;
      // Keep parallel categories from retrying a transient limit in lockstep.
      await new Promise(resolve => setTimeout(resolve, 250 * (2 ** attempt) + Math.random() * 100));
    }
    if (!response.ok) throw new Error("Gallery listing failed");
    const page = await response.json();
    if (!Array.isArray(page)) throw new Error("Invalid gallery listing");
    for (const item of page) {
      // Storage returns id:null for folder entries; never use them as photos.
      if (item && item.id !== null && isPhotoName(item.name)) names.add(item.name);
    }
    if (page.length < PAGE_SIZE) break;
  }
  return [...names];
}

function shuffle(items) {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

function samplePhotos(catalog, supabaseUrl) {
  const base = `${supabaseUrl.replace(/\/$/, "")}/storage/v1/object/public/gallery`;
  const photos = SECTIONS.flatMap(([section, label]) => {
    const names = Array.isArray(catalog[section]) ? catalog[section].filter(isPhotoName) : [];
    return shuffle(names).slice(0, 2).map(name => ({
      url: `${base}/${section}/${encodeURIComponent(name)}`,
      label
    }));
  });
  return shuffle(photos);
}

export async function onRequestGet(context) {
  const { env, request } = context;
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) {
    return json({ ok: false, error: "Gallery preview is unavailable." }, 503);
  }

  // Store the public filename catalogue, not the random sample. Every request
  // draws a fresh sample even when the catalogue is served from the edge cache.
  // A named cache + internal URL keeps the catalogue separate from public HTTP
  // responses, and the host keeps preview and production entries separate.
  let cache = null;
  const cacheKey = new Request(new URL("/__mmm-cache/home-gallery-v1", request.url));
  let catalog = null;
  try {
    if (typeof caches !== "undefined") {
      cache = await caches.open("murph-home-gallery-v1");
      const cached = await cache.match(cacheKey);
      if (cached) catalog = await cached.json();
      if (!catalog || !SECTIONS.every(([section]) => Array.isArray(catalog[section]))) catalog = null;
    }
  } catch {
    // Caching is an optimization, not a dependency of the public page.
    catalog = null;
  }

  try {
    const cacheHit = catalog !== null;
    if (!cacheHit) {
      const lists = await Promise.all(SECTIONS.map(async ([section]) => [section, await listSection(env, section)]));
      catalog = Object.fromEntries(lists);
      if (cache) {
        // Do not cache an unsuccessful listing, or slow down the response on
        // cache-write failures. Supabase credentials are never in this body.
        const entry = json(catalog, 200, { "Cache-Control": `public, max-age=${CATALOG_TTL_SECONDS}` });
        const write = Promise.resolve().then(() => cache.put(cacheKey, entry)).catch(() => {});
        if (typeof context.waitUntil === "function") context.waitUntil(write);
        else await write;
      }
    }
    return json({ ok: true, photos: samplePhotos(catalog, env.SUPABASE_URL) }, 200, {
      "X-Home-Gallery-Cache": cacheHit ? "HIT" : "MISS"
    });
  } catch {
    return json({ ok: false, error: "Gallery preview is unavailable." }, 502);
  }
}

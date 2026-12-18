// Cache only already-projected public catalogues, never admin responses or raw
// Supabase rows. Cloudflare Cache API entries are local to a data center; use
// hard TTLs and best-effort invalidation, not stale-while-revalidate.
const CACHE_NAME = "murph-public-catalog-v1";
export const GALLERY_TTL = 30;
export const INVENTORY_TTL = 15;
export const GALLERY_SECTIONS = ["fielding-gloves", "catchers-mitts", "first-base-mitts", "custom-color-relaces", "vintage"];

function keyFor(context, name) {
  const url = new URL("/__mmm-cache/public-catalog-v1/" + name, context.request.url);
  url.searchParams.set("project", context.env.SUPABASE_URL);
  return new Request(url);
}

async function openCache(context) {
  if (!context.request || typeof caches === "undefined") return null;
  try { return await caches.open(CACHE_NAME); } catch { return null; }
}

export async function loadPublicCatalog(context, name, ttl, load, alternate = []) {
  const started = Date.now();
  const cache = await openCache(context);
  if (cache) {
    for (const candidate of [name, ...alternate]) {
      try {
        const entry = await cache.match(keyFor(context, candidate));
        const body = entry && await entry.json();
        if (body && body.expiresAt > Date.now() && body.value?.ok === true) {
          return { value: body.value, hit: true, started };
        }
      } catch { /* miss or unavailable cache; always fall through to live data */ }
    }
  }

  const value = await load();
  // Bound age from the start of the upstream read, not after an unusually slow
  // response. Invalidation can race an in-flight read at another edge.
  const expiresAt = started + ttl * 1000;
  const remaining = Math.floor((expiresAt - Date.now()) / 1000);
  if (cache && value?.ok === true && remaining > 0) {
    const entry = Response.json({ expiresAt, value }, {
      headers: { "Cache-Control": "public, max-age=" + remaining }
    });
    try { await cache.put(keyFor(context, name), entry); } catch { /* nonfatal */ }
  }
  return { value, hit: false, started };
}

export function catalogHeaders(result) {
  return {
    "X-Public-Catalog-Cache": result.hit ? "HIT" : "MISS",
    "Server-Timing": "catalog;dur=" + Math.max(0, Date.now() - result.started),
    "Cache-Control": "no-store"
  };
}

// Called only after authenticated, relevant admin action handlers. Invalidate
// even on partially successful operations. Cache deletion is local to this
// host/data center; other locations naturally expire within the hard TTL.
export async function invalidatePublicCatalogs(context, effects = []) {
  if (!context?.request || !context.env?.SUPABASE_URL) return;
  const writes = effects.filter(effect => !effect.endsWith(":read") && !effect.endsWith(":list"));
  const gallery = writes.some(effect => /^(db:gallery_photo_links|storage:gallery):/.test(effect));
  const lace = writes.some(effect => /^(db:lace_inventory|storage:lace):/.test(effect));
  const sale = writes.some(effect => /^(db:gloves_for_sale|db:glove_sale_photos|storage:gloves-for-sale):/.test(effect));
  if (!gallery && !lace && !sale) return;
  const names = [
    ...(gallery ? ["gallery-all", ...GALLERY_SECTIONS.map(section => "gallery-" + section)] : []),
    ...(lace ? ["lace", "manifest-lace"] : []),
    ...(sale ? ["sale", "manifest-gloves-for-sale"] : [])
  ];
  const cache = await openCache(context);
  if (cache) {
    await Promise.all(names.map(async name => {
      try { await cache.delete(keyFor(context, name)); } catch { /* nonfatal */ }
    }));
  }
  if (gallery && typeof caches !== "undefined") {
    try {
      const home = await caches.open("murph-home-gallery-v1");
      await home.delete(new Request(new URL("/__mmm-cache/home-gallery-v1", context.request.url)));
    } catch { /* nonfatal */ }
  }
}

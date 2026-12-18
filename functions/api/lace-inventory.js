import { readDisplayManifest, displayImageUrl } from "../_lib/display-images.js";
import { loadPublicCatalog, catalogHeaders, INVENTORY_TTL } from "../_lib/public-catalog-cache.js";

export async function onRequest(context) {
  const { env } = context;
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  };

  try {
    if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) {
      throw new Error("Missing Supabase environment variables.");
    }
    const result = await loadPublicCatalog(context, "lace", INVENTORY_TTL, async () => {
      const [res, manifest] = await Promise.all([
        fetch(`${env.SUPABASE_URL}/rest/v1/lace_inventory?select=color,quantity_on_hand,active,photo_url&active=eq.true`, {
          headers: {
            apikey: env.SUPABASE_SERVICE_ROLE_KEY,
            Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`
          }
        }),
        readDisplayManifest(context, "lace")
      ]);
      if (!res.ok) throw new Error("Lace inventory unavailable.");
      const data = await res.json();
      if (!Array.isArray(data)) throw new Error("Invalid lace inventory.");
      return {
        ok: true,
        inventory: data.filter(item => item.active !== false).map(item => ({
          color: item.color, quantity_on_hand: item.quantity_on_hand,
          active: item.active, photo_url: item.photo_url,
          display_photo_url: displayImageUrl(env, "lace", item.photo_url, "swatch", manifest)
        }))
      };
    });
    return Response.json(result.value, { headers: { ...headers, ...catalogHeaders(result) } });
  } catch (err) {
    return Response.json({ ok: false, error: err?.message || String(err) }, { status: 500, headers });
  }
}

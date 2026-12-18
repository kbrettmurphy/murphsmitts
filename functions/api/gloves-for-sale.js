import { readDisplayManifest, displayImageUrl } from "../_lib/display-images.js";

import { loadPublicCatalog, catalogHeaders, INVENTORY_TTL } from "../_lib/public-catalog-cache.js";

export async function onRequestGet(context) {
  const { env } = context;

  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  };

  try {
    if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) {
      return json({ ok: false, error: "Missing Supabase environment variables." }, 500, headers);
    }

    const slug = new URL(context.request.url).searchParams.get("slug");
    const read = async () => {
      const filter = slug ? `&slug=eq.${encodeURIComponent(slug)}` : "";
      // PostgREST can embed the child rows through the existing FK, so the
      // listing no longer waits for a second database round trip.
      const [joined, manifest] = await Promise.all([
        supabaseFetch(env, `/rest/v1/gloves_for_sale?select=*,glove_sale_photos(*)&status=neq.hidden&order=sort_order.asc,created_at.desc&glove_sale_photos.order=sort_order.asc,id.asc${filter}`),
        readDisplayManifest(context, "gloves-for-sale")
      ]);
      const variant = (url, kind) => displayImageUrl(env, "gloves-for-sale", url, kind, manifest);
      let gloves = joined.data;
      let photos = [];
      // Schema fallback: installations without the relationship can still use
      // the original two-query path. Never cache a failed photo lookup.
      if (!joined.ok || !Array.isArray(gloves) || gloves.some(g => !Array.isArray(g.glove_sale_photos))) {
        const fallback = await supabaseFetch(env, `/rest/v1/gloves_for_sale?select=*&status=neq.hidden&order=sort_order.asc,created_at.desc${filter}`);
        if (!fallback.ok || !Array.isArray(fallback.data)) throw new Error("Failed to load gloves.");
        gloves = fallback.data;
        const ids = gloves.map(g => g.id).filter(Boolean);
        if (ids.length) {
          const photoResp = await supabaseFetch(env, `/rest/v1/glove_sale_photos?select=*&glove_id=in.(${ids.map(encodeURIComponent).join(",")})&order=sort_order.asc,id.asc`);
          if (!photoResp.ok || !Array.isArray(photoResp.data)) throw new Error("Failed to load glove photos.");
          photos = photoResp.data;
        }
      }

      const glovesWithPhotos = gloves.filter(glove => glove.status !== "hidden" && (!slug || glove.slug === slug)).map(glove => {
        const glovePhotos = Array.isArray(glove.glove_sale_photos) ? glove.glove_sale_photos : photos.filter(p => String(p.glove_id) === String(glove.id));

        const primary =
          glovePhotos.find(p => p.is_primary) ||
          glovePhotos[0] ||
          null;

        const hover =
          glovePhotos.find(p => p.is_hover) ||
          glovePhotos.find(p => primary && p.id !== primary.id) ||
          primary ||
          null;

        return {
          id: glove.id,
          slug: glove.slug,
          title: glove.title,
          shortDescription: glove.short_description,
          description: glove.description,
          price: glove.price,
          brand: glove.brand,
          model: glove.model,
          gloveSize: glove.glove_size,
          position: glove.position,
          web: glove.web,
          throwHand: glove.throw_hand,
          condition: glove.condition,
          status: glove.status,
          purchaseUrl: glove.purchase_url,
          featured: glove.featured,
          primaryPhoto: primary ? primary.url : "",
          hoverPhoto: hover ? hover.url : "",
          primaryCardPhoto: primary ? variant(primary.url, "card") : "",
          hoverCardPhoto: hover ? variant(hover.url, "card") : "",
          primaryDisplayPhoto: primary ? variant(primary.url, "detail") : "",
          photos: glovePhotos.map(p => ({
            id: p.id,
            url: p.url,
            displayUrl: variant(p.url, "detail"),
            isPrimary: p.is_primary,
            isHover: p.is_hover,
            sortOrder: p.sort_order
          }))
        };
      });

      return { ok: true, gloves: glovesWithPhotos };
    };
    // A detail page may contain a buy link; always check current availability.
    if (slug) {
      const started = Date.now();
      return json(await read(), 200, { ...headers, ...catalogHeaders({hit:false,started}) });
    }
    const result = await loadPublicCatalog(context, "sale", INVENTORY_TTL, read);
    return json(result.value, 200, { ...headers, ...catalogHeaders(result) });

  } catch (err) {
    return json({
      ok: false,
      error: err?.message || String(err)
    }, 500, headers);
  }
}

function json(payload, status = 200, headers = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers
  });
}

async function supabaseFetch(env, path, options = {}) {
  const resp = await fetch(`${env.SUPABASE_URL}${path}`, {
    method: options.method || "GET",
    headers: {
      apikey: env.SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
      "Content-Type": "application/json",
      ...(options.headers || {})
    },
    body: options.body
  });

  const text = await resp.text();

  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }

  if (!resp.ok) {
    return {
      ok: false,
      status: resp.status,
      error: data
    };
  }

  return {
    ok: true,
    status: resp.status,
    data
  };
}
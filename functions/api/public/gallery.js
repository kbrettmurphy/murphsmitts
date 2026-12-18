/* Public album projection. The existing orders action remains untouched for
   admin and search. Only public storage names + cover/group/order-sort links
   are read; never return order identifiers, descriptors or hidden paths. */
import { listSection } from "./home-gallery.js";

import { GALLERY_SECTIONS as SECTIONS, GALLERY_TTL, loadPublicCatalog, catalogHeaders } from "../../_lib/public-catalog-cache.js";
const PREVIEW_COUNT = 5;

function json(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {status, headers: {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff", ...extra
  }});
}

function normalizedUrl(url) {
  try { const parsed = new URL(url); return parsed.origin + decodeURIComponent(parsed.pathname); } catch { return ""; }
}

async function readLinks(env) {
  const links = new Map();
  const headers = { apikey: env.SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}` };
  for (let offset = 0; offset < 50000; offset += 1000) {
    const url = `${env.SUPABASE_URL.replace(/\/$/, "")}/rest/v1/gallery_photo_links?select=photo_url,order_number,is_cover,group_key&order=photo_url.asc&limit=1000&offset=${offset}`;
    let response;
    for (let attempt = 0; attempt < 4; attempt++) {
      response = await fetch(url, { headers });
      if (response.status !== 429 || attempt === 3) break;
      await new Promise(resolve => setTimeout(resolve, 250 * (2 ** attempt)));
    }
    if (!response.ok) throw new Error("Gallery links unavailable");
    const rows = await response.json();
    if (!Array.isArray(rows)) throw new Error("Invalid gallery links");
    for (const row of rows) {
      const key = normalizedUrl(row?.photo_url);
      if (key) links.set(key, row);
    }
    if (rows.length < 1000) break;
  }
  return links;
}

function albumsFor(names, section, base, links) {
  const albums = [], grouped = new Map();
  for (const name of names) {
    const url = `${base}/${section}/${encodeURIComponent(name)}`;
    const row = links.get(normalizedUrl(url)) || {};
    const order = row.order_number || "";
    // Namespaces keep a shop group from ever colliding with an order number.
    const key = order ? `order:${order}` : row.group_key ? `group:${row.group_key}` : "";
    if (key && grouped.has(key)) {
      const album = grouped.get(key);
      if (row.is_cover) {
        album.cover = url;
        album.photos.unshift(url);
      } else album.photos.push(url);
    } else {
      const album = {cover: url, photos: [url], order};
      if (key) grouped.set(key, album);
      albums.push(album);
    }
  }
  albums.sort((a,b) => (parseInt(b.order,10) || -1) - (parseInt(a.order,10) || -1));
  return albums.map(({ cover, photos }) => ({ cover, photos }));
}

export async function onRequestGet(context) {
  const {env, request} = context;
  const category = new URL(request.url).searchParams.get("category") || "";
  if (category && !SECTIONS.includes(category)) return json({ok:false,error:"Unknown gallery category."},400);
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) return json({ok:false,error:"Gallery unavailable."},503);
  const sections = category ? [category] : SECTIONS;
  try {
    // Cache the complete public album projection, not just the five covers.
    // Opening a category after the overview can avoid all upstream requests.
    const result = await loadPublicCatalog(context, category ? "gallery-" + category : "gallery-all", GALLERY_TTL, async () => {
      const [links, listings] = await Promise.all([
        readLinks(env), Promise.all(sections.map(async section => [section, await listSection(env, section)]))
      ]);
      const base = `${env.SUPABASE_URL.replace(/\/$/, "")}/storage/v1/object/public/gallery`;
      return {ok:true, sections: Object.fromEntries(listings.map(([section,names]) => {
        const albums = albumsFor(names, section, base, links);
        return [section, {total: albums.length, albums}];
      }))};
    }, category ? ["gallery-all"] : []);
    return json({ok:true, sections: Object.fromEntries(sections.map(section => {
      const entry = result.value.sections[section];
      return [section, {total: entry.total, albums: category ? entry.albums : entry.albums.slice(0,PREVIEW_COUNT)}];
    }))}, 200, catalogHeaders(result));
  } catch {
    return json({ok:false,error:"Gallery is unavailable right now."},502);
  }
}

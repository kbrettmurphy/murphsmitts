import { loadPublicCatalog } from "./public-catalog-cache.js";
/* Free, pre-generated display images; never use paid render/image URLs.
   Manifest lists only the original paths with successfully uploaded variants.
   No manifest or missing entry means the public UI uses the original photo. */
const KINDS = { "gloves-for-sale": new Set(["card", "detail"]), lace: new Set(["swatch"]) };

function sourcePath(env, bucket, original) {
  try {
    if (!KINDS[bucket]) return "";
    const base = new URL(env.SUPABASE_URL);
    const url = new URL(original);
    const prefix = `/storage/v1/object/public/${bucket}/`;
    if (url.origin !== base.origin || !url.pathname.startsWith(prefix) || url.search || url.hash) return "";
    const parts = url.pathname.slice(prefix.length).split("/").map(decodeURIComponent);
    if (!parts.length || parts.some(part => !part || part === "." || part === ".." ||
      part.startsWith("_") || part.includes("/") || part.includes("\\"))) return "";
    return parts.join("/");
  } catch { return ""; }
}

export async function readDisplayManifest(context, bucket) {
  const { env } = context;
  if (!KINDS[bucket] || !env.SUPABASE_URL) return {};
  try {
    const result = await loadPublicCatalog(context, "manifest-" + bucket, 60, async () => {
      const response = await fetch(`${env.SUPABASE_URL.replace(/\/$/, "")}/storage/v1/object/public/${bucket}/_display/v1/manifest.json`, {
        signal: AbortSignal.timeout(1200)
      });
      if (!response.ok) return {ok:false};
      const data = await response.json();
      if (data?.version !== 1 || !data.images || typeof data.images !== "object" || Array.isArray(data.images)) return {ok:false};
      return {ok:true, images:data.images};
    });
    return result.value.ok ? result.value.images : {};
  } catch { return {}; }
}

export function displayImageUrl(env, bucket, original, kind, manifest) {
  const source = sourcePath(env, bucket, original);
  if (!source || !KINDS[bucket]?.has(kind) || !Object.hasOwn(manifest || {}, source) ||
      !Array.isArray(manifest[source]) || !manifest[source].includes(kind)) return "";
  const encoded = source.split("/").map(encodeURIComponent).join("/");
  return `${env.SUPABASE_URL.replace(/\/$/, "")}/storage/v1/object/public/${bucket}/_display/v1/${kind}/${encoded}.webp`;
}

import assert from "node:assert/strict";
import fs from "node:fs";
import { onRequestGet } from "../functions/api/public/home-gallery.js";

const sections = ["fielding-gloves", "catchers-mitts", "first-base-mitts", "custom-color-relaces", "vintage"];
const env = { SUPABASE_URL: "https://storage.example.test", SUPABASE_SERVICE_ROLE_KEY: "test-only-key" };
const request = new Request("https://preview.example.test/api/public/home-gallery");
const pending = [];
const context = { env, request, waitUntil(promise) { pending.push(promise); } };
const listings = Object.fromEntries(sections.map(section => [section, Array.from({ length: 3 }, (_, i) => ({ id: `${section}-${i}`, name: `${section}-${i}.jpg` }))]));
// Pagination must reach older objects; skip folder entries and placeholders.
listings[sections[0]] = Array.from({ length: 103 }, (_, i) => ({ id: `field-${i}`, name: `field-${i}.jpg` }));
listings[sections[1]].push({ name: "folder", id: null }, { name: ".emptyFolderPlaceholder", id: "placeholder" }, { name: "_hidden/nested.jpg", id: "nested" });
const cached = new Map();
let calls = [], inflight = 0, maxInflight = 0, failedSection = null, transientSection = null, retried = false;
let cacheBroken = false;
const originalFetch = globalThis.fetch;
const originalCaches = globalThis.caches;
globalThis.caches = {
  async open(name) {
    assert.equal(name, "murph-home-gallery-v1");
    if (cacheBroken) throw new Error("cache unavailable");
    return {
      async match(key) { return cached.get(key.url)?.clone(); },
      async put(key, value) {
        assert.match(value.headers.get("Cache-Control"), /max-age=30/);
        cached.set(key.url, value.clone());
      }
    };
  }
};
globalThis.fetch = async (url, options) => {
  assert.equal(url, `${env.SUPABASE_URL}/storage/v1/object/list/gallery`);
  assert.equal(options.headers.Authorization, `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`);
  assert.equal(options.method, "POST");
  const { prefix, offset, limit } = JSON.parse(options.body);
  assert.ok(sections.includes(prefix), `unexpected public prefix ${prefix}`);
  assert.equal(limit, 100);
  calls.push({ prefix, offset });
  inflight++;
  maxInflight = Math.max(inflight, maxInflight);
  await new Promise(resolve => setTimeout(resolve, 5));
  inflight--;
  if (prefix === failedSection) return new Response("failure", { status: 500 });
  if (prefix === transientSection && !retried) { retried = true; return new Response("busy", { status: 429 }); }
  return Response.json(listings[prefix].slice(offset, offset + limit));
};

function verifySample(body) {
  assert.equal(body.ok, true);
  assert.deepEqual(Object.keys(body).sort(), ["ok", "photos"]);
  assert.equal(body.photos.length, 10);
  assert.equal(new Set(body.photos.map(p => p.url)).size, 10);
  assert.ok(!JSON.stringify(body).includes(env.SUPABASE_SERVICE_ROLE_KEY));
  for (const section of sections) {
    const photos = body.photos.filter(p => p.url.includes(`/gallery/${section}/`));
    assert.equal(photos.length, 2);
    for (const p of photos) {
      assert.deepEqual(Object.keys(p).sort(), ["label", "url"]);
      assert.ok(p.url.endsWith(".jpg"));
      assert.ok(!p.url.includes("_hidden") && !p.url.includes("Placeholder"));
    }
  }
}

try {
  let response = await onRequestGet(context);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("X-Home-Gallery-Cache"), "MISS");
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  const first = await response.json();
  verifySample(first);
  await Promise.all(pending.splice(0));
  assert.equal(maxInflight, 5, "all five categories start in parallel");
  assert.deepEqual(calls.filter(c => c.prefix === sections[0]).map(c => c.offset), [0, 100]);
  assert.equal(calls.length, 6, "avoid order metadata queries");
  console.log("ok cold request: parallel categories, pagination, safe ten-photo projection");

  calls = [];
  const variants = new Set([JSON.stringify(first.photos)]);
  for (let i = 0; i < 5; i++) {
    response = await onRequestGet(context);
    assert.equal(response.headers.get("X-Home-Gallery-Cache"), "HIT");
    const body = await response.json();
    verifySample(body);
    variants.add(JSON.stringify(body.photos));
  }
  assert.equal(calls.length, 0, "cache hits do not reach Supabase");
  assert.ok(variants.size > 1, "cache returns fresh random samples, not a fixed list");
  console.log("ok warm cache: no storage requests; random samples remain random");

  cached.clear();
  // Simulate a hidden or moved photo being absent from the source after expiry.
  listings[sections[1]] = [{ id: "last-photo", name: "still-public.jpg" }];
  response = await onRequestGet(context);
  const changed = await response.json();
  assert.equal(changed.photos.length, 9);
  assert.equal(changed.photos.filter(p => p.url.includes(`/gallery/${sections[1]}/`)).length, 1);
  assert.ok(changed.photos.some(p => p.url.endsWith("/still-public.jpg")));
  await Promise.all(pending.splice(0));
  console.log("ok refreshed catalogue: respects removed photos and sparse categories");

  cached.clear();
  failedSection = sections[2];
  response = await onRequestGet(context);
  assert.equal(response.status, 502);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(await response.json(), { ok: false, error: "Gallery preview is unavailable." });
  assert.equal(cached.size, 0);
  failedSection = null;
  console.log("ok upstream failure: no partial/insecure response or cache entry");

  transientSection = sections[2];
  cacheBroken = true;
  response = await onRequestGet(context);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).photos.length, 9);
  assert.equal(retried, true);
  assert.equal(response.headers.get("X-Home-Gallery-Cache"), "MISS");
  console.log("ok optional cache and transient storage 429 recovery");

  response = await onRequestGet({ ...context, env: {} });
  assert.equal(response.status, 503);
  assert.equal((await response.json()).ok, false);
  console.log("ok missing binding: safe unavailable response");

  const main = fs.readFileSync(new URL("../assets/js/main.js", import.meta.url), "utf8");
  const html = fs.readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const preview = main.slice(main.indexOf("// Home gallery preview"), main.indexOf("// Past-customer newsletter invitation"));
  assert.match(preview, /fetch\("\/api\/public\/home-gallery"/);
  assert.doesNotMatch(preview, /listGalleryPhotos|\/api\/orders/);
  assert.match(preview, /data-full-src=/);
  assert.match(preview, /data-photos=/);
  assert.match(preview, /stage\.setAttribute\("aria-busy", "false"\)/);
  assert.match(html, /hero-bench-mobile\.webp[^\n]+width="749" height="936"/);
  assert.match(html, /hero-wide-bench\.webp[^\n]+width="1280" height="720"/);
  assert.match(html, /class="home-gallery-stage" aria-busy="true"/);
  console.log("ok client: lightweight endpoint, lightbox intact, reserved image dimensions");
} finally {
  globalThis.fetch = originalFetch;
  if (originalCaches === undefined) delete globalThis.caches;
  else globalThis.caches = originalCaches;
}

// Offline, deterministic regression coverage. No real network or admin data.
import assert from "node:assert/strict";
import fs from "node:fs";
import { createHmac } from "node:crypto";
import { onRequestGet as gallery } from "../functions/api/public/gallery.js";
import { onRequestGet as sale } from "../functions/api/gloves-for-sale.js";
import { onRequest as lace } from "../functions/api/lace-inventory.js";
import { invalidatePublicCatalogs, GALLERY_TTL, INVENTORY_TTL } from "../functions/_lib/public-catalog-cache.js";
import { dispatchRegisteredAction } from "../functions/api/orders.js";

const env = {SUPABASE_URL:"https://storage.example.test", SUPABASE_SERVICE_ROLE_KEY:"secret-test-only", ADMIN_SESSION_SECRET:"test"};
const base = env.SUPABASE_URL + "/storage/v1/object/public";
const salePhoto = base + "/gloves-for-sale/glove/photo.jpg";
const lacePhoto = base + "/lace/black/photo.jpg";
const req = (path, host = "preview.example.test") => ({env, request:new Request("https://" + host + path)});
const original = {fetch:globalThis.fetch, caches:globalThis.caches, now:Date.now};
const entries = new Map();
let clock = original.now(), calls = [], stock = 7, sold = false, hide = false, failGallery = false, cacheBroken = false;
Date.now = () => clock;
globalThis.caches = {
  async open(name) {
    if (cacheBroken) throw new Error("cache unavailable");
    return {
      async match(key) { return entries.get(name + key.url)?.clone(); },
      async put(key, value) {
        assert.match(value.headers.get("Cache-Control"), /^public, max-age=\d+$/);
        assert.ok(!((await value.clone().text()).includes(env.SUPABASE_SERVICE_ROLE_KEY)));
        entries.set(name + key.url, value.clone());
      },
      async delete(key) { return entries.delete(name + key.url); }
    };
  }
};
globalThis.fetch = async (url, options={}) => {
  calls.push(String(url));
  if (url.includes("/storage/v1/object/list/gallery")) {
    if (failGallery) return new Response("", {status:503});
    const {prefix} = JSON.parse(options.body);
    assert.ok(!prefix.includes("_hidden"));
    return Response.json(prefix === "fielding-gloves" && hide ? [] : [{id:"photo",name:prefix+".jpg"}]);
  }
  if (url.includes("/rest/v1/gallery_photo_links")) return Response.json([]);
  if (url.includes("manifest.json")) {
    return Response.json({version:1,images:url.includes("/lace/") ? {"black/photo.jpg":["swatch"]} : {"glove/photo.jpg":["card","detail"]}});
  }
  if (url.includes("/rest/v1/gloves_for_sale")) {
    assert.match(url,/glove_sale_photos\(\*\)/,"normal path must use one joined database request");
    const record = {id:"sale1",slug:"glove",title:"Glove",status:sold?"sold":"available",glove_sale_photos:[{id:"p",url:salePhoto,is_primary:true}]};
    return Response.json([record,{id:"sale2",slug:"hidden-glove",status:"hidden",glove_sale_photos:[]}]);
  }
  if (url.includes("/rest/v1/lace_inventory")) return Response.json([{color:"Black",active:true,quantity_on_hand:stock,photo_url:lacePhoto,private:"not exposed"}]);
  throw new Error("Unexpected upstream request " + url);
};
function resetCalls(){ calls=[]; }
async function body(response, hit) {
  assert.equal(response.status,200);
  assert.equal(response.headers.get("Cache-Control"),"no-store");
  assert.equal(response.headers.get("X-Public-Catalog-Cache"),hit);
  assert.match(response.headers.get("Server-Timing"),/^catalog;dur=\d+$/);
  return response.json();
}
try {
  const galleryReq = req("/api/public/gallery");
  let data = await body(await gallery(galleryReq), "MISS");
  assert.equal(Object.keys(data.sections).length,5);
  assert.equal(calls.filter(x=>x.includes("object/list/gallery")).length,5);
  resetCalls();
  await body(await gallery(galleryReq),"HIT");
  data = await body(await gallery(req("/api/public/gallery?category=fielding-gloves")),"HIT");
  assert.equal(data.sections["fielding-gloves"].total,1);
  assert.equal(Object.keys(data.sections).length,1);
  assert.equal(calls.length,0,"warm gallery overview and category require no network");
  console.log("PASS gallery cache: overview and category reuse, correct projection, zero warm upstream reads");

  const saleReq = req("/api/gloves-for-sale"), laceReq = req("/api/lace-inventory");
  data = await body(await sale(saleReq),"MISS");
  assert.equal(data.gloves.length,1,"hidden listing never returned");
  assert.match(data.gloves[0].primaryCardPhoto,/\.webp$/);
  assert.equal(calls.filter(x=>x.includes("/rest/v1/")).length,1);
  resetCalls();
  await body(await sale(saleReq),"HIT");
  assert.equal(calls.length,0);
  data = await body(await lace(laceReq),"MISS");
  assert.equal(data.inventory[0].quantity_on_hand,7);
  assert.equal(data.inventory[0].private,undefined);
  resetCalls();
  await body(await lace(laceReq),"HIT");
  assert.equal(calls.length,0);
  sold=true;
  data=await body(await sale(req("/api/gloves-for-sale?slug=glove")),"MISS");
  assert.equal(data.gloves[0].status,"sold","detail bypasses stale catalogue");
  assert.equal(calls.length,1,"detail reuses image manifest and reads only selected listing");
  assert.match(calls[0],/slug=eq\.glove/);
  console.log("PASS sale/lace cache: no warm upstream reads, fresh detail status, embedded sale photos");

  // Invalidate via an authorized dispatcher handler with actual write metadata.
  const admin = req("/api/orders");
  let acted=false;
  const fakeEntry = {auth:"session", effects:["db:lace_inventory:write"], handler:async()=>{acted=true;stock=2;return Response.json({ok:true});}};
  await dispatchRegisteredAction(fakeEntry,{...admin,body:{},jsonHeaders:{}});
  assert.equal(acted,false,"unauthorized writes do not invalidate cache");
  await body(await lace(laceReq),"HIT");
  const payload=Buffer.from(JSON.stringify({sub:"owner",role:"admin",exp:clock+60000})).toString("base64url");
  const signature=createHmac("sha256",env.ADMIN_SESSION_SECRET).update(payload).digest("base64url");
  await dispatchRegisteredAction(fakeEntry,{...admin,body:{_token:payload+"."+signature},jsonHeaders:{}});
  assert.ok(acted);
  data=await body(await lace(laceReq),"MISS");
  assert.equal(data.inventory[0].quantity_on_hand,2);
  resetCalls();
  await body(await sale(saleReq),"HIT");
  assert.equal(calls.length,0,"lace writes do not clear sale data");
  hide=true;
  await invalidatePublicCatalogs(admin,["storage:gallery:move","db:gallery_photo_links:write"]);
  data=await body(await gallery(galleryReq),"MISS");
  assert.equal(data.sections["fielding-gloves"].total,0);
  await invalidatePublicCatalogs(admin,["db:gloves_for_sale:write"]);
  data=await body(await sale(saleReq),"MISS");
  assert.equal(data.gloves[0].status,"sold");
  console.log("PASS scoped mutation invalidation: gallery visibility, sold status, lace stock");

  // Cache keys are isolated by host (preview/production) and have a hard TTL.
  stock=1;
  data=await body(await lace(req("/api/lace-inventory","production.example.test")),"MISS");
  assert.equal(data.inventory[0].quantity_on_hand,1);
  clock += (INVENTORY_TTL+1)*1000;
  resetCalls();
  data=await body(await lace(laceReq),"MISS");
  assert.equal(data.inventory[0].quantity_on_hand,1);
  assert.equal(calls.filter(x=>x.includes("manifest.json")).length,0,"warm manifest reused after inventory expiry");
  clock += (GALLERY_TTL+1)*1000;
  failGallery=true;
  assert.equal((await gallery(galleryReq)).status,502,"expired data cannot mask upstream errors");
  failGallery=false;
  await body(await gallery(galleryReq),"MISS");
  cacheBroken=true;
  assert.equal((await gallery(galleryReq)).status,200,"cache failure falls back to live data");
  console.log("PASS hard expiry, host isolation, manifest reuse, upstream/cache failure behavior");

  const layout=fs.readFileSync(new URL("../_layouts/default.html",import.meta.url),"utf8");
  const grid=fs.readFileSync(new URL("../gallery/index.html",import.meta.url),"utf8");
  const main=fs.readFileSync(new URL("../assets/js/main.js",import.meta.url),"utf8");
  const saleJS=fs.readFileSync(new URL("../for-sale/for-sale.js",import.meta.url),"utf8");
  assert.match(layout,/var pending = fetch\(endpoint/);
  for(const content of [grid,main,saleJS]) assert.match(content,/window\.mmCatalogFetch\(endpoint\)/);
  assert.match(saleJS,/fetchGloves\(slug\)/);
  console.log("PASS public pages consume early request and detail asks only for selected slug");
} finally {
  Date.now=original.now;
  globalThis.fetch=original.fetch;
  if (original.caches===undefined) delete globalThis.caches; else globalThis.caches=original.caches;
}

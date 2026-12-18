import assert from "node:assert/strict";
import fs from "node:fs";
import { onRequestGet as gallery } from "../functions/api/public/gallery.js";
import { onRequestGet as sale } from "../functions/api/gloves-for-sale.js";
import { onRequest as lace } from "../functions/api/lace-inventory.js";
import { displayImageUrl } from "../functions/_lib/display-images.js";
const env = { SUPABASE_URL:"https://storage.example.test", SUPABASE_SERVICE_ROLE_KEY:"test-key" };
const base = env.SUPABASE_URL + "/storage/v1/object/public";
const sections = ["fielding-gloves","catchers-mitts","first-base-mitts","custom-color-relaces","vintage"];
const field = base+"/gallery/fielding-gloves/";
const saleOriginal=base+"/gloves-for-sale/glove/photo.jpg";
const laceOriginal=base+"/lace/black/photo.jpg";
const publicSale={id:"s1",slug:"glove",title:"Test glove",status:"available"};
const originalFetch=globalThis.fetch;
let calls=[], manifests=true, failGallery=false;
let inflight=0,maxInflight=0;
globalThis.fetch=async (url, options={})=>{
  calls.push(String(url));
  if (url.includes("/storage/v1/object/list/gallery")) {
    const {prefix,offset,limit}=JSON.parse(options.body);
    assert.ok(sections.includes(prefix), "Never list a hidden prefix");
    inflight++;maxInflight=Math.max(maxInflight,inflight);
    await new Promise(r=>setTimeout(r,5));inflight--;
    if (failGallery) return new Response("",{status:500});
    const names=prefix===sections[0]?["a.jpg","cover space.jpg","z.jpg",...Array.from({length:102},(_,i)=>`other-${i}.jpg`),"folder"]:["1.jpg"];
    return Response.json(names.slice(offset,offset+limit).map(name=>({name,id:name==="folder"?null:"id"})));
  }
  if (url.includes("/rest/v1/gallery_photo_links")) return Response.json([
    {photo_url:field+"a.jpg", order_number:"100", private:"not exposed"},
    {photo_url:field+"cover space.jpg",order_number:"100",is_cover:true},
    {photo_url:field+"z.jpg",group_key:"group"},
    {photo_url:base+"/gallery/_hidden/fielding-gloves/hidden.jpg",order_number:"110"}
  ]);
  if (url.includes("manifest.json")) {
    if (!manifests) return new Response("",{status:404});
    return Response.json({version:1,images:url.includes("/lace/")?{"black/photo.jpg":["swatch"]}:{"glove/photo.jpg":["card","detail"]}});
  }
  if (url.includes("/rest/v1/gloves_for_sale")) return Response.json([publicSale]);
  if (url.includes("/rest/v1/glove_sale_photos")) return Response.json([{id:"p",glove_id:"s1",url:saleOriginal,is_primary:true}]);
  if (url.includes("/rest/v1/lace_inventory")) return Response.json([{color:"Black",active:true,quantity_on_hand:5,photo_url:laceOriginal}]);
  throw new Error("Unexpected request "+url);
};
try {
  const req=path=>({env,request:new Request("https://preview.example.test"+path)});
  let res=await gallery(req("/api/public/gallery")),data=await res.json();
  assert.equal(res.status,200);
  assert.equal(Object.keys(data.sections).length,5);
  assert.equal(data.sections[sections[0]].total,104);
  assert.equal(data.sections[sections[0]].albums.length,5);
  assert.equal(data.sections[sections[0]].albums[0].cover,field+"cover%20space.jpg");
  assert.deepEqual(data.sections[sections[0]].albums[0].photos,[field+"cover%20space.jpg",field+"a.jpg"]);
  assert.ok(!JSON.stringify(data).includes("order_number")&&!JSON.stringify(data).includes("_hidden")&&!JSON.stringify(data).includes("test-key"));
  assert.equal(maxInflight,5);
  console.log("PASS gallery overview: parallel listing, album counts, covers, safe public projection");
  calls=[];
  res=await gallery(req("/api/public/gallery?category=fielding-gloves"));data=await res.json();
  assert.equal(data.sections[sections[0]].albums.length,104);
  assert.equal(calls.filter(x=>x.includes("object/list/")).length,2);
  assert.equal((await gallery(req("/api/public/gallery?category=_hidden"))).status,400);
  failGallery=true;assert.equal((await gallery(req("/api/public/gallery"))).status,502);failGallery=false;
  console.log("PASS category-only pagination, rejection of unknown/hidden prefixes, upstream failures");
  assert.equal(displayImageUrl(env,"lace","https://evil.example/storage/v1/object/public/lace/black/photo.jpg","swatch",{"black/photo.jpg":["swatch"]}),"");
  assert.equal(displayImageUrl(env,"lace",base+"/lace/_hidden/photo.jpg","swatch",{"_hidden/photo.jpg":["swatch"]}),"");
  assert.equal(displayImageUrl(env,"lace",laceOriginal,"swatch",{}),"");
  data=await (await sale(req("/api/gloves-for-sale"))).json();
  assert.equal(data.gloves[0].primaryPhoto,saleOriginal);
  assert.equal(data.gloves[0].primaryCardPhoto,base+"/gloves-for-sale/_display/v1/card/glove/photo.jpg.webp");
  assert.equal(data.gloves[0].photos[0].displayUrl,base+"/gloves-for-sale/_display/v1/detail/glove/photo.jpg.webp");
  data=await (await lace(req("/api/lace-inventory"))).json();
  assert.equal(data.inventory[0].display_photo_url,base+"/lace/_display/v1/swatch/black/photo.jpg.webp");
  assert.equal(data.inventory[0].quantity_on_hand,5);
  manifests=false;
  data=await (await sale(req("/api/gloves-for-sale"))).json();
  assert.equal(data.gloves[0].primaryCardPhoto,"");
  assert.equal(data.gloves[0].primaryPhoto,saleOriginal);
  data=await (await lace(req("/api/lace-inventory"))).json();
  assert.equal(data.inventory[0].display_photo_url,"");
  assert.equal(data.inventory[0].photo_url,laceOriginal);
  assert.ok(!calls.some(url=>url.includes("/render/image/")));
  console.log("PASS pre-generated variants, missing manifest/original fallback, origin/path protection, no paid transform");
  const js=fs.readFileSync(new URL("../assets/js/main.js",import.meta.url),"utf8");
  assert.ok(!js.includes("function loadImage(src)"));
  assert.match(js,/mmLoadVisibleImages\(container\)/);
  assert.match(js,/disclosure\.addEventListener\("toggle"/);
  const saleJs=fs.readFileSync(new URL("../for-sale/for-sale.js",import.meta.url),"utf8");
  assert.match(saleJs,/data-sale-src/);
  assert.match(saleJs,/setSaleImage\(image, image\.dataset\.saleSrc/);
  console.log("PASS gallery/lace viewport loading and selected slide behavior source guard");
} finally {globalThis.fetch=originalFetch;}

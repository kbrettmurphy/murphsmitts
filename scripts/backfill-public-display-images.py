#!/usr/bin/env python3
"""Generate free display-size WebPs for the currently public sale/lace photos.

Dry run is the default: no uploads, no DB changes, no paid image service.
With --apply and the owner's existing SUPABASE_SERVICE_ROLE_KEY, add ONLY
versioned display objects and update a small manifest in each existing bucket.
Originals, gallery/customer photos, inventory and listing records stay intact.
Repeat after adding/replacing sale or lace photos; existing copies are skipped.
"""
import argparse
import io
import json
import os
import sys
from urllib.error import HTTPError
from urllib.parse import quote, unquote, urlsplit
from urllib.request import Request, build_opener, HTTPRedirectHandler, urlopen
from PIL import Image, ImageOps

SITE = "https://murphsmitts.com"
SIZES = {"gloves-for-sale": {"card": 480, "detail": 1600}, "lace": {"swatch": 360}}
MAX_DOWNLOAD = 25 * 1024 * 1024
USER_AGENT = "Mozilla/5.0 (compatible; MurphsMittsDisplayBackfill/1.0)"
Image.MAX_IMAGE_PIXELS = 60_000_000

class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None

storage_opener = build_opener(NoRedirect())

def get_json(url):
    with urlopen(Request(url, headers={"User-Agent": USER_AGENT}), timeout=30) as resp:
        return json.load(resp)

def object_url(base, bucket, path, public=False):
    return f"{base}/storage/v1/object/{'public/' if public else ''}{quote(bucket)}/{quote(path, safe='/')}"

def source_path(base, bucket, url):
    if not isinstance(url, str):
        return None
    u = urlsplit(url)
    prefix = f"/storage/v1/object/public/{bucket}/"
    if (u.scheme, u.netloc) != (urlsplit(base).scheme, urlsplit(base).netloc) or not u.path.startswith(prefix) or u.query or u.fragment:
        return None
    parts = [unquote(x) for x in u.path[len(prefix):].split("/")]
    if any(not x or x in (".", "..") or x.startswith("_") or "/" in x or "\\" in x for x in parts):
        return None
    return "/".join(parts)

def manifest(base, bucket):
    try:
        data = get_json(object_url(base, bucket, "_display/v1/manifest.json", True))
        if data.get("version") != 1 or not isinstance(data.get("images"), dict):
            raise ValueError("Invalid display manifest; refusing to overwrite it.")
        return data["images"]
    except HTTPError as e:
        if e.code in (400, 404):
            return {}
        raise

def put(base, bucket, path, data, kind, key, upsert=False):
    # Direct HTTPS only; do not redirect the service-role credential elsewhere.
    request = Request(object_url(base, bucket, path), data=data, method="POST", headers={
        "Authorization": f"Bearer {key}", "apikey": key, "User-Agent": USER_AGENT,
        "Content-Type": kind, "x-upsert": "true" if upsert else "false",
        "Cache-Control": "public, max-age=60" if upsert else "public, max-age=31536000, immutable",
    })
    try:
        with storage_opener.open(request, timeout=60) as r:
            if r.status not in (200, 201):
                raise RuntimeError("Unexpected Storage upload status")
    except HTTPError as e:
        # Never overwrite an existing display object. Verify it is accessible
        # before claiming a prior copy is ready.
        if not upsert and e.code in (400, 409):
            with storage_opener.open(Request(object_url(base,bucket,path,True),method="HEAD"), timeout=20) as r:
                if r.status == 200 and r.headers.get("Content-Type","").startswith("image/"):
                    return
        raise

def read_image(base, bucket, path):
    url = object_url(base, bucket, path, True)
    with storage_opener.open(Request(url, headers={"User-Agent": USER_AGENT}), timeout=45) as response:
        data = response.read(MAX_DOWNLOAD + 1)
    if len(data) > MAX_DOWNLOAD:
        raise ValueError("Original exceeds 25 MB limit")
    with Image.open(io.BytesIO(data)) as raw:
        output = ImageOps.exif_transpose(raw)
        return output.convert("RGBA" if output.mode == "RGBA" else "RGB"), len(data)

def encode(image, size, quality):
    out = image.copy()
    out.thumbnail((size, size), Image.Resampling.LANCZOS)
    buf = io.BytesIO()
    out.save(buf, "WEBP", quality=quality, method=6)
    return buf.getvalue()

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true", help="Upload additive WebP copies and refresh manifests")
    parser.add_argument("--env-file", help="Read SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY from your existing local .dev.vars/.env (never printed)")
    args = parser.parse_args()
    settings = {}
    if args.env_file:
        with open(args.env_file, encoding="utf-8") as file:
            for line in file:
                name, sep, value = line.strip().removeprefix("export ").partition("=")
                if sep and name.strip() in ("SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY"):
                    settings[name.strip()] = value.strip().strip("\"'")
    base = os.environ.get("SUPABASE_URL", settings.get("SUPABASE_URL", "")).rstrip("/")
    role_key = os.environ.get("SUPABASE_SERVICE_ROLE_KEY", settings.get("SUPABASE_SERVICE_ROLE_KEY", ""))
    parsed = urlsplit(base)
    if parsed.scheme != "https" or not parsed.netloc.endswith(".supabase.co") or parsed.path or parsed.query or parsed.fragment or parsed.username:
        parser.error("Set SUPABASE_URL to your existing HTTPS Supabase project URL.")
    if args.apply and not role_key:
        parser.error("Set SUPABASE_SERVICE_ROLE_KEY locally for --apply; never paste it into chat.")
    sales = get_json(SITE + "/api/gloves-for-sale")
    lace = get_json(SITE + "/api/lace-inventory")
    if not sales.get("ok") or not lace.get("ok"):
        raise RuntimeError("Could not load public catalogues; no changes made.")
    urls = {"gloves-for-sale": set(), "lace": set()}
    for glove in sales["gloves"]:
        if glove.get("status") == "hidden":
            continue
        for photo in glove.get("photos", []):
            if photo.get("url"):
                urls["gloves-for-sale"].add(photo["url"])
        for field in ("primaryPhoto", "hoverPhoto"):
            if glove.get(field):
                urls["gloves-for-sale"].add(glove[field])
    for item in lace["inventory"]:
        if item.get("active") is not False and item.get("photo_url") and not any(x in str(item.get("color","")).lower() for x in ("pink", "vintage")):
            urls["lace"].add(item["photo_url"])

    added = total_bytes = 0
    failures = 0
    for bucket, images in urls.items():
        current = manifest(base, bucket)
        changed = False
        for url in sorted(images):
            path = source_path(base, bucket, url)
            if not path:
                print(f"Skipped non-matching {bucket} source")
                continue
            done = set(current.get(path, []))
            needed = set(SIZES[bucket]) - done
            if not needed:
                continue
            try:
                image, original_size = read_image(base, bucket, path)
                for kind in sorted(needed):
                    payload = encode(image, SIZES[bucket][kind], 85 if kind == "detail" else 80)
                    print(f"{bucket}: {kind} {original_size/1024:.0f} KiB -> {len(payload)/1024:.0f} KiB")
                    if args.apply:
                        put(base,bucket,f"_display/v1/{kind}/{path}.webp",payload,"image/webp",role_key)
                        done.add(kind)
                        current[path] = sorted(done)
                        changed = True
                    total_bytes += len(payload)
                    added += 1
            except (ValueError, OSError, RuntimeError, HTTPError) as e:
                # Report only the exception type, not headers or credentials.
                print(f"Could not process one {bucket} photo ({type(e).__name__}); original remains available.",file=sys.stderr)
                failures += 1
        if args.apply and changed:
            data = json.dumps({"version":1,"images":current}, separators=(",",":")).encode()
            put(base,bucket,"_display/v1/manifest.json",data,"application/json",role_key,upsert=True)
    print(f"{'Uploaded/verified' if args.apply else 'Would add'} {added} WebPs, {total_bytes/1024/1024:.2f} MiB of display files.")
    print("Originals and database rows untouched. No image transformation service used.")
    if not args.apply:
        print("Dry run only. Add --apply after reviewing the estimate.")
    return 1 if failures else 0

if __name__ == "__main__":
    sys.exit(main())

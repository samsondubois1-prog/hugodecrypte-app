"""Fetch Instagram posts via Apify, merge history, and cache images locally to prevent CDN expiry."""
import argparse
import json
import os
import re
import time
import urllib.request
from datetime import datetime

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_PATH = os.path.join(ROOT_DIR, "public", "data", "instagram.json")
IMG_CACHE_DIR = os.path.join(ROOT_DIR, "public", "images", "ig_cache")
MAX_IMAGE_AGE_DAYS = 60

MONTHS_FR = {
    1: "janvier", 2: "février", 3: "mars", 4: "avril",
    5: "mai", 6: "juin", 7: "juillet", 8: "août",
    9: "septembre", 10: "octobre", 11: "novembre", 12: "décembre"
}


def format_date_fr(dt: datetime) -> str:
    return f"{dt.day} {MONTHS_FR[dt.month]} {dt.year}"


def parse_timestamp(raw_time) -> datetime:
    if not raw_time:
        return datetime.now()
    try:
        if isinstance(raw_time, (int, float)):
            val = float(raw_time)
            if val > 1e12:
                val /= 1000.0
            return datetime.fromtimestamp(val)
        if isinstance(raw_time, str):
            if raw_time.isdigit():
                val = float(raw_time)
                if val > 1e12:
                    val /= 1000.0
                return datetime.fromtimestamp(val)
            return datetime.fromisoformat(raw_time.replace("Z", "+00:00"))
    except Exception:
        pass
    return datetime.now()


def load_existing() -> list:
    if os.path.exists(OUT_PATH):
        try:
            with open(OUT_PATH, "r", encoding="utf-8") as f:
                data = json.load(f)
                return data if isinstance(data, list) else []
        except Exception:
            pass
    return []


def cache_image_locally(url: str, post_id: str, idx: int) -> str:
    """Download an Instagram image locally so it never expires. Returns relative web path on success."""
    if not url or not url.startswith("http"):
        return url
    safe_id = re.sub(r"[^a-zA-Z0-9_-]", "", str(post_id))[:40] or "post"
    os.makedirs(IMG_CACHE_DIR, exist_ok=True)
    filename = f"{safe_id}_{idx:02d}.jpg"
    local_path = os.path.join(IMG_CACHE_DIR, filename)
    rel_url = f"images/ig_cache/{filename}"

    if os.path.exists(local_path) and os.path.getsize(local_path) > 1024:
        return rel_url

    try:
        req = urllib.request.Request(url, headers={
            "User-Agent": "Mozilla/5.0",
            "Referer": "https://www.instagram.com/",
        })
        with urllib.request.urlopen(req, timeout=12) as resp:
            if resp.status == 200:
                blob = resp.read()
                if len(blob) > 1024:
                    with open(local_path, "wb") as f:
                        f.write(blob)
                    return rel_url
    except Exception:
        pass
    return url


def prune_old_images():
    if not os.path.exists(IMG_CACHE_DIR):
        return
    cutoff = time.time() - MAX_IMAGE_AGE_DAYS * 86400
    for name in os.listdir(IMG_CACHE_DIR):
        full = os.path.join(IMG_CACHE_DIR, name)
        try:
            if os.path.isfile(full) and os.path.getmtime(full) < cutoff:
                os.remove(full)
        except Exception:
            pass


def fetch_instagram_data(min_interval_hours: float = 0, cache_images: bool = True, cache_existing: bool = False) -> list:
    existing = load_existing()
    by_id = {str(p["id"]): p for p in existing if p.get("id")}

    if cache_existing:
        print("💾 Mise en cache locale des images Instagram encore valides...")
        cached_count = 0
        for p in by_id.values():
            new_imgs = []
            for idx, img in enumerate(p.get("images") or []):
                res = cache_image_locally(img, p["id"], idx)
                if res.startswith("images/ig_cache/"):
                    cached_count += 1
                new_imgs.append(res)
            if new_imgs:
                p["images"] = new_imgs
                p["imageUrl"] = new_imgs[0]
        merged = sorted(by_id.values(), key=lambda x: x.get("timestamp", 0), reverse=True)
        os.makedirs(os.path.dirname(OUT_PATH), exist_ok=True)
        with open(OUT_PATH, "w", encoding="utf-8") as f:
            json.dump(merged, f, ensure_ascii=False, separators=(",", ":"))
        print(f"✅ {cached_count} images Instagram sauvegardées en local.")
        prune_old_images()
        return merged

    token = os.environ.get("APIFY_TOKEN")
    if not token:
        print("ℹ️ APIFY_TOKEN absent — conservation des posts Instagram existants.")
        return existing

    if min_interval_hours > 0 and os.path.exists(OUT_PATH):
        age_hours = (time.time() - os.path.getmtime(OUT_PATH)) / 3600.0
        if age_hours < min_interval_hours:
            print(f"⏭️ Instagram mis à jour il y a {age_hours:.1f} h (< {min_interval_hours} h) — ignoré pour préserver les crédits Apify.")
            return existing

    print("📸 Récupération des posts Instagram via Apify...")
    try:
        from apify_client import ApifyClient

        client = ApifyClient(token)
        run_input = {
            "directUrls": ["https://www.instagram.com/hugodecrypte/"],
            "resultsType": "posts",
            "resultsLimit": 100,
        }

        run = client.actor("apify/instagram-scraper").call(run_input=run_input)
        dataset_id = run.get("defaultDatasetId") if isinstance(run, dict) else None
        if not dataset_id:
            dataset_items = client.actor("apify/instagram-scraper").last_run().dataset().list_items().items
        else:
            dataset_items = client.dataset(dataset_id).list_items().items

        new_count = 0
        for item in dataset_items:
            url = item.get("url") or ""
            is_reel = item.get("isVideo") or item.get("type") == "Video" or "/reel/" in url
            if is_reel:
                continue

            post_id = str(item.get("id") or item.get("shortCode") or "")
            if not post_id:
                continue

            raw_images = []
            if item.get("displayUrl"):
                raw_images.append(item["displayUrl"])
            if isinstance(item.get("images"), list):
                raw_images.extend(item["images"])
            for child in (item.get("childPosts") or []):
                if isinstance(child, dict) and child.get("displayUrl"):
                    raw_images.append(child["displayUrl"])
            if not raw_images and item.get("imageUrl"):
                raw_images.append(item["imageUrl"])

            images = []
            for img in raw_images:
                if img and img not in images:
                    images.append(img)
            if not images:
                continue

            if cache_images:
                images = [cache_image_locally(img, post_id, idx) for idx, img in enumerate(images)]

            dt = parse_timestamp(item.get("timestamp") or item.get("takenAt"))
            caption = (item.get("caption") or "").strip()
            title = caption.splitlines()[0].strip() if caption else "Post Instagram"
            title = re.sub(r"\s+", " ", title)
            if len(title) > 110:
                title = title[:110].rsplit(" ", 1)[0].rstrip(" ,;:-—") + "…"
            likes = int(item.get("likesCount") or item.get("likes_count") or 0)
            comments = int(item.get("commentsCount") or item.get("comments_count") or 0)
            shortcode = item.get("shortCode") or ""
            permalink = url or (f"https://www.instagram.com/p/{shortcode}/" if shortcode else "https://www.instagram.com/hugodecrypte/")

            if post_id not in by_id:
                new_count += 1

            by_id[post_id] = {
                "type": "instagram",
                "id": post_id,
                "title": title,
                "caption": caption,
                "imageUrl": images[0],
                "images": images,
                "likes": likes,
                "comments": comments,
                "engagement": likes + comments * 2,
                "url": permalink,
                "date": format_date_fr(dt),
                "dateIso": dt.strftime("%Y-%m-%d"),
                "timestamp": dt.timestamp(),
            }

        merged = sorted(by_id.values(), key=lambda x: x.get("timestamp", 0), reverse=True)
        os.makedirs(os.path.dirname(OUT_PATH), exist_ok=True)
        with open(OUT_PATH, "w", encoding="utf-8") as f:
            json.dump(merged, f, ensure_ascii=False, separators=(",", ":"))

        prune_old_images()
        print(f"✅ Instagram fusionné : {len(merged)} posts au total ({new_count} nouveaux).")
        return merged

    except Exception as exc:
        print(f"❌ Erreur Apify : {exc} — conservation du cache existant.")
        return existing


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--min-interval-hours", type=float, default=0, help="Skip scraping if cache is fresher than N hours")
    parser.add_argument("--no-cache-images", action="store_true", help="Do not download Instagram images locally")
    parser.add_argument("--cache-existing", action="store_true", help="Download still-valid images from existing instagram.json")
    args = parser.parse_args()
    fetch_instagram_data(
        min_interval_hours=args.min_interval_hours,
        cache_images=not args.no_cache_images,
        cache_existing=args.cache_existing,
    )

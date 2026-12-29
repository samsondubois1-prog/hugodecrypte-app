"""Synchronize Podcasts (Acast RSS), YouTube (API or RSS fallback), and Instagram into split JSON files."""
import argparse
import html
import json
import os
import re
import time
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA_DIR = os.path.join(ROOT_DIR, "public", "data")

ACAST_RSS = "https://feeds.acast.com/public/shows/95497e34-ecc2-596a-b910-bb3342918621"
YT_CHANNELS = {
    "actus": "UCAcAnMF0OrCtUep3Y4M-ZPw",
    "grands_formats": "UCUo1RqYV8tGjV38sQ8S5p9A",
}

MONTHS_FR = {
    1: "janvier", 2: "février", 3: "mars", 4: "avril",
    5: "mai", 6: "juin", 7: "juillet", 8: "août",
    9: "septembre", 10: "octobre", 11: "novembre", 12: "décembre"
}

PROMO_PATTERNS = [
    r"chaque jour,?\s*en\s+(moins de \d+ minutes|quelques minutes)",
    r"pour découvrir et vous abonner",
    r"notre cha[îi]ne",
    r"l['’]actualit[ée] au quotidien sur",
    r"pour trouver un stage",
    r"notre jobboard",
    r"l['’]essentiel de l['’]actualit[ée],?\s*gratuitement",
    r"et pour suivre l['’]actualit[ée] sur",
    r"pour suivre notre actualit[ée]",
    r"ce format existe aussi",
    r"ma bd disponible",
    r"pour retrouver",
    r"hébergé par acast",
    r"visitez\s+acast\.com",
    r"retrouvez[- ]nous",
    r"abonnez[- ]vous",
    r"pour aller plus loin\s*:",
    r"crédits?\s*(musiques?|montage|son|vidéo)?\s*:",
    r"hdmedia\s*/\s*unfold",
    r"écriture\s*:",
    r"journalistes?\s*:",
    r"rédact(eur|rice)",
    r"programmateur\s*:",
    r"chef opv",
    r"cadreurs?\s*:",
    r"électro\s*:",
    r"ingénieur du son",
    r"régisseur",
    r"photographe\s*:",
    r"maquilleuse\s*:",
    r"traduction\s*:",
    r"montage\s*(formats courts)?\s*:",
    r"étalonnage\s*:",
    r"mixage\s*:",
    r"miniature\s*:",
    r"doublage\s*:",
    r"comédien(ne)? voix",
    r"producteur\s*:",
    r"coordinateur",
    r"chargée? de (production|post-production)",
    r"administratrice de production",
    r"directrice commerciale",
    r"responsable des partenariats",
    r"conceptrices?-rédactrices?",
    r"voix partenariat",
    r"vidéo produite par",
    r"entretien écrit et mené par",
    r"^[—–\-_=]{3,}$",
    r"^https?://hugodecrypte\.com",
    r"des liens pour en savoir plus",
    r"sommaire\s*:?\s*$",
    r"^[📺📲🗞️💼📚🎧🌐🔗🎙️👉➡️🚨]\s*(notre|pour|l['’]essentiel|ma bd|ce format|suivez|abonnez|retrouvez)",
    r"^\*\*📺",
    r"toutes les apps de podcast",
    r"spotify|apple podcasts|deezer",
    r"retrouvez aussi",
    r"notre autre cha[îi]ne",
    r"sur nos r[ée]seaux",
    r"suivez[- ]moi sur",
]

PROMO_RE = re.compile("|".join(PROMO_PATTERNS), re.IGNORECASE)
LINK_TAG_RE = re.compile(r'<a\s+[^>]*href=["\'](https?://[^"\']+)["\'][^>]*>(.*?)</a>', re.IGNORECASE | re.DOTALL)


def format_date_fr(dt: datetime) -> str:
    return f"{dt.day} {MONTHS_FR[dt.month]} {dt.year}"


def strip_tags(raw: str) -> str:
    txt = re.sub(r"<[^>]+>", " ", raw)
    txt = html.unescape(txt)
    return re.sub(r"\s+", " ", txt).strip()


def is_promo_line(line: str) -> bool:
    clean = line.strip()
    if len(clean) < 3:
        return True
    if PROMO_RE.search(clean):
        return True
    if "hugodecrypte.com/" in clean.lower() and len(clean) < 120:
        return True
    if "acast.com/privacy" in clean.lower():
        return True
    return False


def parse_duration_to_seconds(val: str) -> int:
    if not val:
        return 0
    val = val.strip()
    if val.isdigit():
        return int(val)
    if ":" in val:
        parts = [int(p) for p in val.split(":") if p.isdigit()]
        if len(parts) == 3:
            return parts[0] * 3600 + parts[1] * 60 + parts[2]
        if len(parts) == 2:
            return parts[0] * 60 + parts[1]
    match = re.match(r"PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?", val)
    if match:
        h, m, s = (int(match.group(i) or 0) for i in (1, 2, 3))
        return h * 3600 + m * 60 + s
    return 0


def parse_podcast_description(raw_html: str):
    if not raw_html:
        return "", [], []
    normalized = re.sub(r"</(p|div|li|h[1-6])>", "\n", raw_html, flags=re.IGNORECASE)
    normalized = re.sub(r"<br\s*/?>", "\n", normalized, flags=re.IGNORECASE)
    normalized = re.sub(r"<hr\s*/?>", "\n---\n", normalized, flags=re.IGNORECASE)

    summary_lines, topics, chapters = [], [], []
    in_credits = False
    for block in normalized.split("\n"):
        plain = strip_tags(block)
        if not plain:
            continue
        low = plain.lower()
        if any(k in low for k in ["hébergé par acast", "vidéo produite par hugodécrypte", "hdmedia / unfold", "entretien écrit et mené par"]):
            in_credits = True
        if in_credits or plain.strip() in ("---", "———") or is_promo_line(plain):
            continue

        tc_match = re.match(r"^(\d{1,2}:\d{2}(?::\d{2})?)\s*[-–—:]?\s*(.+)$", plain)
        if tc_match:
            tc_str, label = tc_match.group(1), tc_match.group(2).strip()
            chapters.append({"time": tc_str, "seconds": parse_duration_to_seconds(tc_str), "label": label[:180]})
            continue

        links = []
        for m in LINK_TAG_RE.finditer(block):
            href = html.unescape(m.group(1)).strip()
            label = strip_tags(m.group(2)).strip(" ,;:")
            if not label or "hugodecrypte.com" in href.lower() or "acast.com" in href.lower():
                continue
            href = re.sub(r"[?&]utm_source=[^&]*", "", href)
            href = re.sub(r"\?$", "", href)
            if href.startswith("http"):
                links.append({"label": label[:60], "url": href})

        if links and ":" in plain:
            topic_label = re.sub(r"\*+", "", plain.split(":", 1)[0]).strip(" •-*▪▶🔗")
            if 2 <= len(topic_label) <= 90 and not topic_label.lower().startswith("http"):
                topics.append({"topic": topic_label, "sources": links[:6]})
                continue

        clean_plain = re.sub(r"\*+", "", plain).strip(" •-*▪▶")
        if clean_plain.startswith("http") and len(clean_plain.split()) == 1:
            continue
        if len(clean_plain) > 6 and not is_promo_line(clean_plain):
            summary_lines.append(clean_plain[:400])

    return "\n".join(summary_lines[:6]), topics[:12], chapters[:30]


def classify_podcast_theme(title: str) -> str:
    tl = (title or "").strip().lower()
    if re.search(r"\(\s*pop\s*\)|^pop\s*[-–:]|\bpop\s+culture\b", tl):
        return "Culture"
    if re.search(r"\(\s*itw\s*\)|\binterview\b|\binterviewer\b|\bentretien\b|\bface à face\b", tl):
        return "Interviews"
    if re.search(r"\b(cinéma|film|oscar|césar|album|concert|festival de cannes|jeux vidéo|gta|netflix|disney\+|manga|bande dessinée|série)\b", tl):
        return "Culture"
    return "Actus"


def clean_youtube_description(raw_desc: str) -> str:
    if not raw_desc:
        return ""
    lines = []
    for raw_line in raw_desc.splitlines():
        line = raw_line.strip()
        if not line or is_promo_line(line):
            continue
        lines.append(line)
        if len(lines) >= 8:
            break
    return "\n".join(lines)[:600]


def load_json(name: str, default):
    path = os.path.join(DATA_DIR, name)
    if os.path.exists(path):
        try:
            with open(path, "r", encoding="utf-8") as f:
                return json.load(f)
        except Exception:
            pass
    return default


def save_json(name: str, payload):
    os.makedirs(DATA_DIR, exist_ok=True)
    path = os.path.join(DATA_DIR, name)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, separators=(",", ":"))


def fetch_podcasts() -> list:
    print("🎙️ Extraction des podcasts Acast...")
    ns = {"itunes": "http://www.itunes.com/dtds/podcast-1.0.dtd"}
    xml_data = None
    last_err = None
    for attempt in range(3):
        try:
            req = urllib.request.Request(ACAST_RSS, headers={"User-Agent": "Mozilla/5.0"})
            with urllib.request.urlopen(req, timeout=25) as resp:
                xml_data = resp.read()
            break
        except Exception as exc:
            last_err = exc
            if attempt < 2:
                time.sleep(2 * (attempt + 1))

    if xml_data is None:
        print(f"❌ Erreur podcasts : {last_err} — conservation du cache existant.")
        return load_json("podcasts.json", [])

    try:
        root = ET.fromstring(xml_data)
        channel = root.find("channel")
        channel_img_el = channel.find("itunes:image", ns)
        default_img = channel_img_el.get("href") if channel_img_el is not None else ""

        podcasts = []
        for idx, item in enumerate(channel.findall("item")):
            enclosure = item.find("enclosure")
            audio_url = enclosure.get("url") if enclosure is not None else ""
            if not audio_url:
                continue

            title = (item.findtext("title") or "Podcast HugoDécrypte").strip()
            guid = (item.findtext("guid") or f"pod-{idx}").strip()
            pub_date = (item.findtext("pubDate") or "").strip()
            raw_desc = item.findtext("description") or ""
            dur_raw = item.findtext("itunes:duration", default="", namespaces=ns)
            img_el = item.find("itunes:image", ns)
            ep_img = img_el.get("href") if img_el is not None else default_img

            try:
                dt = datetime.strptime(pub_date[:25], "%a, %d %b %Y %H:%M:%S")
            except Exception:
                dt = datetime.now()

            summary, topics, chapters = parse_podcast_description(raw_desc)
            entry = {
                "type": "podcast",
                "id": f"pod-{re.sub(r'[^a-zA-Z0-9_-]', '', guid)[:28] or idx}",
                "title": re.sub(r"\s+", " ", title),
                "theme": classify_podcast_theme(title),
                "audioUrl": audio_url,
                "summary": summary,
                "topics": topics,
                "chapters": chapters,
                "date": format_date_fr(dt),
                "dateIso": dt.strftime("%Y-%m-%d"),
                "timestamp": dt.timestamp(),
            }
            if ep_img:
                entry["imageUrl"] = ep_img
            dur_secs = parse_duration_to_seconds(dur_raw)
            if dur_secs > 0:
                entry["duration"] = dur_secs
            podcasts.append(entry)

        podcasts.sort(key=lambda x: x["timestamp"], reverse=True)
        print(f"✅ {len(podcasts)} podcasts synchronisés.")
        return podcasts
    except Exception as exc:
        print(f"❌ Erreur podcasts : {exc} — conservation du cache existant.")
        return load_json("podcasts.json", [])


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def detect_youtube_short(video_id: str) -> str:
    """Detect whether a YouTube video is a Short without an API key."""
    url = f"https://www.youtube.com/shorts/{video_id}"
    opener = urllib.request.build_opener(_NoRedirect)
    req = urllib.request.Request(url, method="HEAD", headers={"User-Agent": "Mozilla/5.0"})
    try:
        with opener.open(req, timeout=6) as resp:
            return "short" if resp.status == 200 else "long"
    except urllib.error.HTTPError as e:
        # YouTube returns 303 redirect to /watch?v=... for regular videos
        if e.code in (301, 302, 303, 307, 308):
            return "long"
    except Exception:
        pass
    return "long"


def fetch_youtube_rss(channel_key: str, channel_id: str, existing_by_id: dict) -> list:
    """Public RSS fallback (no API key required) for the latest 15 videos per channel."""
    rss_url = f"https://www.youtube.com/feeds/videos.xml?channel_id={channel_id}"
    ns = {
        "atom": "http://www.w3.org/2005/Atom",
        "yt": "http://www.youtube.com/xml/schemas/2015",
        "media": "http://search.yahoo.com/mrss/",
    }
    videos = []
    try:
        req = urllib.request.Request(rss_url, headers={"User-Agent": "Mozilla/5.0"})
        with urllib.request.urlopen(req, timeout=15) as resp:
            root = ET.fromstring(resp.read())
        for entry in root.findall("atom:entry", ns):
            vid = entry.findtext("yt:videoId", default="", namespaces=ns)
            title = (entry.findtext("atom:title", default="", namespaces=ns) or "").strip()
            pub = entry.findtext("atom:published", default="", namespaces=ns)
            link_el = entry.find("atom:link[@rel='alternate']", ns)
            link_href = link_el.get("href", "") if link_el is not None else ""
            media_group = entry.find("media:group", ns)
            desc = media_group.findtext("media:description", default="", namespaces=ns) if media_group is not None else ""
            if not vid or not title:
                continue
            dt = datetime.fromisoformat(pub.replace("Z", "+00:00"))
            # Reuse existing accurate format if known; only probe /shorts/ for brand-new videos
            if vid in existing_by_id and existing_by_id[vid].get("format"):
                fmt = existing_by_id[vid]["format"]
            elif "/shorts/" in link_href:
                fmt = "short"
            else:
                fmt = detect_youtube_short(vid)
            rec = {
                "type": "youtube",
                "id": vid,
                "title": re.sub(r"\s+", " ", title),
                "channel": channel_key,
                "format": fmt,
                "date": format_date_fr(dt),
                "dateIso": dt.strftime("%Y-%m-%d"),
                "timestamp": dt.timestamp(),
            }
            cleaned = clean_youtube_description(desc)
            if cleaned:
                rec["description"] = cleaned
            videos.append(rec)
    except Exception as exc:
        print(f"⚠️ RSS YouTube [{channel_key}] erreur : {exc}")
    return videos


def fetch_youtube_api(channel_key: str, channel_id: str, api_key: str, existing_ids: set, full_sync: bool) -> list:
    videos = []
    try:
        ch_url = f"https://www.googleapis.com/youtube/v3/channels?part=contentDetails&id={channel_id}&key={api_key}"
        with urllib.request.urlopen(ch_url, timeout=15) as resp:
            ch_data = json.loads(resp.read().decode("utf-8"))
        if not ch_data.get("items"):
            return []
        uploads_id = ch_data["items"][0]["contentDetails"]["relatedPlaylists"]["uploads"]

        raw_items, video_ids, next_token = [], [], ""
        while True:
            pl_url = f"https://www.googleapis.com/youtube/v3/playlistItems?part=snippet&playlistId={uploads_id}&maxResults=50&key={api_key}"
            if next_token:
                pl_url += f"&pageToken={next_token}"
            with urllib.request.urlopen(pl_url, timeout=15) as resp:
                pl_data = json.loads(resp.read().decode("utf-8"))
            page_new = 0
            for item in pl_data.get("items", []):
                sn = item["snippet"]
                title = sn.get("title", "")
                if title in ("Private video", "Deleted video"):
                    continue
                vid = sn["resourceId"]["videoId"]
                if not full_sync and vid in existing_ids:
                    continue
                raw_items.append(item)
                video_ids.append(vid)
                page_new += 1
            next_token = pl_data.get("nextPageToken")
            if not next_token or (not full_sync and page_new == 0):
                break

        durations = {}
        for i in range(0, len(video_ids), 50):
            chunk = ",".join(video_ids[i:i + 50])
            det_url = f"https://www.googleapis.com/youtube/v3/videos?part=contentDetails&id={chunk}&key={api_key}"
            with urllib.request.urlopen(det_url, timeout=15) as resp:
                det_data = json.loads(resp.read().decode("utf-8"))
            for v in det_data.get("items", []):
                secs = parse_duration_to_seconds(v["contentDetails"]["duration"])
                durations[v["id"]] = "short" if secs < 180 else "long"

        for item in raw_items:
            sn = item["snippet"]
            vid = sn["resourceId"]["videoId"]
            dt = datetime.fromisoformat(sn["publishedAt"].replace("Z", "+00:00"))
            rec = {
                "type": "youtube",
                "id": vid,
                "title": re.sub(r"\s+", " ", sn.get("title", "")),
                "channel": channel_key,
                "format": durations.get(vid, "long"),
                "date": format_date_fr(dt),
                "dateIso": dt.strftime("%Y-%m-%d"),
                "timestamp": dt.timestamp(),
            }
            cleaned = clean_youtube_description(sn.get("description", ""))
            if cleaned:
                rec["description"] = cleaned
            videos.append(rec)
        print(f"✅ YouTube API [{channel_key}] : {len(videos)} nouvelles vidéos.")
    except Exception as exc:
        print(f"❌ Erreur YouTube API [{channel_key}] : {exc}")
    return videos


def fetch_youtube(full_sync: bool = False) -> list:
    existing = load_json("youtube.json", [])
    by_id = {v["id"]: v for v in existing if v.get("id")}
    api_key = os.environ.get("YOUTUBE_API_KEY")

    new_items = []
    if api_key:
        print("▶️ Mise à jour YouTube via API officielle...")
        for key, cid in YT_CHANNELS.items():
            new_items.extend(fetch_youtube_api(key, cid, api_key, set(by_id.keys()), full_sync))
    else:
        print("ℹ️ YOUTUBE_API_KEY absente — mise à jour via flux RSS public YouTube (15 dernières vidéos/chaîne).")
        for key, cid in YT_CHANNELS.items():
            new_items.extend(fetch_youtube_rss(key, cid, by_id))

    for v in new_items:
        # Preserve existing API-determined format if RSS didn't distinguish short
        if v["id"] in by_id and by_id[v["id"]].get("format"):
            existing_rec = by_id[v["id"]]
            if not v.get("description") and existing_rec.get("description"):
                v["description"] = existing_rec["description"]
        by_id[v["id"]] = v

    merged = sorted(by_id.values(), key=lambda x: x.get("timestamp", 0), reverse=True)
    print(f"✅ YouTube total : {len(merged)} vidéos ({len(new_items)} traitées).")
    return merged


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--full-youtube", action="store_true", help="Re-fetch complete YouTube history")
    args = parser.parse_args()

    instagram = load_json("instagram.json", [])
    podcasts = fetch_podcasts()
    youtube = fetch_youtube(full_sync=args.full_youtube)

    trending = None
    if instagram:
        latest_date = instagram[0].get("dateIso")
        day_posts = [p for p in instagram if p.get("dateIso") == latest_date]
        trending = max(day_posts, key=lambda p: p.get("engagement", p.get("likes", 0)))

    pod_themes = {}
    for p in podcasts:
        pod_themes[p["theme"]] = pod_themes.get(p["theme"], 0) + 1
    yt_channels, yt_formats = {}, {}
    for y in youtube:
        yt_channels[y["channel"]] = yt_channels.get(y["channel"], 0) + 1
        yt_formats[y["format"]] = yt_formats.get(y["format"], 0) + 1

    initial = sorted(
        instagram[:30] + podcasts[:30] + youtube[:30],
        key=lambda x: x.get("timestamp", 0),
        reverse=True,
    )[:60]

    prev_meta = load_json("meta.json", {})
    prev_counts = prev_meta.get("counts", {})
    new_counts = {
        "total": len(instagram) + len(podcasts) + len(youtube),
        "instagram": len(instagram),
        "podcast": len(podcasts),
        "youtube": len(youtube),
    }
    now_iso = datetime.now().isoformat(timespec="seconds")
    content_changed = (new_counts != prev_counts) or not prev_meta.get("updatedAt")

    meta = {
        "updatedAt": now_iso if content_changed else prev_meta.get("updatedAt", now_iso),
        "checkedAt": now_iso,
        "counts": new_counts,
        "podcastThemes": pod_themes,
        "youtubeChannels": yt_channels,
        "youtubeFormats": yt_formats,
        "trending": trending,
    }

    save_json("instagram.json", instagram)
    save_json("podcasts.json", podcasts)
    save_json("youtube.json", youtube)
    save_json("initial.json", initial)
    save_json("meta.json", meta)
    print(f"\n🎉 Synchronisation terminée : {meta['counts']['total']} médias au total.")


if __name__ == "__main__":
    main()

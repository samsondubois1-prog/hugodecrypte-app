import html
import json
import os
import re
from datetime import datetime

ORIG_JSON = r"c:\Projet appli\hugodecrypte-app-orig\all_media_data.json"
OUT_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "public", "data")
DATA_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data")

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
TIMECODE_RE = re.compile(r'\b(\d{1,2}:\d{2}(?::\d{2})?)\b')


def strip_tags(raw: str) -> str:
    txt = re.sub(r'<[^>]+>', ' ', raw)
    txt = html.unescape(txt)
    txt = re.sub(r'\s+', ' ', txt).strip()
    return txt


def is_promo_line(line: str) -> bool:
    clean = line.strip()
    if not clean:
        return True
    if len(clean) < 3:
        return True
    if PROMO_RE.search(clean):
        return True
    # Bare hugodecrypte promo urls
    if "hugodecrypte.com/" in clean.lower() and len(clean) < 120:
        return True
    if "acast.com/privacy" in clean.lower():
        return True
    return False


def parse_podcast_description(raw_html: str):
    """Extract clean summary paragraphs, structured topic+source links, and chapters."""
    if not raw_html:
        return "", [], []

    # Split HTML into paragraph/line blocks
    normalized = re.sub(r'</(p|div|li|h[1-6])>', '\n', raw_html, flags=re.IGNORECASE)
    normalized = re.sub(r'<br\s*/?>', '\n', normalized, flags=re.IGNORECASE)
    normalized = re.sub(r'<hr\s*/?>', '\n---\n', normalized, flags=re.IGNORECASE)
    raw_lines = normalized.split('\n')

    summary_lines = []
    topics = []
    chapters = []
    in_credits = False

    for block in raw_lines:
        plain = strip_tags(block)
        if not plain:
            continue

        low = plain.lower()
        if any(k in low for k in ["hébergé par acast", "vidéo produite par hugodécrypte", "hdmedia / unfold", "entretien écrit et mené par"]):
            in_credits = True
        if in_credits:
            continue
        if plain.strip() in ("---", "———"):
            continue
        if is_promo_line(plain):
            continue

        # Check for timecode chapter lines
        tc_match = re.match(r'^(\d{1,2}:\d{2}(?::\d{2})?)\s*[-–—:]?\s*(.+)$', plain)
        if tc_match:
            tc_str, label = tc_match.group(1), tc_match.group(2).strip()
            parts = [int(p) for p in tc_str.split(':')]
            secs = parts[0] * 3600 + parts[1] * 60 + parts[2] if len(parts) == 3 else parts[0] * 60 + parts[1]
            chapters.append({"time": tc_str, "seconds": secs, "label": label[:180]})
            continue

        # Extract links if this looks like a topic + sources line (e.g., "IA 2027 : Sky News, Stanford, ONU")
        links = []
        for m in LINK_TAG_RE.finditer(block):
            href = html.unescape(m.group(1)).strip()
            label = strip_tags(m.group(2)).strip(" ,;:")
            if not label or "hugodecrypte.com" in href.lower() or "acast.com" in href.lower():
                continue
            # Filter out tracking query strings lightly
            href = re.sub(r'[?&]utm_source=[^&]*', '', href)
            href = re.sub(r'\?$', '', href)
            if href.startswith("http"):
                links.append({"label": label[:60], "url": href})

        if links and ":" in plain:
            topic_label = plain.split(":", 1)[0].strip(" •-*▪▶🔗")
            # Remove leading ** markdown leftovers
            topic_label = re.sub(r'\*+', '', topic_label).strip()
            if 2 <= len(topic_label) <= 90 and not topic_label.lower().startswith("http"):
                topics.append({"topic": topic_label, "sources": links[:6]})
                continue

        # Skip pure link-dump or leftover social handles
        clean_plain = re.sub(r'\*+', '', plain).strip(" •-*▪▶")
        if clean_plain.startswith("http") and len(clean_plain.split()) == 1:
            continue
        if len(clean_plain) > 6 and not is_promo_line(clean_plain):
            summary_lines.append(clean_plain[:400])

    # Keep only concise meaningful summary (max 6 lines)
    summary = "\n".join(summary_lines[:6])
    return summary, topics[:12], chapters[:30]


def classify_podcast_theme(title: str) -> str:
    t = (title or "").strip()
    tl = t.lower()

    if re.search(r'\(\s*pop\s*\)|^pop\s*[-–:]|\bpop\s+culture\b', tl):
        return "Culture"
    if re.search(r'\(\s*itw\s*\)|\binterview\b|\binterviewer\b|\bentretien\b|\bface à face\b', tl):
        return "Interviews"
    # Specific culture titles without (Pop)
    if re.search(r'\b(cinéma|film|oscar|césar|album|concert|festival de cannes|jeux vidéo|gta|netflix|disney\+|manga|bande dessinée|série)\b', tl):
        return "Culture"
    return "Actus"


def clean_youtube_description(raw_desc: str) -> str:
    if not raw_desc:
        return ""
    lines = []
    for raw_line in raw_desc.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        if is_promo_line(line):
            continue
        lines.append(line)
        if len(lines) >= 8:
            break
    return "\n".join(lines)[:600]


def format_date_fr(ts: float):
    try:
        dt = datetime.fromtimestamp(ts)
        return f"{dt.day} {MONTHS_FR[dt.month]} {dt.year}", dt.strftime("%Y-%m-%d")
    except Exception:
        return "", ""


def main():
    os.makedirs(OUT_DIR, exist_ok=True)
    os.makedirs(DATA_DIR, exist_ok=True)

    print(f"Loading {ORIG_JSON}...")
    with open(ORIG_JSON, "r", encoding="utf-8") as f:
        raw_items = json.load(f)

    instagram = []
    podcasts = []
    youtube = []
    seen_ids = set()

    for item in raw_items:
        itype = item.get("type") or "instagram"
        item_id = str(item.get("id") or "")
        key = f"{itype}:{item_id}"
        if item_id and key in seen_ids:
            continue
        seen_ids.add(key)

        ts = float(item.get("timestamp") or 0)
        if ts > 1e12:
            ts /= 1000.0
        date_fr = item.get("date") or ""
        date_iso = item.get("dateIso") or ""
        if (not date_fr or not date_iso) and ts > 0:
            date_fr, date_iso = format_date_fr(ts)

        if itype == "instagram":
            images = []
            for img in (item.get("images") or [item.get("imageUrl")]):
                if img and img not in images:
                    images.append(img)
            if not images:
                continue
            caption = (item.get("fullCaption") or item.get("caption") or "").strip()
            title = caption.splitlines()[0].strip() if caption else (item.get("title") or "Post Instagram")
            title = re.sub(r'\s+', ' ', title)
            if len(title) > 110:
                title = title[:110].rsplit(' ', 1)[0].rstrip(' ,;:-—') + '…'
            likes = int(item.get("likes") or 0)
            comments = int(item.get("comments") or 0)
            instagram.append({
                "type": "instagram",
                "id": item_id,
                "title": title,
                "caption": caption,
                "imageUrl": images[0],
                "images": images,
                "likes": likes,
                "comments": comments,
                "engagement": likes + comments * 2,
                "url": item.get("url") or f"https://www.instagram.com/hugodecrypte/",
                "date": date_fr,
                "dateIso": date_iso,
                "timestamp": ts,
            })

        elif itype == "podcast":
            audio_url = item.get("audioUrl") or ""
            if not audio_url:
                continue
            title = re.sub(r'\s+', ' ', (item.get("title") or "Podcast HugoDécrypte")).strip()
            summary, topics, chapters = parse_podcast_description(item.get("fullCaption") or "")
            theme = classify_podcast_theme(title)
            entry = {
                "type": "podcast",
                "id": item_id or f"pod-{len(podcasts)}",
                "title": title,
                "theme": theme,
                "audioUrl": audio_url,
                "summary": summary,
                "topics": topics,
                "chapters": chapters,
                "date": date_fr,
                "dateIso": date_iso,
                "timestamp": ts,
            }
            if item.get("imageUrl"):
                entry["imageUrl"] = item["imageUrl"]
            if item.get("duration"):
                entry["duration"] = int(item["duration"])
            podcasts.append(entry)

        elif itype == "youtube":
            if not item_id:
                continue
            title = re.sub(r'\s+', ' ', (item.get("title") or "Vidéo YouTube")).strip()
            desc = clean_youtube_description(item.get("fullCaption") or "")
            entry = {
                "type": "youtube",
                "id": item_id,
                "title": title,
                "channel": item.get("channel") or "actus",
                "format": item.get("format") or "long",
                "date": date_fr,
                "dateIso": date_iso,
                "timestamp": ts,
            }
            if desc:
                entry["description"] = desc
            youtube.append(entry)

    # Sort each descending by timestamp
    instagram.sort(key=lambda x: x["timestamp"], reverse=True)
    podcasts.sort(key=lambda x: x["timestamp"], reverse=True)
    youtube.sort(key=lambda x: x["timestamp"], reverse=True)

    # Compute trending Instagram item of latest day
    trending = None
    if instagram:
        latest_date = instagram[0]["dateIso"]
        day_posts = [p for p in instagram if p["dateIso"] == latest_date]
        trending = max(day_posts, key=lambda p: p["engagement"])

    # Theme counts
    pod_themes = {}
    for p in podcasts:
        pod_themes[p["theme"]] = pod_themes.get(p["theme"], 0) + 1

    yt_channels = {}
    yt_formats = {}
    for y in youtube:
        yt_channels[y["channel"]] = yt_channels.get(y["channel"], 0) + 1
        yt_formats[y["format"]] = yt_formats.get(y["format"], 0) + 1

    # Combined recent snapshot for blazing-fast initial paint (static fallback too)
    combined_recent = sorted(
        instagram[:30] + podcasts[:30] + youtube[:30],
        key=lambda x: x["timestamp"],
        reverse=True,
    )[:60]

    meta = {
        "updatedAt": datetime.now().isoformat(timespec="seconds"),
        "counts": {
            "total": len(instagram) + len(podcasts) + len(youtube),
            "instagram": len(instagram),
            "podcast": len(podcasts),
            "youtube": len(youtube),
        },
        "podcastThemes": pod_themes,
        "youtubeChannels": yt_channels,
        "youtubeFormats": yt_formats,
        "trending": trending,
    }

    files = {
        "meta.json": meta,
        "initial.json": combined_recent,
        "instagram.json": instagram,
        "podcasts.json": podcasts,
        "youtube.json": youtube,
    }

    total_bytes = 0
    for name, payload in files.items():
        path = os.path.join(OUT_DIR, name)
        with open(path, "w", encoding="utf-8") as f:
            json.dump(payload, f, ensure_ascii=False, separators=(",", ":"))
        sz = os.path.getsize(path)
        total_bytes += sz
        print(f"Wrote {name}: {sz / 1024:.1f} KB")

    print(f"\nTotal split data size: {total_bytes / (1024 * 1024):.2f} MB (was 19.63 MB)")
    print(f"Counts: {meta['counts']}")
    print(f"Podcast themes (fixed!): {pod_themes}")
    print(f"YouTube channels: {yt_channels} | formats: {yt_formats}")
    if podcasts:
        p0 = podcasts[0]
        print(f"\nSample parsed podcast #0: {p0['title']}")
        print(f"  Theme: {p0['theme']}")
        print(f"  Summary: {p0['summary']!r}")
        print(f"  Topics ({len(p0['topics'])}): {p0['topics'][:2]}")


if __name__ == "__main__":
    main()

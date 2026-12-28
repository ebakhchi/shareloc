#!/usr/bin/env python3
"""
BlindView Server — Zero-dependency Python 3 server for blind Google Street View
panorama rendering, sharing, and GeoGuessr-style challenges.
"""

import base64
import collections
import json
import math
import os
import re
import secrets
import signal
import ssl
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
PUBLIC_DIR = os.path.join(BASE_DIR, "public")
DATA_DIR = os.environ.get("DATA_DIR") or os.path.join(BASE_DIR, "data")
UPLOADS_DIR = os.path.join(DATA_DIR, "uploads")
STORE_PATH = os.path.join(DATA_DIR, "store.json")

# Optional free cloud persistence via Upstash Redis REST API (zero pip dependencies!)
UPSTASH_URL = (os.environ.get("UPSTASH_REDIS_REST_URL") or "").rstrip("/")
UPSTASH_TOKEN = os.environ.get("UPSTASH_REDIS_REST_TOKEN") or ""
UPSTASH_KEY = os.environ.get("UPSTASH_STORE_KEY") or "shareloc:store:v1"

os.makedirs(DATA_DIR, exist_ok=True)
os.makedirs(UPLOADS_DIR, exist_ok=True)

USER_AGENT = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
)

# SSL context (standard verified certificates)
SSL_CTX = ssl.create_default_context()

# Thread-safe in-memory tile LRU cache + panoid -> tileBaseUrl map (for unofficial photospheres)
TILE_CACHE_MAX = 1200
tile_cache = collections.OrderedDict()
tile_cache_lock = threading.Lock()
pano_tile_base_map = {}
pano_tile_base_lock = threading.Lock()

# Thread-safe persistent store for shares & challenges (supports local JSON or Upstash Redis REST)
store_lock = threading.Lock()


def _upstash_cmd(*args):
    req = urllib.request.Request(
        UPSTASH_URL,
        data=json.dumps(list(args)).encode("utf-8"),
        headers={
            "Authorization": f"Bearer {UPSTASH_TOKEN}",
            "Content-Type": "application/json",
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=8, context=SSL_CTX) as resp:
        return json.loads(resp.read().decode("utf-8"))


def _ensure_store_shape(data):
    if not isinstance(data, dict):
        data = {}
    if "views" not in data or not isinstance(data["views"], dict):
        data["views"] = {}
    if "challenges" not in data or not isinstance(data["challenges"], dict):
        data["challenges"] = {}
    return data


def load_store():
    if UPSTASH_URL and UPSTASH_TOKEN:
        try:
            res = _upstash_cmd("GET", UPSTASH_KEY)
            raw = res.get("result")
            if raw:
                return _ensure_store_shape(json.loads(raw))
            return {"views": {}, "challenges": {}}
        except Exception as e:
            print(f"[warn] Upstash load failed, falling back to local file: {e}")

    if not os.path.exists(STORE_PATH):
        return {"views": {}, "challenges": {}}
    try:
        with open(STORE_PATH, "r", encoding="utf-8") as f:
            return _ensure_store_shape(json.load(f))
    except Exception:
        return {"views": {}, "challenges": {}}


def save_store(data):
    data = _ensure_store_shape(data)
    if UPSTASH_URL and UPSTASH_TOKEN:
        try:
            _upstash_cmd("SET", UPSTASH_KEY, json.dumps(data))
            return
        except Exception as e:
            print(f"[warn] Upstash save failed, writing local fallback: {e}")

    tmp = STORE_PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2)
    os.replace(tmp, STORE_PATH)


def generate_id(length=8):
    alphabet = "abcdefghjkmnpqrstuvwxyz23456789"
    return "".join(secrets.choice(alphabet) for _ in range(length))


def http_get(url, timeout=10, follow_redirects=True):
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": USER_AGENT,
            "Accept-Language": "en-US,en;q=0.9",
        },
    )
    if follow_redirects:
        with urllib.request.urlopen(req, timeout=timeout, context=SSL_CTX) as resp:
            return resp.geturl(), resp.read(), resp.headers.get("Content-Type", "")
    else:
        class NoRedirect(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, req, fp, code, msg, headers, newurl):
                return None

        opener = urllib.request.build_opener(NoRedirect, urllib.request.HTTPSHandler(context=SSL_CTX))
        try:
            with opener.open(req, timeout=timeout) as resp:
                return resp.geturl(), resp.read(), resp.headers.get("Content-Type", "")
        except urllib.error.HTTPError as e:
            if e.code in (301, 302, 303, 307, 308) and e.headers.get("Location"):
                return e.headers.get("Location"), b"", ""
            raise


def resolve_short_url(url):
    """Follow redirects for maps.app.goo.gl / goo.gl/maps short links."""
    parsed = urllib.parse.urlparse(url)
    host = (parsed.hostname or "").lower()
    if any(h in host for h in ("goo.gl", "g.co", "bit.ly", "tinyurl.com")):
        try:
            final_url, body, _ = http_get(url, timeout=10, follow_redirects=True)
            if final_url and final_url != url:
                return final_url
            # Sometimes Google returns a consent/meta-refresh page with the maps URL in HTML
            if body:
                text = body.decode("utf-8", errors="ignore")
                m = re.search(r'https://www\.google\.com/maps/[^"\'\s<>]+', text)
                if m:
                    return m.group(0).replace("&amp;", "&")
        except Exception:
            pass
    return url


def extract_params_from_url(raw_input):
    """
    Parse a Google Maps Street View URL, short URL, or raw panoid.
    Returns dict with: panoid, lat, lng, heading, pitch, fov, origWidth, origHeight
    """
    text = raw_input.strip()
    if not text:
        raise ValueError("Please enter a Google Maps Street View URL or panorama ID.")

    # Check if raw panoid (no slashes or spaces, reasonable length)
    if not text.startswith("http") and re.fullmatch(r"[A-Za-z0-9_\-]{18,64}", text):
        return {
            "panoid": text,
            "lat": None,
            "lng": None,
            "heading": 0.0,
            "pitch": 0.0,
            "fov": 75.0,
            "origWidth": None,
            "origHeight": None,
        }

    # Ensure scheme
    if not re.match(r"^https?://", text, re.I):
        text = "https://" + text

    # Resolve short links
    resolved = resolve_short_url(text)
    decoded = urllib.parse.unquote(resolved)
    parsed = urllib.parse.urlparse(resolved)
    qs = urllib.parse.parse_qs(parsed.query)

    panoid = None
    lat = None
    lng = None
    heading = 0.0
    pitch = 0.0
    fov = 75.0
    orig_w = None
    orig_h = None

    # 1. Check query parameters (?pano=..., ?panoid=..., ?viewpoint=lat,lng, ?cbll=lat,lng)
    for key in ("pano", "panoid"):
        if key in qs and qs[key]:
            panoid = qs[key][0]
            break

    if "viewpoint" in qs and qs["viewpoint"]:
        parts = qs["viewpoint"][0].split(",")
        if len(parts) >= 2:
            try:
                lat, lng = float(parts[0]), float(parts[1])
            except ValueError:
                pass
    elif "cbll" in qs and qs["cbll"]:
        parts = qs["cbll"][0].split(",")
        if len(parts) >= 2:
            try:
                lat, lng = float(parts[0]), float(parts[1])
            except ValueError:
                pass

    if "heading" in qs:
        try:
            heading = float(qs["heading"][0])
        except ValueError:
            pass
    if "pitch" in qs:
        try:
            pitch = float(qs["pitch"][0])
        except ValueError:
            pass
    if "fov" in qs:
        try:
            fov = float(qs["fov"][0])
        except ValueError:
            pass

    # 2. Extract !1s<panoid> from Google Maps /data= path
    # Prefer Street View !1s right before !2e0 or !2e10 (avoiding place IDs like 0x...:0x...)
    if not panoid:
        # Look for !1s<id>!2e (classic SV pattern)
        m = re.search(r"!1s([A-Za-z0-9_\-]+)!2e\d+", decoded)
        if m and not m.group(1).startswith("0x"):
            panoid = m.group(1)
    if not panoid:
        # Look for panoid=<id> anywhere in decoded URL (e.g. inside !6s thumbnail URL)
        m = re.search(r"panoid=([A-Za-z0-9_\-]+)", decoded)
        if m:
            panoid = m.group(1)
    if not panoid:
        # Fallback: any !1s<id> that isn't a hex place ID
        for m in re.finditer(r"!1s([A-Za-z0-9_\-]{18,64})", decoded):
            cand = m.group(1)
            if not cand.startswith("0x"):
                panoid = cand
                break

    # 3. Extract @lat,lng,3a,75y,90h,90t
    m_at = re.search(r"@(-?\d+\.\d+),(-?\d+\.\d+),([^/?]+)", decoded)
    if m_at:
        try:
            lat = float(m_at.group(1))
            lng = float(m_at.group(2))
        except ValueError:
            pass
        params_str = m_at.group(3)
        m_y = re.search(r"(\d+(?:\.\d+)?)y", params_str)
        m_h = re.search(r"(-?\d+(?:\.\d+)?)h", params_str)
        m_t = re.search(r"(-?\d+(?:\.\d+)?)t", params_str)
        if m_y:
            fov = max(20.0, min(110.0, float(m_y.group(1))))
        if m_h:
            heading = float(m_h.group(1)) % 360.0
        if m_t:
            # In Google Maps URLs, 90t is level horizon; >90 looks up, <90 looks down
            pitch = max(-85.0, min(85.0, float(m_t.group(1)) - 90.0))

    # 4. Extract !7i<width>!8i<height> if present
    m_dims = re.search(r"!7i(\d+)!8i(\d+)", decoded)
    if m_dims:
        orig_w = int(m_dims.group(1))
        orig_h = int(m_dims.group(2))

    # 5. Extract unofficial photosphere tile base URL from !6shttps://lh*.googleusercontent.com/(gpms-cs-s|p)/...
    tile_base_url = None
    m_lh3 = re.search(
        r"(https://lh\d+\.googleusercontent\.com/(?:gpms-cs-s|p)/[A-Za-z0-9_\-]+)",
        decoded,
    )
    if m_lh3:
        tile_base_url = m_lh3.group(1)

    return {
        "panoid": panoid,
        "lat": lat,
        "lng": lng,
        "heading": heading,
        "pitch": pitch,
        "fov": fov,
        "origWidth": orig_w,
        "origHeight": orig_h,
        "tileBaseUrl": tile_base_url,
    }


def lookup_panoid_by_coords(lat, lng, radius=100):
    """Query Google's MapsJsInternalService SingleImageSearch to find nearest Street View pano."""
    payload = [
        ["apiv3", None, None, None, "US", None, None, None, None, None, [[0]]],
        [[None, None, float(lat), float(lng)], int(radius)],
        [None, ["en", "US"], None, None, None, None, None, None, [2], None, [[[2, 1, 2]]]],
        [[1, 2, 3, 4, 8, 6]],
    ]
    url = "https://maps.googleapis.com/$rpc/google.internal.maps.mapsjs.v1.MapsJsInternalService/SingleImageSearch"
    try:
        req = urllib.request.Request(
            url,
            data=json.dumps(payload).encode("utf-8"),
            headers={
                "Content-Type": "application/json+protobuf",
                "User-Agent": USER_AGENT,
            },
        )
        with urllib.request.urlopen(req, timeout=8, context=SSL_CTX) as resp:
            data = json.loads(resp.read().decode("utf-8", errors="ignore"))
        if isinstance(data, list) and len(data) > 1 and isinstance(data[1], list):
            pano_info = data[1]
            if len(pano_info) > 1 and isinstance(pano_info[1], list) and len(pano_info[1]) > 1:
                return pano_info[1][1]
    except Exception:
        pass
    return None


def fetch_pano_metadata(panoid):
    """
    Fetch panorama metadata (exact lat/lng, panoYaw, panoPitch, panoRoll,
    image dimensions, per-zoom dimensions, linked neighbors)
    from Google's photometa endpoint. Fails gracefully if unavailable.
    """
    meta = {
        "lat": None,
        "lng": None,
        "panoYaw": 0.0,
        "panoPitch": 0.0,
        "panoRoll": 0.0,
        "origWidth": None,
        "origHeight": None,
        "zoomLevels": [],
        "links": [],
    }
    if not panoid or not re.fullmatch(r"[A-Za-z0-9_\-]+", panoid):
        return meta

    # Official Street View panos use source=2; user photospheres (longer IDs or CIAB/CIHM/CAoS) use source=10
    is_user_pano = len(panoid) > 25 or panoid.startswith(("CIAB", "CIHM", "CAoS", "AF1Q"))
    source = 10 if is_user_pano else 2
    pb = (
        f"!1m4!1smaps_sv.tactile!11m2!2m1!1b1!2m2!1sen!2sus"
        f"!3m3!1m2!1e{source}!2s{panoid}"
        f"!4m57!1e1!1e2!1e3!1e4!1e5!1e6!1e8!1e12!2m1!1e1!4m1!1i48"
        f"!5m1!1e1!5m1!1e2!6m1!1e1!6m1!1e2!9m36!1m3!1e2!2b1!3e2"
        f"!1m3!1e2!2b0!3e3!1m3!1e3!2b1!3e2!1m3!1e3!2b0!3e3"
        f"!1m3!1e8!2b0!3e3!1m3!1e1!2b0!3e3!1m3!1e4!2b0!3e3"
        f"!1m3!1e10!2b1!3e2!1m3!1e10!2b0!3e3"
    )
    url = f"https://www.google.com/maps/photometa/v1?authuser=0&hl=en&gl=us&pb={pb}"
    try:
        _, raw, _ = http_get(url, timeout=8)
        text = raw.decode("utf-8", errors="ignore")
        # Strip Google's )]}' XSSI prefix
        if text.startswith(")]}'"):
            text = text.split("\n", 1)[1] if "\n" in text else text[4:]
        data = json.loads(text)
        root = data[1][0] if isinstance(data, list) and len(data) > 1 and isinstance(data[1], list) and data[1] else None
        if not root or not isinstance(root, list):
            return meta

        # Dimensions: root[2][2] is [height, width], root[2][3][0] is per-zoom [[[h, w]], ...]
        try:
            dims = root[2][2]
            if isinstance(dims, list) and len(dims) >= 2 and dims[0] and dims[1]:
                meta["origHeight"] = int(dims[0])
                meta["origWidth"] = int(dims[1])
            if len(root[2]) > 3 and isinstance(root[2][3], list) and root[2][3]:
                zlist = root[2][3][0]
                if isinstance(zlist, list):
                    levels = []
                    for z_idx, entry in enumerate(zlist):
                        if isinstance(entry, list) and entry and isinstance(entry[0], list) and len(entry[0]) >= 2:
                            zh, zw = int(entry[0][0]), int(entry[0][1])
                            if zw > 0 and zh > 0:
                                levels.append({"z": z_idx, "w": zw, "h": zh})
                    meta["zoomLevels"] = levels
        except Exception:
            pass

        # Coordinates & orientation: root[5][0][1]
        try:
            loc_block = root[5][0][1]
            # loc_block[0] is [None, None, lat, lng]
            if isinstance(loc_block[0], list) and len(loc_block[0]) >= 4:
                meta["lat"] = float(loc_block[0][2])
                meta["lng"] = float(loc_block[0][3])
            # loc_block[2] is [panoYaw, tiltFromNadir(90=level), rollDeg(0/360=level)]
            if len(loc_block) >= 3 and isinstance(loc_block[2], list) and loc_block[2]:
                if loc_block[2][0] is not None:
                    meta["panoYaw"] = float(loc_block[2][0]) % 360.0
                if len(loc_block[2]) >= 2 and loc_block[2][1] is not None:
                    meta["panoPitch"] = float(loc_block[2][1]) - 90.0
                if len(loc_block[2]) >= 3 and loc_block[2][2] is not None:
                    roll = float(loc_block[2][2]) % 360.0
                    if roll > 180.0:
                        roll -= 360.0
                    meta["panoRoll"] = roll
        except Exception:
            pass

        # Neighbor links for Moving mode: root[5][0][3][0] contains nearby panos,
        # root[5][0][6] contains link indices & headings
        try:
            nearby = root[5][0][3][0]  # list of pano entries
            link_entries = root[5][0][6]  # list of [index, heading, ...]
            links = []
            if isinstance(nearby, list) and isinstance(link_entries, list):
                for entry in link_entries:
                    if not isinstance(entry, list) or len(entry) < 2:
                        continue
                    idx = entry[0]
                    link_heading = entry[1]
                    if isinstance(idx, int) and 0 <= idx < len(nearby):
                        target = nearby[idx]
                        target_pano = target[0][1] if isinstance(target, list) and target and isinstance(target[0], list) and len(target[0]) > 1 else None
                        if target_pano and target_pano != panoid and link_heading is not None:
                            links.append({
                                "panoid": target_pano,
                                "heading": round(float(link_heading) % 360.0, 2),
                            })
            meta["links"] = links[:8]
        except Exception:
            pass

    except Exception:
        pass

    return meta


def register_tile_base(panoid, tile_base_url):
    if panoid and tile_base_url:
        with pano_tile_base_lock:
            pano_tile_base_map[panoid] = tile_base_url


def hydrate_tile_base_cache():
    """Preload panoid -> tileBaseUrl mappings from persisted views/challenges."""
    store = load_store()
    for v in store.get("views", {}).values():
        loc = v.get("location") or {}
        if loc.get("panoid") and loc.get("tileBaseUrl"):
            register_tile_base(loc["panoid"], loc["tileBaseUrl"])
    for c in store.get("challenges", {}).values():
        for r in c.get("rounds", []):
            if r.get("panoid") and r.get("tileBaseUrl"):
                register_tile_base(r["panoid"], r["tileBaseUrl"])


def resolve_full_location(raw_input):
    """Parse URL/panoid, resolve coordinates if needed, and fetch metadata."""
    info = extract_params_from_url(raw_input)
    panoid = info["panoid"]
    tile_base_url = info.get("tileBaseUrl")

    if not panoid and info["lat"] is not None and info["lng"] is not None:
        panoid = lookup_panoid_by_coords(info["lat"], info["lng"], radius=100)
        if not panoid:
            panoid = lookup_panoid_by_coords(info["lat"], info["lng"], radius=1000)

    if not panoid:
        raise ValueError(
            "Could not extract a Street View panorama from that link. "
            "Make sure you copied the URL while inside Street View (pegman mode)."
        )

    if tile_base_url:
        register_tile_base(panoid, tile_base_url)

    meta = fetch_pano_metadata(panoid)

    lat = meta["lat"] if meta["lat"] is not None else info["lat"]
    lng = meta["lng"] if meta["lng"] is not None else info["lng"]
    orig_w = meta["origWidth"] or info["origWidth"]
    orig_h = meta["origHeight"] or info["origHeight"]

    return {
        "panoid": panoid,
        "tileBaseUrl": tile_base_url,
        "lat": lat,
        "lng": lng,
        "heading": info["heading"],
        "pitch": info["pitch"],
        "fov": info["fov"],
        "panoYaw": meta["panoYaw"],
        "panoPitch": meta["panoPitch"],
        "panoRoll": meta["panoRoll"],
        "origWidth": orig_w,
        "origHeight": orig_h,
        "zoomLevels": meta["zoomLevels"],
        "links": meta["links"],
    }


def strip_jpeg_metadata(raw_bytes):
    """
    Losslessly strip EXIF/XMP/GPS/comment metadata (APP1..APP15, COM) from a JPEG
    without re-encoding pixels, so players cannot inspect GPS coordinates from /api/media.
    """
    if len(raw_bytes) < 4 or raw_bytes[0] != 0xFF or raw_bytes[1] != 0xD8:
        return raw_bytes
    out = bytearray(b"\xff\xd8")
    i = 2
    n = len(raw_bytes)
    while i < n:
        if raw_bytes[i] != 0xFF:
            out.extend(raw_bytes[i:])
            break
        while i < n and raw_bytes[i] == 0xFF:
            i += 1
        if i >= n:
            break
        marker = raw_bytes[i]
        i += 1
        # Start of Scan (SOS) -> copy remainder of file verbatim
        if marker == 0xDA:
            out.extend(b"\xff\xda")
            out.extend(raw_bytes[i:])
            break
        if marker == 0xD9:
            out.extend(b"\xff\xd9")
            break
        if 0xD0 <= marker <= 0xD7 or marker == 0x01:
            out.extend(bytes([0xFF, marker]))
            continue
        if i + 2 > n:
            break
        seg_len = (raw_bytes[i] << 8) | raw_bytes[i + 1]
        if seg_len < 2 or i + seg_len > n:
            out.extend(bytes([0xFF, marker]))
            out.extend(raw_bytes[i:])
            break
        # Strip APP1..APP15 (0xE1..0xEF: EXIF, GPS, XMP, IPTC) and COM (0xFE)
        if (0xE1 <= marker <= 0xEF) or marker == 0xFE:
            i += seg_len
            continue
        out.extend(bytes([0xFF, marker]))
        out.extend(raw_bytes[i : i + seg_len])
        i += seg_len
    return bytes(out)


def detect_gpano_in_bytes(raw_bytes):
    """Check if raw JPEG/image bytes contain Google GPano XMP photosphere tags."""
    # XMP lives near the start of JPEG files (first ~256KB)
    head = raw_bytes[:262144]
    if b"GPano:UsePanoramaViewer" in head or b"UsePanoramaViewer>True" in head:
        return True
    if b"ProjectionType>equirectangular" in head or b'ProjectionType="equirectangular"' in head:
        return True
    return False


def strip_location_data(loc, allow_moving=True):
    """Return a strictly location-free view payload (ZERO lat/lng/address)."""
    media_type = loc.get("mediaType", "streetview")
    if media_type in ("upload_pano", "upload_flat"):
        return {
            "mediaType": media_type,
            "uploadId": loc.get("uploadId"),
            "mediaUrl": f"/api/media/{loc.get('uploadId')}",
            "panoid": None,
            "heading": loc.get("heading", 0.0),
            "pitch": loc.get("pitch", 0.0),
            "fov": loc.get("fov", 75.0),
            "panoYaw": 0.0,
            "panoPitch": 0.0,
            "panoRoll": 0.0,
            "origWidth": loc.get("origWidth"),
            "origHeight": loc.get("origHeight"),
            "zoomLevels": [],
            "links": [],
        }
    return {
        "mediaType": "streetview",
        "panoid": loc["panoid"],
        "heading": loc.get("heading", 0.0),
        "pitch": loc.get("pitch", 0.0),
        "fov": loc.get("fov", 75.0),
        "panoYaw": loc.get("panoYaw", 0.0),
        "panoPitch": loc.get("panoPitch", 0.0),
        "panoRoll": loc.get("panoRoll", 0.0),
        "origWidth": loc.get("origWidth"),
        "origHeight": loc.get("origHeight"),
        "zoomLevels": loc.get("zoomLevels") or [],
        "links": loc.get("links", []) if allow_moving else [],
    }


def fetch_streetview_tile(panoid, z, x, y):
    """Fetch a single Street View or unofficial photosphere tile with LRU caching."""
    cache_key = (panoid, z, x, y)
    with tile_cache_lock:
        if cache_key in tile_cache:
            tile_cache.move_to_end(cache_key)
            return tile_cache[cache_key]

    with pano_tile_base_lock:
        custom_base = pano_tile_base_map.get(panoid)

    urls = []
    if custom_base:
        urls.append(f"{custom_base}=x{x}-y{y}-z{z}")

    if len(panoid) > 25 or panoid.startswith(("CIAB", "CIHM", "CAoS", "AF1Q")):
        urls.append(f"https://lh3.googleusercontent.com/p/{panoid}=x{x}-y{y}-z{z}")

    urls.extend([
        f"https://streetviewpixels-pa.googleapis.com/v1/tile?cb_client=maps_sv.tactile&panoid={panoid}&x={x}&y={y}&zoom={z}&nbt=1&fover=2",
        f"https://cbk0.google.com/cbk?output=tile&panoid={panoid}&zoom={z}&x={x}&y={y}",
    ])

    last_err = None
    for url in urls:
        try:
            _, data, ctype = http_get(url, timeout=8)
            if data and len(data) > 100:
                result = (data, ctype or "image/jpeg")
                with tile_cache_lock:
                    tile_cache[cache_key] = result
                    if len(tile_cache) > TILE_CACHE_MAX:
                        tile_cache.popitem(last=False)
                return result
        except Exception as e:
            last_err = e

    raise RuntimeError(f"Tile fetch failed: {last_err}")


def haversine_km(lat1, lon1, lat2, lon2):
    r = 6371.0088
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.atan2(math.sqrt(a), math.sqrt(1 - a))


def compute_geoguessr_score(distance_km, scale_km=2000.0):
    """Standard GeoGuessr-style exponential score out of 5000."""
    if distance_km <= 0.025:
        return 5000
    score = 5000.0 * math.exp(-distance_km / scale_km)
    return max(0, min(5000, int(round(score))))


class BlindViewHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=PUBLIC_DIR, **kwargs)

    def log_message(self, fmt, *args):
        # Clean concise server logs
        if not self.path.startswith("/api/tile"):
            super().log_message(fmt, *args)

    def send_json(self, payload, status=200):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def read_json_body(self):
        length = int(self.headers.get("Content-Length", 0))
        if length <= 0 or length > 2_000_000:
            return {}
        raw = self.rfile.read(length)
        return json.loads(raw.decode("utf-8"))

    def end_headers(self):
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "strict-origin-when-cross-origin")
        self.send_header("X-Frame-Options", "SAMEORIGIN")
        if self.path in ("/", "/index.html") or self.path.startswith(("/v/", "/c/", "/create")):
            self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        qs = urllib.parse.parse_qs(parsed.query)

        # 0. Health check endpoint for cloud hosts (Render, Fly.io, Railway, etc.)
        if path == "/health":
            return self.send_json({
                "ok": True,
                "storage": "upstash" if (UPSTASH_URL and UPSTASH_TOKEN) else "file",
            })

        # 0b. Serve EXIF-stripped uploaded photospheres / JPEGs (local disk or Upstash Redis)
        m_media = re.fullmatch(r"/api/media/([A-Za-z0-9]+)", path)
        if m_media:
            upload_id = m_media.group(1)
            for ext, ctype in (("jpg", "image/jpeg"), ("png", "image/png"), ("webp", "image/webp")):
                fpath = os.path.join(UPLOADS_DIR, f"{upload_id}.{ext}")
                if os.path.isfile(fpath):
                    with open(fpath, "rb") as f:
                        data = f.read()
                    self.send_response(200)
                    self.send_header("Content-Type", ctype)
                    self.send_header("Content-Length", str(len(data)))
                    self.send_header("Cache-Control", "public, max-age=86400")
                    self.end_headers()
                    self.wfile.write(data)
                    return
            # Fallback to Upstash Redis (survives Render free-tier sleep/redeploy)
            if UPSTASH_URL and UPSTASH_TOKEN:
                try:
                    res = _upstash_cmd("GET", f"shareloc:media:{upload_id}")
                    raw_val = res.get("result")
                    if raw_val:
                        payload = json.loads(raw_val)
                        data = base64.b64decode(payload["b64"])
                        ctype = payload.get("ctype", "image/jpeg")
                        ext = {"image/png": "png", "image/webp": "webp"}.get(ctype, "jpg")
                        try:
                            with open(os.path.join(UPLOADS_DIR, f"{upload_id}.{ext}"), "wb") as f:
                                f.write(data)
                        except Exception:
                            pass
                        self.send_response(200)
                        self.send_header("Content-Type", ctype)
                        self.send_header("Content-Length", str(len(data)))
                        self.send_header("Cache-Control", "public, max-age=86400")
                        self.end_headers()
                        self.wfile.write(data)
                        return
                except Exception as e:
                    print(f"[warn] Upstash media fetch failed for {upload_id}: {e}")
            return self.send_json({"error": "Uploaded image not found"}, 404)

        # 1. Tile proxy endpoint
        if path == "/api/tile":
            panoid = (qs.get("panoid") or [""])[0]
            try:
                z = int((qs.get("z") or ["2"])[0])
                x = int((qs.get("x") or ["0"])[0])
                y = int((qs.get("y") or ["0"])[0])
            except ValueError:
                return self.send_json({"error": "Invalid tile coordinates"}, 400)

            if not re.fullmatch(r"[A-Za-z0-9_\-]{10,80}", panoid):
                return self.send_json({"error": "Invalid panoid"}, 400)
            if not (0 <= z <= 5 and 0 <= x <= 31 and 0 <= y <= 15):
                return self.send_json({"error": "Tile out of range"}, 400)

            try:
                data, ctype = fetch_streetview_tile(panoid, z, x, y)
                self.send_response(200)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(data)))
                self.send_header("Cache-Control", "public, max-age=86400")
                self.send_header("Access-Control-Allow-Origin", "*")
                self.end_headers()
                self.wfile.write(data)
            except Exception as e:
                self.send_json({"error": str(e)}, 502)
            return

        # 2. Fetch adjacent pano metadata for Moving mode (strictly location-free!)
        if path == "/api/pano-step":
            panoid = (qs.get("panoid") or [""])[0]
            if not re.fullmatch(r"[A-Za-z0-9_\-]{10,80}", panoid):
                return self.send_json({"error": "Invalid panoid"}, 400)
            meta = fetch_pano_metadata(panoid)
            return self.send_json({
                "panoid": panoid,
                "panoYaw": meta["panoYaw"],
                "panoPitch": meta["panoPitch"],
                "panoRoll": meta["panoRoll"],
                "origWidth": meta["origWidth"],
                "origHeight": meta["origHeight"],
                "zoomLevels": meta["zoomLevels"],
                "links": meta["links"],
            })

        # 3a. Get post-guess results for a blind view (requires valid guessId so players cannot peek!)
        m_v_res = re.fullmatch(r"/api/view/([A-Za-z0-9]+)/results", path)
        if m_v_res:
            view_id = m_v_res.group(1)
            guess_id = (qs.get("guessId") or [""])[0]
            with store_lock:
                store = load_store()
                view = store["views"].get(view_id)
            if not view:
                return self.send_json({"error": "Shared view not found"}, 404)
            guesses = view.get("guesses") or []
            my_guess = next((g for g in guesses if g.get("id") == guess_id), None)
            if not my_guess:
                return self.send_json({"error": "Submit a guess first to see results."}, 403)
            loc = view["location"]
            ranked = sorted(guesses, key=lambda g: (-g["score"], g["distanceKm"]))
            return self.send_json({
                "actualLat": loc["lat"],
                "actualLng": loc["lng"],
                "panoid": loc.get("panoid"),
                "heading": loc.get("heading", 0.0),
                "pitch": loc.get("pitch", 0.0),
                "myGuess": my_guess,
                "allGuesses": ranked,
            })

        # 3b. Get blind shared view by ID (ZERO coordinates returned)
        if path.startswith("/api/view/"):
            view_id = path.split("/api/view/", 1)[1].strip("/")
            with store_lock:
                store = load_store()
                view = store["views"].get(view_id)
            if not view:
                return self.send_json({"error": "Shared view not found"}, 404)
            loc = view["location"]
            can_guess = bool(view.get("guessingEnabled", False)) and loc.get("lat") is not None and loc.get("lng") is not None
            return self.send_json({
                "id": view_id,
                "mode": view.get("mode", "NM"),
                "showCompass": view.get("showCompass", True),
                "guessingEnabled": can_guess,
                "guessCount": len(view.get("guesses") or []),
                "pano": strip_location_data(loc, allow_moving=(view.get("mode") == "Moving")),
            })

        # 4a. Get challenge leaderboard (requires valid runId from a completed run!)
        m_c_lb = re.fullmatch(r"/api/challenges/([A-Za-z0-9]+)/leaderboard", path)
        if m_c_lb:
            chal_id = m_c_lb.group(1)
            run_id = (qs.get("runId") or [""])[0]
            with store_lock:
                store = load_store()
                chal = store["challenges"].get(chal_id)
            if not chal:
                return self.send_json({"error": "Challenge not found"}, 404)
            runs = chal.get("leaderboard") or []
            my_run = next((r for r in runs if r.get("id") == run_id), None)
            if not my_run:
                return self.send_json({"error": "Complete the challenge first to view the leaderboard."}, 403)
            ranked = sorted(runs, key=lambda r: (-r["totalScore"], r["totalDistanceKm"]))
            return self.send_json({
                "myRun": my_run,
                "leaderboard": ranked,
            })

        # 4b. Get challenge by ID (ZERO coordinates returned!)
        if path.startswith("/api/challenges/"):
            chal_id = path.split("/api/challenges/", 1)[1].strip("/")
            with store_lock:
                store = load_store()
                chal = store["challenges"].get(chal_id)
            if not chal:
                return self.send_json({"error": "Challenge not found"}, 404)

            allow_moving = chal.get("mode") == "Moving"
            blind_rounds = [
                strip_location_data(r, allow_moving=allow_moving)
                for r in chal["rounds"]
            ]
            return self.send_json({
                "id": chal_id,
                "title": chal["title"],
                "mode": chal["mode"],
                "timeLimit": chal.get("timeLimit", 0),
                "showCompass": chal.get("showCompass", True),
                "roundCount": len(blind_rounds),
                "playerCount": len(chal.get("leaderboard") or []),
                "rounds": blind_rounds,
            })

        # 5. SPA route fallback for /v/<id>, /c/<id>, /create
        if path == "/" or path.startswith("/v/") or path.startswith("/c/") or path == "/create":
            self.path = "/index.html"
            return super().do_GET()

        return super().do_GET()

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        # 0. Raw binary image upload (photosphere or regular JPEG/PNG/WebP)
        if path == "/api/upload":
            length = int(self.headers.get("Content-Length", 0))
            if length <= 0:
                return self.send_json({"error": "Empty upload."}, 400)
            if length > 26_000_000:
                return self.send_json({"error": "Image too large (max 25 MB)."}, 413)

            ctype = (self.headers.get("Content-Type") or "image/jpeg").split(";")[0].strip().lower()
            ext_map = {
                "image/jpeg": "jpg",
                "image/jpg": "jpg",
                "image/png": "png",
                "image/webp": "webp",
            }
            ext = ext_map.get(ctype)
            if not ext:
                return self.send_json({"error": "Unsupported image type. Please upload a JPEG, PNG, or WebP."}, 400)

            raw = self.rfile.read(length)
            gpano = detect_gpano_in_bytes(raw)
            clean_bytes = strip_jpeg_metadata(raw) if ext == "jpg" else raw

            try:
                w = int(self.headers.get("X-Image-Width") or 0) or None
                h = int(self.headers.get("X-Image-Height") or 0) or None
            except ValueError:
                w, h = None, None

            ratio_is_pano = bool(w and h and w >= 1000 and 1.96 <= (w / float(h)) <= 2.04)
            is_pano = gpano or ratio_is_pano
            media_type = "upload_pano" if is_pano else "upload_flat"

            upload_id = generate_id(10)
            fpath = os.path.join(UPLOADS_DIR, f"{upload_id}.{ext}")
            with open(fpath, "wb") as f:
                f.write(clean_bytes)

            # Also persist in Upstash Redis (for images <= 6 MB) so uploads survive Render restarts
            if UPSTASH_URL and UPSTASH_TOKEN and len(clean_bytes) <= 6_000_000:
                try:
                    media_payload = json.dumps({
                        "ctype": ctype,
                        "b64": base64.b64encode(clean_bytes).decode("ascii"),
                    })
                    _upstash_cmd("SET", f"shareloc:media:{upload_id}", media_payload)
                except Exception as e:
                    print(f"[warn] Upstash media save failed for {upload_id}: {e}")

            return self.send_json({
                "ok": True,
                "uploadId": upload_id,
                "mediaUrl": f"/api/media/{upload_id}",
                "isPanorama": is_pano,
                "gpanoDetected": gpano,
                "mediaType": media_type,
                "width": w,
                "height": h,
            })

        try:
            body = self.read_json_body()
        except Exception:
            return self.send_json({"error": "Invalid JSON body"}, 400)

        # 1. Parse a Google Maps URL and return blind pano payload
        if path == "/api/parse":
            raw_url = (body.get("url") or "").strip()
            mode = body.get("mode", "NM")
            if mode not in ("Moving", "NM", "NMPZ", "Custom NMPZ"):
                mode = "NM"
            try:
                loc = resolve_full_location(raw_url)
                # Standard NMPZ always spawns facing the default road direction
                if mode == "NMPZ":
                    loc["heading"] = loc.get("panoYaw", 0.0)
                    loc["pitch"] = 0.0
                    loc["fov"] = 75.0
                return self.send_json({
                    "ok": True,
                    "hasCoords": loc["lat"] is not None and loc["lng"] is not None,
                    "pano": strip_location_data(loc, allow_moving=(mode == "Moving")),
                })
            except ValueError as e:
                return self.send_json({"error": str(e)}, 400)
            except Exception as e:
                return self.send_json({"error": f"Failed to load panorama: {e}"}, 500)

        # 2. Create a blind shareable link (/v/<id>) — supports Street View OR uploaded photosphere/JPEG
        if path == "/api/share":
            raw_url = (body.get("url") or "").strip()
            panoid = (body.get("panoid") or "").strip()
            upload_id = (body.get("uploadId") or "").strip()
            mode = body.get("mode", "NM")
            if mode not in ("Moving", "NM", "NMPZ", "Custom NMPZ"):
                mode = "NM"
            show_compass = bool(body.get("showCompass", True))
            guessing_enabled = bool(body.get("guessingEnabled", False))

            try:
                if upload_id:
                    if not re.fullmatch(r"[A-Za-z0-9]+", upload_id):
                        return self.send_json({"error": "Invalid upload ID."}, 400)
                    media_type = body.get("mediaType", "upload_flat")
                    if media_type not in ("upload_pano", "upload_flat"):
                        media_type = "upload_flat"
                    lat = float(body["lat"]) if body.get("lat") is not None else None
                    lng = float(body["lng"]) if body.get("lng") is not None else None
                    if guessing_enabled and (lat is None or lng is None):
                        return self.send_json({"error": "Please select the location on the map first."}, 400)

                    # Regular flat photos are always locked NMPZ with no compass
                    if media_type == "upload_flat":
                        mode = "NMPZ"
                        show_compass = False
                    elif mode == "Moving":
                        mode = "NM"

                    heading = 0.0
                    pitch = 0.0
                    fov = 75.0
                    if media_type == "upload_pano" and mode != "NMPZ":
                        if body.get("heading") is not None:
                            heading = float(body["heading"]) % 360.0
                        if body.get("pitch") is not None:
                            pitch = max(-85.0, min(85.0, float(body["pitch"])))
                        if body.get("fov") is not None:
                            fov = max(16.0, min(110.0, float(body["fov"])))

                    loc = {
                        "mediaType": media_type,
                        "uploadId": upload_id,
                        "panoid": None,
                        "lat": lat,
                        "lng": lng,
                        "heading": heading,
                        "pitch": pitch,
                        "fov": fov,
                        "panoYaw": 0.0,
                        "panoPitch": 0.0,
                        "panoRoll": 0.0,
                        "origWidth": body.get("origWidth"),
                        "origHeight": body.get("origHeight"),
                        "zoomLevels": [],
                        "links": [],
                    }
                else:
                    loc = resolve_full_location(raw_url if raw_url else panoid)
                    if guessing_enabled and (loc["lat"] is None or loc["lng"] is None):
                        return self.send_json(
                            {"error": "Could not determine coordinates for this panorama, so guessing cannot be enabled."},
                            400,
                        )
                    if mode == "NMPZ":
                        # Standard NMPZ always spawns facing the default road direction (panoYaw, level, 75° FOV)
                        loc["heading"] = loc.get("panoYaw", 0.0)
                        loc["pitch"] = 0.0
                        loc["fov"] = 75.0
                    else:
                        # Override initial camera if user positioned it before sharing (especially for Custom NMPZ)
                        if body.get("heading") is not None:
                            loc["heading"] = float(body["heading"]) % 360.0
                        if body.get("pitch") is not None:
                            loc["pitch"] = max(-85.0, min(85.0, float(body["pitch"])))
                        if body.get("fov") is not None:
                            loc["fov"] = max(16.0, min(110.0, float(body["fov"])))

                view_id = generate_id(8)
                with store_lock:
                    store = load_store()
                    store["views"][view_id] = {
                        "createdAt": int(time.time()),
                        "mode": mode,
                        "showCompass": show_compass,
                        "guessingEnabled": guessing_enabled,
                        "guesses": [],
                        "location": loc,
                    }
                    save_store(store)

                return self.send_json({
                    "id": view_id,
                    "sharePath": f"/v/{view_id}",
                    "mode": mode,
                    "showCompass": show_compass,
                    "guessingEnabled": guessing_enabled,
                    "pano": strip_location_data(loc, allow_moving=(mode == "Moving")),
                })
            except ValueError as e:
                return self.send_json({"error": str(e)}, 400)
            except Exception as e:
                return self.send_json({"error": f"Could not create share link: {e}"}, 500)

        # 2b. Submit a guess on a guessing-enabled blind view (/v/<id>)
        m_v_guess = re.fullmatch(r"/api/view/([A-Za-z0-9]+)/guess", path)
        if m_v_guess:
            view_id = m_v_guess.group(1)
            if body.get("lat") is None or body.get("lng") is None:
                return self.send_json({"error": "Missing guess coordinates."}, 400)
            guess_lat = float(body["lat"])
            guess_lng = float(body["lng"])
            raw_name = str(body.get("name") or "").strip()[:32]

            with store_lock:
                store = load_store()
                view = store["views"].get(view_id)
                if not view:
                    return self.send_json({"error": "Shared view not found"}, 404)
                if not view.get("guessingEnabled"):
                    return self.send_json({"error": "Guessing is not enabled on this link."}, 400)
                loc = view["location"]
                if loc.get("lat") is None or loc.get("lng") is None:
                    return self.send_json({"error": "Target coordinates unavailable."}, 500)

                guesses = view.setdefault("guesses", [])
                player_name = raw_name if raw_name else f"Player #{len(guesses) + 1}"
                dist_km = haversine_km(guess_lat, guess_lng, loc["lat"], loc["lng"])
                score = compute_geoguessr_score(dist_km)
                entry = {
                    "id": generate_id(10),
                    "name": player_name,
                    "lat": round(guess_lat, 6),
                    "lng": round(guess_lng, 6),
                    "distanceKm": round(dist_km, 3),
                    "score": score,
                    "createdAt": int(time.time()),
                }
                guesses.append(entry)
                save_store(store)
                ranked = sorted(guesses, key=lambda g: (-g["score"], g["distanceKm"]))

            return self.send_json({
                "actualLat": loc["lat"],
                "actualLng": loc["lng"],
                "panoid": loc.get("panoid"),
                "heading": loc.get("heading", 0.0),
                "pitch": loc.get("pitch", 0.0),
                "myGuess": entry,
                "allGuesses": ranked,
            })

        # 3. Create a GeoGuessr-style Challenge (/c/<id>) — supports Street View links AND uploaded images
        if path == "/api/challenges":
            title = (body.get("title") or "Custom Challenge").strip()[:80]
            mode = body.get("mode", "NM")
            if mode not in ("Moving", "NM", "NMPZ", "Custom NMPZ"):
                mode = "NM"
            time_limit = max(0, min(600, int(body.get("timeLimit", 0) or 0)))
            show_compass = bool(body.get("showCompass", True))
            urls = body.get("urls") or []
            uploaded_rounds = body.get("uploadedRounds") or []

            if not isinstance(urls, list):
                urls = []
            if not isinstance(uploaded_rounds, list):
                uploaded_rounds = []

            non_empty_urls = [str(u).strip() for u in urls if str(u).strip()]
            total_requested = len(non_empty_urls) + len(uploaded_rounds)
            if total_requested < 1:
                return self.send_json({"error": "Add at least 1 Street View link or uploaded image."}, 400)
            if total_requested > 20:
                return self.send_json({"error": "Maximum 20 rounds per challenge."}, 400)

            resolved_rounds = []
            errors = []
            for i, u_str in enumerate(non_empty_urls):
                try:
                    loc = resolve_full_location(u_str)
                    if loc["lat"] is None or loc["lng"] is None:
                        errors.append(f"Round {i + 1}: Could not determine coordinates for scoring.")
                        continue
                    if mode == "NMPZ":
                        loc["heading"] = loc.get("panoYaw", 0.0)
                        loc["pitch"] = 0.0
                        loc["fov"] = 75.0
                    resolved_rounds.append(loc)
                except Exception as e:
                    errors.append(f"Round {i + 1}: {e}")

            for j, up in enumerate(uploaded_rounds):
                r_num = len(non_empty_urls) + j + 1
                if not isinstance(up, dict):
                    errors.append(f"Uploaded round {r_num}: Invalid payload.")
                    continue
                uid = str(up.get("uploadId") or "").strip()
                if not re.fullmatch(r"[A-Za-z0-9]+", uid):
                    errors.append(f"Uploaded round {r_num}: Invalid upload ID.")
                    continue
                if up.get("lat") is None or up.get("lng") is None:
                    errors.append(f"Uploaded round {r_num}: Missing pinned location.")
                    continue
                mtype = up.get("mediaType", "upload_flat")
                if mtype not in ("upload_pano", "upload_flat"):
                    mtype = "upload_flat"
                resolved_rounds.append({
                    "mediaType": mtype,
                    "uploadId": uid,
                    "panoid": None,
                    "lat": float(up["lat"]),
                    "lng": float(up["lng"]),
                    "heading": float(up.get("heading", 0.0)) % 360.0 if mtype == "upload_pano" and mode != "NMPZ" else 0.0,
                    "pitch": max(-85.0, min(85.0, float(up.get("pitch", 0.0)))) if mtype == "upload_pano" and mode != "NMPZ" else 0.0,
                    "fov": max(16.0, min(110.0, float(up.get("fov", 75.0)))) if mtype == "upload_pano" and mode != "NMPZ" else 75.0,
                    "panoYaw": 0.0,
                    "panoPitch": 0.0,
                    "panoRoll": 0.0,
                    "origWidth": up.get("origWidth"),
                    "origHeight": up.get("origHeight"),
                    "zoomLevels": [],
                    "links": [],
                })

            if errors:
                return self.send_json({"error": " | ".join(errors)}, 400)
            if not resolved_rounds:
                return self.send_json({"error": "No valid Street View locations found."}, 400)

            chal_id = generate_id(8)
            with store_lock:
                store = load_store()
                store["challenges"][chal_id] = {
                    "createdAt": int(time.time()),
                    "title": title,
                    "mode": mode,
                    "timeLimit": time_limit,
                    "showCompass": show_compass,
                    "rounds": resolved_rounds,
                    "leaderboard": [],
                }
                save_store(store)

            return self.send_json({
                "id": chal_id,
                "sharePath": f"/c/{chal_id}",
                "roundCount": len(resolved_rounds),
            })

        # 4. Submit a guess for a challenge round (server-side scoring!)
        m_guess = re.fullmatch(r"/api/challenges/([A-Za-z0-9]+)/guess", path)
        if m_guess:
            chal_id = m_guess.group(1)
            with store_lock:
                store = load_store()
                chal = store["challenges"].get(chal_id)
            if not chal:
                return self.send_json({"error": "Challenge not found"}, 404)

            round_idx = int(body.get("roundIndex", -1))
            if not (0 <= round_idx < len(chal["rounds"])):
                return self.send_json({"error": "Invalid round index"}, 400)

            target = chal["rounds"][round_idx]
            timed_out = bool(body.get("timedOut", False))

            if timed_out or body.get("lat") is None or body.get("lng") is None:
                return self.send_json({
                    "roundIndex": round_idx,
                    "timedOut": True,
                    "distanceKm": None,
                    "score": 0,
                    "actualLat": target["lat"],
                    "actualLng": target["lng"],
                    "panoid": target.get("panoid"),
                    "heading": target.get("heading", 0.0),
                    "pitch": target.get("pitch", 0.0),
                })

            guess_lat = float(body["lat"])
            guess_lng = float(body["lng"])
            dist_km = haversine_km(guess_lat, guess_lng, target["lat"], target["lng"])
            score = compute_geoguessr_score(dist_km)

            return self.send_json({
                "roundIndex": round_idx,
                "timedOut": False,
                "guessLat": guess_lat,
                "guessLng": guess_lng,
                "actualLat": target["lat"],
                "actualLng": target["lng"],
                "panoid": target.get("panoid"),
                "heading": target.get("heading", 0.0),
                "pitch": target.get("pitch", 0.0),
                "distanceKm": round(dist_km, 3),
                "score": score,
            })

        # 5. Record a completed multi-round challenge run & return leaderboard (server-side verified!)
        m_complete = re.fullmatch(r"/api/challenges/([A-Za-z0-9]+)/complete", path)
        if m_complete:
            chal_id = m_complete.group(1)
            raw_name = str(body.get("name") or "").strip()[:32]
            submitted_rounds = body.get("rounds") or []

            with store_lock:
                store = load_store()
                chal = store["challenges"].get(chal_id)
                if not chal:
                    return self.send_json({"error": "Challenge not found"}, 404)

                targets = chal["rounds"]
                if not isinstance(submitted_rounds, list) or len(submitted_rounds) != len(targets):
                    return self.send_json({"error": "All rounds must be completed before submitting."}, 400)

                verified_rounds = []
                total_score = 0
                total_dist = 0.0
                for idx, target in enumerate(targets):
                    sub = submitted_rounds[idx] if isinstance(submitted_rounds[idx], dict) else {}
                    timed_out = bool(sub.get("timedOut", False)) or sub.get("guessLat") is None or sub.get("guessLng") is None
                    if timed_out:
                        verified_rounds.append({
                            "roundIndex": idx,
                            "timedOut": True,
                            "guessLat": None,
                            "guessLng": None,
                            "distanceKm": None,
                            "score": 0,
                        })
                    else:
                        g_lat = float(sub["guessLat"])
                        g_lng = float(sub["guessLng"])
                        dist_km = haversine_km(g_lat, g_lng, target["lat"], target["lng"])
                        sc = compute_geoguessr_score(dist_km)
                        total_score += sc
                        total_dist += dist_km
                        verified_rounds.append({
                            "roundIndex": idx,
                            "timedOut": False,
                            "guessLat": round(g_lat, 6),
                            "guessLng": round(g_lng, 6),
                            "distanceKm": round(dist_km, 3),
                            "score": sc,
                        })

                runs = chal.setdefault("leaderboard", [])
                player_name = raw_name if raw_name else f"Player #{len(runs) + 1}"
                entry = {
                    "id": generate_id(10),
                    "name": player_name,
                    "totalScore": total_score,
                    "totalDistanceKm": round(total_dist, 3),
                    "rounds": verified_rounds,
                    "createdAt": int(time.time()),
                }
                runs.append(entry)
                save_store(store)
                ranked = sorted(runs, key=lambda r: (-r["totalScore"], r["totalDistanceKm"]))

            return self.send_json({
                "myRun": entry,
                "leaderboard": ranked,
            })

        return self.send_json({"error": "Not found"}, 404)


class ReusableThreadingHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True


def main():
    hydrate_tile_base_cache()
    port = int(os.environ.get("PORT", "8080"))
    default_host = "0.0.0.0" if (os.environ.get("PORT") or os.environ.get("RENDER")) else "127.0.0.1"
    host = os.environ.get("HOST", default_host)
    server = ReusableThreadingHTTPServer((host, port), BlindViewHandler)

    def _handle_sigterm(signum, frame):
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, _handle_sigterm)
    storage_mode = "upstash" if (UPSTASH_URL and UPSTASH_TOKEN) else f"file ({STORE_PATH})"
    print(f"ShareLoc server running at http://{host}:{port} [storage: {storage_mode}]")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down ShareLoc server.")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()

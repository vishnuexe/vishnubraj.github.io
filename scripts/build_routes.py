#!/usr/bin/env python3
"""Build data/routes/*.json: the five roads on casual.html, with their hills.

The map and the driving game read these files first, and only call the live
services if a file is missing. Re-run by hand after adding or changing a route:

    python3 scripts/build_routes.py          (needs Pillow)

Road geometry: OSRM demo server (© OpenStreetMap contributors).
Elevation: AWS Terrain Tiles (registry.opendata.aws/terrain-tiles).
"""
import io, json, math, pathlib, re, time, urllib.request
from functools import lru_cache
from PIL import Image

ROOT = pathlib.Path(__file__).resolve().parent.parent
OUT = ROOT / "data" / "routes"
ZOOM = 13          # ~19 m per pixel here
PROF_STEP = 25     # metres between road elevations
CELL = 0.002       # degrees between terrain grid points (~220 m)


def get(url):
    for i in range(4):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "route-builder"})
            return urllib.request.urlopen(req, timeout=60).read()
        except Exception:
            if i == 3:
                raise
            time.sleep(2 * (i + 1))


@lru_cache(maxsize=None)
def tile(x, y):
    url = f"https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{ZOOM}/{x}/{y}.png"
    return Image.open(io.BytesIO(get(url))).convert("RGB").load()


def px(x, y):
    r, g, b = tile(x // 256, y // 256)[x % 256, y % 256]
    return r * 256 + g + b / 256 - 32768


def elevation(lat, lng):
    n = 2 ** ZOOM * 256
    x = (lng + 180) / 360 * n - .5
    y = (1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * n - .5
    i, j = math.floor(x), math.floor(y)
    u, v = x - i, y - j
    return ((px(i, j) * (1 - u) + px(i + 1, j) * u) * (1 - v)
            + (px(i, j + 1) * (1 - u) + px(i + 1, j + 1) * u) * v)


def hav(a, b):
    la, lb = math.radians(a[0]), math.radians(b[0])
    s = math.sin((lb - la) / 2) ** 2 + math.cos(la) * math.cos(lb) * math.sin(math.radians(b[1] - a[1]) / 2) ** 2
    return 2 * 6371000 * math.asin(math.sqrt(s))


def resample(pts, step):
    cum = [0]
    for a, b in zip(pts, pts[1:]):
        cum.append(cum[-1] + hav(a, b))
    n, j, out = max(1, round(cum[-1] / step)), 0, []
    for k in range(n + 1):
        d = cum[-1] * k / n
        while j < len(cum) - 2 and cum[j + 1] < d:
            j += 1
        t = min(1, max(0, (d - cum[j]) / ((cum[j + 1] - cum[j]) or 1)))
        out.append(tuple(pts[j][q] + (pts[j + 1][q] - pts[j][q]) * t for q in (0, 1)))
    return out


def build(a, b):
    d = json.loads(get(f"https://router.project-osrm.org/route/v1/driving/{a[1]},{a[0]};{b[1]},{b[0]}"
                       "?overview=full&geometries=geojson&steps=true"))
    r = d["routes"][0]
    pts = [(c[1], c[0]) for c in r["geometry"]["coordinates"]]
    steps, acc = [], 0
    for s in (s for leg in r["legs"] for s in leg["steps"]):
        name, ref = s.get("name", ""), s.get("ref", "").split(";")[0].strip()
        if not steps or (steps[-1]["name"], steps[-1]["ref"]) != (name, ref):
            steps.append({"d": round(acc), "name": name, "ref": ref})
        acc += s["distance"]
    road = resample(pts, PROF_STEP)
    # terrain grid, kept only around the road: every ~4 km stretch's box plus a 1.3 km margin
    need = {}
    for i in range(0, len(road), 40):
        seg = road[max(0, i - 100):i + 140]
        m = .012
        for y in range(math.floor((min(p[0] for p in seg) - m) / CELL), math.ceil((max(p[0] for p in seg) + m) / CELL) + 1):
            lo, hi = math.floor((min(p[1] for p in seg) - m) / CELL), math.ceil((max(p[1] for p in seg) + m) / CELL)
            need.setdefault(y, set()).update(range(lo, hi + 1))
    rows = {}
    for y, xs in need.items():
        lo, hi = min(xs), max(xs)
        rows[y] = [lo, [round(elevation(y * CELL, x * CELL)) if x in xs else 0 for x in range(lo, hi + 1)]]
    return {"distance": round(r["distance"]), "duration": round(r["duration"]),
            "coords": [[round(c[1], 5), round(c[0], 5)] for c in pts], "steps": steps,
            "prof": [round(elevation(*p), 1) for p in road], "cell": CELL, "rows": rows}


def main():
    page = (ROOT / "casual.html").read_text(encoding="utf-8")
    places = {k: (float(x), float(y)) for k, x, y in re.findall(r"^\s*(\w+):\s*\{ name: .*?ll: \[([\d.]+), ([\d.]+)\]", page, re.M)}
    OUT.mkdir(parents=True, exist_ok=True)
    for a, b in re.findall(r"\{ from: '(\w+)',\s*to: '(\w+)'", page):
        out = OUT / f"{a}-{b}.json"
        out.write_text(json.dumps(build(places[a], places[b]), separators=(",", ":"), ensure_ascii=False), encoding="utf-8")
        print(out.name, out.stat().st_size // 1024, "KB")


if __name__ == "__main__":
    main()

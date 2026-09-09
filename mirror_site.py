import argparse
import hashlib
import json
import os
import posixpath
import re
import sys
from collections import deque
from pathlib import Path
from urllib.parse import urljoin, urlparse, urlunparse

import requests
from bs4 import BeautifulSoup

TRACKING_PARAMS = {
    "utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content",
    "gclid", "fbclid", "gbraid", "wbraid", "gad_source", "gad_campaignid"
}

HTML_CT = ("text/html", "application/xhtml+xml")
ASSET_ATTRS = {
    "img": "src",
    "script": "src",
    "link": "href",
    "source": "src",
    "video": "src",
    "audio": "src",
    "iframe": "src",
}

ROUTE_RE = re.compile(r"""['"](/[-a-zA-Z0-9_/]{1,120})['"]""")


def strip_fragment(url: str) -> str:
    p = urlparse(url)
    return urlunparse((p.scheme, p.netloc, p.path, p.params, p.query, ""))


def is_http(url: str) -> bool:
    return url.startswith("http://") or url.startswith("https://")


def normalize_url(url: str) -> str:
    p = urlparse(strip_fragment(url))
    # drop common tracking params but preserve meaningful query params
    if p.query:
        parts = []
        for kv in p.query.split("&"):
            if not kv:
                continue
            key = kv.split("=", 1)[0].lower()
            if key in TRACKING_PARAMS:
                continue
            parts.append(kv)
        query = "&".join(parts)
    else:
        query = ""
    path = p.path or "/"
    return urlunparse((p.scheme.lower(), p.netloc.lower(), path, p.params, query, ""))


def should_visit(url: str, domain: str) -> bool:
    if not is_http(url):
        return False
    p = urlparse(url)
    return p.netloc.lower() == domain.lower()


def slug_query(query: str) -> str:
    return hashlib.sha1(query.encode("utf-8")).hexdigest()[:10]


def ensure_suffix(path: Path, default_name: str = "index.html") -> Path:
    if str(path).endswith("/"):
        return path / default_name
    if path.suffix:
        return path
    return path / default_name


def url_to_local_path(url: str, out_dir: Path, as_html: bool) -> Path:
    p = urlparse(url)
    raw_path = p.path or "/"
    safe_path = Path(*[seg for seg in raw_path.split("/") if seg])

    if as_html:
        base = out_dir / "pages" / safe_path
        if raw_path.endswith("/") or not Path(raw_path).suffix:
            base = ensure_suffix(base)
        if p.query:
            stem = base.stem
            qslug = slug_query(p.query)
            base = base.with_name(f"{stem}__q_{qslug}.html")
        return base

    base = out_dir / "assets" / safe_path
    if raw_path.endswith("/") or not Path(raw_path).suffix:
        base = base / "index.bin"
    if p.query:
        qslug = slug_query(p.query)
        base = base.with_name(f"{base.stem}__q_{qslug}{base.suffix}")
    return base


def rel_link(from_file: Path, to_file: Path) -> str:
    return os.path.relpath(to_file, start=from_file.parent).replace("\\", "/")


def main() -> int:
    parser = argparse.ArgumentParser(description="Mirror a website for offline backup.")
    parser.add_argument("url", help="Start URL")
    parser.add_argument("out", help="Output directory")
    parser.add_argument("--max-pages", type=int, default=2000)
    parser.add_argument("--timeout", type=int, default=20)
    parser.add_argument("--insecure", action="store_true", help="Disable TLS verification")
    args = parser.parse_args()

    start_url = normalize_url(args.url)
    start_parsed = urlparse(start_url)
    domain = start_parsed.netloc
    out_dir = Path(args.out).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    session = requests.Session()
    session.headers.update({
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0 Safari/537.36"
    })

    queue = deque([start_url])
    seen_pages = set()
    page_map = {}
    asset_map = {}
    failures = []
    discovered_routes = set()

    while queue and len(seen_pages) < args.max_pages:
        page_url = queue.popleft()
        if page_url in seen_pages:
            continue
        seen_pages.add(page_url)

        try:
            r = session.get(page_url, timeout=args.timeout, allow_redirects=True, verify=not args.insecure)
            final_url = normalize_url(r.url)
            ct = (r.headers.get("content-type") or "").lower()
            if r.status_code >= 400:
                failures.append({"url": page_url, "status": r.status_code})
                continue
            if not any(t in ct for t in HTML_CT):
                # treat as asset fallback
                apath = url_to_local_path(final_url, out_dir, as_html=False)
                apath.parent.mkdir(parents=True, exist_ok=True)
                apath.write_bytes(r.content)
                asset_map[final_url] = apath
                continue

            local_html = url_to_local_path(final_url, out_dir, as_html=True)
            local_html.parent.mkdir(parents=True, exist_ok=True)
            soup = BeautifulSoup(r.text, "html.parser")

            # Discover internal pages from anchors
            for a in soup.find_all("a", href=True):
                href = a.get("href", "").strip()
                if not href or href.startswith(("#", "mailto:", "tel:", "javascript:")):
                    continue
                abs_u = normalize_url(urljoin(final_url, href))
                if should_visit(abs_u, domain):
                    if abs_u not in seen_pages:
                        queue.append(abs_u)

            # Download and rewrite asset links
            for tag_name, attr in ASSET_ATTRS.items():
                for t in soup.find_all(tag_name):
                    ref = (t.get(attr) or "").strip()
                    if not ref or ref.startswith(("data:", "mailto:", "tel:", "javascript:", "#")):
                        continue
                    abs_u = normalize_url(urljoin(final_url, ref))
                    if not should_visit(abs_u, domain):
                        continue

                    # if tag likely points to html (e.g., link rel=canonical), skip as asset
                    if tag_name == "link":
                        rel = " ".join(t.get("rel", [])).lower()
                        if any(k in rel for k in ["canonical", "alternate", "next", "prev"]):
                            continue

                    if abs_u in page_map:
                        t[attr] = rel_link(local_html, page_map[abs_u])
                        continue

                    if abs_u not in asset_map:
                        try:
                            ar = session.get(abs_u, timeout=args.timeout, allow_redirects=True, verify=not args.insecure)
                            if ar.status_code < 400:
                                afinal = normalize_url(ar.url)
                                apath = url_to_local_path(afinal, out_dir, as_html=False)
                                apath.parent.mkdir(parents=True, exist_ok=True)
                                apath.write_bytes(ar.content)
                                asset_map[afinal] = apath
                                asset_map[abs_u] = apath
                            else:
                                failures.append({"url": abs_u, "status": ar.status_code})
                        except Exception as e:
                            failures.append({"url": abs_u, "error": str(e)})

                    if abs_u in asset_map:
                        t[attr] = rel_link(local_html, asset_map[abs_u])

            # Rewrite internal anchors to local html paths when already known or deterministically mappable
            for a in soup.find_all("a", href=True):
                href = a.get("href", "").strip()
                if not href or href.startswith(("#", "mailto:", "tel:", "javascript:")):
                    continue
                abs_u = normalize_url(urljoin(final_url, href))
                if should_visit(abs_u, domain):
                    target = page_map.get(abs_u) or url_to_local_path(abs_u, out_dir, as_html=True)
                    a["href"] = rel_link(local_html, target)

            local_html.write_text(str(soup), encoding="utf-8")
            page_map[final_url] = local_html
            page_map[page_url] = local_html

            print(f"[PAGE] {final_url} -> {local_html}")

        except Exception as e:
            failures.append({"url": page_url, "error": str(e)})

    # SPA support: mine route-like paths from downloaded JS bundles, then crawl them.
    js_files = [p for p in {Path(x) for x in asset_map.values()} if p.suffix.lower() == ".js" and p.exists()]
    for jsf in js_files:
        try:
            content = jsf.read_text(encoding="utf-8", errors="ignore")
            for m in ROUTE_RE.finditer(content):
                route = m.group(1)
                if route in {"/", "/api", "/assets"}:
                    continue
                if "/api/" in route or "/assets/" in route:
                    continue
                if "." in route:
                    continue
                if "__" in route:
                    continue
                if len(route) < 2:
                    continue
                discovered_routes.add(route)
        except Exception:
            pass

    for route in sorted(discovered_routes):
        abs_u = normalize_url(urljoin(start_url, route))
        if should_visit(abs_u, domain) and abs_u not in seen_pages and len(seen_pages) < args.max_pages:
            queue.append(abs_u)

    while queue and len(seen_pages) < args.max_pages:
        page_url = queue.popleft()
        if page_url in seen_pages:
            continue
        seen_pages.add(page_url)
        try:
            r = session.get(page_url, timeout=args.timeout, allow_redirects=True, verify=not args.insecure)
            final_url = normalize_url(r.url)
            ct = (r.headers.get("content-type") or "").lower()
            if r.status_code >= 400:
                failures.append({"url": page_url, "status": r.status_code})
                continue
            if not any(t in ct for t in HTML_CT):
                continue

            local_html = url_to_local_path(final_url, out_dir, as_html=True)
            local_html.parent.mkdir(parents=True, exist_ok=True)
            soup = BeautifulSoup(r.text, "html.parser")

            for a in soup.find_all("a", href=True):
                href = a.get("href", "").strip()
                if not href or href.startswith(("#", "mailto:", "tel:", "javascript:")):
                    continue
                abs_u = normalize_url(urljoin(final_url, href))
                if should_visit(abs_u, domain):
                    target = page_map.get(abs_u) or url_to_local_path(abs_u, out_dir, as_html=True)
                    a["href"] = rel_link(local_html, target)

            local_html.write_text(str(soup), encoding="utf-8")
            page_map[final_url] = local_html
            print(f"[PAGE] {final_url} -> {local_html}")
        except Exception as e:
            failures.append({"url": page_url, "error": str(e)})

    report = {
        "start_url": start_url,
        "domain": domain,
        "pages_downloaded": len({str(p) for p in page_map.values()}),
        "assets_downloaded": len({str(p) for p in asset_map.values()}),
        "routes_from_js": len(discovered_routes),
        "failures": failures,
    }
    (out_dir / "mirror-report.json").write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")

    # Create entry point
    start_local = page_map.get(start_url)
    if start_local:
        index_html = out_dir / "index.html"
        rel = rel_link(index_html, start_local)
        index_html.write_text(
            "<meta http-equiv=\"refresh\" content=\"0; url={}\">".format(rel),
            encoding="utf-8",
        )

    print(json.dumps(report, indent=2, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

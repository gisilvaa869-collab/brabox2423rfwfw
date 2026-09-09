import argparse
import json
import os
import re
from pathlib import Path
from urllib.parse import urljoin, urlparse

import requests

TEXT_SUFFIXES = {".html", ".htm", ".js", ".css"}
ASSET_EXTS = {
    ".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg", ".ico", ".bmp", ".avif",
    ".mp4", ".webm", ".mp3", ".wav", ".ogg",
    ".woff", ".woff2", ".ttf", ".otf", ".eot",
    ".css", ".js", ".map", ".json", ".txt", ".xml",
}

ABS_URL_RE = re.compile(r"""https?://[^\s"'`)<>{}\\]+""")
PROTO_REL_RE = re.compile(r"""(?<!:)//[^\s"'`)<>{}\\]+""")
ROOT_REL_RE = re.compile(r"""(?<![a-zA-Z0-9_])(/[a-zA-Z0-9._~!$&'()*+,;=:@%/\-]+)""")


def looks_like_asset(url_or_path: str) -> bool:
    p = urlparse(url_or_path)
    path = p.path if p.scheme else url_or_path.split("?", 1)[0]
    ext = Path(path).suffix.lower()
    if ext in ASSET_EXTS:
        return True
    if "/assets/" in path:
        return True
    return False


def tokenize_file(text: str, base_url: str):
    out = {}
    for m in ABS_URL_RE.finditer(text):
        token = m.group(0)
        if looks_like_asset(token):
            out[token] = token

    for m in PROTO_REL_RE.finditer(text):
        token = m.group(0)
        abs_u = "https:" + token
        if looks_like_asset(abs_u):
            out[token] = abs_u

    for m in ROOT_REL_RE.finditer(text):
        token = m.group(1)
        if token.startswith("//"):
            continue
        if looks_like_asset(token):
            out[token] = urljoin(base_url, token)
    return out


def save_path_for_url(base_dir: Path, abs_url: str) -> Path:
    p = urlparse(abs_url)
    host = p.netloc.lower().replace(":", "_")
    raw = p.path or "/"
    rel = Path(*[seg for seg in raw.split("/") if seg])
    if raw.endswith("/") or not rel.suffix:
        rel = rel / "index.bin"
    fname = rel.name
    if p.query:
        qslug = str(abs(hash(p.query)))[:10].replace("-", "n")
        fname = f"{Path(fname).stem}__q_{qslug}{Path(fname).suffix}"
    rel = rel.with_name(fname)
    return base_dir / "external" / host / rel


def main():
    parser = argparse.ArgumentParser(description="Download all referenced assets and rewrite links to local files.")
    parser.add_argument("mirror_dir")
    parser.add_argument("--site-base", required=True, help="Base site URL, e.g. https://example.com/")
    parser.add_argument("--timeout", type=int, default=25)
    args = parser.parse_args()

    mirror = Path(args.mirror_dir).resolve()
    site_base = args.site_base
    if not site_base.endswith("/"):
        site_base += "/"

    text_files = [p for p in mirror.rglob("*") if p.is_file() and p.suffix.lower() in TEXT_SUFFIXES]
    token_to_abs = {}
    file_tokens = {}

    for f in text_files:
        text = f.read_text(encoding="utf-8", errors="ignore")
        found = tokenize_file(text, site_base)
        file_tokens[f] = found
        token_to_abs.update(found)

    session = requests.Session()
    session.headers.update(
        {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0 Safari/537.36",
            "Referer": site_base,
        }
    )

    url_to_local = {}
    failures = []
    for abs_u in sorted(set(token_to_abs.values())):
        try:
            r = session.get(abs_u, timeout=args.timeout, allow_redirects=True)
            if r.status_code >= 400:
                failures.append({"url": abs_u, "status": r.status_code})
                continue
            final = r.url
            p = save_path_for_url(mirror, final)
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_bytes(r.content)
            url_to_local[abs_u] = p
            if final != abs_u:
                url_to_local[final] = p
        except Exception as e:
            failures.append({"url": abs_u, "error": str(e)})

    rewrites = 0
    for f in text_files:
        text = f.read_text(encoding="utf-8", errors="ignore")
        changed = False
        replacements = []
        for token, abs_u in file_tokens.get(f, {}).items():
            p = url_to_local.get(abs_u)
            if not p:
                continue
            rel = os.path.relpath(p, start=f.parent).replace("\\", "/")
            replacements.append((token, rel))
        replacements.sort(key=lambda x: len(x[0]), reverse=True)
        for token, rel in replacements:
            if token in text:
                text = text.replace(token, rel)
                changed = True
        if changed:
            f.write_text(text, encoding="utf-8")
            rewrites += 1

    report = {
        "files_scanned": len(text_files),
        "urls_found": len(set(token_to_abs.values())),
        "assets_downloaded": len({str(v) for v in url_to_local.values()}),
        "files_rewritten": rewrites,
        "failures": failures,
    }
    (mirror / "assets-hydration-report.json").write_text(
        json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8"
    )
    print(json.dumps(report, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()

#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Build a static copy of the public Verty site that satisfies the mirror host
contract (docs/CONTRACT.md section 1).

What it does
  * reads sitemap.xml, downloads every page and every asset the pages use
    (HTML attributes, srcset, style url(), CSS url()/@import, path-like strings
    in JS, and the .webm/.mp4 files that js/v1143.js builds from data-v43-src)
  * saves pages GitHub Pages style: /service -> service.html, / -> index.html,
    /en/ -> en/index.html
  * removes the Cloudflare analytics beacon, injects the vmirror block
  * writes __mirror/{bridge.js,stage.html,config.js,manifest.json}
  * replaces robots.txt with a full block
  * with --prev, re-uses files whose ETag did not change (conditional GET)
  * prints "unchanged" when the content fingerprint equals the previous one

Stdlib only, Python 3.9+.

Example
  python3 -I -B sync/crawl.py --out build/site --prev build/prev \
      --parents https://app.example.com --app-url https://app.example.com/exec \
      --github-output "$GITHUB_OUTPUT"
"""
import argparse
import hashlib
import html.parser
import json
import os
import re
import shutil
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

UA = ("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/130.0 Safari/537.36 verty-mirror-sync/1")
INJECT_BEGIN = "<!--vmirror:begin-->"
INJECT_END = "<!--vmirror:end-->"
ASSET_EXT = ("webp", "jpg", "jpeg", "png", "gif", "svg", "avif", "ico", "woff2", "woff",
             "ttf", "otf", "css", "js", "mjs", "mp4", "webm", "json")
EXT_RE = "|".join(ASSET_EXT)
# A path-like string literal that ends in a known asset extension.
STRING_RE = re.compile(r"""["'`]((?:\.{0,2}/)*[A-Za-z0-9_][A-Za-z0-9_\-./%]*\.(?:""" + EXT_RE + r"""))(?:\?[^"'`]*)?["'`]""")
CSS_URL_RE = re.compile(r"""url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]*))\s*\)""", re.I)
CSS_IMPORT_RE = re.compile(r"""@import\s+(?:"([^"]+)"|'([^']+)')""", re.I)
# stripBeacon rules, docs/CONTRACT.md 11.3 (same results as core/core.js and the fixtures in
# tests/fixtures/strip_cases.json).
INJECT_RE = re.compile(re.escape(INJECT_BEGIN) + r"[\s\S]*?" + re.escape(INJECT_END))
SCRIPT_RE = re.compile(r"<script\b[^>]*>[\s\S]*?</script\s*>", re.I)
SCRIPT_OPEN_RE = re.compile(r"<script\b[^>]*>", re.I)
CFEMAIL_RE = re.compile(r'data-cfemail="[0-9a-fA-F]*"')
EMAIL_HREF_RE = re.compile(r"/cdn-cgi/l/email-protection#[0-9a-fA-F]+")
ATTR_URL = {"src", "href", "poster", "data", "data-src", "data-poster", "data-bg", "data-href"}

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)


class Fetcher:
    """Polite downloader: one request at a time with a fixed pause."""

    def __init__(self, base, delay=0.1):
        self.base = base.rstrip("/")
        self.delay = delay
        self.count = 0
        self._last = 0.0

    def get(self, path, etag=None, retries=2):
        """Return (status, body, headers). 304 -> body None. 404 -> body None."""
        url = self.base + path
        for attempt in range(retries + 1):
            wait = self.delay - (time.time() - self._last)
            if wait > 0:
                time.sleep(wait)
            self._last = time.time()
            self.count += 1
            req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept-Encoding": "identity"})
            if etag:
                req.add_header("If-None-Match", etag)
            try:
                with urllib.request.urlopen(req, timeout=60) as r:
                    return r.status, r.read(), dict(r.headers.items())
            except urllib.error.HTTPError as e:
                if e.code == 304:
                    return 304, None, dict(e.headers.items())
                if e.code == 404:
                    return 404, None, {}
                if e.code >= 500 and attempt < retries:
                    time.sleep(1 + attempt)
                    continue
                raise
            except (urllib.error.URLError, TimeoutError, ConnectionError):
                if attempt < retries:
                    time.sleep(1 + attempt)
                    continue
                raise
        raise RuntimeError("unreachable")


def sha256(b):
    return hashlib.sha256(b).hexdigest()


def page_to_file(path):
    """URL path -> saved file name (GitHub Pages resolves the extensionless form)."""
    if path.endswith("/"):
        return path.lstrip("/") + "index.html"
    return path.lstrip("/") + ".html"


def safe_site_path(path):
    """True when a decoded site path has no "..", no backslash and no control character."""
    if not path.startswith("/"):
        return False
    if "\\" in path or any(ord(c) < 32 or ord(c) == 127 for c in path):
        return False
    return ".." not in path.split("/")


def sitemap_page_path(loc):
    """<loc> value -> normalised page path ("/service", "/en/"), or None to drop it.

    Only the path is used (pages are always fetched from --source). Percent escapes are
    decoded first so "%2e%2e" counts as "..", repeated slashes and "." segments are
    collapsed, and any ".." segment drops the entry.
    """
    u = urllib.parse.urlsplit(loc.strip())
    if u.scheme and u.scheme not in ("http", "https"):
        return None
    path = urllib.parse.unquote(u.path or "/")
    if not path.startswith("/"):
        path = "/" + path
    if not safe_site_path(path):
        return None
    trailing = path.endswith("/")
    parts = [p for p in path.split("/") if p not in ("", ".")]
    norm = "/" + "/".join(parts)
    if trailing and norm != "/":
        norm += "/"
    return norm


def inside(root, rel):
    """Absolute path of root/rel when it stays inside root after resolving links, else None."""
    base = os.path.realpath(root)
    full = os.path.realpath(os.path.join(base, rel))
    if full == base or not full.startswith(base + os.sep):
        return None
    return full


def rel_prefix(file_path):
    depth = file_path.count("/")
    return "../" * depth


def strip_injection(text):
    """Rule 1: drop every <!--vmirror:begin-->...<!--vmirror:end--> block (nearest end)."""
    return INJECT_RE.sub("", text)


def strip_beacon(text):
    """stripBeacon rules 1-3 of docs/CONTRACT.md 11.3.

    1. remove the vmirror injection block
    2. remove every <script> block whose opening tag names static.cloudflareinsights.com or
       whose block contains /cdn-cgi/challenge-platform/, together with the spaces/tabs right
       before it, the spaces/tabs right after it and one line break after those
    3. blank the per-request Cloudflare e-mail protection keys
    """
    s = strip_injection(text)
    out = []
    pos = 0
    for m in SCRIPT_RE.finditer(s):
        block = m.group(0)
        open_tag = SCRIPT_OPEN_RE.match(block).group(0)
        if "static.cloudflareinsights.com" in open_tag.lower() or "/cdn-cgi/challenge-platform/" in block:
            a, b = m.start(), m.end()
            while a > pos and s[a - 1] in " \t":
                a -= 1
            while b < len(s) and s[b] in " \t":
                b += 1
            if s.startswith("\r\n", b):
                b += 2
            elif s.startswith("\n", b):
                b += 1
            out.append(s[pos:a])
            pos = b
    out.append(s[pos:])
    s = "".join(out)
    s = CFEMAIL_RE.sub('data-cfemail=""', s)
    s = EMAIL_HREF_RE.sub("/cdn-cgi/l/email-protection", s)
    return s


def injection_html(file_path):
    pre = rel_prefix(file_path)
    return (INJECT_BEGIN
            + '<meta name="robots" content="noindex,nofollow">'
            + '<script src="%s__mirror/config.js"></script>' % pre
            + '<script src="%s__mirror/bridge.js" data-vmirror="1"></script>' % pre
            + INJECT_END)


def inject(text, file_path):
    snippet = injection_html(file_path)
    m = re.search(r"<head\b[^>]*>", text, flags=re.I)
    if m:
        return text[:m.end()] + snippet + text[m.end():]
    return snippet + text


def title_of(text):
    m = re.search(r"<title[^>]*>(.*?)</title>", text, flags=re.S | re.I)
    if not m:
        return ""
    return re.sub(r"\s+", " ", m.group(1)).strip()


class AttrScanner(html.parser.HTMLParser):
    """Collects candidate asset references from a page."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.refs = []       # raw reference strings, relative to the page
        self.video = []      # extensionless video bases
        self.in_style = False
        self.style_text = []

    def handle_starttag(self, tag, attrs):
        a = dict((k.lower(), v) for k, v in attrs if v is not None)
        if tag == "meta":
            # og:image and friends point at the public site; fetch them so the copy is complete
            key = (a.get("property") or a.get("name") or "").lower()
            if key in ("og:image", "twitter:image", "og:image:url") and a.get("content"):
                self.refs.append(a["content"])
            return
        if tag == "link" and a.get("rel", "").lower() in ("canonical", "alternate"):
            return
        for k, v in a.items():
            if k in ATTR_URL:
                self.refs.append(v)
            elif k in ("srcset", "data-srcset"):
                for part in v.split(","):
                    p = part.strip().split()
                    if p:
                        self.refs.append(p[0])
            elif k == "style":
                self.refs.extend(css_refs(v))
            elif re.match(r"data-[a-z0-9-]*src(-[a-z]+)?$", k):
                if re.search(r"\.[A-Za-z0-9]{2,5}$", v):
                    self.refs.append(v)
                elif "video/" in v:
                    self.video.append(v)  # js/v1143.js appends .webm and .mp4
        if tag == "style":
            self.in_style = True

    def handle_endtag(self, tag):
        if tag == "style":
            self.in_style = False

    def handle_data(self, data):
        if self.in_style:
            self.style_text.append(data)


def css_refs(text):
    out = []
    for m in CSS_URL_RE.finditer(text):
        out.append(m.group(1) or m.group(2) or m.group(3) or "")
    for m in CSS_IMPORT_RE.finditer(text):
        out.append(m.group(1) or m.group(2))
    return out


def normalize_ref(ref, base_path, site_host):
    """Resolve a reference to a site path ("/css/x.css") or None if external/ignorable.

    site_host is one host name or a tuple of names that count as this site (the first one
    is the --source host, the others come from --site-origin)."""
    hosts = (site_host,) if isinstance(site_host, str) else tuple(site_host)
    ref = (ref or "").strip()
    if not ref or ref.startswith(("#", "data:", "mailto:", "tel:", "javascript:", "blob:")):
        return None
    if ref.startswith("//"):
        ref = "https:" + ref
    joined = urllib.parse.urljoin("https://" + hosts[0] + base_path, ref)
    u = urllib.parse.urlsplit(joined)
    if u.netloc not in hosts:
        return None
    path = urllib.parse.unquote(u.path)
    # urljoin already resolved literal dot segments; "%2e%2e" only turns into ".." here
    if not safe_site_path(path):
        return None
    if "." not in path.rsplit("/", 1)[-1]:
        return None  # extensionless: a page link, not an asset
    ext = path.rsplit(".", 1)[-1].lower()
    if ext not in ASSET_EXT or ext == "html":
        return None
    return re.sub(r"/{2,}", "/", path)


def js_refs(text):
    """String literals that look like site paths. Resolved against the site root."""
    out = []
    for m in STRING_RE.finditer(text):
        s = m.group(1)
        if "://" in s:
            continue
        while s.startswith("./") or s.startswith("../"):
            s = s[2:] if s.startswith("./") else s[3:]
        out.append("/" + s.lstrip("/"))
    return out


def load_prev(prev_dir):
    if not prev_dir:
        return None
    mp = os.path.join(prev_dir, "__mirror", "manifest.json")
    try:
        with open(mp, "r", encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def write_file(root, rel, data):
    """Write root/rel. Refuses (returns False, prints a warning) when the path leaves root."""
    full = inside(root, rel)
    if full is None:
        print("WARNING: refused to write outside the output folder: %r" % rel, file=sys.stderr)
        return False
    os.makedirs(os.path.dirname(full), exist_ok=True)
    with open(full, "wb") as f:
        f.write(data)
    return True


def build_config_js(parents, app_url):
    cfg = {"parents": parents, "app_url": app_url}
    return ("/* Generated by sync/crawl.py. parents = origins allowed to drive this mirror. */\n"
            "window.__VM_CFG = " + json.dumps(cfg, ensure_ascii=False) + ";\n").encode("utf-8")


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--source", default="https://www.verty.co.kr", help="public site origin")
    ap.add_argument("--out", required=True, help="output folder (replaced)")
    ap.add_argument("--prev", default=None, help="previous copy folder (for ETag reuse and the unchanged check)")
    ap.add_argument("--parents", default="", help="comma separated origins of the app screen (config.js)")
    ap.add_argument("--app-url", default="", help="app screen address (config.js)")
    ap.add_argument("--delay", type=float, default=0.1, help="pause between requests, seconds")
    ap.add_argument("--github-output", default=None, help="path of $GITHUB_OUTPUT; writes changed=true|false")
    ap.add_argument("--bridge-dir", default=os.path.join(REPO, "bridge"))
    ap.add_argument("--max-assets", type=int, default=600, help="safety stop")
    ap.add_argument("--site-origin", default=None,
                    help="public origin that absolute links in the pages use, when --source is another "
                         "address of the same site (a local stand-in in tests); files are still fetched "
                         "from --source")
    args = ap.parse_args(argv)

    source = args.source.rstrip("/")
    site_host = (urllib.parse.urlsplit(source).netloc,)
    if args.site_origin:
        extra_host = urllib.parse.urlsplit(args.site_origin.rstrip("/")).netloc
        if extra_host and extra_host not in site_host:
            site_host += (extra_host,)
    parents = [p.strip().rstrip("/") for p in args.parents.split(",") if p.strip()]
    fetcher = Fetcher(source, args.delay)
    prev = load_prev(args.prev)
    prev_assets = {}
    if prev:
        for a in prev.get("assets", []):
            prev_assets[a["path"]] = a

    out_dir = os.path.abspath(args.out)
    tmp_dir = out_dir.rstrip("/\\") + ".tmp-build"
    if os.path.isdir(tmp_dir):
        shutil.rmtree(tmp_dir)
    os.makedirs(tmp_dir)

    # 1. sitemap
    st, body, _ = fetcher.get("/sitemap.xml")
    if st != 200 or not body:
        print("ERROR: sitemap.xml not available (status %s)" % st, file=sys.stderr)
        return 2
    sitemap_bytes = body
    locs = re.findall(r"<loc>\s*([^<\s]+)\s*</loc>", body.decode("utf-8", "replace"))
    page_paths = []
    for loc in locs:
        p = sitemap_page_path(loc)
        if p is None or inside(tmp_dir, page_to_file(p)) is None:
            print("WARNING: sitemap entry dropped (unsafe path): %r" % loc, file=sys.stderr)
            continue
        if p not in page_paths:
            page_paths.append(p)
    if not page_paths:
        print("ERROR: sitemap has no pages", file=sys.stderr)
        return 2

    # 2. pages
    pages = []
    asset_queue = []     # site paths, in discovery order
    asset_seen = set()

    def enqueue(p):
        if p not in asset_seen:
            asset_seen.add(p)
            asset_queue.append(p)

    for p in page_paths:
        st, body, _ = fetcher.get(urllib.parse.quote(p))
        if st != 200 or body is None:
            print("ERROR: page %s status %s" % (p, st), file=sys.stderr)
            return 2
        text = body.decode("utf-8")
        original = strip_beacon(text)
        original_bytes = original.encode("utf-8")
        file_path = page_to_file(p)
        saved = inject(original, file_path).encode("utf-8")
        if not write_file(tmp_dir, file_path, saved):
            continue
        pages.append({"path": p, "file": file_path, "sha256": sha256(original_bytes),
                      "bytes": len(original_bytes), "title": title_of(original)})
        sc = AttrScanner()
        sc.feed(original)
        for ref in sc.refs:
            n = normalize_ref(ref, p, site_host)
            if n:
                enqueue(n)
        for css in sc.style_text:
            for ref in css_refs("".join([css])):
                n = normalize_ref(ref, p, site_host)
                if n:
                    enqueue(n)
        for base in sc.video:
            for ext in ("webm", "mp4"):
                n = normalize_ref(base + "." + ext, p, site_host)
                if n:
                    enqueue(n)

    # 3. assets, following references inside css and js
    assets = []
    missing = []
    reused = 0
    i = 0
    while i < len(asset_queue):
        if i >= args.max_assets:
            print("ERROR: more than %d assets, stopping" % args.max_assets, file=sys.stderr)
            return 2
        path = asset_queue[i]
        i += 1
        rel = path.lstrip("/")
        old = prev_assets.get(rel)
        etag = old.get("etag") if old else None
        old_file = inside(args.prev, rel) if (args.prev and old) else None
        data = None
        new_etag = etag
        if etag and old_file and os.path.isfile(old_file):
            st, body, hdr = fetcher.get(urllib.parse.quote(path), etag=etag)
            if st == 304:
                with open(old_file, "rb") as f:
                    data = f.read()
                reused += 1
            elif st == 200:
                data = body
                new_etag = hdr.get("ETag") or hdr.get("etag")
            else:
                missing.append(path)
                continue
        else:
            st, body, hdr = fetcher.get(urllib.parse.quote(path))
            if st != 200:
                missing.append(path)
                continue
            data = body
            new_etag = hdr.get("ETag") or hdr.get("etag")
        if not write_file(tmp_dir, rel, data):
            continue
        assets.append({"path": rel, "bytes": len(data), "etag": (new_etag or "").strip() or None,
                       "sha256": sha256(data)})
        ext = rel.rsplit(".", 1)[-1].lower()
        if ext in ("css", "js", "mjs"):
            text = data.decode("utf-8", "replace")
            if ext == "css":
                for ref in css_refs(text):
                    n = normalize_ref(ref, path, site_host)
                    if n:
                        enqueue(n)
            else:
                for ref in js_refs(text):
                    n = normalize_ref(ref, "/", site_host)
                    if n:
                        enqueue(n)
                for ref in css_refs(text):
                    n = normalize_ref(ref, "/", site_host)
                    if n:
                        enqueue(n)

    # 4. mirror files
    os.makedirs(os.path.join(tmp_dir, "__mirror"), exist_ok=True)
    for name in ("bridge.js", "stage.html"):
        shutil.copyfile(os.path.join(args.bridge_dir, name), os.path.join(tmp_dir, "__mirror", name))
    config_bytes = build_config_js(parents, args.app_url)
    write_file(tmp_dir, "__mirror/config.js", config_bytes)
    write_file(tmp_dir, "robots.txt", b"User-agent: *\nDisallow: /\n")
    write_file(tmp_dir, "sitemap.xml", sitemap_bytes)
    write_file(tmp_dir, ".nojekyll", b"")

    # 5. fingerprints
    assets.sort(key=lambda a: a["path"])
    pages.sort(key=lambda p: p["path"])
    pairs = [(p["file"], p["sha256"]) for p in pages] + [(a["path"], a["sha256"]) for a in assets]
    pairs.sort()
    fingerprint = sha256("\n".join("%s %s" % x for x in pairs).encode("utf-8"))
    mirror_hashes = []
    for name in ("bridge.js", "stage.html", "config.js"):
        with open(os.path.join(tmp_dir, "__mirror", name), "rb") as f:
            mirror_hashes.append("%s %s" % (name, sha256(f.read())))
    build_fingerprint = sha256((fingerprint + "\n" + "\n".join(mirror_hashes)).encode("utf-8"))

    manifest = {
        "schema": 1, "mode": "static", "source": source,
        "synced_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "fingerprint": fingerprint, "build_fingerprint": build_fingerprint,
        "pages": pages,
        "assets": [{"path": a["path"], "bytes": a["bytes"], "etag": a["etag"], "sha256": a["sha256"]} for a in assets],
        "missing": sorted(missing),
    }
    write_file(tmp_dir, "__mirror/manifest.json",
               (json.dumps(manifest, ensure_ascii=False, indent=1) + "\n").encode("utf-8"))

    unchanged = bool(prev and prev.get("build_fingerprint") == build_fingerprint)

    # 6. swap into place
    if os.path.isdir(out_dir):
        shutil.rmtree(out_dir)
    os.replace(tmp_dir, out_dir)

    if args.github_output:
        with open(args.github_output, "a", encoding="utf-8") as f:
            f.write("changed=%s\n" % ("false" if unchanged else "true"))
            f.write("fingerprint=%s\n" % build_fingerprint)

    total = sum(a["bytes"] for a in assets)
    print("pages=%d assets=%d asset_bytes=%d requests=%d reused_304=%d missing=%d"
          % (len(pages), len(assets), total, fetcher.count, reused, len(missing)))
    if missing:
        print("missing (404, not copied): " + ", ".join(sorted(missing)))
    print("fingerprint=" + build_fingerprint)
    print("unchanged" if unchanged else "changed")
    return 0


if __name__ == "__main__":
    sys.exit(main())

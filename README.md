# Static copy of www.verty.co.kr

This repository keeps a static copy of the public website https://www.verty.co.kr on GitHub Pages.
The copy is used by an internal review tool. It is not the official site, and search engines are told
not to index it (`robots.txt` and a robots meta tag on every page).

- `sync/crawl.py` downloads the public site and writes the copy.
- `.github/workflows/mirror-sync.yml` runs it every 5 minutes and deploys only when something changed.
- `bridge/` holds two files that let the review tool show the copy inside a frame.

No site content is committed to this repository. The copy exists only as the deployed Pages site.

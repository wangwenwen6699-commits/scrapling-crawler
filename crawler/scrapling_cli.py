"""Scrapling 本地抓取引擎，输出与 Node 服务一致的 JSON 契约。

用法:
    python crawler/scrapling_cli.py --url https://example.com
    python crawler/scrapling_cli.py --url https://example.com --selector "h2 a" --limit 10
"""

from __future__ import annotations

import argparse
import contextlib
import json
import re
import sys
import time
from urllib.parse import urljoin

MAX_TEXT_CHARS = 4000

try:
    from scrapling.fetchers import Fetcher
except ImportError:  # pragma: no cover - 依赖缺失时给出可操作提示
    print(
        json.dumps(
            {"ok": False, "error": "未安装 scrapling，请先执行 pip install -r requirements.txt"},
            ensure_ascii=False,
        )
    )
    sys.exit(1)


def clean(value: str | None) -> str:
    return re.sub(r"\s+", " ", value or "").strip()


def first(page, selector: str) -> str:
    try:
        values = page.css(selector).getall()
    except Exception:
        return ""
    return clean(values[0]) if values else ""


def scrape(url: str, selector: str, limit: int) -> dict:
    started = time.time()
    page = Fetcher.get(url, stealthy_headers=True)

    title = first(page, "title::text")
    description = ""
    try:
        description = clean(page.css('meta[name="description"]::attr(content)').get())
    except Exception:
        description = ""

    headings: list[dict] = []
    for level in (1, 2, 3):
        try:
            texts = page.css(f"h{level}::text").getall()
        except Exception:
            texts = []
        for text in texts:
            value = clean(text)
            if value:
                headings.append({"level": level, "text": value})
    headings = headings[:30]

    link_nodes = page.css("a[href]")
    links: list[dict] = []
    seen: set[str] = set()
    for node in link_nodes:
        if len(links) >= 80:
            break
        href = (node.attrib.get("href") or "").strip()
        if not href or href.startswith(("javascript:", "#")):
            continue
        absolute = urljoin(str(page.url), href)
        if absolute in seen:
            continue
        seen.add(absolute)
        links.append({"text": clean(node.text)[:120], "href": absolute})

    items: list[dict] = []
    if selector:
        for node in page.css(selector)[:limit]:
            items.append(
                {
                    "text": clean(node.get_all_text())[:500],
                    "href": urljoin(str(page.url), node.attrib["href"]) if node.attrib.get("href") else "",
                    "src": urljoin(str(page.url), node.attrib["src"]) if node.attrib.get("src") else "",
                }
            )

    try:
        body_text = clean(" ".join(page.css("body ::text").getall()))
    except Exception:
        body_text = ""
    body_text = body_text[:MAX_TEXT_CHARS]

    return {
        "url": url,
        "final_url": str(page.url),
        "status": int(page.status),
        "engine": "scrapling",
        "title": title,
        "description": description,
        "headings": headings,
        "links": links,
        "items": items,
        "text": body_text,
        "elapsed_ms": int((time.time() - started) * 1000),
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Scrapling 抓取引擎（本地）")
    parser.add_argument("--url", required=True, help="目标地址，需包含 http/https")
    parser.add_argument("--selector", default="", help="可选 CSS 选择器，用于抽取结构化条目")
    parser.add_argument("--limit", type=int, default=20, help="最多抽取条目数，1-200")
    args = parser.parse_args()

    if not re.match(r"^https?://", args.url):
        print(json.dumps({"ok": False, "error": "仅支持 http/https 地址"}, ensure_ascii=False))
        sys.exit(2)

    limit = max(1, min(args.limit, 200))
    try:
        # Scrapling 会把抓取日志打到 stdout，这里重定向到 stderr，保证 stdout 只有 JSON
        with contextlib.redirect_stdout(sys.stderr):
            data = scrape(args.url, args.selector.strip(), limit)
    except Exception as exc:  # noqa: BLE001 - CLI 需要把抓取错误返回给调用方
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False))
        sys.exit(1)

    print(json.dumps({"ok": True, "data": data}, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()

#!/usr/bin/env python3
"""Import engine-oil specifications from Toyota Japan's public owner manuals.

The crawler only follows URLs explicitly listed in Toyota's sitemap and stores
the source URL and last-modified date with every normalized record. It does not
copy complete manuals or images.
"""

from __future__ import annotations

import argparse
import json
import re
import time
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
from dataclasses import dataclass
from datetime import date
from pathlib import Path
from typing import Iterable

from lxml import html


SITEMAP_URL = "https://manual.toyota.jp/sitemap.xml"
USER_AGENT = "NNN-Service-OEM-Spec-Importer/1.0 (oil specification index)"
OIL_PAGE_RE = re.compile(r"/contents/vhch(?:08|09)se010401\.php$")
ENGINE_RE = re.compile(r"\b([A-Z0-9]{1,6}-[A-Z0-9]{1,6})\b")
VISCOSITY_RE = re.compile(r"\b(?:SAE\s*)?(\d{1,2}W-\d{1,2})\b", re.I)
APPROVAL_PATTERNS = [
    re.compile(r"\bAPI\s+([A-Z]{1,3}(?:\s*PLUS)?(?:/RC)?)\b", re.I),
    re.compile(r"\bILSAC\s+(GF-\d+[A-Z]?)\b", re.I),
    re.compile(r"\bACEA\s+([A-Z]\d(?:-\d{2})?)\b", re.I),
    re.compile(r"\bJASO\s+([A-Z0-9-]+)\b", re.I),
]

LEGACY_TOYOTA_SOURCE = "https://toyota.jp/pages/contents/after_service/car_care/yohin/engine_room/engine_oil/image/engine_oil_list_201611.pdf"
LEGACY_TOYOTA_ROWS = [
    ("PRIUS", "prius", "NHW20", "1NZ-FXE", 1500, "0W-20", 3.4, 3.7),
    ("PRIUS", "prius", "ZVW30", "2ZR-FXE", 1800, "0W-20", 3.9, 4.2),
    ("PRIUS PHV", "prius", "ZVW35", "2ZR-FXE", 1800, "0W-20", 3.9, 4.2),
    ("PRIUS α", "priusalpha", "ZVW40W", "2ZR-FXE", 1800, "0W-20", 3.9, 4.2),
    ("PRIUS α", "priusalpha", "ZVW41W", "2ZR-FXE", 1800, "0W-20", 3.9, 4.2),
]


def clean(value: str) -> str:
    return re.sub(r"\s+", " ", value.replace("\u3000", " ")).strip()


def unique(values: Iterable[str]) -> list[str]:
    result: list[str] = []
    for value in values:
        if value and value not in result:
            result.append(value)
    return result


def fetch(url: str, retries: int = 3) -> bytes:
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "text/html,application/xml"})
    for attempt in range(retries):
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                return response.read()
        except (urllib.error.URLError, TimeoutError):
            if attempt + 1 == retries:
                raise
            time.sleep(1.5 * (attempt + 1))
    raise RuntimeError("unreachable")


@dataclass(frozen=True)
class SitemapEntry:
    url: str
    last_modified: str | None


def read_sitemap(cache: Path, refresh: bool) -> list[SitemapEntry]:
    if refresh or not cache.exists():
        cache.parent.mkdir(parents=True, exist_ok=True)
        cache.write_bytes(fetch(SITEMAP_URL))
    root = ET.fromstring(cache.read_bytes())
    namespace = {"s": "http://www.sitemaps.org/schemas/sitemap/0.9"}
    entries: list[SitemapEntry] = []
    for node in root.findall("s:url", namespace):
        location = node.findtext("s:loc", namespaces=namespace)
        if location and OIL_PAGE_RE.search(location):
            entries.append(SitemapEntry(location, node.findtext("s:lastmod", namespaces=namespace)))
    return entries


def expanded_rows(table) -> list[list[str]]:
    """Expand tbody rowspans into a rectangular matrix."""
    active: dict[int, tuple[str, int]] = {}
    rows: list[list[str]] = []
    for tr in table.xpath("./tbody/tr"):
        cells = tr.xpath("./th|./td")
        row: list[str] = []
        column = 0

        def append_active() -> None:
            nonlocal column
            while column in active:
                value, remaining = active[column]
                row.append(value)
                if remaining <= 1:
                    del active[column]
                else:
                    active[column] = (value, remaining - 1)
                column += 1

        append_active()
        for cell in cells:
            append_active()
            value = clean(cell.text_content())
            colspan = int(cell.get("colspan", "1"))
            rowspan = int(cell.get("rowspan", "1"))
            for offset in range(colspan):
                row.append(value)
                if rowspan > 1:
                    active[column + offset] = (value, rowspan - 1)
            column += colspan
        append_active()
        rows.append(row)
    return rows


def table_headers(table) -> str:
    return clean(" ".join(table.xpath("./thead//text()")))


def vehicle_variants(document) -> list[dict[str, str]]:
    variants: list[dict[str, str]] = []
    for table in document.xpath("//table"):
        headers = table_headers(table)
        if "型式" not in headers or "エンジン" not in headers or "名称" not in headers:
            continue
        for row in expanded_rows(table):
            if len(row) < 3:
                continue
            engine_match = ENGINE_RE.search(row[2])
            body = clean(row[1]).upper()
            if not body or not engine_match:
                continue
            variants.append({
                "model_name": clean(row[0]),
                "body_code": body,
                "engine_code": engine_match.group(1).upper(),
                "engine_description": clean(row[2]),
            })
    return [dict(item) for item in {tuple(sorted(value.items())): value for value in variants}.values()]


def oil_context(table) -> tuple[str | None, str | None]:
    parents = table.xpath("ancestor::li[contains(concat(' ', normalize-space(@class), ' '), ' paraselectitem ')][1]")
    if not parents:
        return None, None
    title = clean(" ".join(parents[0].xpath("./h2[1]//text()")))
    match = ENGINE_RE.search(title)
    return (match.group(1).upper() if match else None), title or None


def oil_tables(document) -> list[dict[str, object]]:
    results: list[dict[str, object]] = []
    for table in document.xpath("//table"):
        headers = table_headers(table)
        if "オイルのみ交換" not in headers or "オイルとオイルフィルター交換" not in headers:
            continue
        rows = expanded_rows(table)
        if not rows:
            continue
        row = rows[0]
        if len(row) < 3:
            continue
        oil_text = clean(row[0])
        try:
            without_filter = float(re.search(r"\d+(?:\.\d+)?", row[-2]).group(0))  # type: ignore[union-attr]
            with_filter = float(re.search(r"\d+(?:\.\d+)?", row[-1]).group(0))  # type: ignore[union-attr]
        except (AttributeError, ValueError):
            continue
        viscosities = unique(match.upper() for match in VISCOSITY_RE.findall(oil_text))
        recommended_part = re.split(r"適合\s*[：:]", oil_text, maxsplit=1)[0]
        recommended = VISCOSITY_RE.search(recommended_part)
        approvals: list[str] = []
        for pattern in APPROVAL_PATTERNS:
            prefix = pattern.pattern.split("\\s+")[0].replace("\\b", "")
            approvals.extend(f"{prefix} {match.upper()}" for match in pattern.findall(oil_text))
        engine_code, context = oil_context(table)
        results.append({
            "engine_context": engine_code,
            "variant_context": context,
            "recommended_viscosity": recommended.group(1).upper() if recommended else (viscosities[0] if viscosities else ""),
            "allowed_viscosities": viscosities,
            "approvals": unique(approvals),
            "capacity_without_filter_l": without_filter,
            "capacity_with_filter_l": with_filter,
            "manufacturer_oil_text": oil_text,
        })
    return results


def parse_page(entry: SitemapEntry, payload: bytes) -> list[dict[str, object]]:
    document = html.fromstring(payload)
    parts = entry.url.split("/")
    model_slug, manual_code, powertrain = parts[3], parts[4], parts[5]
    variants = vehicle_variants(document)
    oils = oil_tables(document)
    records: list[dict[str, object]] = []
    for oil in oils:
        engine_context = oil["engine_context"]
        matching = [variant for variant in variants if not engine_context or variant["engine_code"] == engine_context]
        if not matching:
            matching = [{"model_name": model_slug.upper(), "body_code": "", "engine_code": str(engine_context or ""), "engine_description": ""}]
        for variant in matching:
            records.append({
                "manufacturer": "Toyota",
                "model": variant["model_name"] or model_slug.upper(),
                "model_slug": model_slug,
                "body_code": variant["body_code"],
                "engine_code": variant["engine_code"],
                "engine_description": variant["engine_description"],
                "manual_code": manual_code,
                "powertrain": powertrain,
                "market": "JP",
                **oil,
                "source_kind": "manufacturer_owner_manual",
                "verification_status": "oem_primary_source",
                "source_url": entry.url,
                "source_last_modified": entry.last_modified,
                "source_checked_at": date.today().isoformat(),
            })
    return records


def legacy_verified_records() -> list[dict[str, object]]:
    """Small historical seed from Toyota's indexed 2016 efficiency-oil table.

    Toyota removed the binary from the live path, so these rows are deliberately
    marked as an indexed legacy source and kept separate from current manuals.
    """
    return [{
        "manufacturer": "Toyota",
        "model": model,
        "model_slug": slug,
        "body_code": body,
        "engine_code": engine,
        "engine_description": f"{engine} ({displacement} cc)",
        "manual_code": "201611",
        "powertrain": "hev",
        "market": "JP",
        "engine_context": engine,
        "variant_context": "Toyota fuel-efficient engine oil application table",
        "recommended_viscosity": viscosity,
        "allowed_viscosities": [viscosity],
        "approvals": ["API SN"],
        "capacity_without_filter_l": without_filter,
        "capacity_with_filter_l": with_filter,
        "manufacturer_oil_text": f"SN {viscosity}",
        "source_kind": "manufacturer_indexed_legacy_table",
        "verification_status": "oem_primary_source_legacy",
        "source_url": LEGACY_TOYOTA_SOURCE,
        "source_last_modified": "2016-11",
        "source_checked_at": date.today().isoformat(),
    } for model, slug, body, engine, displacement, viscosity, without_filter, with_filter in LEGACY_TOYOTA_ROWS]


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", type=Path, default=Path("src/data/toyota-oem-oil-specs.json"))
    parser.add_argument("--cache-dir", type=Path, default=Path("tmp/toyota-oem-oil"))
    parser.add_argument("--delay", type=float, default=0.35, help="Seconds between uncached requests")
    parser.add_argument("--limit", type=int, default=0)
    parser.add_argument("--refresh", action="store_true")
    args = parser.parse_args()

    entries = read_sitemap(args.cache_dir / "sitemap.xml", args.refresh)
    if args.limit:
        entries = entries[: args.limit]
    records: list[dict[str, object]] = []
    failures: list[dict[str, str]] = []
    pages_dir = args.cache_dir / "pages"
    pages_dir.mkdir(parents=True, exist_ok=True)

    for index, entry in enumerate(entries, start=1):
        cache_file = pages_dir / (re.sub(r"[^a-zA-Z0-9]+", "_", entry.url.removeprefix("https://manual.toyota.jp/")) + ".html")
        try:
            if args.refresh or not cache_file.exists():
                cache_file.write_bytes(fetch(entry.url))
                time.sleep(args.delay)
            records.extend(parse_page(entry, cache_file.read_bytes()))
        except Exception as error:  # keep the bulk import auditable instead of aborting silently
            failures.append({"url": entry.url, "error": str(error)})
        if index % 20 == 0 or index == len(entries):
            print(f"Processed {index}/{len(entries)} pages; {len(records)} records; {len(failures)} failures")

    records.extend(legacy_verified_records())
    deduplicated = list({
        (record["source_url"], record["body_code"], record["engine_code"], record["recommended_viscosity"], record["capacity_with_filter_l"]): record
        for record in records
    }.values())
    document = {
        "schema_version": 1,
        "source": SITEMAP_URL,
        "source_policy": "Toyota robots.txt permits sitemap-listed public manual pages; /data/ and /cgi-bin/ are not accessed.",
        "generated_at": date.today().isoformat(),
        "records": deduplicated,
        "failures": failures,
    }
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(document, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"Wrote {len(deduplicated)} records to {args.output}")


if __name__ == "__main__":
    main()

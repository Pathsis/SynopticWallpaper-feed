#!/usr/bin/env python3
"""Writes legal-worker.js, the pages of synoptic.page, from the very texts the app shows (SynopticPlanet/android/app/src/main/res/values*/legal.xml),
so that the two never say different things. After the app's texts have changed: python3 make-legal.py, then wrangler deploy -c wrangler.legal.toml."""
import datetime
import html
import json
import xml.etree.ElementTree as ET
from pathlib import Path

HERE = Path(__file__).resolve().parent
RES = HERE.parents[1] / "SynopticPlanet/android/app/src/main/res"
PAGES = {
    "privacy": ("Privacy Policy", "隐私政策", ["storage", "location", "network", "license", "keys", "permissions", "sharing", "feedback", "retention"]),
    "terms": ("Terms of Use", "用户条款", ["scope", "license", "full", "data", "map", "keys", "open", "changes", "liability", "contact"]),
    "disclaimer": ("Disclaimer", "免责声明", ["role", "safety", "map", "liability"]),
}
# Of the site alone: the app has nothing of the kind, and its texts say so
SITE = {"zh": ("官网访问统计", "上面说的是应用。官网 synoptic.page 使用我们自己架设的 Umami 统计访问量，记录打开的页面、来源网站、浏览器、操作系统、设备类型、语言和大致的国家或地区。它不使用 Cookie，不识别您是谁，也不与应用或激活信息关联，数据不提供给广告商。"),
        "en": ("Visits to the website", "The above is about the app. The website synoptic.page counts its visits with Umami, which we run ourselves: the page opened, the site you came from, browser, operating system, kind of device, language and approximate country or region. It uses no cookies, does not identify you, is not linked with the app or your licence, and is not given to advertisers.")}
STYLE = """:root { color-scheme: light dark; }
body { max-width: 760px; margin: 48px auto; padding: 0 20px; color: #111; background: #fff; font: 16px/1.65 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", Arial, sans-serif; }
h1 { font-size: 1.6rem; margin: 0 0 .4rem; }
h2 { font-size: 1.1rem; margin: 1.7rem 0 .3rem; }
p { margin: .55rem 0; }
a { color: #0645ad; }
hr { border: 0; border-top: 1px solid #ddd; margin: 2.5rem 0; }
@media (prefers-color-scheme: dark) { body { color: #e6ecf6; background: #0a0e18; } a { color: #9cc7ff; } hr { border-color: #2a3242; } }"""


def texts(folder: str) -> dict[str, str]:
    return {x.get("name"): (x.text or "").replace("\\'", "'").replace("\\n", "\n") for x in ET.parse(RES / folder / "legal.xml").getroot()}


def page(title: str, body: str) -> str:
    links = " · ".join(f'<a href="/{k}">{zh} / {en}</a>' for k, (en, zh, _) in PAGES.items())
    return (f'<!doctype html>\n<html lang="zh">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>{html.escape(title)}</title>\n'
            f'<style>\n{STYLE}\n</style>\n</head>\n<body>\n<p><a href="/">天气星球 · Synoptic Planet</a> · {links}</p>\n{body}\n</body>\n</html>\n')


def section(lang: str, name: str, title: str, key: str, parts: list[str], t: dict[str, str], day: str) -> str:
    e = html.escape
    out = [f'<section lang="{lang}">', f"<h1>{e(title)}</h1>", f"<p><strong>{e(name)}</strong> · {day}</p>", f"<p>{e(t[key + '_intro'])}</p>"]
    for p in parts:
        out += [f"<h2>{e(t[f'{key}_{p}_title'])}</h2>", f"<p>{e(t[f'{key}_{p}_detail'])}</p>"]
    if key == "privacy":
        out += [f"<h2>{e(SITE[lang[:2]][0])}</h2>", f"<p>{e(SITE[lang[:2]][1])}</p>"]
    return "\n".join(out + ["</section>"])


def main() -> None:
    zh, en, today = texts("values-zh"), texts("values"), datetime.date.today()
    pages = {}
    for key, (te, tz, parts) in PAGES.items():
        # Every part of the app's is here, and nothing else
        there = {k.split("_")[1] for k in zh if k.startswith(key + "_") and k.endswith("_title")}
        assert there == set(parts), (key, there ^ set(parts))
        pages["/" + key] = page(f"{tz} · 天气星球 / {te} · Synoptic Planet", section("zh-Hans", "天气星球", tz, key, parts, zh, f"更新于 {today.year} 年 {today.month} 月 {today.day} 日")
                                + "\n<hr>\n" + section("en", "Synoptic Planet", te, key, parts, en, f"Last updated {today:%B} {today.day}, {today.year}"))
    pages["/"] = page("天气星球 · Synoptic Planet", '<h1>天气星球 · Synoptic Planet</h1>\n<p>此刻的天气，在整颗地球上：安卓手机和 Mac 的动态壁纸。</p>\n<p lang="en">The weather of this moment, on the whole Earth: a live wallpaper for Android and Mac.</p>')
    old = (HERE / "legal-worker.js").read_text(encoding="utf-8")
    code = old[old.index("import { download }"):]
    code = code.replace('  if (trimmed === "/terms.html") return "/terms";\n', '  if (trimmed === "/terms.html") return "/terms";\n  if (trimmed === "/disclaimer.html") return "/disclaimer";\n') if "/disclaimer.html" not in code else code
    (HERE / "legal-worker.js").write_text("// The pages of synoptic.page for Synoptic Planet. Written by make-legal.py from the texts of the app: change those.\n\nconst PAGES = "
                                          + json.dumps(pages, ensure_ascii=False, indent=2) + ";\n\n" + code, encoding="utf-8")
    print({k: len(v) for k, v in pages.items()})


if __name__ == "__main__":
    main()

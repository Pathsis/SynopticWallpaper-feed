"""The typhoons under way for the new app, as the Japan Meteorological Agency has them, the WMO's centre for the north-west Pacific: by its public telegrams
(気象庁防災情報XML, https://xml.kishou.go.jp: open to everybody, also for trade, its name given; what is forecast must not be altered). Its index is read every half
an hour, for everybody at once, and each telegram once. planet_typhoons.py OUT [LAST] writes OUT/planet/typhoons.json, but not when LAST is younger than that.

{"version": 1, "made": seconds, "storms": [{"id": "TC2121", "zh": "烟花", "en": "IN-FA", "hpa": 955, "wind": 42, "reach": [km of 15 m/s, km of 25 m/s],
"past": [[lon, lat, "TY"], ...], "times": [seconds of each of them], "ahead": [[lon, lat, "STS", hours, km it will be within, by 70 in 100], ...]}],
"upto": "20210724001500", "read": [telegrams of the hour before that]}
Wind is the mean of ten minutes. Grades: TD, TS, STS, TY; STY is 非常に強い, SUPERTY 猛烈な (as the apps up to 1.0.42 know them); LOW, no longer tropical.
A telegram has one place, so the track is put together from those of some days and goes on from LAST. Only what the agency calls a typhoon, or expects to become one within a day, is here.
Half a list is worse than an old one: where one telegram cannot be had nothing is written, and the app goes by `made`.
"""
from __future__ import annotations

import concurrent.futures
import json
import re
import sys
import time
import xml.etree.ElementTree as xml
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any, Callable

import pack_feed as feed

INDEX = "https://www.data.jma.go.jp/developer/xml/feed/"
OLD = 28 * 60  # the job runs every ten minutes
MOST = 4
SILENT = 15 * 3600  # a storm of which nothing is heard for so long is no longer told of: there is word every three hours
TELEGRAM = re.compile(r"https://www\.data\.jma\.go\.jp/developer/xml/data/((\d{14})_\d+_VPTW6\d_\d+)\.xml")

# The names in use in 2026, by the agency's table; what has none here is shown by its English name
NAMES = dict(n.split("|") for n in """DAMREY|达维 TIANMA|天马 KIROGI|鸿雁 YUN-YEUNG|鸳鸯 KOINU|小犬 BOLAVEN|布拉万 SANBA|三巴 JELAWAT|杰拉华 TIROU|蒂鲁 MALIKSI|马力斯 GAEMI|格美 PRAPIROON|派比安
MARIA|玛莉亚 SON-TINH|山神 AMPIL|安比 WUKONG|悟空 JONGDARI|云雀 SHANSHAN|珊珊 TOMO|船尾 LEEPI|丽琵 BEBINCA|贝碧嘉 PULASAN|普拉桑 SOULIK|苏力 CIMARON|西马仑 NARAE|娜尼 BURAPHA|布拉帕 BARIJAT|百里嘉 HOABAN|花斑
KOKI|高基 YINXING|银杏 GAEGURI|简古维 DIM-SUM|点心 HEBI|希比 PABUK|帕布 WUTIP|蝴蝶 SEPAT|圣帕 MUN|木恩 DANAS|丹娜丝 NARI|百合 FRANCISCO|范斯高 KROSA|罗莎 BAILU|白鹿 PODUL|杨柳 LINGLING|玲玲 KAJIKI|剑鱼
NONGFA|蓝湖 PEIPAH|琵琶 TAPAH|塔巴 NEOGURI|浣熊 HALONG|夏浪 NAKRI|娜基莉 FENGSHEN|风神 KOTO|天琴 NOKAEN|洛鞍 PENHA|西望洋 NURI|鹦鹉 SINLAKU|森拉克 HAGUPIT|黑格比 JANGMI|蔷薇 MEKKHALA|米克拉 HIGOS|海高斯
BAVI|巴威 MAYSAK|美莎克 HAISHEN|海神 NOUL|红霞 DOLPHIN|白海豚 KUJIRA|鲸鱼 CHAN-HOM|灿鸿 PEILOU|琵鹭 NANGKA|浪卡 SAUDEL|沙德尔 NARRA|紫檀 GAENARI|简拉维 ATSANI|艾莎尼 ETAU|艾涛 BANG-LANG|班朗 KROVANH|科罗旺
DUJUAN|杜鹃 SURIGAE|舒力基 CHOI-WAN|彩云 KOGUMA|小熊 CHAMPI|蔷琵 IN-FA|烟花 CEMPAKA|查帕卡 NEPARTAK|尼伯特 LUPIT|卢碧 MIRINAE|银河 NIDA|妮妲 OMAIS|奥麦斯 LUC-BINH|浮莲 CHANTHU|灿都 DIANMU|电母 MINDULLE|蒲公英
LIONROCK|狮子山 TOKEI|道玑 NAMTHEUN|南川 MALOU|玛瑙 NYATOH|妮亚图 SARBUL|沙布尔 AMUYAO|阿穆丘 GOSARI|古莎莉 CHABA|暹芭 AERE|艾利 SONGDA|桑达 TRASES|翠丝 MULAN|木兰 MEARI|米雷 TSING-MA|青马 TOKAGE|蝎虎
ONG-MANG|坡鹿 MUIFA|梅花 MERBOK|苗柏 NANMADOL|南玛都 TALAS|塔拉斯 HODU|核桃 KULAP|玫瑰 ROKE|洛克 SONCA|桑卡 NESAT|纳沙 HAITANG|海棠 JAMJARI|蜻蜓 BANYAN|榕树 YAMANEKO|山猫 PAKHAR|帕卡 SANVU|珊瑚 MAWAR|玛娃
GUCHOL|古超 TALIM|泰利 BORI|布里 KHANUN|卡努 LAN|蓝恩 SAOBIEN|海星""".split())


def all_of(e: xml.Element, name: str, **has: str) -> list[xml.Element]:
    return [x for x in e.iter() if x.tag.rsplit("}", 1)[-1] == name and all(x.get(k, "").startswith(v) for k, v in has.items())]


def text(e: xml.Element, name: str, **has: str) -> str:
    return next((x.text.strip() for x in all_of(e, name, **has) if x.text and x.text.strip()), "")


def place(e: xml.Element, name: str) -> list[float]:
    """+17.8+143.0/ is 17.8 north, 143.0 east."""
    m = re.fullmatch(r"([+-]\d+(?:\.\d+)?)([+-]\d+(?:\.\d+)?)(?:[+-]\d+)?/", text(e, name, type="中心位置（度）"))
    if not m or abs(float(m[1])) > 90 or abs(float(m[2])) > 180:
        raise ValueError("a storm without a place")
    return [float(m[2]), float(m[1])]


def grade(e: xml.Element) -> str:
    m = re.search(r"\((TD|TS|STS|TY|LOW)\)", text(e, "TyphoonClass"))
    if not m:
        raise ValueError("a storm of no known kind")
    return {"非常に強い": "STY", "猛烈な": "SUPERTY"}.get(text(e, "IntensityClass"), "TY") if m[1] == "TY" else m[1]


def radius(e: xml.Element, kind: str) -> int:
    """How far a wind reaches: the mean, where it is farther on one side than on the other; 0 where there is none."""
    l = [float(r.text) for a in all_of(e, "WarningAreaPart", type=kind)[:1] for r in all_of(a, "Radius", unit="km") if r.text and r.text.strip()]
    return round(sum(l) / len(l)) if l else 0


def seconds(iso: str) -> int:
    return round(datetime.fromisoformat(iso).timestamp())


def telegram(body: bytes) -> dict[str, Any] | None:
    """What one telegram says; None for an exercise."""
    r = xml.fromstring(body)
    status = text(r, "Status")
    if not status:
        raise ValueError("no telegram")
    if status != "通常":
        return None
    out: dict[str, Any] = {"id": text(r, "EventID"), "off": text(r, "InfoType") == "取消", "over": False}
    if not out["id"]:
        raise ValueError("a storm without a number")
    if out["off"]:
        return out | {"time": seconds(text(r, "TargetDateTime"))}
    for part in all_of(r, "MeteorologicalInfo"):
        when = all_of(part, "DateTime")[0]
        kind, at = when.get("type", ""), seconds(when.text.strip())
        if kind.startswith("実況"):
            called = all_of(part, "TyphoonNamePart")[0]
            en, note, g = text(called, "Name").upper(), text(called, "Remark"), grade(part)
            out |= {"time": at, "en": en, "zh": NAMES.get(en, ""), "hpa": round(float(text(part, "Pressure", unit="hPa") or 0)), "wind": round(float(text(part, "WindSpeed", unit="m/s", type="最大風速") or 0)),
                    "reach": [radius(part, "強風域"), radius(part, "暴風域")], "at": place(part, "Coordinate") + [g], "ahead": [], "over": g == "LOW" or note.startswith("台風消滅") or "小さくなった" in note}
        elif kind.startswith("予報"):
            within = text(part, "Radius", unit="km", type="７０パーセント確率半径")
            out["ahead"].append(place(part, "BasePoint") + [grade(part), round((at - out["time"]) / 3600), round(float(within or 0))])
    if "at" not in out:
        raise ValueError("a telegram without the present")
    return out


def put(storms: dict[str, dict], t: dict[str, Any] | None) -> None:
    """One more telegram, in their order: what is new, a correction, or the end."""
    if not t:
        return
    if t["over"]:
        storms.pop(t["id"], None)
        return
    s = storms.get(t["id"], {"past": [], "times": []})
    track = dict(zip(s["times"], s["past"]))
    if t["off"]:
        track.pop(t["time"], None)
    else:
        track[t["time"]] = t["at"]
        if t["time"] == max(track):
            s |= {k: t[k] for k in ("id", "zh", "en", "hpa", "wind", "reach", "ahead")}
    s["times"] = sorted(track)
    s["past"] = [track[k] for k in s["times"]]
    if track and "id" in s:
        storms[t["id"]] = s
    else:
        storms.pop(t["id"], None)


def everything(get: Callable[[str], bytes], last: dict[str, Any], now: int) -> dict[str, Any]:
    """The storms of the last list, and what the telegrams since then say."""
    found = {m[1]: m[2] for name in ("extra_l.xml", "extra.xml") for m in TELEGRAM.finditer(index(get(INDEX + name)))}
    upto, read = str(last.get("upto") or ""), set(last.get("read") or [])
    # One of an hour ago may be late in the index
    def hour_before(stamp: str) -> str:
        return (datetime.strptime(stamp, "%Y%m%d%H%M%S") - timedelta(hours=1)).strftime("%Y%m%d%H%M%S") if stamp else ""
    new = sorted((stamp, n) for n, stamp in found.items() if stamp >= hour_before(upto) and n not in read)
    with concurrent.futures.ThreadPoolExecutor(4) as pool:
        said = list(pool.map(lambda n: telegram(get(f"{INDEX[:-5]}data/{n[1]}.xml")), new))
    storms = {s["id"]: s for s in last.get("storms") or [] if s.get("id") and s.get("times")}
    for t in said:
        put(storms, t)
    upto = max([upto] + [stamp for stamp, _ in new])
    alive = sorted((s for s in storms.values() if now - s["times"][-1] < SILENT), key=lambda s: -s["wind"])[:MOST]
    return {"version": 1, "made": now, "storms": alive, "upto": upto, "read": sorted(n for n in read | set(found) if n[:14] >= hour_before(upto))}


def index(body: bytes) -> str:
    """An index is a feed with entries: a page that says something else is no quiet day."""
    s = body.decode("utf-8", "replace")
    if "<entry>" not in s:
        raise ValueError("no index of telegrams")
    return s


def main() -> int:
    out, now = Path(sys.argv[1]) / "planet/typhoons.json", int(time.time())
    try:
        last = json.loads(Path(sys.argv[2]).read_text()) if len(sys.argv) > 2 else {}
    except (OSError, ValueError):
        last = {}
    # A list from before the telegrams has no `upto`: another source, and nothing of it is kept
    if "upto" not in last:
        last = {}
    if last.get("version") == 1 and 0 <= now - last.get("made", 0) < OLD:
        print("typhoons: asked for a short while ago")
        return 0
    found = everything(lambda url: feed.http_get_bytes(url, timeout=25), last, now)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(found, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print("typhoons:", [f"{s['en'] or s['id']}, {len(s['past'])} places, {len(s['ahead'])} ahead" for s in found["storms"]] or "none", out.stat().st_size, "bytes")
    return 0


if __name__ == "__main__":
    sys.exit(main())

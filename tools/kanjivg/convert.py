#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""KanjiVG → hanzi-writer 数据转换（纯标准库，python 3.8+）。

输入：
  - KanjiVG 仓库克隆（默认 .mico/lang-build/kanjivg-src，不入库）
  - assets/lang-n2-kanji.js 的 kanji[].ch（N2 汉字集，自动提取）
  - 假名全集：基本 46 + 浊音/半浊音 25 + 小假名 9（平/片各一套）+ 拗音 33×2（双字合成）

输出（懒加载词书格式，头部含 CC BY-SA 3.0 署名）：
  - assets/lang-stroke-kanji.js  window.LangStrokeKanji
  - assets/lang-stroke-kana.js   window.LangStrokeKana

方法（以 Moritz72/KanjiVGToHanziWriterConverter 的 MIT 实现为基线改造）：
  - 坐标变换与基线一致：x*1024/109，900 - y*1024/109（y 翻转）。
  - KanjiVG 的 path 是笔画中心线（M/C/S 三次贝塞尔）。medians 沿弧长等距采样
    再 RDP 简化（基线按 t 等分采 5 点，长曲线假名判定太粗，这里加密）。
  - strokes 轮廓：中心线两侧按法线偏移半宽生成闭合轮廓，圆头端帽。
    基线直接把中心线当 strokes 用，填充后是细丝；这里生成真正的可填充轮廓。
  - 拗音（きゃ 等）：KanjiVG 无单字文件，用「基字 0.62 倍居左 + 小假名 0.45 倍右下」
    合成一个字符的 strokes/medians，笔顺 = 基字全部笔画 + 小假名全部笔画。

用法：python tools/kanjivg/convert.py [--src .mico/lang-build/kanjivg-src]
缺字打印清单并以非零码退出（缺字不影响已生成文件，前端对缺字不出书写 tab）。
"""
import argparse
import json
import math
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SCALE = 1024.0 / 109.0
# y 翻转基准：基线转换器用 900，但实测目标字符集中心线 y 最大 101.57，
# 900 会把底部笔画推出画布（负坐标被裁）。按全集边界校准为 1024：
# 轮廓全局边界 x[56,989] y[43,996]，完整落在 1024 画布内。
SHIFT_Y = 1024.0
HALF_W = 2.8          # 109 坐标系半宽（KanjiVG 原描边宽 3，加粗到 5.6 便于描红）
KAPPA = 0.5522847498  # 四分之一圆的贝塞尔逼近常数

HEADER = (
    "/* 日文书写笔顺数据：KanjiVG（https://kanjivg.tagaini.net，Ulrich Apel 等，\n"
    " * CC BY-SA 3.0）离线转换，本文件为衍生数据，依 CC BY-SA 3.0 共享。\n"
    " * 转换脚本 tools/kanjivg/convert.py；引擎 hanzi-writer（MIT）。\n"
    " * 坐标 1024×1024、y 向上（hanzi-writer 约定）；medians 为弧长采样估算。 */\n"
)

# ---------------- SVG path 解析（KanjiVG 实测仅 M/m C/c S/s） ----------------

NUM = re.compile(r"[-+]?(?:\d+\.\d*|\.\d+|\d+)(?:[eE][-+]?\d+)?")


def parse_path(d):
    """→ 三次贝塞尔段列表 [(p0,c1,c2,p3)]，点为 (x,y) 浮点。"""
    tokens = re.findall(r"[MmCcSs]|" + NUM.pattern, d)
    segs = []
    pos = (0.0, 0.0)
    start = (0.0, 0.0)
    prev_c2 = None
    prev_cmd = None
    i = 0
    cmd = None
    while i < len(tokens):
        t = tokens[i]
        if t in "MmCcSs":
            cmd = t
            i += 1
        if cmd is None:
            raise ValueError("path 无命令: " + d[:40])

        def num():
            nonlocal i
            v = float(tokens[i])
            i += 1
            return v

        if cmd in "Mm":
            x, y = num(), num()
            if cmd == "m":
                x += pos[0]
                y += pos[1]
            pos = (x, y)
            start = pos
            cmd = "L" if cmd == "M" else "l"  # 后续隐式 lineto
            prev_c2 = None
        elif cmd in "Ll":
            x, y = num(), num()
            if cmd == "l":
                x += pos[0]
                y += pos[1]
            p3 = (x, y)
            c1 = (pos[0] + (p3[0] - pos[0]) / 3, pos[1] + (p3[1] - pos[1]) / 3)
            c2 = (pos[0] + 2 * (p3[0] - pos[0]) / 3, pos[1] + 2 * (p3[1] - pos[1]) / 3)
            segs.append((pos, c1, c2, p3))
            pos = p3
            prev_c2 = None
        elif cmd in "Cc":
            x1, y1, x2, y2, x, y = num(), num(), num(), num(), num(), num()
            if cmd == "c":
                x1 += pos[0]; y1 += pos[1]
                x2 += pos[0]; y2 += pos[1]
                x += pos[0]; y += pos[1]
            segs.append((pos, (x1, y1), (x2, y2), (x, y)))
            prev_c2 = (x2, y2)
            pos = (x, y)
        elif cmd in "Ss":
            x2, y2, x, y = num(), num(), num(), num()
            if cmd == "s":
                x2 += pos[0]; y2 += pos[1]
                x += pos[0]; y += pos[1]
            if prev_cmd in ("C", "c", "S", "s") and prev_c2 is not None:
                x1 = 2 * pos[0] - prev_c2[0]
                y1 = 2 * pos[1] - prev_c2[1]
            else:
                x1, y1 = pos
            segs.append((pos, (x1, y1), (x2, y2), (x, y)))
            prev_c2 = (x2, y2)
            pos = (x, y)
        else:
            raise ValueError("不支持的命令 %s: %s" % (cmd, d[:40]))
        prev_cmd = cmd
    return segs


def load_strokes(svg_path):
    text = svg_path.read_text(encoding="utf-8")
    # 按文档顺序取笔画 path（id kvg:xxxxx-sN 即笔顺）
    paths = re.findall(r'<path[^>]*\bid="kvg:[0-9a-fA-F]+-s\d+"[^>]*\bd="([^"]+)"', text)
    if not paths:
        paths = re.findall(r'<path[^>]*\bd="([^"]+)"[^>]*\bid="kvg:[0-9a-fA-F]+-s\d+"', text)
    if not paths:
        raise ValueError("SVG 无笔画 path: " + str(svg_path))
    return [parse_path(d) for d in paths]


# ---------------- 几何 ----------------

def bez_point(seg, t):
    p0, c1, c2, p3 = seg
    u = 1 - t
    a, b, c, d = u * u * u, 3 * u * u * t, 3 * u * t * t, t * t * t
    return (a * p0[0] + b * c1[0] + c * c2[0] + d * p3[0],
            a * p0[1] + b * c1[1] + c * c2[1] + d * p3[1])


def bez_tangent(seg, t):
    p0, c1, c2, p3 = seg
    u = 1 - t
    dx = 3 * u * u * (c1[0] - p0[0]) + 6 * u * t * (c2[0] - c1[0]) + 3 * t * t * (p3[0] - c2[0])
    dy = 3 * u * u * (c1[1] - p0[1]) + 6 * u * t * (c2[1] - c1[1]) + 3 * t * t * (p3[1] - c2[1])
    n = math.hypot(dx, dy)
    if n < 1e-9:
        # 退化（控制点重合）：用弦方向
        dx, dy = p3[0] - p0[0], p3[1] - p0[1]
        n = math.hypot(dx, dy) or 1.0
    return (dx / n, dy / n)


def flatten(segs, step=0.35):
    """中心线折线（109 坐标系），步长约 step。"""
    pts = []
    for seg in segs:
        length = sum(math.dist(bez_point(seg, i / 16), bez_point(seg, (i + 1) / 16)) for i in range(16))
        n = max(4, int(length / step) + 1)
        for i in range(n + 1):
            p = bez_point(seg, i / n)
            if not pts or math.dist(pts[-1], p) > 1e-6:
                pts.append(p)
    return pts


def rdp(pts, eps):
    if len(pts) < 3:
        return pts[:]
    ax, ay = pts[0]
    bx, by = pts[-1]
    dx, dy = bx - ax, by - ay
    norm = math.hypot(dx, dy)
    worst, idx = -1.0, 0
    for i in range(1, len(pts) - 1):
        px, py = pts[i][0] - ax, pts[i][1] - ay
        dist = abs(px * dy - py * dx) / norm if norm > 1e-9 else math.hypot(px, py)
        if dist > worst:
            worst, idx = dist, i
    if worst <= eps:
        return [pts[0], pts[-1]]
    return rdp(pts[:idx + 1], eps)[:-1] + rdp(pts[idx:], eps)


def resample(pts, step):
    """沿弧长等距采样（含首尾）。"""
    out = [pts[0]]
    acc = 0.0
    for i in range(1, len(pts)):
        a, b = pts[i - 1], pts[i]
        d = math.dist(a, b)
        while acc + d >= step:
            t = (step - acc) / d
            p = (a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t)
            out.append(p)
            a = p
            d = math.dist(a, b)
            acc = 0.0
        acc += d
    if math.dist(out[-1], pts[-1]) > 1e-6:
        out.append(pts[-1])
    return out


def medians_of(segs):
    pts = flatten(segs)
    # 1024 坐标系下约每 26 单位一个采样点，再 RDP 简化（容差 5）
    sampled = resample(pts, 26 / SCALE)
    simplified = rdp(sampled, 5 / SCALE)
    return [[tx(p[0]), ty(p[1])] for p in simplified]


def tx(x):
    return int(round(x * SCALE))


def ty(y):
    return int(round(SHIFT_Y - y * SCALE))


def norm_left(t):
    return (-t[1], t[0])


def offset_seg(seg, w, t_start, t_end):
    """单段三次贝塞尔的法线偏移（控制点按对应 t 的切线法向平移）。"""
    p0, c1, c2, p3 = seg
    n0 = norm_left(t_start)
    n1 = norm_left(bez_tangent(seg, 1 / 3))
    n2 = norm_left(bez_tangent(seg, 2 / 3))
    n3 = norm_left(t_end)
    return ((p0[0] + n0[0] * w, p0[1] + n0[1] * w),
            (c1[0] + n1[0] * w, c1[1] + n1[1] * w),
            (c2[0] + n2[0] * w, c2[1] + n2[1] * w),
            (p3[0] + n3[0] * w, p3[1] + n3[1] * w))


def cap(p, t, w, sign):
    """圆头端帽：从 p+N*w 绕 p 到 p-N*w 的两段三次贝塞尔。
    sign=+1 沿 +t 方向鼓出（笔画末端），-1 沿 -t（起端）。"""
    n = norm_left(t)
    tt = (t[0] * sign, t[1] * sign)
    a = (p[0] + n[0] * w, p[1] + n[1] * w)
    m = (p[0] + tt[0] * w, p[1] + tt[1] * w)
    b = (p[0] - n[0] * w, p[1] - n[1] * w)
    k = KAPPA * w
    seg1 = (a, (a[0] + tt[0] * k, a[1] + tt[1] * k),
            (m[0] + n[0] * k, m[1] + n[1] * k), m)
    seg2 = (m, (m[0] - n[0] * k, m[1] - n[1] * k),
            (b[0] + tt[0] * k, b[1] + tt[1] * k), b)
    return [seg1, seg2]


def outline_of(segs, w=HALF_W):
    """闭合轮廓：左侧顺行 + 末端圆帽 + 右侧逆行 + 起端圆帽。"""
    if not segs:
        return ""
    t_starts = [bez_tangent(s, 0) for s in segs]
    t_ends = [bez_tangent(s, 1) for s in segs]
    # 折点用相邻切线均值，避免左右两侧在尖角处开裂
    for i in range(len(segs) - 1):
        jx = t_ends[i][0] + t_starts[i + 1][0]
        jy = t_ends[i][1] + t_starts[i + 1][1]
        n = math.hypot(jx, jy)
        if n > 1e-9:
            t_ends[i] = t_starts[i + 1] = (jx / n, jy / n)
    left = [offset_seg(s, w, ts, te) for s, ts, te in zip(segs, t_starts, t_ends)]
    right = [offset_seg(s, -w, ts, te) for s, ts, te in zip(segs, t_starts, t_ends)]
    end_cap = cap(segs[-1][3], t_ends[-1], w, 1)
    start_cap = cap(segs[0][0], t_starts[0], w, -1)
    parts = ["M %d %d" % (tx(left[0][0][0]), ty(left[0][0][1]))]

    def emit(seg):
        _, c1, c2, p3 = seg
        parts.append("C %d %d %d %d %d %d" % (tx(c1[0]), ty(c1[1]), tx(c2[0]), ty(c2[1]), tx(p3[0]), ty(p3[1])))

    for s in left:
        emit(s)
    for s in end_cap:
        emit(s)
    for s in reversed(right):
        p0, c1, c2, p3 = s
        emit((p3, c2, c1, p0))
    for s in start_cap:
        emit(s)
    parts.append("Z")
    return " ".join(parts)


# ---------------- 合成与输出 ----------------

def bounds_1024(segs):
    """笔画组在 1024 坐标系的包围盒（含半宽）。"""
    xs, ys = [], []
    for stroke in segs:
        for pt in flatten(stroke):
            xs.append(pt[0] * SCALE)
            ys.append(SHIFT_Y - pt[1] * SCALE)
    w = HALF_W * SCALE
    return (min(xs) - w, min(ys) - w, max(xs) + w, max(ys) + w)


def place_segs(segs, scale, target_left, target_bottom):
    """缩放后把包围盒左下角放到 1024 坐标 (target_left, target_bottom)。"""
    x0, y0, _, _ = bounds_1024(segs)
    # 缩放围绕 109 原点，而 1024 系 y 翻转带 SHIFT_Y 偏置：
    # y1024' = SHIFT_Y - (y109*scale + dy)*SCALE，需补偿 SHIFT_Y*(1-scale)。
    ox = target_left - x0 * scale
    oy = target_bottom - y0 * scale
    dx = ox / SCALE
    dy = (SHIFT_Y * (1 - scale) - oy) / SCALE

    def mv(p):
        return (p[0] * scale + dx, p[1] * scale + dy)
    return [[tuple(mv(p) for p in seg) for seg in stroke] for stroke in segs]


def char_data(strokes_segs):
    return {
        "strokes": [outline_of(s) for s in strokes_segs],
        "medians": [medians_of(s) for s in strokes_segs],
    }


HIRA_BASE = list("あいうえおかがきぎくぐけげこごさざしじすずせぜそぞただちぢっつづてでとどなにぬねのはばぱひびぴふぶぷへべぺほぼぽまみむめもゃやゅゆょよらりるれろゎわゐゑをん")
KATA_BASE = list("アイウエオカガキギクグケゲコゴサザシジスズセゼソゾタダチヂッツヅテデトドナニヌネノハバパヒビピフブプヘベペホボポマミムメモャヤュユョヨラリルレロヮワヰヱヲン")
# 拗音基字（平/片同序）
YOUON_BASE = ["き", "し", "ち", "に", "ひ", "み", "り", "ぎ", "じ", "び", "ぴ"]
YOUON_SMALL = ["ゃ", "ゅ", "ょ"]


def kana_chars():
    chars = list(dict.fromkeys(HIRA_BASE + KATA_BASE))
    combos = []
    for base in YOUON_BASE:
        for small in YOUON_SMALL:
            combos.append(base + small)
            kb = chr(ord(base) + 0x60)  # 平→片
            ks = chr(ord(small) + 0x60)
            combos.append(kb + ks)
    return chars, combos


def find_svg(src, ch):
    p = src / "kanji" / ("%05x.svg" % ord(ch))
    return p if p.exists() else None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", default=str(ROOT / ".mico/lang-build/kanjivg-src"))
    args = ap.parse_args()
    src = Path(args.src)
    if not (src / "kanji").is_dir():
        print("KanjiVG 源缺失：%s（先 git clone https://github.com/KanjiVG/kanjivg.git）" % src)
        return 2

    n2 = json.loads(re.search(r"window\.LangN2Kanji\s*=\s*(\{.*\})", (ROOT / "assets/lang-n2-kanji.js").read_text(encoding="utf-8"), re.S).group(1))
    kanji_chars = [k["ch"] for k in n2["kanji"]]
    singles, combos = kana_chars()

    missing = []
    kanji_out = {}
    for ch in kanji_chars:
        svg = find_svg(src, ch)
        if not svg:
            missing.append(ch)
            continue
        kanji_out[ch] = char_data(load_strokes(svg))

    cache = {}

    def single(ch):
        if ch not in cache:
            svg = find_svg(src, ch)
            if not svg:
                missing.append(ch)
                cache[ch] = None
            else:
                cache[ch] = load_strokes(svg)
        return cache[ch]

    kana_out = {}
    for ch in singles:
        segs = single(ch)
        if segs:
            kana_out[ch] = char_data(segs)
    for combo in combos:
        a, b = single(combo[0]), single(combo[1])
        if not a or not b:
            continue
        # 基字 0.62 倍：左缘 24、按包围盒垂直居中；小假名 0.45 倍锚定右下。
        ah = (bounds_1024(a)[3] - bounds_1024(a)[1]) * 0.62
        bw = (bounds_1024(b)[2] - bounds_1024(b)[0]) * 0.45
        base = place_segs(a, 0.62, 24, (1024 - ah) / 2)
        small = place_segs(b, 0.45, 1000 - bw, 40)
        kana_out[combo] = char_data(base + small)

    def dump(path, global_name, data):
        body = json.dumps(data, ensure_ascii=False, separators=(",", ":"))
        path.write_text(HEADER + "window.%s = %s;\n" % (global_name, body), encoding="utf-8")
        print("%s：%d 字符，%.1f KB" % (path.name, len(data), path.stat().st_size / 1024))

    dump(ROOT / "assets/lang-stroke-kanji.js", "LangStrokeKanji", kanji_out)
    dump(ROOT / "assets/lang-stroke-kana.js", "LangStrokeKana", kana_out)
    print("N2 汉字 %d/%d，假名 %d（单字 %d + 拗音 %d）" % (
        len(kanji_out), len(kanji_chars), len(kana_out),
        sum(1 for c in singles if c in kana_out), sum(1 for c in combos if c in kana_out)))
    if missing:
        print("缺字（KanjiVG 无对应 SVG）：%s" % " ".join(sorted(set(missing))))
        return 1
    print("覆盖率 100%，无缺字")
    return 0


if __name__ == "__main__":
    sys.exit(main())
import curses
import locale
import os

UNI_SPARK = " ▁▂▃▄▅▆▇█"
UNI_EIGHTHS = " ▏▎▍▌▋▊▉█"
ASCII_SPARK = " .:-=+*#%@"
UNI_BOX = "╭─╮│╰╯"
ASCII_BOX = "+-+|++"
NAMES = ("fg", "dim", "faint", "border", "title", "green", "yellow", "red", "blue", "cyan", "magenta", "orange", "teal", "white", "sel", "tab")
C = {}
A_BOLD = curses.A_BOLD
A_UNDERLINE = curses.A_UNDERLINE
STATE = {"unicode": True, "color": False}


def unicode_ok(encoding=None):
    enc = (encoding or locale.getpreferredencoding(False) or "").lower().replace("-", "")
    return enc in ("utf8", "utf_8")


def set_unicode(on):
    STATE["unicode"] = bool(on)


def mono():
    C.clear()
    for k in NAMES:
        C[k] = 0
    C["dim"] = curses.A_DIM
    C["faint"] = curses.A_DIM
    C["title"] = curses.A_BOLD
    C["red"] = curses.A_BOLD
    C["sel"] = curses.A_REVERSE
    C["tab"] = curses.A_REVERSE
    STATE["color"] = False


mono()


def color_wanted(term=None):
    term = os.environ.get("TERM", "") if term is None else term
    return term not in ("", "dumb") and "NO_COLOR" not in os.environ


def init_colors():
    set_unicode(unicode_ok())
    mono()
    if not color_wanted():
        return
    try:
        if not curses.has_colors():
            return
        curses.start_color()
        try:
            curses.use_default_colors()
            bg = -1
        except curses.error:
            bg = curses.COLOR_BLACK
        many = curses.COLORS >= 256
        pal = {"fg": 252, "dim": 244, "faint": 238, "border": 240, "title": 110, "green": 114, "yellow": 179,
               "red": 167, "blue": 75, "cyan": 80, "magenta": 176, "orange": 209, "teal": 72, "white": 255}
        basic = {"fg": 7, "dim": 7, "faint": 7, "border": 7, "title": 4, "green": 2, "yellow": 3, "red": 1, "blue": 4,
                 "cyan": 6, "magenta": 5, "orange": 3, "teal": 6, "white": 7}
        if curses.COLOR_PAIRS < 20:
            return
        out = {}
        for i, (k, v) in enumerate(pal.items(), start=1):
            curses.init_pair(i, v if many else basic[k], bg)
            out[k] = curses.color_pair(i)
        if not many:
            out["dim"] |= curses.A_DIM
            out["faint"] |= curses.A_DIM
        curses.init_pair(17, 255 if many else 7, 236 if many else curses.COLOR_BLUE)
        out["sel"] = curses.color_pair(17)
        curses.init_pair(18, 16 if many else 0, 110 if many else curses.COLOR_CYAN)
        out["tab"] = curses.color_pair(18)
    except curses.error:
        mono()
        return
    C.update(out)
    STATE["color"] = True


def put(win, y, x, s, attr=0, maxw=None):
    h, w = win.getmaxyx()
    if y < 0 or y >= h or x >= w or x < 0 or not s:
        return
    room = w - x - (1 if y == h - 1 else 0)
    if maxw is not None:
        room = min(room, maxw)
    s = s[: max(0, room)]
    if not s:
        return
    if not STATE["unicode"]:
        s = s.encode("ascii", "replace").decode("ascii")
    try:
        win.addstr(y, x, s, attr)
    except (curses.error, UnicodeError):
        pass


def box(win, y, x, h, w, title="", attr=None, right=""):
    if h < 2 or w < 4:
        return
    tl, hz, tr, vt, bl, br = UNI_BOX if STATE["unicode"] else ASCII_BOX
    a = C["border"] if attr is None else attr
    put(win, y, x, tl + hz * (w - 2) + tr, a)
    for i in range(1, h - 1):
        put(win, y + i, x, vt, a)
        put(win, y + i, x + w - 1, vt, a)
    put(win, y + h - 1, x, bl + hz * (w - 2) + br, a)
    used = 0
    if title:
        t = f" {title} "[: max(0, w - 4)]
        put(win, y, x + 2, t, C["title"] | curses.A_BOLD)
        used = len(t)
    if right and w - 6 - used >= len(right) + 2:
        put(win, y, x + w - len(right) - 4, f" {right} ", C["dim"])


def level(v, warn, bad):
    if v is None:
        return C["dim"]
    return C["red"] if v >= bad else C["yellow"] if v >= warn else C["green"]


def clean(vals):
    return [float(v) for v in vals if isinstance(v, (int, float))]


def spark(vals, width, lo=None, hi=None):
    if width <= 0:
        return ""
    vals = clean(vals)[-width:]
    if not vals:
        return " " * width
    glyphs = UNI_SPARK if STATE["unicode"] else ASCII_SPARK
    top = len(glyphs) - 1
    lo = min(vals) if lo is None else lo
    hi = max(vals) if hi is None else hi
    span = (hi - lo) or 1
    return "".join(glyphs[max(1, min(top, int(round((v - lo) / span * top))))] for v in vals).rjust(width)


def bar(frac, width):
    if width <= 0:
        return ""
    frac = max(0.0, min(1.0, frac or 0.0))
    full = frac * width
    n = int(full)
    if not STATE["unicode"]:
        return ("#" * n).ljust(width, ".")[:width]
    rest = UNI_EIGHTHS[int((full - n) * 8)].strip() if n < width else ""
    return ("█" * n + rest).ljust(width, "·")[:width]


BITS = ((0x01, 0x08), (0x02, 0x10), (0x04, 0x20), (0x40, 0x80))


def braille(vals, w, h, lo=None, hi=None, fill=True):
    if w <= 0 or h <= 0:
        return []
    pts = clean(vals)[-(w * 2):]
    if not pts:
        return [" " * w] * h
    lo = min(pts) if lo is None else lo
    hi = max(pts) if hi is None else hi
    span = (hi - lo) or 1
    dots = h * 4
    grid = [[0] * w for _ in range(h)]
    off = w * 2 - len(pts)
    prev = None
    for i, v in enumerate(pts):
        col = off + i
        yv = int(round((max(lo, min(hi, v)) - lo) / span * (dots - 1)))
        if fill:
            ys = range(0, yv + 1)
        else:
            p = yv if prev is None else prev
            ys = range(min(yv, p), max(yv, p) + 1)
        for yy in ys:
            row = dots - 1 - yy
            grid[row // 4][col // 2] |= BITS[row % 4][col % 2]
        prev = yv
    return ["".join(chr(0x2800 + c) for c in r) for r in grid]


def columns(vals, w, h, lo=None, hi=None):
    if w <= 0 or h <= 0:
        return []
    pts = clean(vals)[-w:]
    if not pts:
        return [" " * w] * h
    lo = min(pts) if lo is None else lo
    hi = max(pts) if hi is None else hi
    span = (hi - lo) or 1
    heights = [int(round((max(lo, min(hi, v)) - lo) / span * h)) for v in pts]
    heights = [0] * (w - len(pts)) + heights
    return ["".join("#" if hv >= h - r else " " for hv in heights) for r in range(h)]


def chart_rows(vals, w, h, lo=None, hi=None, fill=True):
    if STATE["unicode"]:
        return braille(vals, w, h, lo, hi, fill)
    return columns(vals, w, h, lo, hi)


def chart(win, y, x, w, h, vals, colors, lo=None, hi=None, fill=True):
    rows = chart_rows(vals, w, h, lo, hi, fill)
    for i, r in enumerate(rows):
        a = colors[min(len(colors) - 1, int(i * len(colors) / max(1, h)))] if colors else 0
        put(win, y + i, x, r, a)


def hb(n):
    if n is None:
        return "?"
    for u in ("B", "K", "M", "G", "T"):
        if abs(n) < 1024 or u == "T":
            return f"{n:.0f}{u}" if u == "B" else f"{n:.1f}{u}"
        n /= 1024.0


def hbit(bps):
    if bps is None:
        return ".."
    b = bps * 8
    for u in ("b", "Kb", "Mb", "Gb"):
        if b < 1000 or u == "Gb":
            return f"{b:.0f}{u}/s" if u == "b" else f"{b:.1f}{u}/s"
        b /= 1000.0

"""Record tests/render/glyph-area.json: outline ink area per glyph, in em^2.

Needs fontTools (python3 -m pip install fonttools). The numbers are the native
reference for glyph weight: CoreText and FreeType draw them, Chromium's canvas
text draws about a third more (docs/native-parity.md).
"""

import hashlib
import json
import os

from fontTools.pens.areaPen import AreaPen
from fontTools.ttLib import TTFont

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FONT = os.path.join("fonts", "MonofurNerdFontMono-Regular.ttf")
GLYPHS = "oacenMH"


def main():
    path = os.path.join(ROOT, FONT)
    font = TTFont(path)
    glyphs = font.getGlyphSet()
    upm = font["head"].unitsPerEm
    areas = {}
    for char in GLYPHS:
        pen = AreaPen(glyphs)
        glyphs[char].draw(pen)
        areas[char] = round(abs(pen.value) / upm ** 2, 6)
    doc = {
        "_comment": (
            "Outline ink area of each glyph in em^2, from fontTools AreaPen. A "
            "rasteriser that draws true coverage lands here; Chromium's canvas text "
            "draws about 1.33x of it at any size (docs/native-parity.md). "
            "Regenerate with tools/measure-glyphs.py if the font file changes."),
        "font": FONT,
        "md5": hashlib.md5(open(path, "rb").read()).hexdigest(),
        "upm": upm,
        "glyphs": areas,
    }
    out = os.path.join(ROOT, "test", "render", "glyph-area.json")
    with open(out, "w", encoding="utf-8") as handle:
        json.dump(doc, handle, indent=2)
        handle.write("\n")
    print(json.dumps(areas))


if __name__ == "__main__":
    main()

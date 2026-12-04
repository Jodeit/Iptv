#!/usr/bin/env python3
"""The TUNER wordmark: Archivo Black capitals (SIL Open Font License) cut with wavy tuna-flesh stripes.

The letters are stored as outlines, so no font file ships with the app. Run with the font to regenerate:
    pip install fonttools
    python3 scripts/wordmark.py path/to/ArchivoBlack-Regular.ttf
It prints the outline and stripe paths in a box where the capitals are 100 units tall (top at y=0).
"""
import json, math, sys

TEXT, TRACK = 'TUNER', 0.031          # letter spacing, in em
WAVE, AMP = 196, 6.3                  # stripe wavelength and amplitude, in cap units
# (y, kind) for each stripe across the capitals: light lines and a darker line between them
STRIPES = [(6, 'light'), (24, 'dark'), (42, 'light'), (60, 'light'), (78, 'dark'), (96, 'light')]


def outline(font_path):
    from fontTools.ttLib import TTFont
    from fontTools.pens.svgPathPen import SVGPathPen
    from fontTools.pens.transformPen import TransformPen
    f = TTFont(font_path)
    cap, upm = f['OS/2'].sCapHeight, f['head'].unitsPerEm
    s = 100 / cap
    gs, cmap, hmtx = f.getGlyphSet(), f.getBestCmap(), f['hmtx']
    pen, x = SVGPathPen(gs, lambda v: f'{v:.1f}'.rstrip('0').rstrip('.')), 0
    for i, ch in enumerate(TEXT):
        g = cmap[ord(ch)]
        gs[g].draw(TransformPen(pen, (s, 0, 0, -s, x, 100)))
        x += hmtx[g][0] * s + (TRACK * upm * s if i < len(TEXT) - 1 else 0)
    return pen.getCommands(), x


def stripes(width):
    out = []
    for y, kind in STRIPES:
        half = WAVE / 2
        d = f'M-20 {y}Q{-20 + half / 2:g} {y - 2 * AMP:g} {-20 + half:g} {y}'
        x = -20 + half
        while x < width + 20:
            x += half
            d += f'T{x:g} {y}'
        out.append({'d': d, 'kind': kind})
    return out


if __name__ == '__main__':
    d, w = outline(sys.argv[1])
    print(json.dumps({'width': round(w, 1), 'height': 100, 'letters': d, 'stripes': stripes(w)}))

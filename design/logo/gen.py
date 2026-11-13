#!/usr/bin/env python3
# Mormo's logo ("wire"): a 5x7 dot-matrix M on greenbar paper with tractor-feed holes and an
# orange cursor dot. Run once (python3 + PIL) and commit the outputs; nothing renders at runtime.
#   python3 design/logo/gen.py
# Full variant: mormo-logo.svg and PNGs at 1024/512/180 (512 is the Signal avatar, 180 the
# apple-touch icon). Small variant (bigger dots, no holes, legible at 16px): mormo-logo-small.svg,
# favicon PNGs at 16/32/64 and favicon.ico (16/32/48/64).
import os
import sys

M = ["X...X","XX.XX","X.X.X","X.X.X","X...X","X...X","X...X"]
PAPER="#fbfaf3"; BAR="#d9ecd3"; HOLE="#cfcfc4"; PERF="#b9c4b2"; INK="#2a2a2a"; ORANGE="#e07a2e"
def dots(S=1024, pitch=90, r=34):
    w = 6*pitch; x0 = (S-w)/2; y0 = (S-6*pitch)/2
    d = [(x0+c*pitch, y0+i*pitch, INK) for i,row in enumerate(M) for c,ch in enumerate(row) if ch=="X"]
    d.append((x0+6*pitch, y0+6*pitch, ORANGE))
    return d
def svg(full=True, S=1024):
    p = [f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {S} {S}">', f'<rect width="{S}" height="{S}" fill="{PAPER}"/>']
    if full:
        for k in range(0, 8, 2): p.append(f'<rect x="110" y="{k*128}" width="804" height="128" fill="{BAR}"/>')
        for x in (110, 914): p.append(f'<line x1="{x}" y1="0" x2="{x}" y2="{S}" stroke="{PERF}" stroke-width="3" stroke-dasharray="10 14"/>')
        for y in range(64, S, 128):
            for x in (55, 969): p.append(f'<circle cx="{x}" cy="{y}" r="22" fill="{HOLE}"/>')
    else:
        p.append(f'<rect x="0" y="{S*0.30}" width="{S}" height="{S*0.40}" fill="{BAR}"/>')
    pitch, r = (90, 34) if full else (150, 62)
    for x,y,c in dots(S, pitch, r): p.append(f'<circle cx="{x:.0f}" cy="{y:.0f}" r="{r}" fill="{c}"/>')
    return "\n".join(p + ["</svg>"])
def png(path, size, full=True, ss=4):
    from PIL import Image, ImageDraw
    S=1024; k=size*ss/S
    im = Image.new("RGB", (size*ss,)*2, PAPER); d = ImageDraw.Draw(im)
    if full:
        for j in range(0,8,2): d.rectangle([110*k, j*128*k, 914*k, (j+1)*128*k], fill=BAR)
        for x in (110,914):
            y=0
            while y<S: d.line([x*k,y*k,x*k,min(y+10,S)*k], fill=PERF, width=max(1,int(3*k))); y+=24
        for y in range(64,S,128):
            for x in (55,969): d.ellipse([(x-22)*k,(y-22)*k,(x+22)*k,(y+22)*k], fill=HOLE)
    else:
        d.rectangle([0, S*0.30*k, S*k, S*0.70*k], fill=BAR)
    pitch, r = (90,34) if full else (150,62)
    for x,y,c in dots(S,pitch,r): d.ellipse([(x-r)*k,(y-r)*k,(x+r)*k,(y+r)*k], fill=c)
    im.resize((size,size), Image.LANCZOS).save(path)

if __name__ == "__main__":
    from PIL import Image
    out = sys.argv[1] if len(sys.argv) > 1 else os.path.dirname(os.path.abspath(__file__))
    for name, full in (("mormo-logo.svg", True), ("mormo-logo-small.svg", False)):
        with open(os.path.join(out, name), "w") as f: f.write(svg(full) + "\n")
    for size in (1024, 512, 180): png(os.path.join(out, f"mormo-logo-{size}.png"), size, True)
    for size in (16, 32, 64): png(os.path.join(out, f"favicon-{size}.png"), size, False)
    # Each ico size is drawn at that size rather than downscaled from one image, so 16px stays crisp.
    png(os.path.join(out, ".favicon-48.png"), 48, False)
    imgs = [Image.open(os.path.join(out, f)) for f in ("favicon-16.png", "favicon-32.png", ".favicon-48.png", "favicon-64.png")]
    imgs[-1].save(os.path.join(out, "favicon.ico"), format="ICO", sizes=[(16, 16), (32, 32), (48, 48), (64, 64)], append_images=imgs[:-1])
    os.remove(os.path.join(out, ".favicon-48.png"))

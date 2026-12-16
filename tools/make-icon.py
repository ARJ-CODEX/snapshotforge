#!/usr/bin/env python3
"""SnapshotForge icon by A.R.J: stacked snapshot layers with a gold
aperture ring and vivid red record dot on glossy black, transparent
outside the frame, no white anywhere, artwork inset for launcher masks."""
from PIL import Image, ImageDraw, ImageFilter
import math, os

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
S = 1024
img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
d = ImageDraw.Draw(img, "RGBA")
# Frame inset to 75% of canvas so circle/squircle masks never crop it.
m = 128
frame = [m, m, S - m, S - m]
# Glossy black body with vertical sheen (no white: sheen stays dark gray-gold).
body = Image.new("RGBA", (S, S), (0, 0, 0, 0))
bd = ImageDraw.Draw(body)
for y in range(m, S - m):
    t = (y - m) / (S - 2 * m)
    r = int(38 - 26 * t); g = int(34 - 24 * t); b = int(30 - 20 * t)
    bd.line([(m, y), (S - m, y)], fill=(r, g, b, 255))
mask = Image.new("L", (S, S), 0)
ImageDraw.Draw(mask).rounded_rectangle(frame, radius=170, fill=255)
img.paste(body, (0, 0), mask)
d = ImageDraw.Draw(img, "RGBA")
# Gold rim.
d.rounded_rectangle(frame, radius=170, outline=(212, 160, 32, 255), width=14)
d.rounded_rectangle([m + 16, m + 16, S - m - 16, S - m - 16], radius=156,
                    outline=(120, 84, 10, 160), width=4)
# Gloss highlight sweep (translucent gold, never white).
gloss = Image.new("RGBA", (S, S), (0, 0, 0, 0))
gd = ImageDraw.Draw(gloss)
gd.polygon([(m + 40, m + 30), (560, m + 30), (330, 470), (m + 40, 470)],
           fill=(255, 205, 80, 34))
gloss = gloss.filter(ImageFilter.GaussianBlur(26))
img.alpha_composite(Image.composite(gloss, Image.new("RGBA", (S, S), (0, 0, 0, 0)), mask))
d = ImageDraw.Draw(img, "RGBA")

cx, cy = S // 2, S // 2 + 18
# Stacked layers (snapshot strata) behind the ring.
for i, (dy, col) in enumerate([(238, (140, 16, 22, 255)), (192, (196, 24, 32, 255))]):
    d.rounded_rectangle([cx - 285, cy + dy - 34, cx + 285, cy + dy + 34],
                        radius=34, fill=col)
    d.rounded_rectangle([cx - 285, cy + dy - 34, cx + 285, cy + dy - 6],
                        radius=14, fill=(255, 90, 80, 90))
# Gold aperture ring.
R = 252
for w, col in [(54, (150, 104, 8, 255)), (40, (232, 178, 44, 255)), (18, (255, 214, 92, 255))]:
    d.ellipse([cx - R, cy - R - 72, cx + R, cy + R - 72], outline=col, width=w)
# Aperture blades.
for k in range(6):
    a = math.radians(60 * k + 18)
    x1 = cx + int(188 * math.cos(a)); y1 = cy - 72 + int(188 * math.sin(a))
    a2 = a + math.radians(52)
    x2 = cx + int(112 * math.cos(a2)); y2 = cy - 72 + int(112 * math.sin(a2))
    d.line([(x1, y1), (x2, y2)], fill=(212, 160, 32, 255), width=22)
# Vivid glossy red record dot at center.
r = 74
d.ellipse([cx - r, cy - 72 - r, cx + r, cy - 72 + r], fill=(224, 26, 36, 255))
d.ellipse([cx - r + 14, cy - 72 - r + 10, cx - 6, cy - 72 - 16], fill=(255, 110, 96, 200))
d.ellipse([cx - r, cy - 72 - r, cx + r, cy - 72 + r], outline=(120, 8, 14, 255), width=6)

img.save(os.path.join(ROOT, "icon-1024.png"))
for size in (512, 192):
    img.resize((size, size), Image.LANCZOS).save(os.path.join(ROOT, f"icon-{size}.png"))
# Maskable: extra padding, full-bleed black inside safe zone.
maskable = Image.new("RGBA", (512, 512), (10, 9, 8, 255))
inner = img.resize((384, 384), Image.LANCZOS)
maskable.alpha_composite(inner, (64, 64))
maskable.save(os.path.join(ROOT, "icon-maskable-512.png"))
img.resize((180, 180), Image.LANCZOS).save(os.path.join(ROOT, "apple-touch-icon.png"))
img.save(os.path.join(ROOT, "favicon.ico"), sizes=[(16, 16), (32, 32), (48, 48)])

# Contact sheet: masks x sizes on dark checker (no white).
cell, pad = 150, 18
sizes = [96, 64, 48, 32]
masks = ["circle", "squircle", "rounded", "none"]
sheet = Image.new("RGBA", (pad + len(sizes) * (cell + pad), pad + len(masks) * (cell + pad)),
                  (24, 22, 20, 255))
sd = ImageDraw.Draw(sheet)
for row, kind in enumerate(masks):
    for col, size in enumerate(sizes):
        x = pad + col * (cell + pad); y = pad + row * (cell + pad)
        tile = img.resize((size, size), Image.LANCZOS)
        if kind != "none":
            mm = Image.new("L", (size, size), 0)
            md = ImageDraw.Draw(mm)
            if kind == "circle":
                md.ellipse([0, 0, size - 1, size - 1], fill=255)
            elif kind == "squircle":
                md.rounded_rectangle([0, 0, size - 1, size - 1], radius=int(size * 0.36), fill=255)
            else:
                md.rounded_rectangle([0, 0, size - 1, size - 1], radius=int(size * 0.18), fill=255)
            tile.putalpha(mm)
        sheet.alpha_composite(tile, (x + (cell - size) // 2, y + (cell - size) // 2))
        sd.rectangle([x, y, x + cell, y + cell], outline=(90, 72, 30, 255), width=1)
sheet.convert("RGB").save(os.path.join(ROOT, "icon-contact-sheet.png"))
print("icons written")

from PIL import Image, ImageDraw
import math, os

def rounded_rect(draw, box, radius, fill):
    draw.rounded_rectangle(box, radius=radius, fill=fill)

def make_icon(size=256):
    img = Image.new("RGBA", (256, 256), (0, 0, 0, 0))
    # gradient background
    bg = Image.new("RGBA", (256, 256), (0, 0, 0, 0))
    px = bg.load()
    for y in range(256):
        for x in range(256):
            t = (x + y) / 510.0
            r = int(79 + (34 - 79) * t)
            g = int(157 + (211 - 157) * t)
            b = int(255 + (238 - 255) * t)
            px[x, y] = (r, g, b, 255)
    mask = Image.new("L", (256, 256), 0)
    md = ImageDraw.Draw(mask)
    md.rounded_rectangle([8, 8, 248, 248], radius=58, fill=255)
    img.paste(bg, (0, 0), mask)
    d = ImageDraw.Draw(img)
    # shield/lock mark
    dark = (8, 20, 36, 255)
    # lock body
    d.rounded_rectangle([80, 118, 176, 196], radius=22, fill=dark)
    # lock shackle (arch)
    d.arc([88, 66, 168, 146], start=180, end=360, fill=dark, width=20)
    d.rectangle([88, 106, 108, 130], fill=dark)
    d.rectangle([148, 106, 168, 130], fill=dark)
    # keyhole
    d.ellipse([116, 142, 140, 166], fill=(79, 157, 255, 255))
    d.rounded_rectangle([122, 156, 134, 182], radius=5, fill=(79, 157, 255, 255))
    return img

os.makedirs("icons", exist_ok=True)
img = make_icon(256)
img.save("icons/icon.png")
img.save("icons/icon.ico", sizes=[(256, 256), (128, 128), (64, 64), (48, 48), (32, 32), (24, 24), (16, 16)])
print("icon written")

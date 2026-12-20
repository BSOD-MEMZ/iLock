"""Convert the WeatherMaster Android vector drawables used by iLock to SVG.

Usage:
    python tools/weather-icons/convert.py <WeatherMaster checkout>

WeatherMaster is GPL-3.0; see client/src/renderer/weather/NOTICE.txt.
"""
import os
import sys
import xml.etree.ElementTree as ET

A = "{http://schemas.android.com/apk/res/android}"
AAPT = "{http://schemas.android.com/aapt}"

ICONS = [
    "weather_clear_day",
    "weather_clear_night",
    "weather_overcast",
    "weather_partly_cloudy_day",
    "weather_partly_cloudy_night",
    "weather_heavy_rain",
    "weather_light_rain",
    "weather_rain",
    "weather_light_snow_day",
    "weather_light_snow_night",
    "weather_snow",
    "weather_heavy_snow",
    "weather_mostly_clear_day",
    "weather_mostly_clear_night",
    "weather_thunderstorm",
    "weather_haze_fog_dust_smoke",
    "weather_not_available",
]


def color_and_alpha(value):
    """Android #AARRGGBB or #RRGGBB -> (SVG hex, alpha)."""
    value = (value or "#FF000000").lstrip("#")
    if len(value) == 8:
        alpha = int(value[:2], 16) / 255.0
        rgb = value[2:]
    else:
        alpha = 1.0
        rgb = value[-6:]
    return "#" + rgb.upper(), alpha


def fmt(value):
    text = f"{float(value):.4f}".rstrip("0").rstrip(".")
    return text if text not in ("", "-0") else "0"


class Converter:
    def __init__(self, viewport_w, viewport_h):
        self.vw = float(viewport_w)
        self.vh = float(viewport_h)
        self.defs = []
        self.seq = 0
        self.warnings = []

    def new_id(self, prefix):
        self.seq += 1
        return f"{prefix}{self.seq}"

    def gradient(self, gradient):
        kind = gradient.attrib.get(A + "type", "linear")
        stops = []
        for item in gradient:
            if not item.tag.endswith("item"):
                continue
            hex_color, alpha = color_and_alpha(item.attrib.get(A + "color"))
            offset = item.attrib.get(A + "offset", "0")
            stop = f'<stop offset="{fmt(offset)}" stop-color="{hex_color}"'
            if alpha < 1:
                stop += f' stop-opacity="{fmt(alpha)}"'
            stops.append(stop + "/>")
        if not stops:
            return None
        gid = self.new_id("g")
        if kind == "radial":
            cx = gradient.attrib.get(A + "centerX", "0")
            cy = gradient.attrib.get(A + "centerY", "0")
            radius = gradient.attrib.get(A + "gradientRadius", "1")
            self.defs.append(
                f'<radialGradient id="{gid}" gradientUnits="userSpaceOnUse" '
                f'cx="{fmt(cx)}" cy="{fmt(cy)}" r="{fmt(radius)}">'
                + "".join(stops)
                + "</radialGradient>"
            )
        elif kind == "linear":
            x1 = gradient.attrib.get(A + "startX", "0")
            y1 = gradient.attrib.get(A + "startY", "0")
            x2 = gradient.attrib.get(A + "endX", "0")
            y2 = gradient.attrib.get(A + "endY", "0")
            self.defs.append(
                f'<linearGradient id="{gid}" gradientUnits="userSpaceOnUse" '
                f'x1="{fmt(x1)}" y1="{fmt(y1)}" x2="{fmt(x2)}" y2="{fmt(y2)}">'
                + "".join(stops)
                + "</linearGradient>"
            )
        else:
            self.warnings.append(f"unsupported gradient type: {kind}")
            return None
        return f"url(#{gid})"

    def paint(self, node, attrs):
        """Return (fill, fill_alpha, fill_rule, has_paint)."""
        fill = attrs.get(A + "fillColor")
        alpha = float(attrs.get(A + "fillAlpha", "1") or "1")
        fill_rule = attrs.get(A + "fillType")
        for child in node:
            if child.tag == AAPT + "attr" and child.attrib.get("name") == "android:fillColor":
                for grad in child:
                    if grad.tag.endswith("gradient"):
                        fill = self.gradient(grad)
        if fill and fill.startswith("#"):
            hex_color, paint_alpha = color_and_alpha(fill)
            fill = hex_color
            alpha *= paint_alpha
        return fill, alpha, fill_rule

    def path(self, node):
        attrs = node.attrib
        d = attrs.get(A + "pathData", "").strip()
        if not d:
            return ""
        fill, alpha, fill_rule = self.paint(node, attrs)
        out = [f'<path d="{d}"']
        if fill:
            out.append(f'fill="{fill}"')
        else:
            out.append('fill="none"')
        if alpha < 1:
            out.append(f'fill-opacity="{fmt(alpha)}"')
        if fill_rule == "evenOdd":
            out.append('fill-rule="evenodd"')
        out.append("/>")
        return " ".join(out)

    def group(self, node):
        parts = []
        clip = None
        for child in node:
            tag = child.tag.split("}")[-1]
            if tag == "clip-path":
                clip_d = child.attrib.get(A + "pathData", "").strip()
                if clip_d:
                    clip_id = self.new_id("c")
                    rule = ' clip-rule="evenodd"' if child.attrib.get(A + "fillType") == "evenOdd" else ""
                    self.defs.append(f'<clipPath id="{clip_id}"><path d="{clip_d}"{rule}/></clipPath>')
                    clip = clip_id
            elif tag == "path":
                parts.append(self.path(child))
            elif tag == "group":
                parts.append(self.group(child))
        content = "".join(parts)
        if not content:
            return ""
        if clip:
            content = f'<g clip-path="url(#{clip})">{content}</g>'
        transform = []
        tx = float(node.attrib.get(A + "translateX", "0") or "0")
        ty = float(node.attrib.get(A + "translateY", "0") or "0")
        rot = float(node.attrib.get(A + "rotation", "0") or "0")
        sx = float(node.attrib.get(A + "scaleX", "1") or "1")
        sy = float(node.attrib.get(A + "scaleY", "1") or "1")
        px = float(node.attrib.get(A + "pivotX", "0") or "0")
        py = float(node.attrib.get(A + "pivotY", "0") or "0")
        if tx or ty:
            transform.append(f"translate({fmt(tx + px)} {fmt(ty + py)})")
        if rot:
            transform.append(f"rotate({fmt(rot)})")
        if sx != 1 or sy != 1:
            transform.append(f"scale({fmt(sx)} {fmt(sy)})")
        if tx or ty or rot or sx != 1 or sy != 1:
            transform.append(f"translate({fmt(-px)} {fmt(-py)})")
        if transform:
            content = f'<g transform="{" ".join(transform)}">{content}</g>'
        return content

    def convert(self, source_path):
        root = ET.parse(source_path).getroot()
        width = root.attrib.get(A + "viewportWidth", "48")
        height = root.attrib.get(A + "viewportHeight", "48")
        self.vw, self.vh = float(width), float(height)
        body = []
        for child in root:
            tag = child.tag.split("}")[-1]
            if tag == "path":
                body.append(self.path(child))
            elif tag == "group":
                body.append(self.group(child))
        svg = (
            f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {fmt(self.vw)} {fmt(self.vh)}" '
            f'width="{fmt(self.vw)}" height="{fmt(self.vh)}" aria-hidden="true">'
        )
        if self.defs:
            svg += "<defs>" + "".join(self.defs) + "</defs>"
        svg += "".join(body) + "</svg>\n"
        return svg


def main():
    if len(sys.argv) < 2:
        print(__doc__)
        return 1
    root = os.path.abspath(sys.argv[1])
    src_dir = os.path.join(root, "app", "src", "main", "res", "drawable")
    out_dir = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", "client", "src", "renderer", "weather"))
    os.makedirs(out_dir, exist_ok=True)
    for name in ICONS:
        source = os.path.join(src_dir, name + ".xml")
        if not os.path.exists(source):
            print("missing:", source)
            continue
        converter = Converter(48, 48)
        svg = converter.convert(source)
        with open(os.path.join(out_dir, name + ".svg"), "w", encoding="utf-8") as handle:
            handle.write(svg)
        for warning in converter.warnings:
            print(f"{name}: {warning}")
    print(f"wrote {len(ICONS)} icons to {out_dir}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

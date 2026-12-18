"""Regenerate the AOSP PIN-shape data used by client/src/renderer/pin-shapes.js.

Point this at a LineageOS lineage-22.2 checkout, e.g.
    python tools/ui/reference/gen_pin_shapes.py D:\\Dev\\lineage-frameworks-base-ref
or set ILOCK_LINEAGE_DIR. The source files are:
    packages/SystemUI/res/drawable/pin_dot_shape_{1..6}_avd.xml
    packages/SystemUI/res/drawable/pin_dot_delete_avd.xml
"""
import json
import os
import re
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

repo_root = Path(__file__).resolve().parents[3]
lineage = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(
    os.environ.get("ILOCK_LINEAGE_DIR", repo_root.parent / "lineage-frameworks-base-ref")
)
base = str(lineage / "packages" / "SystemUI" / "res" / "drawable")
A = '{http://schemas.android.com/apk/res/android}'
def short(tag): return tag.split('}')[-1]
def fnum(v, default=0.0):
    if v is None: return default
    try: return float(v)
    except: return default
def clean_path(d):
    d = (d or '').strip()
    d = re.sub(r'\s+', ' ', d)
    d = d.replace(' ,', ',').replace(', ', ',')
    if d.endswith('c'): d = d[:-1].rstrip()
    if d.endswith('z'): d = d  # keep
    return d
def parse_interp(elem):
    if elem is None: return None
    pd = elem.attrib.get(A+'pathData')
    if not pd: return None
    nums = [float(x) for x in re.findall(r'-?\d+(?:\.\d+)?', pd)]
    # M x y c x1 y1 x2 y2 x y => control points 1,2 and end
    if len(nums) >= 8:
        x1,y1,x2,y2 = nums[2],nums[3],nums[4],nums[5]
        return f'cubic-bezier({x1:g}, {y1:g}, {x2:g}, {y2:g})'
    return None
def parse_avd(path):
    root = ET.parse(path).getroot()
    vec = None
    # animated-vector with aapt:attr drawable vector
    for elem in root.iter():
        if short(elem.tag) == 'vector':
            vec = elem; break
    groups = []
    if vec is not None:
        for g in vec.findall('./group'):
            gname = g.attrib.get(A+'name')
            if not gname or gname == 'time_group': continue
            for sub in g:
                if short(sub.tag) == 'group':
                    sgname = sub.attrib.get(A+'name')
                    p = sub.find('./path')
                    if p is None: continue
                    groups.append({
                        'name': sgname,
                        'tx': fnum(sub.attrib.get(A+'translateX')),
                        'ty': fnum(sub.attrib.get(A+'translateY')),
                        'px': fnum(sub.attrib.get(A+'pivotX')),
                        'py': fnum(sub.attrib.get(A+'pivotY')),
                        'rotation': fnum(sub.attrib.get(A+'rotation')),
                        'scaleX': fnum(sub.attrib.get(A+'scaleX'), 1.0),
                        'scaleY': fnum(sub.attrib.get(A+'scaleY'), 1.0),
                        'path': {
                            'name': p.attrib.get(A+'name'),
                            'data': clean_path(p.attrib.get(A+'pathData')),
                            'fill': p.attrib.get(A+'fillColor'),
                            'fillAlpha': fnum(p.attrib.get(A+'fillAlpha'), 1.0),
                            'stroke': p.attrib.get(A+'strokeColor'),
                            'strokeWidth': fnum(p.attrib.get(A+'strokeWidth'), 0.0),
                            'fillType': p.attrib.get(A+'fillType') or 'nonZero',
                        }
                    })
    names = set()
    for g in groups:
        names.add(g['name']); names.add(g['path']['name'])
    anims = []
    for target in root.findall('./target'):
        tname = target.attrib.get(A+'name')
        if tname not in names: continue
        for anim in target.iter():
            if short(anim.tag) != 'objectAnimator': continue
            prop = anim.attrib.get(A+'propertyName')
            if prop not in ('pathData','scaleX','scaleY','fillAlpha'): continue
            start = int(float(anim.attrib.get(A+'startOffset') or 0))
            dur = int(float(anim.attrib.get(A+'duration') or 0))
            vfrom = anim.attrib.get(A+'valueFrom')
            vto = anim.attrib.get(A+'valueTo')
            if prop == 'pathData':
                vfrom = clean_path(vfrom); vto = clean_path(vto)
            else:
                vfrom = float(vfrom); vto = float(vto)
            interp_elem = anim.find('./aapt:attr[@name="android:interpolator"]/pathInterpolator', {'aapt':'http://schemas.android.com/aapt'})
            easing = parse_interp(interp_elem) or 'cubic-bezier(0.4, 0, 0.2, 1)'
            anims.append({'target': tname, 'property': prop, 'start': start, 'duration': dur, 'from': vfrom, 'to': vto, 'easing': easing})
    return {'groups': groups, 'anims': anims}
shapes = [parse_avd(os.path.join(base, f'pin_dot_shape_{i}_avd.xml')) for i in range(1,7)]
delete = parse_avd(os.path.join(base, 'pin_dot_delete_avd.xml'))
data = {'shapes': shapes, 'delete': delete}
header = (
    "/* Generated from LineageOS lineage-22.2 SystemUI drawables:\n"
    " *   pin_dot_shape_1_avd.xml .. pin_dot_shape_6_avd.xml, pin_dot_delete_avd.xml\n"
    " * The groups/metrics are kept exactly as AOSP's AnimatedVectorDrawable data.\n"
    " * Regenerate with tools/ui/reference/gen_pin_shapes.py when updating the reference. */\n"
)
out = header + 'window.ILOCK_PIN_AVDS = ' + json.dumps(data, ensure_ascii=False, separators=(',', ':')) + ';\n'
out_path = repo_root / 'client' / 'src' / 'renderer' / 'pin-shapes-data.js'
with open(out_path, 'w', encoding='utf-8') as f:
    f.write(out)
print('wrote', out_path, len(out), 'bytes')
for idx, s in enumerate(shapes, 1):
    print('shape', idx, [(g['name'], g['scaleX'], g['scaleY'], g['tx'], g['ty'], g['px'], g['py']) for g in s['groups']], 'anims', len(s['anims']))
print('delete', [(g['name'], g['scaleX'], g['scaleY']) for g in delete['groups']], 'anims', len(delete['anims']))

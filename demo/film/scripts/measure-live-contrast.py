#!/usr/bin/env python3
"""Compare the exact same frame with and without the G2 layer (sRGB)."""
import json
import math
from pathlib import Path
import subprocess
import sys

LUT = [(v/255/12.92 if v/255 <= .04045 else ((v/255+.055)/1.055)**2.4)
       for v in range(256)]


def rgb(path):
    return subprocess.check_output(
        ['ffmpeg', '-v', 'error', '-i', path, '-frames:v', '1', '-pix_fmt',
         'rgb24', '-f', 'rawvideo', '-'])


def luminance(buf, i):
    return .2126*LUT[buf[i]] + .7152*LUT[buf[i+1]] + .0722*LUT[buf[i+2]]


rows = []
for case in json.loads(Path(sys.argv[1]).read_text()):
    w, h = case['w'], case['h']
    a, b = rgb(case['file']), rgb(case['backdrop'])
    assert len(a) == len(b) == w*h*3
    q = case['bounds']
    x0, x1 = math.ceil(q['x']*w/1920), math.floor((q['x']+q['w'])*w/1920)
    y0, y1 = math.ceil(q['y']*h/1080), math.floor((q['y']+q['h'])*h/1080)
    threshold = .48 if w >= 1280 else .26
    samples = []
    for y in range(y0, y1):
        for x in range(x0, x1):
            i = (y*w+x)*3
            # Screen blend: delta / (255 - background) estimates green stroke
            # coverage. Keep strong strokes at each resolution, not dim copy
            # or antialias fringe. Foreground is the measured composite.
            if a[i+1]-b[i+1] >= max(9, threshold*(255-b[i+1])):
                ybg = luminance(b, i)
                ratio = (luminance(a, i)+.05)/(ybg+.05)
                samples.append((ybg, ratio))
    assert samples, f'no strokes for {case["shot"]} at {case["size"]}'
    samples.sort(reverse=True)
    edge = samples[:max(1, len(samples)//100)]
    result = {k: case[k] for k in ['shot', 'look', 'size']}
    result.update({
        'strokePixels': len(samples),
        'peakBackdropRelativeLuminance': round(edge[0][0], 4),
        'ratioAtPeakBackdrop': round(edge[0][1], 2),
        'minRatioBrightestOnePercent': round(min(x[1] for x in edge), 2),
    })
    rows.append(result)

Path(sys.argv[2]).write_text(json.dumps(rows, indent=2)+'\n')
for look in ('before','after'):
    for size in ('1080p','720p','390w','844w-landscape'):
        group = [r for r in rows if r['look']==look and r['size']==size]
        print(look, size, 'worst ratio at peak brightness', min(r['ratioAtPeakBackdrop'] for r in group))

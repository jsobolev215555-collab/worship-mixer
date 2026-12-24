#!/usr/bin/env python3
"""Print a QR code as SVG for the given text."""
import sys

import qrcode
import qrcode.image.svg

text = sys.argv[1] if len(sys.argv) > 1 else ''
if not text:
    sys.exit(1)

image = qrcode.make(text, image_factory=qrcode.image.svg.SvgPathImage, box_size=12, border=2)
image.save(sys.stdout.buffer)

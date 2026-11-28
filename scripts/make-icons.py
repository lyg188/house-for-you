#!/usr/bin/env python3
"""Draw the 房找人 home-screen icons. No third-party packages."""
import struct
import zlib
from pathlib import Path

NAVY = (26, 54, 93, 255)
ORANGE = (237, 137, 54, 255)
WHITE = (255, 255, 255, 255)


def png(width, height, pixel):
    def chunk(tag, data):
        return struct.pack('>I', len(data)) + tag + data + struct.pack('>I', zlib.crc32(tag + data) & 0xFFFFFFFF)

    raw = bytearray()
    for y in range(height):
        raw.append(0)
        for x in range(width):
            raw.extend(pixel(x, y, width, height))
    return b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', width, height, 8, 6, 0, 0, 0)) + chunk(b'IDAT', zlib.compress(bytes(raw), 9)) + chunk(b'IEND', b'')


def house(x, y, width, height):
    nx = (x + 0.5) / width
    ny = (y + 0.5) / height
    # Roof
    if 0.28 <= ny <= 0.48:
        half = (ny - 0.28) / 0.20 * 0.22
        if abs(nx - 0.5) <= half + 0.02:
            return WHITE
    # Body
    if 0.46 <= ny <= 0.74 and 0.32 <= nx <= 0.68:
        # Door
        if 0.58 <= ny <= 0.74 and 0.45 <= nx <= 0.55:
            return ORANGE
        return WHITE
    return NAVY


out = Path(__file__).resolve().parents[1] / 'icons'
out.mkdir(exist_ok=True)
(out / 'icon-192.png').write_bytes(png(192, 192, house))
(out / 'icon-512.png').write_bytes(png(512, 512, house))
(out / 'icon-maskable-512.png').write_bytes(png(512, 512, house))
(out / 'apple-touch-icon.png').write_bytes(png(180, 180, house))
print('icons ok')

#!/usr/bin/env python3
"""Generate authentic MOSS 550W geometric icons (PNG, ICO, ICNS) with pure Python stdlib.

Zero external dependencies: relies solely on math, pathlib, struct, and zlib.
Outputs into desktop-shell/src-tauri/icons/:
  - 32x32.png
  - 128x128.png
  - 128x128@2x.png (256x256)
  - icon.png (512x512)
  - icon.ico (16, 32, 48 BMP DIB + 256 PNG)
  - icon.icns (icp4/icp5/icp6/ic07/ic08/ic09 PNG chunks)
"""

from __future__ import annotations

import math
import struct
import zlib
from pathlib import Path

# Wandering Earth 550W Palette
BG_COLOR = (1, 3, 5)          # #010305 pure obsidian black
HOUSING_COLOR = (26, 37, 48)  # #1a2530 subtle machined bezel
RED_CORE = (255, 59, 48)      # #ff3b30 razor-sharp 550W iris red
RED_DEEP = (165, 22, 16)      # #a51610 inner optical crimson ring
APERTURE_BG = (3, 5, 8)       # #030508 deep optical center
GLINT_WHITE = (244, 248, 252) # #f4f8fc crisp inner lens glint
CYAN_TICK = (0, 212, 255)     # #00d4ff 1px tactical FUI corner ticks


def _clamp01(value: float) -> float:
    if value <= 0.0:
        return 0.0
    if value >= 1.0:
        return 1.0
    return value


def _blend(dst: tuple[float, float, float], src: tuple[int, int, int], alpha: float) -> tuple[float, float, float]:
    a = _clamp01(alpha)
    inv = 1.0 - a
    return (
        dst[0] * inv + src[0] * a,
        dst[1] * inv + src[1] * a,
        dst[2] * inv + src[2] * a,
    )


def render_550w_rgba(size: int) -> bytes:
    """Render a size x size RGBA8888 buffer of the MOSS 550W optical iris emblem."""
    buf = bytearray(size * size * 4)
    half = (size - 1) * 0.5
    inv_r = 1.0 / max(half, 1.0)
    aa = 1.35 * inv_r  # 1-pixel analytic anti-aliasing width in normalized [-1, 1] coords

    # Corner tick parameters (exact 1px or scaled cleanly for high-DPI)
    tick_thickness = 1 if size <= 64 else (2 if size <= 192 else (3 if size <= 320 else 5))
    tick_inset = max(1, size // 16)
    tick_len = max(3, size // 6)

    # Glint centers in normalized coordinates
    glint_x, glint_y, glint_r = -0.14, -0.14, 0.095
    sub_glint_x, sub_glint_y, sub_glint_r = 0.12, 0.13, 0.042

    bg_f = (float(BG_COLOR[0]), float(BG_COLOR[1]), float(BG_COLOR[2]))

    idx = 0
    for y in range(size):
        ny = (y - half) * inv_r
        ny2 = ny * ny
        in_top_h = tick_inset <= y < tick_inset + tick_thickness
        in_bot_h = size - tick_inset - tick_thickness <= y < size - tick_inset
        in_top_v = tick_inset <= y < tick_inset + tick_len
        in_bot_v = size - tick_inset - tick_len <= y < size - tick_inset

        for x in range(size):
            nx = (x - half) * inv_r
            r = math.sqrt(nx * nx + ny2)

            col = bg_f

            # 1. Outer machined bezel ring (0.64 .. 0.72)
            bezel_outer = _clamp01((0.72 - r) / aa)
            bezel_inner = _clamp01((0.635 - r) / aa)
            bezel_a = bezel_outer - bezel_inner
            if bezel_a > 0.0:
                col = _blend(col, HOUSING_COLOR, bezel_a * 0.9)

            # 2. Deep optical chamber fill (<= 0.635)
            if bezel_inner > 0.0:
                col = _blend(col, APERTURE_BG, bezel_inner)

            # 3. Primary razor-sharp 550W red iris ring (0.37 .. 0.56)
            iris_outer = _clamp01((0.56 - r) / aa)
            iris_inner = _clamp01((0.37 - r) / aa)
            iris_a = iris_outer - iris_inner
            if iris_a > 0.0:
                col = _blend(col, RED_CORE, iris_a)

            # 4. Crisp inner crimson optical ring (0.28 .. 0.34)
            ring2_outer = _clamp01((0.34 - r) / aa)
            ring2_inner = _clamp01((0.285 - r) / aa)
            ring2_a = ring2_outer - ring2_inner
            if ring2_a > 0.0:
                col = _blend(col, RED_DEEP, ring2_a * 0.85)

            # 5. Subtle red core pinpoint center (<= 0.09)
            core_a = _clamp01((0.085 - r) / aa)
            if core_a > 0.0:
                col = _blend(col, RED_CORE, core_a * 0.45)

            # 6. Primary white lens glint (upper-left optical reflection)
            gx = nx - glint_x
            gy = ny - glint_y
            gr = math.sqrt(gx * gx + gy * gy)
            glint_a = _clamp01((glint_r - gr) / aa)
            if glint_a > 0.0:
                col = _blend(col, GLINT_WHITE, glint_a * 0.95)

            # 7. Secondary faint reflection (lower-right)
            sx = nx - sub_glint_x
            sy = ny - sub_glint_y
            sr = math.sqrt(sx * sx + sy * sy)
            sub_a = _clamp01((sub_glint_r - sr) / aa)
            if sub_a > 0.0:
                col = _blend(col, RED_CORE, sub_a * 0.55)

            # 8. Crisp 1px cyan FUI corner L-ticks
            in_left_v = tick_inset <= x < tick_inset + tick_thickness
            in_right_v = size - tick_inset - tick_thickness <= x < size - tick_inset
            in_left_h = tick_inset <= x < tick_inset + tick_len
            in_right_h = size - tick_inset - tick_len <= x < size - tick_inset

            is_corner_tick = (
                (in_top_h and (in_left_h or in_right_h))
                or (in_bot_h and (in_left_h or in_right_h))
                or (in_left_v and (in_top_v or in_bot_v))
                or (in_right_v and (in_top_v or in_bot_v))
            )
            if is_corner_tick:
                col = _blend(col, CYAN_TICK, 0.88)

            buf[idx] = int(col[0] + 0.5)
            buf[idx + 1] = int(col[1] + 0.5)
            buf[idx + 2] = int(col[2] + 0.5)
            buf[idx + 3] = 255
            idx += 4

    return bytes(buf)


def _png_chunk(chunk_type: bytes, data: bytes) -> bytes:
    crc = zlib.crc32(chunk_type + data) & 0xFFFFFFFF
    return struct.pack(">I", len(data)) + chunk_type + data + struct.pack(">I", crc)


def encode_png(size: int, rgba: bytes) -> bytes:
    """Encode an RGBA8888 square buffer as a valid PNG byte stream."""
    signature = b"\x89PNG\r\n\x1a\n"
    ihdr = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)  # 8-bit RGBA
    stride = size * 4
    raw_scanlines = bytearray()
    for y in range(size):
        raw_scanlines.append(0)  # Filter type 0 (None)
        start = y * stride
        raw_scanlines.extend(rgba[start : start + stride])
    compressed = zlib.compress(bytes(raw_scanlines), level=9)
    return (
        signature
        + _png_chunk(b"IHDR", ihdr)
        + _png_chunk(b"IDAT", compressed)
        + _png_chunk(b"IEND", b"")
    )


def _encode_ico_bmp_dib(size: int, rgba: bytes) -> bytes:
    """Encode a 32-bit BGRA bottom-up BMP DIB + 1-bit AND mask for Windows ICO."""
    # BITMAPINFOHEADER: height is doubled (XOR color bitmap + AND transparency mask).
    header = struct.pack(
        "<IIIHHIIIIII",
        40,              # biSize
        size,            # biWidth
        size * 2,        # biHeight (XOR + AND)
        1,               # biPlanes
        32,              # biBitCount (BGRA)
        0,               # biCompression (BI_RGB)
        size * size * 4, # biSizeImage
        0,
        0,
        0,
        0,
    )
    xor_rows = bytearray()
    for y in range(size - 1, -1, -1):
        row_start = y * size * 4
        for x in range(size):
            p = row_start + x * 4
            r, g, b, a = rgba[p], rgba[p + 1], rgba[p + 2], rgba[p + 3]
            xor_rows.extend((b, g, r, a))

    # 1-bit AND mask, rows padded to 32-bit (4-byte) boundary, all 0 (opaque).
    mask_row_bytes = ((size + 31) // 32) * 4
    and_mask = bytes(mask_row_bytes * size)
    return header + bytes(xor_rows) + and_mask


def encode_ico(entries: list[tuple[int, bytes, bytes]]) -> bytes:
    """Encode a multi-resolution Windows ICO (BMP DIB for <= 48px, PNG for 256px).

    entries: list of (size, rgba_bytes, png_bytes)
    """
    count = len(entries)
    ico_header = struct.pack("<HHH", 0, 1, count)
    payloads: list[tuple[int, bytes]] = []
    for size, rgba, png_data in entries:
        if size >= 256:
            payloads.append((size, png_data))
        else:
            payloads.append((size, _encode_ico_bmp_dib(size, rgba)))

    dir_entries = bytearray()
    offset = 6 + 16 * count
    for size, data in payloads:
        dim = 0 if size >= 256 else size
        dir_entries.extend(
            struct.pack(
                "<BBBBHHII",
                dim,        # bWidth (0 means 256)
                dim,        # bHeight (0 means 256)
                0,          # bColorCount
                0,          # bReserved
                1,          # wPlanes
                32,         # wBitCount
                len(data),  # dwBytesInRes
                offset,     # dwImageOffset
            )
        )
        offset += len(data)

    return ico_header + bytes(dir_entries) + b"".join(data for _, data in payloads)


def encode_icns(png_by_size: dict[int, bytes]) -> bytes:
    """Encode a valid Apple ICNS container using standard PNG icon chunks."""
    chunk_map = [
        (16, b"icp4"),
        (32, b"icp5"),
        (64, b"icp6"),
        (128, b"ic07"),
        (256, b"ic08"),
        (512, b"ic09"),
    ]
    body = bytearray()
    for size, chunk_type in chunk_map:
        png_data = png_by_size[size]
        body.extend(chunk_type)
        body.extend(struct.pack(">I", 8 + len(png_data)))
        body.extend(png_data)

    total_len = 8 + len(body)
    return b"icns" + struct.pack(">I", total_len) + bytes(body)


def generate_all(output_dir: Path) -> dict[str, Path]:
    output_dir.mkdir(parents=True, exist_ok=True)
    sizes = (16, 32, 48, 64, 128, 256, 512)
    rgba_by_size: dict[int, bytes] = {}
    png_by_size: dict[int, bytes] = {}

    for sz in sizes:
        rgba = render_550w_rgba(sz)
        rgba_by_size[sz] = rgba
        png_by_size[sz] = encode_png(sz, rgba)

    outputs = {
        "32x32.png": output_dir / "32x32.png",
        "128x128.png": output_dir / "128x128.png",
        "128x128@2x.png": output_dir / "128x128@2x.png",
        "icon.png": output_dir / "icon.png",
        "icon.ico": output_dir / "icon.ico",
        "icon.icns": output_dir / "icon.icns",
    }

    outputs["32x32.png"].write_bytes(png_by_size[32])
    outputs["128x128.png"].write_bytes(png_by_size[128])
    outputs["128x128@2x.png"].write_bytes(png_by_size[256])
    outputs["icon.png"].write_bytes(png_by_size[512])

    ico_entries = [(sz, rgba_by_size[sz], png_by_size[sz]) for sz in (16, 32, 48, 256)]
    outputs["icon.ico"].write_bytes(encode_ico(ico_entries))
    outputs["icon.icns"].write_bytes(encode_icns(png_by_size))

    return outputs


def main() -> None:
    repo_shell = Path(__file__).resolve().parent.parent
    icons_dir = repo_shell / "src-tauri" / "icons"
    outputs = generate_all(icons_dir)
    for name, path in outputs.items():
        print(f"generated {name}: {path.stat().st_size} bytes -> {path}")


if __name__ == "__main__":
    main()

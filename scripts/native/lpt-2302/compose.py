"""Side-by-side of a native crop and a mockup crop: `python3 compose.py NATIVE MOCKUP_RAW MOCKUP_OUT SIDE_BY_SIDE`.

The mockup raw screenshot is padded (white, top left) or cut to the native crop's size and saved as MOCKUP_OUT; NATIVE | MOCKUP_OUT
with a 12 px grey gutter is saved as SIDE_BY_SIDE. Prints the native size as `W H`.
"""
import sys

from PIL import Image

native_path, raw_path, mockup_out, side_by_side = sys.argv[1:5]
native = Image.open(native_path).convert("RGB")
raw = Image.open(raw_path).convert("RGB")
mockup = Image.new("RGB", native.size, "white")
mockup.paste(raw.crop((0, 0, min(raw.width, native.width), min(raw.height, native.height))), (0, 0))
mockup.save(mockup_out)
sheet = Image.new("RGB", (native.width * 2 + 12, native.height), (136, 136, 136))
sheet.paste(native, (0, 0))
sheet.paste(mockup, (native.width + 12, 0))
sheet.save(side_by_side)
print(native.width, native.height)

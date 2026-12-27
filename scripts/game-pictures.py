"""Regenerate the page's pictures from the installed client: every breeding colour, and the icons.

    pip install UnityPy
    python scripts/game-pictures.py "<...>/dofus/Dofus_Data/StreamingAssets"

Reads files only. Run it again after a client patch that adds colours, or to add an icon to ICONS.
The artwork is Ankama's.
"""

import re
import sys
from pathlib import Path

import UnityPy
from PIL import Image

UnityPy.config.FALLBACK_UNITY_VERSION = "6000.3.16f1"
ASSETS = Path(sys.argv[1])
ROOT = Path(__file__).resolve().parent.parent
MOUNTS = ROOT / "web/public/mounts"
ICONS_DIR = ROOT / "web/src/icons"
MOUNT_PX = 160
ICONS = """bellOn chest circleTick cog cross dragoturkey experience flask folder heart kamas minus net
page pause play plus rhineetle rotate seemyool send shutDown success thunder tick triangleWarning
water""".split()


def sprites(bundle, prefix):
    """The sprites of a bundle whose path starts so, by file name."""
    for path, obj in UnityPy.load(str(ASSETS / bundle)).container.items():
        if path.lower().startswith(prefix.lower()) and obj.type.name == "Sprite":
            yield Path(path).stem, obj


def squared(image):
    """Some sprites are cut close to the drawing: back to a square, not stretched."""
    side = max(image.size)
    square = Image.new("RGBA", (side, side))
    square.paste(image, ((side - image.width) // 2, (side - image.height) // 2))
    return square


def colour_ids():
    source = (ROOT / "packages/protocol/src/colors.ts").read_text("utf-8")
    return {int(n) for n in re.findall(r"^  (\d+):", source, re.M)}


def mounts():
    wanted = colour_ids()
    MOUNTS.mkdir(parents=True, exist_ok=True)
    for name, obj in sprites(
        "Content/Picto/UI/mount_assets_.bundle", "Assets/BuiltAssets/mounts/big/"
    ):
        if name.isdigit() and int(name) in wanted:
            image = squared(obj.read().image).resize((MOUNT_PX, MOUNT_PX), Image.LANCZOS)
            image.save(MOUNTS / f"{name}.webp", quality=80)
            wanted.remove(int(name))
    return wanted


def icons():
    wanted = {name.lower(): name for name in ICONS}
    ICONS_DIR.mkdir(parents=True, exist_ok=True)
    for name, obj in sprites(
        "aa/StandaloneWindows64/icons_assets_2x.bundle", "Assets/UI/Themes/Figma/icons/2x/normal/"
    ):
        if name.lower() in wanted:
            image = squared(obj.read().image)
            image.save(ICONS_DIR / f"{wanted.pop(name.lower())}.webp", lossless=True)
    return set(wanted.values())


missing = mounts() | icons()
if missing:
    sys.exit(f"not in the client: {sorted(map(str, missing))}")

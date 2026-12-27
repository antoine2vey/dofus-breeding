"""Regenerate the page's pictures from the installed client: every breeding colour, the icons, and the
colour pictures of the timeline's steps.

    pip install UnityPy
    python scripts/game-pictures.py "<...>/dofus/Dofus_Data/StreamingAssets"

Reads files only. Run it again after a client patch that adds colours, or to add an icon to ICONS or a
step to STEPS.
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
STEPS_DIR = ROOT / "web/src/steps"
MOUNT_PX = 160
STEP_PX = 184
ICONS = """bellOn chest circleTick cog cross dragoturkey experience flask folder heart kamas minus net
page pause play plus rhineetle rotate seemyool send shutDown success thunder tick triangleWarning
water""".split()
UI = "aa/StandaloneWindows64/uiassets_assets_.bundle"
UI_2X = "aa/StandaloneWindows64/uiassets_assets_2x.bundle"
ITEMS = "Content/Picto/Items/item_assets_2x.bundle"
EMOTES = "Content/Picto/UI/emote_assets_2x.bundle"
# Our name of the picture: its bundle, and the end of its path in it.
STEPS = {
    "endurance": (ITEMS, "/93072"),
    "maturite": (ITEMS, "/93017"),
    "serenite": (UI, "/emoteHappy"),
    "amour": (ITEMS, "/93176"),
    "pret": (UI, "/eggBroken"),
    "croisements": (UI_2X, "breeding/2x/mating"),
    "clonages": (UI_2X, "breeding/2x/cloning"),
    "montures": (UI_2X, "menuIcons/2x/paddock"),
    "recharge": (ITEMS, "/93173"),
    "achat": (ITEMS, "/100056"),
    "fabrication": (EMOTES, "/150"),
    "pause": (EMOTES, "/41"),
    "retour": (ITEMS, "/12017"),
    "recap": (ITEMS, "/24065"),
    "capture": (ITEMS, "/99005"),
    "coupe": (EMOTES, "/21"),
}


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


def heart(crossing):
    """The heart between the two mounts of that picture, alone: it is the only red there."""
    image = crossing.crop((30, 10, 84, 56))
    for x in range(image.width):
        for y in range(image.height):
            red, green, _, alpha = image.getpixel((x, y))
            if alpha < 128 or red - green < 40:
                image.putpixel((x, y), (0, 0, 0, 0))
    squared(image.crop(image.getbbox())).save(STEPS_DIR / "coeur.webp", quality=90)


def steps():
    STEPS_DIR.mkdir(parents=True, exist_ok=True)
    wanted = dict(STEPS)
    for bundle in {bundle for bundle, _ in STEPS.values()}:
        ends = {end.lower(): name for name, (b, end) in STEPS.items() if b == bundle}
        for path, obj in UnityPy.load(str(ASSETS / bundle)).container.items():
            path = "/" + path.lower().rsplit(".", 1)[0]
            name = next((n for end, n in ends.items() if path.endswith(end)), None)
            if obj.type.name != "Sprite" or name not in wanted:
                continue
            image = obj.read().image.convert("RGBA")
            image = squared(image.crop(image.getbbox()))
            if name == "croisements":
                heart(image)
            if image.width > STEP_PX:
                image = image.resize((STEP_PX, STEP_PX), Image.LANCZOS)
            image.save(STEPS_DIR / f"{name}.webp", quality=88)
            del wanted[name]
    return set(wanted)


missing = mounts() | icons() | steps()
if missing:
    sys.exit(f"not in the client: {sorted(map(str, missing))}")

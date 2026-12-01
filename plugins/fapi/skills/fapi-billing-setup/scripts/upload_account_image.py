import argparse
import base64
import io
import json
import os
from contextlib import closing
from http.client import HTTPException, HTTPSConnection
from urllib.request import urlopen

from PIL import Image, ImageOps

IMAGE_SIZES = {"logo": (625, 175), "signature": (350, 350)}
MAX_SOURCE_BYTES = 20 * 1024 * 1024
MAX_PIXELS = 16_000_000
MAX_PNG_BYTES = 500 * 1024


def prepare_account_image(kind: str, source: str) -> dict[str, str]:
    if source.startswith(("https://", "http://")):
        with urlopen(source, timeout=30) as response:
            original = response.read(MAX_SOURCE_BYTES + 1)
    else:
        with open(source, "rb") as file:
            original = file.read(MAX_SOURCE_BYTES + 1)

    if len(original) > MAX_SOURCE_BYTES:
        raise ValueError("The source image must be at most 20 MiB.")

    with Image.open(io.BytesIO(original)) as source_image:
        if source_image.width * source_image.height > MAX_PIXELS:
            raise ValueError("The source image must have at most 16 million pixels.")
        image = ImageOps.exif_transpose(source_image).convert("RGBA")
        image.thumbnail(IMAGE_SIZES[kind], Image.Resampling.LANCZOS)
        png = io.BytesIO()
        image.save(png, format="PNG", optimize=True)

    if png.tell() > MAX_PNG_BYTES:
        raise ValueError("The PNG must be at most 500 KiB.")

    return {"data": base64.b64encode(png.getvalue()).decode("ascii")}


def upload_account_image(kind: str, source: str) -> dict[str, int | bool]:
    username = os.environ.get("FAPI_USERNAME")
    api_key = os.environ.get("FAPI_API_KEY")
    if not username or not api_key:
        raise ValueError("Use the authenticated MCP client or configure FAPI API credentials in the environment.")

    payload = prepare_account_image(kind, source)
    credentials = base64.b64encode(f"{username}:{api_key}".encode()).decode("ascii")
    path = "/logos/" if kind == "logo" else "/signatures/"

    with closing(HTTPSConnection("api.fapi.cz", timeout=30)) as connection:
        connection.request("POST", path, json.dumps(payload), {
            "Accept": "application/json",
            "Authorization": f"Basic {credentials}",
            "Content-Type": "application/json",
        })
        with connection.getresponse() as response:
            if response.status != 201:
                raise ValueError(f"FAPI returned HTTP {response.status} for the image upload.")
            result = json.load(response)

    if (
        not isinstance(result, dict)
        or type(result.get("id")) is not int
        or result["id"] < 1
        or type(result.get("is_default")) is not bool
    ):
        raise ValueError("FAPI returned an unexpected upload result.")

    return {"id": result["id"], "is_default": result["is_default"]}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Upload a logo or signature to FAPI as a Base64 PNG.")
    parser.add_argument("kind", choices=IMAGE_SIZES)
    parser.add_argument("source", help="Attached image path or direct image URL")
    arguments = parser.parse_args()
    try:
        print(json.dumps(upload_account_image(arguments.kind, arguments.source)))
    except (OSError, HTTPException, ValueError, Image.DecompressionBombError) as error:
        parser.exit(1, f"{error}\n")

import cloudinary
import cloudinary.uploader
import base64
import io
import asyncio
from fastapi import HTTPException, UploadFile
from ..config import settings


def configure_cloudinary():
    if settings.CLOUDINARY_CLOUD_NAME:
        cloudinary.config(
            cloud_name=settings.CLOUDINARY_CLOUD_NAME,
            api_key=settings.CLOUDINARY_API_KEY,
            api_secret=settings.CLOUDINARY_API_SECRET,
            secure=True
        )


async def upload_image_base64(base64_data: str, folder: str = "baangs") -> str:
    """
    Upload a base64 image to Cloudinary and return the URL.
    If Cloudinary is not configured, returns the base64 string as-is.
    """
    if not settings.CLOUDINARY_CLOUD_NAME:
        return base64_data  # fallback: store base64
    configure_cloudinary()

    # Strip data URL prefix if present
    if "," in base64_data:
        base64_data = base64_data.split(",")[1]

    result = await asyncio.to_thread(
        cloudinary.uploader.upload,
        f"data:image/jpeg;base64,{base64_data}",
        folder=folder,
        resource_type="image",
    )
    return result["secure_url"]


async def read_image_upload(file: UploadFile) -> bytes:
    signatures = {"image/jpeg": b"\xff\xd8\xff", "image/png": b"\x89PNG\r\n\x1a\n"}
    signature = signatures.get(file.content_type)
    if not signature or not (file.filename or "").lower().endswith((".jpg", ".jpeg", ".png")):
        raise HTTPException(status_code=400, detail="Only JPG and PNG files are allowed")
    contents = await file.read(5 * 1024 * 1024 + 1)
    if len(contents) > 5 * 1024 * 1024:
        raise HTTPException(status_code=413, detail="Image must be 5 MB or smaller")
    if not contents.startswith(signature):
        raise HTTPException(status_code=400, detail="Image does not match its declared type")
    return contents


async def upload_image_bytes(image_bytes: bytes, folder: str = "baangs") -> str:
    """Upload raw image bytes to Cloudinary."""
    if not settings.CLOUDINARY_CLOUD_NAME:
        encoded = base64.b64encode(image_bytes).decode()
        return f"data:image/jpeg;base64,{encoded}"
    configure_cloudinary()
    result = await asyncio.to_thread(
        cloudinary.uploader.upload,
        image_bytes,
        folder=folder,
        resource_type="image",
    )
    return result["secure_url"]

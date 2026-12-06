import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import bcrypt
import pytest
from fastapi import HTTPException

from app.auth.utils import hash_password, verify_password
from app.utils.cloudinary_helper import read_image_upload
from app.utils.rate_limit import enforce_rate_limit


def test_argon2id_and_legacy_bcrypt():
    password = "fixture password only"
    hashed = hash_password(password)
    assert hashed.startswith("$argon2id$")
    assert verify_password(password, hashed)
    assert not verify_password("wrong", hashed)
    legacy = bcrypt.hashpw(password.encode(), bcrypt.gensalt()).decode()
    assert verify_password(password, legacy)


def test_account_limit_is_shared_across_ips(monkeypatch):
    monkeypatch.setattr("app.utils.rate_limit.time.time", lambda: 9000)
    write = AsyncMock(side_effect=[{"count": 5}, {"count": 6}])
    db = SimpleNamespace(rate_limits=SimpleNamespace(find_one_and_update=write))
    for ip in ("192.0.2.1", "192.0.2.2"):
        request = SimpleNamespace(client=SimpleNamespace(host=ip))
        call = enforce_rate_limit(db, request, "login-user", 5, 900, "fixture", per_ip=False)
        if ip.endswith(".1"):
            asyncio.run(call)
        else:
            with pytest.raises(HTTPException) as denied:
                asyncio.run(call)
            assert denied.value.status_code == 429
    assert write.call_args_list[0].args[0] == write.call_args_list[1].args[0]


@pytest.mark.parametrize("filename,content", [("invoice.php", b"\xff\xd8\xff"), ("invoice.jpg", b"not an image")])
def test_upload_rejects_wrong_extension_or_signature(filename, content):
    upload = SimpleNamespace(filename=filename, content_type="image/jpeg", read=AsyncMock(return_value=content))
    with pytest.raises(HTTPException) as denied:
        asyncio.run(read_image_upload(upload))
    assert denied.value.status_code == 400

import bcrypt
from argon2 import PasswordHasher
from argon2.exceptions import VerificationError
from datetime import datetime, timedelta
from typing import Optional
from jose import JWTError, jwt
from fastapi import Depends, HTTPException, status
from fastapi.security import HTTPBearer, HTTPAuthorizationCredentials
from ..config import settings
from ..database import get_db

bearer_scheme = HTTPBearer()
password_hasher = PasswordHasher()

def hash_password(password: str) -> str:
    return password_hasher.hash(password)

def verify_password(plain: str, hashed: str) -> bool:
    try:
        if hashed.startswith("$argon2id$"):
            return password_hasher.verify(hashed, plain)
        return bcrypt.checkpw(plain.encode('utf-8'), hashed.encode('utf-8'))
    except (VerificationError, ValueError, TypeError):
        return False


def create_access_token(data: dict, expires_delta: Optional[timedelta] = None) -> str:
    to_encode = data.copy()
    expire = datetime.utcnow() + (expires_delta or timedelta(minutes=settings.ACCESS_TOKEN_EXPIRE_MINUTES))
    to_encode.update({"exp": expire})
    return jwt.encode(to_encode, settings.SECRET_KEY, algorithm=settings.ALGORITHM)


def decode_token(token: str) -> dict:
    try:
        return jwt.decode(token, settings.SECRET_KEY, algorithms=[settings.ALGORITHM])
    except JWTError:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Invalid token")


async def get_current_user(
    credentials: HTTPAuthorizationCredentials = Depends(bearer_scheme),
):
    payload = decode_token(credentials.credentials)
    user_id = payload.get("sub")
    if payload.get("token_use") != "access" or not user_id:
        raise HTTPException(status_code=401, detail="Invalid token payload")
    db = get_db()
    user = await db.users.find_one({"user_id": user_id})
    if not user or user.get("status") != "active":
        raise HTTPException(status_code=401, detail="User not found or inactive")
    if payload.get("token_version") != user.get("token_version", 0):
        raise HTTPException(status_code=401, detail="Session has expired")
    return user


def require_role(*roles: str):
    async def role_checker(current_user: dict = Depends(get_current_user)):
        if current_user.get("role") not in roles:
            raise HTTPException(status_code=403, detail="Insufficient permissions")
        return current_user
    return role_checker


# Role shortcuts
require_admin = require_role("admin")
require_admin_or_manager = require_role("admin", "manager")
require_any = require_role("admin", "manager", "technician")

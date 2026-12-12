from fastapi import HTTPException
from pymongo.errors import DuplicateKeyError, OperationFailure

from ..database import get_db_mode


async def inventory_transaction(db, operation):
    if get_db_mode() != "mongo":
        raise HTTPException(503, "Inventory writes require transactional MongoDB")
    try:
        async with await db.client.start_session() as session:
            return await session.with_transaction(operation)
    except DuplicateKeyError as exc:
        raise HTTPException(409, "Inventory changed. Refresh and retry.") from exc
    except OperationFailure as exc:
        if exc.code == 20:
            raise HTTPException(503, "Inventory writes require a MongoDB replica set or sharded cluster") from exc
        raise


async def next_inventory_barcode(db, session, requested=None):
    await db.inventory_write_locks.update_one(
        {"_id": "inventory-create"}, {"$inc": {"revision": 1}}, upsert=True, session=session,
    )
    if requested:
        if await db.inventory.find_one({"barcode": requested}, session=session):
            raise HTTPException(409, "Barcode already exists")
        return requested
    # Read existing system barcodes in one query instead of probing each number.
    sequence = 1
    cursor = db.inventory.find({"barcode": {"$regex": "^BTLC[0-9]+$"}}, {"barcode": 1, "_id": 0}, session=session)
    used = {row["barcode"] for row in await cursor.to_list(None)}
    while f"BTLC{sequence:02d}" in used:
        sequence += 1
    return f"BTLC{sequence:02d}"

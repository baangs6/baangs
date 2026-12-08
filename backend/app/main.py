from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from contextlib import asynccontextmanager
import asyncio

from .config import settings
from .database import connect_db, close_db, get_db, get_db_mode
from .utils.cloudinary_helper import configure_cloudinary
from .utils.job_reminders import job_reminder_loop, logout_reminder_loop
from .routers import auth, users, staff, customers, jobs, updates, billing, attendance, lookups, dashboard, export, inventory, notifications, leaves, tasks, public


@asynccontextmanager
async def lifespan(app: FastAPI):
    await connect_db()
    configure_cloudinary()
    tasks = []
    if settings.ENABLE_BACKGROUND_REMINDERS:
        tasks = [asyncio.create_task(job_reminder_loop(get_db())),
                 asyncio.create_task(logout_reminder_loop(get_db()))]
    try:
        yield
    finally:
        for t in tasks:
            t.cancel()
        for t in tasks:
            try:
                await t
            except asyncio.CancelledError:
                pass
        await close_db()


app = FastAPI(
    title="Baangs FSM API",
    description="CCTV Field Service Management System",
    version="1.0.0",
    lifespan=lifespan,
)

production = settings.ENVIRONMENT.lower() != "development"


@app.middleware("http")
async def security_headers(request, call_next):
    response = await call_next(request)
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["Referrer-Policy"] = "no-referrer"
    response.headers["X-Frame-Options"] = "DENY"
    if production:
        response.headers["Strict-Transport-Security"] = "max-age=31536000"
        if request.url.path not in {"/docs", "/redoc", "/docs/oauth2-redirect"}:
            response.headers["Content-Security-Policy"] = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'"
    return response


# CORS
app.add_middleware(
    CORSMiddleware,
    allow_origins=[settings.FRONTEND_URL] if production else [
        settings.FRONTEND_URL,
        "https://baangs.site",
        "https://www.baangs.site",
        "https://baangs-web.onrender.com",
        "http://localhost:5173",
        "http://localhost:5174",
        "http://localhost:5175",
        "http://localhost:8081",
        "http://localhost:4174",
        "http://localhost:19006",
        "exp://localhost:8081",
        "http://127.0.0.1:5173",
        "http://127.0.0.1:5174",
        "http://127.0.0.1:5175",
        "http://127.0.0.1:4174",
    ],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Register routers
from .routers import amc, quotations, job_items, job_costs, inventory_receipts, inventory_controls, warranty_service
app.include_router(warranty_service.router)
app.include_router(inventory_controls.router)
app.include_router(inventory_receipts.router)
app.include_router(job_costs.router)
app.include_router(job_items.router)
app.include_router(quotations.router)
app.include_router(amc.router)
app.include_router(auth.router)
app.include_router(users.router)
app.include_router(staff.router)
app.include_router(customers.router)
app.include_router(jobs.router)
app.include_router(updates.router)
app.include_router(billing.router)
from .routers import technician_reports
app.include_router(technician_reports.router)
app.include_router(attendance.router)
app.include_router(lookups.router)
app.include_router(dashboard.router)
app.include_router(export.router)
app.include_router(inventory.router)
app.include_router(notifications.router)
app.include_router(leaves.router)
app.include_router(tasks.router)
app.include_router(public.router)


@app.get("/")
async def root():
    return {
        "name": settings.APP_NAME,
        "version": "1.0.0",
        "status": "running",
        "database_mode": get_db_mode(),
        "docs": "/docs",
    }


@app.get("/health")
async def health():
    return {"status": "healthy", "database_mode": get_db_mode()}

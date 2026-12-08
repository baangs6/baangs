from pydantic import BaseModel, Field
from typing import Optional, List
from enum import Enum


class JobStatus(str, Enum):
    pending = "pending"
    in_progress = "in_progress"
    complete = "complete"
    cancelled = "cancelled"


class JobPriority(str, Enum):
    low = "low"
    medium = "medium"
    high = "high"
    urgent = "urgent"


class JobCreate(BaseModel):
    customer_id: Optional[str] = None
    branch_id: Optional[str] = None
    is_small_job: bool = False
    # Customer fields (auto-dedup by phone number)
    customer_name: str
    customer_nickname: Optional[str] = Field(None, max_length=80)
    phone_number: str
    location: Optional[str] = None
    map_location: Optional[str] = None
    site_type: Optional[str] = None

    # Job fields
    work_type: str
    complaint: Optional[str] = None
    priority: JobPriority = JobPriority.medium
    scheduled_date: Optional[str] = None
    preferred_time: Optional[str] = None
    assigned_staff_id: Optional[str] = None
    additional_staff_ids: Optional[List[str]] = Field(default_factory=list)
    next_schedule_date: Optional[str] = None
    photo_url: Optional[str] = None


class JobUpdate(BaseModel):
    location: Optional[str] = None
    map_location: Optional[str] = None
    site_type: Optional[str] = None
    work_type: Optional[str] = None
    complaint: Optional[str] = None
    priority: Optional[JobPriority] = None
    scheduled_date: Optional[str] = None
    preferred_time: Optional[str] = None
    assigned_staff_id: Optional[str] = None
    additional_staff_ids: Optional[List[str]] = None
    status: Optional[JobStatus] = None
    next_schedule_date: Optional[str] = None
    photo_url: Optional[str] = None


class JobAcceptRequest(BaseModel):
    assigned_staff_id: str
    additional_staff_ids: Optional[List[str]] = Field(default_factory=list)
    scheduled_date: Optional[str] = None
    preferred_time: Optional[str] = None


class JobRejectRequest(BaseModel):
    remark: str


class JobResponse(BaseModel):
    branch_id: Optional[str] = None
    branch_name: Optional[str] = None
    is_small_job: bool = False
    amc_coverage: Optional[dict] = None
    job_id: str
    customer_id: str
    customer_name: str
    customer_nickname: Optional[str] = None
    phone_number: str
    location: Optional[str] = None
    map_location: Optional[str] = None
    site_type: Optional[str] = None
    work_type: str
    complaint: Optional[str] = None
    priority: str
    scheduled_date: Optional[str] = None
    preferred_time: Optional[str] = None
    assigned_staff_id: Optional[str] = None
    assigned_staff_name: Optional[str] = None
    additional_staff_ids: Optional[List[str]] = Field(default_factory=list)
    additional_staff_names: Optional[List[str]] = Field(default_factory=list)
    status: str
    work_started_at: Optional[str] = None
    work_started_by: Optional[str] = None
    work_start_location: Optional[dict] = None
    work_ended_at: Optional[str] = None
    work_ended_by: Optional[str] = None
    work_end_location: Optional[dict] = None
    service_request_date: str
    created_by_user_id: Optional[str] = None
    created_by_name: Optional[str] = None
    next_schedule_date: Optional[str] = None
    photo_url: Optional[str] = None
    customer_key: str
    is_public_submission: Optional[bool] = False
    request_status: Optional[str] = None
    rejection_remark: Optional[str] = None
    inventory_used: Optional[List[dict]] = Field(default_factory=list)
    customer_rating: Optional[int] = None
    customer_feedback: Optional[str] = None
    customer_feedback_at: Optional[str] = None

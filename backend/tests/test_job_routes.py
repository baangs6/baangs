import asyncio
import json
from datetime import datetime

import httpx

from app.routers.job_costs import work_events
from app.utils.job_routes import compute_route, gps_point, inbound_legs


def test_inbound_legs_use_same_staff_and_previous_end_without_guessing():
    office = gps_point(11.75, 75.49)
    job_one = gps_point(11.76, 75.50)
    job_two = gps_point(11.77, 75.51)
    checkins = {("T1", "2026-12-07"): (datetime.fromisoformat("2026-12-07T08:45:00+05:30"), office)}
    events = work_events([
        {"assigned_staff_id": sid, "job_id": job, "work_event": event,
         "update_time": f"2026-12-07T{time}:00+05:30", "location": point}
        for sid, job, event, time, point in [
            ("T1", "J1", "start_work", "09:00", job_one),
            ("T1", "J1", "end_work", "10:00", job_one),
            ("T2", "J9", "end_work", "10:10", office),
            ("T1", "J2", "start_work", "10:25", job_two),
            ("T1", "J2", "end_work", "11:25", None),
            ("T1", "J3", "start_work", "12:00", office),
        ]
    ])
    assert list(inbound_legs(events, checkins, "J1"))[0][1:] == (office, job_one)
    leg, origin, destination = list(inbound_legs(events, checkins, "J2"))[0]
    assert (leg["from_label"], leg["elapsed_minutes"], origin, destination) == ("J1", 25, job_one, job_two)
    assert list(inbound_legs(events, checkins, "J3"))[0][1] is None


def test_compute_routes_uses_basic_server_side_request():
    point = gps_point(11.75, 75.49)

    def google(request):
        assert request.url.host == "routes.googleapis.com"
        assert request.headers["X-Goog-Api-Key"] == "mock-key"
        assert request.headers["X-Goog-FieldMask"] == "routes.distanceMeters,routes.duration"
        assert json.loads(request.content)["routingPreference"] == "TRAFFIC_UNAWARE"
        return httpx.Response(200, json={"routes": [{"distanceMeters": 12500, "duration": "1200s"}]})

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(google)) as client:
            return await compute_route(client, "mock-key", point, point)

    assert asyncio.run(run()) == {"distance_meters": 12500, "estimated_minutes": 20}

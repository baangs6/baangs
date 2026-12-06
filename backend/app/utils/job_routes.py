from math import isfinite

import httpx


def gps_point(latitude, longitude):
    if not all(isinstance(value, (float, int)) and not isinstance(value, bool) and isfinite(value)
               for value in (latitude, longitude)):
        return None
    if abs(latitude) > 90 or abs(longitude) > 180:
        return None
    return {"latitude": latitude, "longitude": longitude}


def event_point(row):
    location = row.get("location")
    if not isinstance(location, dict):
        return None
    return gps_point(location.get("latitude"), location.get("longitude"))


def inbound_legs(events, checkins, job_id):
    previous = {}
    for at, row in events:
        sid = row["assigned_staff_id"]
        day = at.date().isoformat()
        group = sid, day
        prior = previous.get(group)
        previous[group] = (at, row)
        if row["work_event"] != "start_work" or row.get("job_id") != job_id:
            continue
        origin, from_label, departed = None, "Previous location unavailable", None
        if prior is None:
            checkin = checkins.get(group)
            if checkin and checkin[0] <= at:
                departed, origin = checkin
                from_label = "Attendance check-in"
        elif prior[1]["work_event"] == "end_work":
            departed, earlier = prior
            origin, from_label = event_point(earlier), earlier.get("job_id") or "Previous job"
        yield {
            "staff_id": sid, "date": day, "arrived_at": at.isoformat(),
            "from_label": from_label, "elapsed_minutes": round((at - departed).total_seconds() / 60) if departed else None,
        }, origin, event_point(row)


async def compute_route(client, key, origin, destination):
    response = await client.post(
        "https://routes.googleapis.com/directions/v2:computeRoutes",
        headers={"X-Goog-Api-Key": key, "X-Goog-FieldMask": "routes.distanceMeters,routes.duration"},
        json={
            "origin": {"location": {"latLng": origin}},
            "destination": {"location": {"latLng": destination}},
            "travelMode": "DRIVE",
            "routingPreference": "TRAFFIC_UNAWARE",
        },
    )
    response.raise_for_status()
    routes = response.json().get("routes") or []
    if not routes:
        return None
    distance = routes[0].get("distanceMeters")
    duration = routes[0].get("duration", "")
    if not isinstance(distance, int) or distance < 0 or not isinstance(duration, str) or not duration.endswith("s"):
        return None
    return {"distance_meters": distance, "estimated_minutes": round(float(duration[:-1]) / 60)}

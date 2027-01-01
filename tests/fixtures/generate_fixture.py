"""Generate a fully synthetic FIT activity for tests (no real user data).

Usage: uv run python tests/fixtures/generate_fixture.py
"""

from __future__ import annotations

import itertools
from pathlib import Path

from fit_tool.fit_file_builder import FitFileBuilder
from fit_tool.profile.messages.activity_message import ActivityMessage
from fit_tool.profile.messages.device_info_message import DeviceInfoMessage
from fit_tool.profile.messages.file_id_message import FileIdMessage
from fit_tool.profile.messages.lap_message import LapMessage
from fit_tool.profile.messages.record_message import RecordMessage
from fit_tool.profile.messages.session_message import SessionMessage
from fit_tool.profile.profile_type import FileType, Manufacturer, Sport

FIXTURE = Path(__file__).with_name("synthetic_run.fit")
START_MS = 1_577_836_800_000  # 2020-01-01T00:00:00Z
# Arbitrary synthetic origin, unrelated to any recorded activity.
BASE_LAT = 10.1234
BASE_LON = 20.5678


def generate(
    path: Path = FIXTURE, *, sport: Sport = Sport.RUNNING, speed: float = 3.0, jump: bool = True
) -> Path:
    """Write a 40-second track with two laps and an optional GPS jump."""
    builder = FitFileBuilder()
    file_id = FileIdMessage()
    file_id.type = FileType.ACTIVITY
    file_id.manufacturer = Manufacturer.DEVELOPMENT
    file_id.product = 1
    file_id.time_created = START_MS
    builder.add(file_id)

    device = DeviceInfoMessage()
    device.timestamp = START_MS
    device.device_index = 0
    device.manufacturer = Manufacturer.DEVELOPMENT
    builder.add(device)

    count = 40
    for i in range(count):
        altitude = 100.0 + (i if i <= 20 else 40 - i) * 0.4
        rec = RecordMessage()
        rec.timestamp = START_MS + i * 1000
        rec.position_lat = BASE_LAT + i * speed / 111_320.0
        if jump and i == 10:
            rec.position_lat += 0.005
        rec.position_long = BASE_LON + 0.00002 * (i % 5)
        rec.altitude = altitude
        rec.enhanced_altitude = altitude
        rec.speed = speed
        rec.enhanced_speed = speed
        rec.distance = i * (speed + 0.1)  # Device distance deliberately differs from GPS.
        rec.heart_rate = 140 + i % 10
        rec.cadence = 80 + i % 5
        rec.power = 220 + i
        rec.temperature = 18
        builder.add(rec)

        if i in (19, 39):
            start = 0 if i == 19 else 20
            lap = LapMessage()
            lap.message_index = 0 if i == 19 else 1
            _fill_totals(lap, start, i, sport)
            builder.add(lap)

    session = SessionMessage()
    session.message_index = 0
    _fill_totals(session, 0, count - 1, sport)
    builder.add(session)

    activity = ActivityMessage()
    activity.timestamp = START_MS + (count - 1) * 1000
    activity.num_sessions = 1
    activity.total_timer_time = float(count - 1)
    builder.add(activity)

    path.parent.mkdir(parents=True, exist_ok=True)
    builder.build().to_file(str(path))
    return path


def _fill_totals(message, start: int, end: int, sport: Sport) -> None:
    # Deliberately stale totals: the writer must recompute them.
    message.start_time = START_MS + start * 1000
    message.timestamp = START_MS + end * 1000
    message.total_elapsed_time = float(end - start)
    message.total_timer_time = float(end - start)
    message.total_distance = 999.0
    message.total_ascent = 99
    message.total_descent = 98
    message.avg_speed = 1.0
    message.enhanced_avg_speed = 1.0
    message.max_speed = 2.0
    message.enhanced_max_speed = 2.0
    message.avg_heart_rate = 144
    message.total_calories = 25
    message.sport = sport


def generate_track(
    path: Path,
    *,
    laps: int = 5,
    speed: float = 4.0,
    jump_indices: tuple[int, ...] = (150, 350),
) -> Path:
    """Write a synthetic track session: `laps` x 400 m on a 400 m oval, 1 Hz, with GPS jumps.

    Fully synthetic (arbitrary origin). Session/lap totals match the device distance,
    which is deliberately 1 % longer than the true track distance.
    """
    import math

    builder = FitFileBuilder()
    file_id = FileIdMessage()
    file_id.type = FileType.ACTIVITY
    file_id.manufacturer = Manufacturer.DEVELOPMENT
    file_id.product = 1
    file_id.time_created = START_MS
    builder.add(file_id)

    lap_len = 400.0
    straight = 84.39
    radius = (lap_len - 2 * straight) / (2 * math.pi)
    count = int(laps * lap_len / speed) + 1
    per_lap = int(lap_len / speed)
    m_per_deg = 111_320.0
    cos_lat = math.cos(math.radians(BASE_LAT))

    def oval(d: float) -> tuple[float, float]:
        s = d % lap_len
        arc = math.pi * radius
        if s < straight:
            return s, 0.0
        s -= straight
        if s < arc:
            a = s / radius
            return straight + radius * math.sin(a), radius - radius * math.cos(a)
        s -= arc
        if s < straight:
            return straight - s, 2 * radius
        s -= straight
        a = s / radius
        return -radius * math.sin(a), radius + radius * math.cos(a)

    device_factor = 1.01
    for i in range(count):
        x, y = oval(i * speed)
        lat = BASE_LAT + y / m_per_deg
        lon = BASE_LON + x / (m_per_deg * cos_lat)
        if i in jump_indices:
            lon += 150.0 / (m_per_deg * cos_lat)  # ~150 m sideways jump
        altitude = 50.0 + 2.0 * math.sin(2 * math.pi * i * speed / lap_len)
        rec = RecordMessage()
        rec.timestamp = START_MS + i * 1000
        rec.position_lat = lat
        rec.position_long = lon
        rec.altitude = altitude
        rec.enhanced_altitude = altitude
        rec.speed = speed * device_factor
        rec.enhanced_speed = speed * device_factor
        rec.distance = i * speed * device_factor
        rec.heart_rate = 150 + i % 8
        rec.cadence = 85 + i % 3
        builder.add(rec)

        if i > 0 and (i % per_lap == 0 or i == count - 1):
            start = (i // per_lap - 1) * per_lap if i % per_lap == 0 else (laps - 1) * per_lap
            if i == count - 1 and i % per_lap == 0:
                start = (laps - 1) * per_lap
            lap = LapMessage()
            lap.message_index = start // per_lap
            _fill_consistent(lap, start, i, speed * device_factor)
            builder.add(lap)

    session = SessionMessage()
    session.message_index = 0
    _fill_consistent(session, 0, count - 1, speed * device_factor)
    builder.add(session)

    activity = ActivityMessage()
    activity.timestamp = START_MS + (count - 1) * 1000
    activity.num_sessions = 1
    activity.total_timer_time = float(count - 1)
    builder.add(activity)

    path.parent.mkdir(parents=True, exist_ok=True)
    builder.build().to_file(str(path))
    return path


def _fill_consistent(message, start: int, end: int, speed: float) -> None:
    import math

    message.start_time = START_MS + start * 1000
    message.timestamp = START_MS + end * 1000
    message.total_elapsed_time = float(end - start)
    message.total_timer_time = float(end - start)
    message.total_distance = (end - start) * speed
    alts = [
        50.0 + 2.0 * math.sin(2 * math.pi * k * speed / 1.01 / 400.0) for k in range(start, end + 1)
    ]
    deltas = [b - a for a, b in itertools.pairwise(alts)]
    message.total_ascent = round(sum(d for d in deltas if d > 0))
    message.total_descent = round(-sum(d for d in deltas if d < 0))
    message.avg_speed = speed
    message.enhanced_avg_speed = speed
    message.max_speed = speed
    message.enhanced_max_speed = speed
    message.avg_heart_rate = 152
    message.sport = Sport.RUNNING


if __name__ == "__main__":
    print(generate())

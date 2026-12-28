"""Inputs of the forecasting stage, and nothing else.

1. The M1 site-hour feature view, contract v1: exactly what
   ``GET /api/v1/admin/intelligence/sites/:id/hours`` returns, either the
   bare series or wrapped in ``{"message", "data"}``. A range longer than
   the endpoint's 92 days arrives as several files.
2. Hourly weather in the platform's ``WeatherHour`` shape
   (server-api/src/solar/read/weather.ts): ``t`` (UTC hour start, epoch ms),
   ``irradianceWm2``, ``temperatureC``, ``cloudCoverPct``, … Each weather file
   says whether it holds forecasts as issued, or observations.

Every dataset carries ``dataKind``: ``synthetic`` or ``real``. The two are
never mixed in one run, and results are filed separately (see report.py).
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from pathlib import Path
from typing import Iterable, Literal

import pandas as pd

SUPPORTED_FEATURE_VIEW_VERSION = 1
DataKind = Literal["synthetic", "real"]
WeatherKind = Literal["forecast", "observed"]

#: Flags that make an hour unusable as a training target or for scoring.
#: (M1: no reading, under 90 % covered, or several installations summed.)
EXCLUDED_FLAGS = frozenset({"NO_DATA", "PARTIAL", "MULTIPLE_INSTALLATIONS"})

SITE_HOUR_FIELDS = (
    "start", "localHour", "localDate", "hourOfDay", "weekday", "installations",
    "samples", "coverage", "pvWh", "loadWh", "batteryChargeWh",
    "batteryDischargeWh", "batteryNetWh", "gridPositiveWh", "gridNegativeWh",
    "gridEstimatedNetWh", "socStartPct", "socEndPct", "socMinPct", "socMaxPct",
    "flags",
)
WEATHER_FIELDS = (
    "irradianceWm2", "temperatureC", "cloudCoverPct", "windSpeedKmh",
    "precipitationMm",
)


class ContractError(ValueError):
    """The input is not what this stage was built for; nothing is guessed."""


@dataclass
class SiteHours:
    site_id: str
    timezone: str
    data_kind: DataKind
    version: int
    #: One row per local hour, ordered by ``start`` (UTC), unique.
    frame: pd.DataFrame
    meta: dict = field(default_factory=dict)


@dataclass
class Weather:
    kind: WeatherKind
    data_kind: DataKind
    #: Indexed by UTC hour start; columns = WEATHER_FIELDS.
    frame: pd.DataFrame
    #: Forecasts: hours between issue and the hour (None when not recorded).
    lead_hours: int | None = None
    source: str = ""


def _payload(doc: dict) -> dict:
    return doc["data"] if isinstance(doc.get("data"), dict) and "message" in doc else doc


def load_site_hours(paths: Iterable[str | Path], data_kind: DataKind) -> SiteHours:
    """Reads one or more M1 series files of ONE site into a single frame."""
    if data_kind not in ("synthetic", "real"):
        raise ContractError("data_kind must be 'synthetic' or 'real'")
    docs = [_payload(json.loads(Path(p).read_text())) for p in paths]
    if not docs:
        raise ContractError("no feature-view file")
    return site_hours_from_docs(docs, data_kind)


def site_hours_from_docs(docs: list[dict], data_kind: DataKind) -> SiteHours:
    site_ids = {d.get("siteId") for d in docs}
    zones = {d.get("timezone") for d in docs}
    versions = {d.get("version") for d in docs}
    if len(site_ids) != 1 or None in site_ids:
        raise ContractError(f"files must hold one site, got {site_ids}")
    if versions != {SUPPORTED_FEATURE_VIEW_VERSION}:
        raise ContractError(
            f"feature view version {versions} not supported "
            f"(expected {SUPPORTED_FEATURE_VIEW_VERSION})"
        )
    if len(zones) != 1:
        raise ContractError(f"files disagree on the time zone: {zones}")
    declared = {d.get("dataKind") for d in docs} - {None}
    if declared and declared != {data_kind}:
        raise ContractError(f"files are {declared}, run declared {data_kind}")
    warnings = []
    if any(d.get("timezoneSource") == "default" for d in docs):
        # Usable, but daily patterns are in UTC, not the household's day.
        warnings.append("site has no valid time zone: local hours are UTC")

    rows = [h for d in docs for h in d.get("hours", [])]
    if not rows:
        raise ContractError("no hours")
    missing = set(SITE_HOUR_FIELDS) - set(rows[0])
    if missing:
        raise ContractError(f"hours lack fields {sorted(missing)}")
    df = pd.DataFrame(rows, columns=list(SITE_HOUR_FIELDS))
    df["start"] = pd.to_datetime(df["start"], utc=True)
    df = (
        df.sort_values("start")
        .drop_duplicates("start", keep="last")
        .set_index("start")
    )
    df["flags"] = df["flags"].apply(lambda f: tuple(f or ()))
    df["usable"] = df["flags"].apply(lambda f: not (set(f) & EXCLUDED_FLAGS))
    for c in SITE_HOUR_FIELDS[5:-1]:
        df[c] = pd.to_numeric(df[c], errors="coerce")
    first = docs[0]
    return SiteHours(
        site_id=first["siteId"],
        timezone=first["timezone"],
        data_kind=data_kind,
        version=SUPPORTED_FEATURE_VIEW_VERSION,
        frame=df,
        meta={
            "timezoneSource": first.get("timezoneSource"),
            "batterySource": first.get("batterySource"),
            "sources": first.get("sources"),
            "installations": first.get("installations"),
            "warnings": warnings,
        },
    )


def load_weather(path: str | Path, data_kind: DataKind) -> Weather:
    doc = json.loads(Path(path).read_text())
    return weather_from_doc(doc, data_kind)


def weather_from_doc(doc: dict, data_kind: DataKind) -> Weather:
    kind = doc.get("kind")
    if kind not in ("forecast", "observed"):
        raise ContractError("weather file must say kind: 'forecast' or 'observed'")
    if doc.get("dataKind") not in (None, data_kind):
        raise ContractError(f"weather is {doc.get('dataKind')}, run declared {data_kind}")
    hours = doc.get("hours") or []
    if not hours:
        raise ContractError("no weather hours")
    df = pd.DataFrame(hours)
    if "t" not in df:
        raise ContractError("weather hours need t (epoch ms of the UTC hour start)")
    df.index = pd.to_datetime(df.pop("t"), unit="ms", utc=True)
    df.index.name = "start"
    for c in WEATHER_FIELDS:
        df[c] = pd.to_numeric(df.get(c), errors="coerce")
    df = df[list(WEATHER_FIELDS)].sort_index()
    df = df[~df.index.duplicated(keep="last")]
    return Weather(
        kind=kind,
        data_kind=data_kind,
        frame=df,
        lead_hours=doc.get("leadHours"),
        source=str(doc.get("source", "")),
    )

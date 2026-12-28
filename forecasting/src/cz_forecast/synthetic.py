"""Synthetic site generator: M1 feature-view series plus weather, for building
and testing the pipeline. NOT evidence of real-world accuracy.

The site is invented, its physics simplified, and every parameter below is
an assumption. What it is designed to contain:

- structure a model *could* learn from inputs it has at forecast time
  (morning shading by hour, weekday/weekend habits, heating driven by the
  forecast temperature, inverter clipping, slow soiling with rain cleaning);
- things nobody can forecast (EV charging sessions on random evenings,
  appliance noise, a holiday, sensor outages);
- day-ahead weather *forecasts* that differ from what happened, so models
  are scored the way they will run: on forecasts, not on hindsight.

Everything is labelled ``dataKind: synthetic`` and the site id starts with
``synthetic-``.
"""

from __future__ import annotations

import math
from dataclasses import asdict, dataclass
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import numpy as np

from .solar import clear_sky_ghi, solar_elevation_deg


@dataclass(frozen=True)
class SyntheticSite:
    seed: int = 7
    days: int = 365
    start: str = "2025-01-01"
    timezone: str = "Europe/Berlin"
    latitude: float = 50.1
    longitude: float = 8.7
    pv_kwp: float = 8.0
    #: Inverter AC limit as a share of kWp (clipping on bright days).
    inverter_ratio: float = 0.8
    #: Hours (local) shaded in the morning, and how much gets through.
    shade_until_hour: int = 9
    shade_factor: float = 0.55
    battery_kwh: float = 10.0
    battery_kw: float = 5.0
    #: Share of hours lost to outages / only partly covered.
    outages: int = 5
    partial_share: float = 0.01

    @property
    def site_id(self) -> str:
        return f"synthetic-{self.seed}"


def _ar1(rng: np.random.Generator, n: int, phi: float, sd: float) -> np.ndarray:
    x = np.empty(n)
    x[0] = rng.normal(0, sd)
    for i in range(1, n):
        x[i] = phi * x[i - 1] + rng.normal(0, sd * math.sqrt(1 - phi**2))
    return x


def _local_hours(cfg: SyntheticSite):
    """UTC hour starts covering the local days, with their local keys."""
    tz = ZoneInfo(cfg.timezone)
    d0 = date.fromisoformat(cfg.start)
    begin = datetime(d0.year, d0.month, d0.day, tzinfo=tz).astimezone(timezone.utc)
    d1 = d0 + timedelta(days=cfg.days)
    end = datetime(d1.year, d1.month, d1.day, tzinfo=tz).astimezone(timezone.utc)
    t = begin
    while t < end:
        loc = t.astimezone(tz)
        yield t, loc
        t += timedelta(hours=1)


def generate(cfg: SyntheticSite = SyntheticSite()) -> tuple[dict, dict, dict]:
    """Returns (feature-view series, forecast weather, observed weather) docs."""
    rng = np.random.default_rng(cfg.seed)
    hours = list(_local_hours(cfg))
    n = len(hours)
    utc = [h[0] for h in hours]
    loc = [h[1] for h in hours]
    day_index = np.array([(l.date() - loc[0].date()).days for l in loc])
    n_days = day_index.max() + 1
    doy = np.array([l.timetuple().tm_yday for l in loc])
    hod = np.array([l.hour for l in loc])
    weekend = np.array([l.isoweekday() >= 6 for l in loc])

    # --- weather (truth) ----------------------------------------------------
    mid = [t + timedelta(minutes=30) for t in utc]
    elev = np.array([solar_elevation_deg(m, cfg.latitude, cfg.longitude) for m in mid])
    ghi_cs = clear_sky_ghi(elev)
    season = np.cos(2 * np.pi * (doy - 15) / 365.0)  # +1 mid-winter … −1 mid-summer
    season_day = np.zeros(n_days)
    season_day[day_index] = season
    cloud_day = 1 / (1 + np.exp(-(0.2 + 0.9 * season_day + _ar1(rng, n_days, 0.6, 1.3))))
    cloud = np.clip(cloud_day[day_index] + _ar1(rng, n, 0.8, 0.12), 0, 1)
    ghi = ghi_cs * (1 - 0.75 * cloud**3.4)
    temp = (
        10 - 9 * season
        + 4 * np.sin(2 * np.pi * (hod - 9) / 24)
        - 3 * cloud
        + _ar1(rng, n_days, 0.7, 2.5)[day_index]
        + rng.normal(0, 0.6, n)
    )
    rain = (cloud > 0.85) & (rng.random(n) < 0.3)
    precip = np.where(rain, rng.gamma(1.5, 1.0, n), 0.0)

    # --- day-ahead forecast as issued at local midnight -----------------------
    f_cloud = np.clip(
        cloud + _ar1(rng, n_days, 0.3, 0.15)[day_index] + rng.normal(0, 0.1, n), 0, 1
    )
    f_ghi = ghi_cs * (1 - 0.75 * f_cloud**3.4)
    f_temp = temp + _ar1(rng, n_days, 0.3, 1.2)[day_index] + rng.normal(0, 0.5, n)

    # --- PV -------------------------------------------------------------------
    soil = np.ones(n)
    loss = 0.0
    for i in range(n):
        loss = 0.0 if rain[i] and precip[i] > 2 else min(loss + 0.001 / 24, 0.08)
        soil[i] = 1 - loss
    t_cell = temp + 0.03 * ghi
    shade = np.where(hod < cfg.shade_until_hour, cfg.shade_factor, 1.0)
    pv = (
        cfg.pv_kwp * ghi * 0.82 * (1 - 0.004 * (t_cell - 25)) * shade * soil
        * (1 + rng.normal(0, 0.03, n))
    )
    pv = np.clip(pv, 0, cfg.pv_kwp * 1000 * cfg.inverter_ratio)

    # --- household load (Wh per hour) ---------------------------------------------
    def bump(h, centre, width):
        return np.exp(-0.5 * ((h - centre) / width) ** 2)

    load = (
        260
        + np.where(weekend, 450 * bump(hod, 9.5, 1.5), 550 * bump(hod, 7, 0.8))
        + np.where(weekend, 350 * bump(hod, 13, 2.0), 80 * bump(hod, 13, 2.0))
        + 850 * bump(hod, 19.5, 1.6)
        + 70 * np.clip(14 - temp, 0, None)  # heat pump below 14 °C
        + 70 * np.clip(temp - 25, 0, None)  # cooling above 25 °C
    )
    # EV: ~2 random evenings a week, 3 h at 3.6 kW from 18–20 h.
    ev_day = rng.random(n_days) < 2 / 7
    ev_start = rng.integers(18, 21, n_days)
    ev = ev_day[day_index] & (hod >= ev_start[day_index]) & (hod < ev_start[day_index] + 3)
    load = load + np.where(ev, 3600, 0)
    # A 10-day holiday: base load only.
    hol0 = int(rng.integers(150, max(151, n_days - 20))) if n_days > 180 else n_days
    holiday = (day_index >= hol0) & (day_index < hol0 + 10)
    load = np.where(holiday, 180 + rng.normal(0, 15, n), load)
    load = np.clip(load * rng.lognormal(0, 0.12, n), 80, None)

    # --- battery: plain self-consumption, for the contract's battery fields ----------
    cap = cfg.battery_kwh * 1000
    soc = 0.5 * cap
    eff = 0.95
    charge = np.zeros(n)
    discharge = np.zeros(n)
    soc_start = np.zeros(n)
    soc_end = np.zeros(n)
    for i in range(n):
        soc_start[i] = soc
        surplus = pv[i] - load[i]
        if surplus > 0:
            c = min(surplus, cfg.battery_kw * 1000, (cap - soc) / eff)
            charge[i] = c
            soc += c * eff
        else:
            d = min(-surplus, cfg.battery_kw * 1000, (soc - 0.1 * cap) * eff)
            d = max(d, 0)
            discharge[i] = d
            soc -= d / eff
        soc_end[i] = soc

    # --- data defects -----------------------------------------------------------------
    no_data = np.zeros(n, bool)
    for _ in range(cfg.outages):
        s = int(rng.integers(0, n))
        no_data[s : s + int(rng.integers(2, 31))] = True
    partial = (~no_data) & (rng.random(n) < cfg.partial_share)

    r1 = lambda x: round(float(x), 1)  # noqa: E731
    pct = lambda x: round(float(x) / cap * 100, 2)  # noqa: E731
    rows = []
    for i in range(n):
        key = loc[i].strftime("%Y-%m-%dT%H%z")
        base = {
            "start": utc[i].strftime("%Y-%m-%dT%H:%M:%S.000Z"),
            "localHour": key,
            "localDate": key[:10],
            "hourOfDay": int(hod[i]),
            "weekday": loc[i].isoweekday(),
        }
        if no_data[i]:
            rows.append({
                **base, "installations": 0, "samples": 0, "coverage": 0,
                "pvWh": None, "loadWh": None, "batteryChargeWh": None,
                "batteryDischargeWh": None, "batteryNetWh": None,
                "gridPositiveWh": None, "gridNegativeWh": None,
                "gridEstimatedNetWh": None, "socStartPct": None, "socEndPct": None,
                "socMinPct": None, "socMaxPct": None, "flags": ["NO_DATA"],
            })
            continue
        net = charge[i] - discharge[i]
        flags = ["GRID_ESTIMATED"]
        cov = 1.0
        if partial[i]:
            flags.insert(0, "PARTIAL")
            cov = 0.5
        rows.append({
            **base, "installations": 1, "samples": 360 if cov == 1 else 180,
            "coverage": cov, "pvWh": r1(pv[i]), "loadWh": r1(load[i]),
            "batteryChargeWh": r1(charge[i]), "batteryDischargeWh": r1(discharge[i]),
            "batteryNetWh": r1(net), "gridPositiveWh": None, "gridNegativeWh": None,
            "gridEstimatedNetWh": r1(load[i] + net - pv[i]),
            "socStartPct": pct(soc_start[i]), "socEndPct": pct(soc_end[i]),
            "socMinPct": pct(min(soc_start[i], soc_end[i])),
            "socMaxPct": pct(max(soc_start[i], soc_end[i])), "flags": flags,
        })

    first_local = loc[0].date().isoformat()
    last_local = loc[-1].date().isoformat()
    series = {
        "version": 1,
        "dataKind": "synthetic",
        "siteId": cfg.site_id,
        "timezone": cfg.timezone,
        "timezoneSource": "site",
        "from": first_local,
        "to": last_local,
        "method": "hourly-average-power",
        "batterySource": {"source": "INVERTER"},
        "installations": 1,
        "cadenceSeconds": 10,
        "hours": rows,
        "synthetic": {**asdict(cfg), "note": "invented site; not real data"},
    }

    def weather_doc(kind, g, tc, cl):
        return {
            "kind": kind,
            "dataKind": "synthetic",
            "source": "synthetic",
            "issue": "day-ahead, issued at local midnight" if kind == "forecast" else None,
            "site": {"latitude": cfg.latitude, "longitude": cfg.longitude},
            "hours": [
                {
                    "t": int(utc[i].timestamp() * 1000),
                    "irradianceWm2": round(float(g[i]), 1),
                    "temperatureC": round(float(tc[i]), 2),
                    "cloudCoverPct": round(float(cl[i]) * 100, 1),
                    "windSpeedKmh": None,
                    "precipitationMm": round(float(precip[i]), 2) if kind == "observed" else None,
                }
                for i in range(n)
            ],
        }

    return (
        series,
        weather_doc("forecast", f_ghi, f_temp, f_cloud),
        weather_doc("observed", ghi, temp, cloud),
    )

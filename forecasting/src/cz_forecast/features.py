"""Design matrix for day-ahead forecasts, without look-ahead.

Forecast setting (fixed for M2): issued at **local midnight** for the 23/24/25
hours of that local day. At issue time the forecaster knows
- every reading of earlier local days (the M1 hours, data latency ignored),
- the day-ahead **weather forecast** for the day (never the observed weather),
- the calendar, and — when the site has coordinates — the sun's position.

Every history feature of local day D is computed from days < D only. The
leakage test (tests/test_features.py) changes everything from day D on and
checks that day D's features don't move.

Hours flagged NO_DATA / PARTIAL / MULTIPLE_INSTALLATIONS are not used as
history (their value is treated as missing) and never as a target.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import timedelta
from typing import Literal

import numpy as np
import pandas as pd

from .contract import SiteHours, Weather
from .solar import clear_sky_ghi, solar_elevation_deg

Target = Literal["pv", "load"]
TARGET_COLUMN = {"pv": "pvWh", "load": "loadWh"}

#: Platform PV calibration (server-api/src/solar/read/weather.ts calibrate()).
PLATFORM_MIN_IRRADIANCE = 200
PLATFORM_MIN_HOURS = 12
PLATFORM_PERCENTILE = 0.8
PLATFORM_DAYS = 7

#: Days of history a profile feature needs before it is defined.
MIN_PROFILE_DAYS = {7: 3, 14: 5, 28: 8}


@dataclass
class Design:
    target: Target
    #: Indexed by UTC hour start; holds actual, usable, calendar, weather and
    #: history features, plus the baseline forecasts (columns ``base_*``).
    frame: pd.DataFrame
    features: list[str]
    baselines: list[str]
    has_coordinates: bool
    weather_kind: str | None


def _day_matrix(df: pd.DataFrame, col: str) -> pd.DataFrame:
    """Local date × hour-of-day of usable values (the DST repeat hour is averaged)."""
    v = df[col].where(df["usable"])
    m = (
        pd.DataFrame({"d": pd.to_datetime(df["localDate"]), "h": df["hourOfDay"], "v": v})
        .pivot_table(index="d", columns="h", values="v", aggfunc="mean", dropna=False)
        .reindex(columns=range(24))
    )
    full = pd.date_range(m.index.min(), m.index.max(), freq="D")
    return m.reindex(full)


def _lookup(mat: pd.DataFrame, dates: pd.Series, hours: pd.Series) -> np.ndarray:
    """Value of `mat` at (date, hour) per row; NaN outside the matrix."""
    di = mat.index.get_indexer(dates)
    out = np.full(len(dates), np.nan)
    ok = di >= 0
    out[ok] = mat.to_numpy()[di[ok], hours.to_numpy()[ok]]
    return out


def _rolling_same_hour(mat: pd.DataFrame, days: int, min_days: int) -> pd.DataFrame:
    """Mean over the previous `days` days (excluding the day itself)."""
    return mat.shift(1).rolling(days, min_periods=min_days).mean()


def build(
    site: SiteHours,
    target: Target,
    weather: Weather | None = None,
    latitude: float | None = None,
    longitude: float | None = None,
) -> Design:
    if weather is not None and weather.kind != "forecast":
        # Training on observed weather and running on forecasts scores the
        # model on information it will never have. Refused, not converted.
        raise ValueError("features need the weather FORECAST as issued, not observations")
    df = site.frame.copy()
    col = TARGET_COLUMN[target]
    out = pd.DataFrame(index=df.index)
    out["localDate"] = df["localDate"]
    out["hourOfDay"] = df["hourOfDay"].astype(int)
    out["actual"] = df[col]
    out["usable"] = df["usable"] & df[col].notna()

    # --- calendar -------------------------------------------------------------------
    d = pd.to_datetime(df["localDate"])
    doy = d.dt.day_of_year.to_numpy()
    out["weekday"] = df["weekday"].astype(int)
    out["is_weekend"] = (out["weekday"] >= 6).astype(int)
    out["hour_sin"] = np.sin(2 * np.pi * out["hourOfDay"] / 24)
    out["hour_cos"] = np.cos(2 * np.pi * out["hourOfDay"] / 24)
    out["doy_sin"] = np.sin(2 * np.pi * doy / 365.25)
    out["doy_cos"] = np.cos(2 * np.pi * doy / 365.25)
    features = ["hourOfDay", "weekday", "is_weekend", "hour_sin", "hour_cos", "doy_sin", "doy_cos"]

    # --- sun (only with coordinates) ------------------------------------------------
    has_coords = latitude is not None and longitude is not None
    if has_coords:
        mids = [t.to_pydatetime() + timedelta(minutes=30) for t in df.index]
        elev = np.array([solar_elevation_deg(m, latitude, longitude) for m in mids])
        out["sun_elevation"] = elev
        out["clear_sky_ghi"] = clear_sky_ghi(elev)
        features += ["sun_elevation", "clear_sky_ghi"]

    # --- weather forecast -------------------------------------------------------------
    if weather is not None:
        w = weather.frame.reindex(df.index)
        for c, name in [
            ("irradianceWm2", "f_irradiance"),
            ("temperatureC", "f_temperature"),
            ("cloudCoverPct", "f_cloud"),
        ]:
            out[name] = w[c].to_numpy()
            features.append(name)
        if has_coords:
            with np.errstate(divide="ignore", invalid="ignore"):
                out["f_clear_index"] = np.where(
                    out["clear_sky_ghi"] > 20, out["f_irradiance"] / out["clear_sky_ghi"], np.nan
                )
            features.append("f_clear_index")
        if target == "load":
            # Heating/cooling degrees of the forecast day (daily mean temperature).
            day_t = out.groupby("localDate")["f_temperature"].transform("mean")
            out["f_heating_deg"] = np.clip(15 - day_t, 0, None)
            out["f_cooling_deg"] = np.clip(day_t - 22, 0, None)
            features += ["f_heating_deg", "f_cooling_deg"]

    # --- history: days < D only -------------------------------------------------------
    mat = _day_matrix(df.assign(usable=out["usable"]), col)
    dates = d
    hours = out["hourOfDay"]
    out["lag_d1"] = _lookup(mat, dates - pd.Timedelta(days=1), hours)
    out["lag_d7"] = _lookup(mat, dates - pd.Timedelta(days=7), hours)
    for days in (7, 14, 28):
        roll = _rolling_same_hour(mat, days, MIN_PROFILE_DAYS[days])
        out[f"mean_{days}d"] = _lookup(roll, dates, hours)
    # Previous day total, only from a nearly complete day.
    prev = mat.shift(1)
    counts = prev.notna().sum(axis=1)
    totals = prev.sum(axis=1).where(counts >= 20)
    out["prev_day_total"] = totals.reindex(dates).to_numpy()
    features += ["lag_d1", "lag_d7", "mean_7d", "mean_14d", "mean_28d", "prev_day_total"]

    if target == "load":
        # Same hour, same kind of day (weekday / weekend), previous 4 weeks.
        dow = mat.index.day_of_week >= 5
        prof = pd.DataFrame(index=mat.index, columns=mat.columns, dtype=float)
        # 4 weeks = the previous 20 weekdays, or the previous 8 weekend days.
        for kind, window in ((False, 20), (True, 8)):
            sub = mat[dow == kind].shift(1).rolling(window, min_periods=2).mean()
            prof.loc[sub.index] = sub
        out["profile_daytype_4w"] = _lookup(prof.astype(float), dates, hours)
        features.append("profile_daytype_4w")

    # --- baseline forecasts (as columns) -------------------------------------------------
    baselines = ["base_naive_d1", "base_naive_d7", "base_mean_14d"]
    out["base_naive_d1"] = out["lag_d1"]
    out["base_naive_d7"] = out["lag_d7"]
    out["base_mean_14d"] = out["mean_14d"]
    if target == "load":
        out["base_profile_daytype_4w"] = out["profile_daytype_4w"]
        baselines.append("base_profile_daytype_4w")
    if target == "pv" and weather is not None:
        out["base_platform_ratio"] = _platform_ratio(out, mat, col)
        baselines.append("base_platform_ratio")

    if target == "pv":
        # Night is known in advance: with coordinates from the sun, else from
        # a zero irradiance forecast.
        night = (out["sun_elevation"] <= 0) if has_coords else (
            (out["f_irradiance"] <= 0) if weather is not None else pd.Series(False, index=out.index)
        )
        out["known_night"] = night.astype(bool)
    else:
        out["known_night"] = False

    return Design(
        target=target,
        frame=out,
        features=features,
        baselines=baselines,
        has_coordinates=has_coords,
        weather_kind=weather.kind if weather is not None else None,
    )


def _platform_ratio(out: pd.DataFrame, mat: pd.DataFrame, col: str) -> np.ndarray:
    """Today's platform method: forecast irradiance × (80th percentile of
    PV/irradiance over sunny hours of the previous 7 days, at least 12 hours).
    Calibrated against the same weather source it is applied to."""
    irr = out["f_irradiance"]
    ratio = (out["actual"].where(out["usable"]) / irr).where(irr >= PLATFORM_MIN_IRRADIANCE)
    by_day = ratio.groupby(out["localDate"]).apply(lambda s: s.dropna().to_numpy())
    days = pd.to_datetime(by_day.index)
    lookup = dict(zip(days, by_day.to_numpy()))
    factor = {}
    for day in sorted(set(pd.to_datetime(out["localDate"]))):
        pool = np.concatenate(
            [lookup.get(day - pd.Timedelta(days=k), np.empty(0)) for k in range(1, PLATFORM_DAYS + 1)]
        )
        pool = np.sort(pool[pool >= 0])
        if len(pool) >= PLATFORM_MIN_HOURS:
            f = pool[min(len(pool) - 1, int(np.floor(len(pool) * PLATFORM_PERCENTILE)))]
            factor[day] = f if f > 0 else np.nan
        else:
            factor[day] = np.nan
    fac = pd.to_datetime(out["localDate"]).map(factor).to_numpy(dtype=float)
    return np.clip(irr.to_numpy() * fac, 0, None)

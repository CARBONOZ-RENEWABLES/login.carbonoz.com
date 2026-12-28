import copy

import numpy as np
import pandas as pd
import pytest

from cz_forecast.contract import site_hours_from_docs, weather_from_doc
from cz_forecast.features import build


def _site(series):
    return site_hours_from_docs([series], "synthetic")


@pytest.mark.parametrize("target", ["pv", "load"])
def test_no_look_ahead(synth_120, target):
    """Changing every reading from day D on must not change day D's features."""
    series = synth_120["series"]
    days = sorted({h["localDate"] for h in series["hours"]})
    cut = days[70]
    poisoned = copy.deepcopy(series)
    for h in poisoned["hours"]:
        if h["localDate"] >= cut and h["pvWh"] is not None:
            h["pvWh"] = h["pvWh"] * 7 + 999
            h["loadWh"] = h["loadWh"] * 7 + 999
    w = synth_120["forecast"]
    a = build(_site(series), target, w, 50.1, 8.7).frame
    b = build(_site(poisoned), target, w, 50.1, 8.7).frame
    cols = [c for c in a.columns if c not in ("actual",)]
    day = a["localDate"] == cut
    pd.testing.assert_frame_equal(a.loc[day, cols], b.loc[day, cols])
    # …and the next day's history does see the change (the test can fail).
    nxt = a["localDate"] == days[71]
    assert not np.allclose(a.loc[nxt, "lag_d1"], b.loc[nxt, "lag_d1"], equal_nan=True)


def test_refuses_observed_weather(synth_120):
    obs = weather_from_doc(synth_120["observed_doc"], "synthetic")
    with pytest.raises(ValueError, match="FORECAST"):
        build(synth_120["site"], "pv", obs)


def test_unusable_hours_are_not_history(synth_120):
    d = build(synth_120["site"], "load", synth_120["forecast"])
    f = d.frame
    bad = f[~f["usable"]].iloc[0]
    day = pd.Timestamp(bad["localDate"]) + pd.Timedelta(days=1)
    same = f[(f["localDate"] == day.strftime("%Y-%m-%d")) & (f["hourOfDay"] == bad["hourOfDay"])]
    assert same["lag_d1"].isna().all()


def test_sun_features_only_with_coordinates(synth_120):
    with_c = build(synth_120["site"], "pv", synth_120["forecast"], 50.1, 8.7)
    without = build(synth_120["site"], "pv", synth_120["forecast"])
    assert "sun_elevation" in with_c.features and "sun_elevation" not in without.features
    assert with_c.frame.loc[with_c.frame["hourOfDay"] == 0, "known_night"].all()


def test_platform_ratio_matches_platform_rule():
    """Same rule as server-api calibrate(): 80th percentile (index floor(n·0.8)) of
    PV/irradiance over hours with irradiance ≥ 200, previous 7 days, ≥ 12 hours."""
    hours, wx = [], []
    start = pd.Timestamp("2026-06-01T00:00:00Z")
    for d in range(9):
        for h in range(24):
            t = start + pd.Timedelta(days=d, hours=h)
            irr = 0 if h < 6 or h > 17 else 100 + 50 * (h - 6)
            pv = irr * (2 + (h % 5) * 0.1) if irr else 0
            key = t.strftime("%Y-%m-%dT%H+0000")
            hours.append({
                "start": t.strftime("%Y-%m-%dT%H:%M:%S.000Z"), "localHour": key,
                "localDate": key[:10], "hourOfDay": h, "weekday": t.isoweekday(),
                "installations": 1, "samples": 360, "coverage": 1, "pvWh": pv,
                "loadWh": 300, "batteryChargeWh": 0, "batteryDischargeWh": 0,
                "batteryNetWh": 0, "gridPositiveWh": None, "gridNegativeWh": None,
                "gridEstimatedNetWh": 0, "socStartPct": 50, "socEndPct": 50,
                "socMinPct": 50, "socMaxPct": 50, "flags": [],
            })
            wx.append({"t": int(t.timestamp() * 1000), "irradianceWm2": irr})
    series = {"version": 1, "siteId": "s", "timezone": "UTC", "hours": hours}
    w = weather_from_doc({"kind": "forecast", "hours": wx}, "synthetic")
    d = build(site_hours_from_docs([series], "synthetic"), "pv", w)
    f = d.frame
    # Expected factor on day 8 from days 1–7.
    ratios = sorted(
        (h["pvWh"] / x["irradianceWm2"])
        for h, x in zip(hours, wx)
        if "2026-06-02" <= h["localDate"] <= "2026-06-08" and x["irradianceWm2"] >= 200
    )
    factor = ratios[min(len(ratios) - 1, int(len(ratios) * 0.8))]
    row = f[(f["localDate"] == "2026-06-09") & (f["hourOfDay"] == 12)].iloc[0]
    assert row["base_platform_ratio"] == pytest.approx(row["f_irradiance"] * factor)
    # Day 1 has no previous days: no factor, no forecast.
    assert f.loc[f["localDate"] == "2026-06-01", "base_platform_ratio"].isna().all()

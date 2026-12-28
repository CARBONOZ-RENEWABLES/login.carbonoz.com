from cz_forecast.synthetic import SyntheticSite, generate


def test_is_labelled_synthetic_and_follows_contract_v1(synth_120):
    s = synth_120["series"]
    assert s["version"] == 1 and s["dataKind"] == "synthetic"
    assert s["siteId"].startswith("synthetic-")
    h = s["hours"][0]
    assert h["localHour"][10] == "T" and h["localHour"][-5] in "+-"
    assert synth_120["observed_doc"]["dataKind"] == "synthetic"


def test_local_days_follow_dst():
    s, _, _ = generate(SyntheticSite(seed=1, days=365, start="2025-01-01"))
    per_day = {}
    for h in s["hours"]:
        per_day[h["localDate"]] = per_day.get(h["localDate"], 0) + 1
    assert per_day["2025-03-30"] == 23 and per_day["2025-10-26"] == 25
    assert set(per_day.values()) == {23, 24, 25}


def test_physically_plausible(synth_120):
    cfg = synth_120["cfg"]
    f = synth_120["site"].frame
    data = f[f["usable"]]
    assert (data["pvWh"] >= 0).all()
    assert data["pvWh"].max() <= cfg.pv_kwp * 1000 * cfg.inverter_ratio + 0.1
    assert (data.loc[data["hourOfDay"].isin([0, 1, 2, 23]), "pvWh"] == 0).all()
    assert (data["loadWh"] > 0).all()
    assert data["socStartPct"].between(0, 100).all()


def test_same_seed_same_data_and_defects_present():
    a, _, _ = generate(SyntheticSite(seed=5, days=60))
    b, _, _ = generate(SyntheticSite(seed=5, days=60))
    assert a == b
    flags = [f for h in a["hours"] for f in h["flags"]]
    assert "NO_DATA" in flags


def test_forecast_weather_differs_from_observed(synth_120):
    fc = synth_120["forecast"].frame["irradianceWm2"]
    ob = synth_120["observed_doc"]["hours"]
    obs = [h["irradianceWm2"] for h in ob]
    diff = sum(abs(a - b) for a, b in zip(fc.to_numpy(), obs)) / len(obs)
    assert diff > 5  # forecasts are not hindsight

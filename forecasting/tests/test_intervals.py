import json

import numpy as np
import pandas as pd
import pytest

from cz_forecast.backtest import BacktestResult, qcol, walk_forward
from cz_forecast.features import build
from cz_forecast.intervals import conformal_bands, evaluate_ranges, pinball
from cz_forecast.pipeline import RunConfig, fit_final, fit_final_range, predict_day_range, run

QS = (0.1, 0.5, 0.9)


def _pred(days=120, sigma=200.0, seed=0) -> pd.DataFrame:
    """Hours where actual = point + N(0, σ): a known error distribution."""
    rng = np.random.default_rng(seed)
    idx = pd.date_range("2026-01-01", periods=24 * days, freq="h", tz="UTC")
    point = 1000 + 300 * np.sin(np.arange(len(idx)) / 24 * 2 * np.pi)
    return pd.DataFrame({
        "localDate": [t.strftime("%Y-%m-%d") for t in idx],
        "hourOfDay": idx.hour,
        "actual": point + rng.normal(0, sigma, len(idx)),
        "usable": True,
        "known_night": False,
        "base_naive_d1": point,
    }, index=idx)


def test_conformal_order_statistics():
    from cz_forecast.intervals import conformal_quantiles

    v = np.arange(1, 57)  # n = 56
    lo, mid, hi = conformal_quantiles(v, QS)
    assert (lo, hi) == (5, 52)  # floor(0.1·57) = 5, ceil(0.9·57) = 52
    assert mid == pytest.approx(28.5)


def test_pinball_loss():
    y = np.array([10.0, 10.0])
    assert pinball(y, np.array([8.0, 12.0]), 0.9).tolist() == pytest.approx([1.8, 0.2])
    assert pinball(y, np.array([8.0, 12.0]), 0.1).tolist() == pytest.approx([0.2, 1.8])


def test_conformal_ranges_are_calibrated_on_a_known_error():
    p = _pred()
    b = conformal_bands(p, "base_naive_d1", QS)
    ok = b.notna().all(axis=1)
    y = p.loc[ok, "actual"]
    cover = ((y >= b.loc[ok, "p10"]) & (y <= b.loc[ok, "p90"])).mean()
    # Conformal guarantee: at least nominal, and not absurdly wide.
    assert 0.79 <= cover <= 0.88
    assert (y <= b.loc[ok, "p10"]).mean() <= 0.11
    assert (y <= b.loc[ok, "p50"]).mean() == pytest.approx(0.5, abs=0.03)
    assert (y <= b.loc[ok, "p90"]).mean() >= 0.89
    # First days: not enough history yet, no range rather than a guess.
    first = p["localDate"] == p["localDate"].iloc[0]
    assert b.loc[first].isna().all().all()


def test_conformal_ranges_use_earlier_days_only():
    p = _pred()
    days = sorted(p["localDate"].unique())
    cut = days[60]
    q = p.copy()
    q.loc[q["localDate"] >= cut, "actual"] += 5000  # the future changes wildly
    a = conformal_bands(p, "base_naive_d1", QS)
    b = conformal_bands(q, "base_naive_d1", QS)
    day = p["localDate"] == cut
    pd.testing.assert_frame_equal(a.loc[day], b.loc[day])
    assert not a.loc[p["localDate"] == days[61]].equals(b.loc[p["localDate"] == days[61]])


def _result(p: pd.DataFrame, extra: dict[str, tuple]) -> BacktestResult:
    for name, (lo, mid, hi) in extra.items():
        p[qcol(name, 0.1)], p[qcol(name, 0.5)], p[qcol(name, 0.9)] = lo, mid, hi
    return BacktestResult("load", p, [], ["base_naive_d1"], quantile_models=list(extra), quantiles=QS)


def test_selection_prefers_a_sharper_calibrated_range_and_flags_a_bad_one():
    p = _pred(sigma=200)
    truth = p["actual"].to_numpy()
    # An "oracle" knowing part of the noise: narrower, still calibrated.
    rng = np.random.default_rng(1)
    known = (truth - p["base_naive_d1"].to_numpy()) * 0.8 + rng.normal(0, 1, len(p))
    centre = p["base_naive_d1"].to_numpy() + known
    resid_sd = 200 * 0.2  # truth - centre = 0.2 · noise (+ N(0, 1))
    z = 1.2816
    sharp = (centre - z * resid_sd, centre, centre + z * resid_sd)
    # Far too narrow: miscalibrated.
    base = p["base_naive_d1"].to_numpy()
    narrow = (base - 5, base, base + 5)
    r = _result(p, {"q_sharp": sharp, "q_narrow": narrow})
    out = evaluate_ranges(r, "base_naive_d1", "base_naive_d1")
    assert out["reference"] == "conformal:base_naive_d1"
    assert out["selected"] == "q_sharp"
    assert out["comparisons"]["q_sharp"]["significant"]
    assert out["methods"]["q_narrow"]["calibrationWarning"]
    assert not out["methods"]["conformal:base_naive_d1"]["calibrationWarning"]


def test_calibration_check():
    from cz_forecast.intervals import calibration_check

    assert calibration_check({"p10": 0.10, "p50": 0.5, "p90": 0.90}, 0.80, QS) == []
    assert calibration_check({"p10": 0.16, "p50": 0.5, "p90": 0.84}, 0.70, QS) == []
    fails = calibration_check({"p10": 0.26, "p50": 0.5, "p90": 0.79}, 0.53, QS)
    assert len(fails) == 3 and "coverage" in fails[0]
    # Too wide fails too: P10 hit far below 0.10.
    assert calibration_check({"p10": 0.01, "p50": 0.5, "p90": 0.99}, 0.98, QS)
    assert calibration_check({}, None, QS) == ["nothing scored"]


def test_gate_rejects_a_lower_pinball_range_that_is_too_narrow():
    p = _pred(sigma=200)
    truth = p["actual"].to_numpy()
    rng = np.random.default_rng(2)
    known = (truth - p["base_naive_d1"].to_numpy()) * 0.8 + rng.normal(0, 1, len(p))
    centre = p["base_naive_d1"].to_numpy() + known
    # Sharp median (wins on pinball) but tails at a third of the right width.
    w = 1.2816 * 200 * 0.2 / 3  # the calibrated half-width is 1.28 · 40 Wh
    r = _result(p, {"q_overconfident": (centre - w, centre, centre + w)})
    out = evaluate_ranges(r, "base_naive_d1", "base_naive_d1")
    m = out["methods"]["q_overconfident"]
    assert out["comparisons"]["q_overconfident"]["significant"]  # it does beat the reference on pinball
    assert m["pinballWh"] < out["methods"]["conformal:base_naive_d1"]["pinballWh"]
    assert not m["calibrationGate"]["passed"]
    assert out["selected"] == "conformal:base_naive_d1"
    assert out["gatedOut"] == ["q_overconfident"]
    assert "calibrated" in out["reason"]  # the only method that beat it is not calibrated
    assert out["methods"]["conformal:base_naive_d1"]["calibrationGate"]["passed"]


def test_pv_quantile_models_train_on_daylight_only(synth_120):
    d = build(synth_120["site"], "pv", synth_120["forecast"], 50.1, 8.7)
    trained = []
    r = walk_forward(
        d, [], min_train_days=60, retrain_every=30, quantile_models=["q_sklearn_hgb"],
        on_fit=lambda n, idx, block: trained.append(idx),
    )
    assert trained and all(not d.frame.loc[idx, "known_night"].any() for idx in trained)
    assert all(d.frame.loc[idx, "usable"].all() for idx in trained)
    # The night-heavy training made P10/P50 collapse to 0; daylight training must not.
    p = r.predictions
    day = p["usable"] & ~p["known_night"] & p[qcol("q_sklearn_hgb", 0.5)].notna()
    y = p.loc[day, "actual"]
    hit50 = (y <= p.loc[day, qcol("q_sklearn_hgb", 0.5)]).mean()
    hit10 = (y <= p.loc[day, qcol("q_sklearn_hgb", 0.1)]).mean()
    assert 0.3 <= hit50 <= 0.7
    assert hit10 >= 0.03 and p.loc[day, qcol("q_sklearn_hgb", 0.5)].mean() > 0.5 * y.mean()


def _stepped(step=300.0, at=60, days=150, seed=4) -> pd.DataFrame:
    """Known noise plus a lasting level change on day `at`: the point forecaster lags it."""
    p = _pred(days=days, sigma=200, seed=seed)
    later = p["localDate"] >= sorted(p["localDate"].unique())[at]
    p.loc[later, "actual"] += step
    return p


def test_level_adjusted_p50_leaves_p10_p90_unchanged():
    p = _stepped()
    plain = conformal_bands(p, "base_naive_d1", QS)
    level = conformal_bands(p, "base_naive_d1", QS, level_days=7)
    pd.testing.assert_series_equal(plain["p10"], level["p10"])
    pd.testing.assert_series_equal(plain["p90"], level["p90"])
    ok = level.notna().all(axis=1)
    assert (level.loc[ok, "p50"] >= level.loc[ok, "p10"]).all()
    assert (level.loc[ok, "p50"] <= level.loc[ok, "p90"]).all()
    assert not plain["p50"].equals(level["p50"])


def test_level_adjusted_p50_uses_earlier_days_only():
    p = _stepped()
    days = sorted(p["localDate"].unique())
    q = p.copy()
    q.loc[q["localDate"] >= days[90], "actual"] += 5000
    a = conformal_bands(p, "base_naive_d1", QS, level_days=7)
    b = conformal_bands(q, "base_naive_d1", QS, level_days=7)
    day = p["localDate"] == days[90]
    pd.testing.assert_frame_equal(a.loc[day], b.loc[day])


def test_level_adjusted_p50_follows_a_level_change_faster():
    p = _stepped(step=300, at=60)
    days = sorted(p["localDate"].unique())
    after = p["localDate"].isin(days[60:116])  # the 56 days the plain window needs to catch up
    plain = conformal_bands(p, "base_naive_d1", QS)
    level = conformal_bands(p, "base_naive_d1", QS, level_days=7)
    y = p.loc[after, "actual"]
    hit_plain = (y <= plain.loc[after, "p50"]).mean()
    hit_level = (y <= level.loc[after, "p50"]).mean()
    assert hit_plain < 0.35  # lags: the median is too low for weeks
    assert abs(hit_level - 0.5) < abs(hit_plain - 0.5) - 0.1


def test_calibration_check_includes_the_median():
    from cz_forecast.intervals import calibration_check

    assert calibration_check({"p10": 0.10, "p50": 0.46, "p90": 0.90}, 0.80, QS) == []
    fails = calibration_check({"p10": 0.08, "p50": 0.41, "p90": 0.87}, 0.79, QS)
    assert fails == ["p50 hit rate 0.410 outside 0.45-0.55"]
    assert calibration_check({"p10": 0.10, "p50": 0.56, "p90": 0.90}, 0.80, QS)


def _m(pin, passed):
    return {"pinballWh": pin, "calibrationGate": {"passed": passed, "failures": [] if passed else ["p50 hit rate 0.410 outside 0.45-0.55"]}}


def _c(diff, lo, hi):
    return {"pinballDiffWh": diff, "ciWh": [lo, hi], "significant": hi < 0}


def test_choose_range_branches():
    from cz_forecast.intervals import STATUS_NO_VALID, STATUS_SELECTED, choose_range

    ref = "conformal:base"
    # Reference passes: it competes normally.
    # - a calibrated method beats it reliably: lowest pinball of those (never a gated-out one)
    sel, st, _ = choose_range(ref, {ref: _m(100, True), "a": _m(90, True), "b": _m(80, False)},
                              {"a": _c(-10, -15, -5), "b": _c(-20, -25, -15)})
    assert (sel, st) == ("a", STATUS_SELECTED)
    # - nothing beats it reliably: the reference
    sel, st, why = choose_range(ref, {ref: _m(100, True), "a": _m(99, True)}, {"a": _c(-1, -4, 2)})
    assert (sel, st) == (ref, STATUS_SELECTED) and "no calibrated method beat it" in why
    # - it is the only calibrated method: the reference
    sel, st, why = choose_range(ref, {ref: _m(100, True), "b": _m(80, False)}, {"b": _c(-20, -25, -15)})
    assert (sel, st) == (ref, STATUS_SELECTED) and "only method that passed" in why
    # Reference fails: best calibrated method not significantly worse than it.
    sel, st, why = choose_range(ref, {ref: _m(100, False), "a": _m(99, True), "c": _m(98, True), "b": _m(80, False)},
                                {"a": _c(-1, -4, 2), "c": _c(-2, -6, 3), "b": _c(-20, -25, -15)})
    assert (sel, st) == ("c", STATUS_SELECTED) and "fails the calibration gate" in why
    # - a calibrated method that also beats it is preferred only by pinball, like any other
    sel, st, _ = choose_range(ref, {ref: _m(100, False), "a": _m(90, True), "c": _m(95, True)},
                              {"a": _c(-10, -15, -5), "c": _c(-5, -9, 1)})
    assert (sel, st) == ("a", STATUS_SELECTED)
    # - every calibrated method is significantly worse: explicit status, nothing selected
    sel, st, why = choose_range(ref, {ref: _m(100, False), "a": _m(110, True)}, {"a": _c(10, 4, 16)})
    assert (sel, st) == (None, STATUS_NO_VALID) and "significantly worse" in why
    # Nothing passes the gate: explicit status, never the failing reference.
    sel, st, why = choose_range(ref, {ref: _m(100, False), "b": _m(80, False)}, {"b": _c(-20, -25, -15)})
    assert (sel, st) == (None, STATUS_NO_VALID) and "no method passed" in why
    sel, st, _ = choose_range(ref, {ref: _m(100, False)}, {})
    assert (sel, st) == (None, STATUS_NO_VALID)


def test_no_valid_range_is_recorded_and_cannot_be_used(synth_120):
    from cz_forecast.pipeline import predict_day

    d = build(synth_120["site"], "load", synth_120["forecast"], 50.1, 8.7)
    final_range = {"kind": "none", "status": "no_valid_calibrated_range", "reason": "test"}
    day = sorted(d.frame["localDate"].unique())[-1]
    with pytest.raises(ValueError, match="no_valid_calibrated_range"):
        predict_day_range({"kind": "baseline", "name": "base_naive_d1", "target": "load"}, final_range, d, day)


def test_selection_replaces_a_lagging_reference_with_the_level_adjusted_range():
    p = _stepped(step=300, at=60, days=150)
    r = BacktestResult("load", p, [], ["base_naive_d1"], quantile_models=[], quantiles=QS)
    out = evaluate_ranges(r, "base_naive_d1", "base_naive_d1")
    ref = out["methods"]["conformal:base_naive_d1"]
    lvl = out["methods"]["conformal-level:base_naive_d1"]
    assert not out["referencePassesGate"]
    assert any("p50" in f for f in ref["calibrationGate"]["failures"])
    assert lvl["calibrationGate"]["passed"]
    assert lvl["coverageP10P90"] == ref["coverageP10P90"]  # tails unchanged
    assert out["selected"] == "conformal-level:base_naive_d1"


def test_quantile_models_train_on_earlier_days_and_never_cross(synth_120):
    d = build(synth_120["site"], "load", synth_120["forecast"], 50.1, 8.7)
    seen = []
    r = walk_forward(
        d, [], min_train_days=60, retrain_every=30, quantile_models=["q_sklearn_hgb"],
        on_fit=lambda n, idx, block: seen.append((max(d.frame.loc[idx, "localDate"]), min(block))),
    )
    assert seen and all(last < first for last, first in seen)
    cols = [qcol("q_sklearn_hgb", q) for q in QS]
    v = r.predictions[cols].to_numpy()
    assert np.all(v[:, 0] <= v[:, 1]) and np.all(v[:, 1] <= v[:, 2])


def test_run_keeps_a_range_and_predicts_a_day(synth_120, tmp_path):
    cfg = RunConfig(target="pv", models=["ridge"], quantile_models=["q_sklearn_hgb"],
                    min_train_days=60, retrain_every=30, latitude=50.1, longitude=8.7)
    out = run(synth_120["site"], synth_120["forecast"], cfg, tmp_path)
    card = json.loads((out / "model_card.json").read_text())
    rg = card["ranges"]
    assert rg["reference"].startswith("conformal:base_")
    assert rg["selected"] in rg["methods"]
    assert (out / "ranges.joblib").exists()
    assert card["dataKind"] == "synthetic" and "SYNTHETIC" in card["disclaimer"]

    d = build(synth_120["site"], "pv", synth_120["forecast"], 50.1, 8.7)
    last = sorted(d.frame["localDate"].unique())[-1]
    from cz_forecast.backtest import walk_forward as wf

    bt = wf(d, ["ridge"], 60, 30)
    point = fit_final(d, "ridge")
    for method in ("conformal:ridge", "conformal:base_naive_d1"):
        band = predict_day_range(point, fit_final_range(d, bt, method), d, last)
        assert list(band.columns) == ["p10", "p50", "p90"]
        # No point forecast (e.g. no reading yesterday at that hour): no range.
        has = band.notna().all(axis=1)
        if method == "conformal:base_naive_d1":
            assert (has == d.frame.loc[band.index, "base_naive_d1"].notna()).all()
        else:
            assert has.all()
        band = band[has]
        assert (band["p10"] <= band["p50"]).all() and (band["p50"] <= band["p90"]).all()
        assert (band[d.frame.loc[band.index, "known_night"]] == 0).all().all()

    # Level-adjusted: same P10/P90 as the plain range, P50 moved by the stored shift.
    plain_r = fit_final_range(d, bt, "conformal:ridge")
    level_r = fit_final_range(d, bt, "conformal-level:ridge")
    assert level_r["method"] == "conformal-level" and level_r["levelDays"] == 7
    assert plain_r["levelShiftWh"] == 0.0
    plain = predict_day_range(point, plain_r, d, last)
    level = predict_day_range(point, level_r, d, last)
    pd.testing.assert_series_equal(plain["p10"], level["p10"])
    pd.testing.assert_series_equal(plain["p90"], level["p90"])
    day = ~d.frame.loc[level.index, "known_night"]
    expect = np.clip(plain.loc[day, "p50"] + level_r["levelShiftWh"], plain.loc[day, "p10"], plain.loc[day, "p90"])
    np.testing.assert_allclose(level.loc[day, "p50"], expect)

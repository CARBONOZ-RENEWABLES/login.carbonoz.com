import json

import numpy as np
import pandas as pd
import pytest

from cz_forecast import models as M
from cz_forecast.backtest import BacktestResult, walk_forward
from cz_forecast.evaluate import metrics, select
from cz_forecast.features import build
from cz_forecast.pipeline import RunConfig, fit_final, predict_day, run


def test_models_never_train_on_a_day_they_are_scored_on(synth_120):
    d = build(synth_120["site"], "load", synth_120["forecast"], 50.1, 8.7)
    seen = []

    def on_fit(name, train_index, block):
        train_days = set(d.frame.loc[train_index, "localDate"])
        seen.append((name, max(train_days), min(block)))

    r = walk_forward(d, ["ridge"], min_train_days=60, retrain_every=14, on_fit=on_fit)
    assert seen and all(last < first for _, last, first in seen)
    scored_days = sorted(r.predictions["localDate"].unique())
    assert scored_days[0] == sorted(d.frame["localDate"].unique())[60]


def test_registry_reports_unavailable_models_with_a_reason():
    av = M.availability()
    assert set(av) == {"catboost", "lightgbm", "xgboost", "sklearn_hgb", "ridge"}
    for v in av.values():
        assert v["available"] or v["reason"]


def _fake(errors: dict[str, np.ndarray], days=40) -> BacktestResult:
    """Backtest result with given per-hour errors (24 h × days)."""
    n = 24 * days
    idx = pd.date_range("2026-01-01", periods=n, freq="h", tz="UTC")
    p = pd.DataFrame({
        "localDate": [t.strftime("%Y-%m-%d") for t in idx],
        "hourOfDay": idx.hour, "actual": 1000.0, "usable": True, "known_night": False,
    }, index=idx)
    for k, e in errors.items():
        p[k] = 1000.0 + e
    bases = [k for k in errors if k.startswith("base_")]
    return BacktestResult("load", p, [k for k in errors if k not in bases], bases)


def test_selects_ml_only_when_clearly_better():
    rng = np.random.default_rng(1)
    n = 24 * 40
    base = rng.normal(0, 300, n)
    clear = _fake({"base_naive_d1": base, "catboost": base * 0.6})
    s = select(clear)
    assert s["selected"] == "catboost" and s["kind"] == "ml"
    assert s["comparisons"]["catboost"]["significant"]
    # Same quality ± noise: the baseline is kept.
    tie = _fake({"base_naive_d1": base, "catboost": base + rng.normal(0, 5, n)})
    s = select(tie)
    assert s["selected"] == "base_naive_d1" and s["kind"] == "baseline"


def test_scores_everyone_on_the_same_hours():
    e = np.full(24 * 40, 100.0)
    r = _fake({"base_naive_d1": e, "ridge": e})
    r.predictions.loc[r.predictions.index[:24], "base_naive_d1"] = np.nan
    m = metrics(r)
    assert m["hoursScored"] == 24 * 39


def test_end_to_end_run_files_synthetic_results_apart(synth_120, tmp_path):
    cfg = RunConfig(target="load", models=["ridge", "sklearn_hgb"], min_train_days=60,
                    retrain_every=14, latitude=50.1, longitude=8.7)
    out = run(synth_120["site"], synth_120["forecast"], cfg, tmp_path)
    assert out.relative_to(tmp_path).parts[:3] == ("synthetic", "synthetic-3", "load")
    card = json.loads((out / "model_card.json").read_text())
    assert card["dataKind"] == "synthetic" and card["validatedOnRealData"] is False
    assert "SYNTHETIC" in card["disclaimer"]
    assert card["selection"]["selected"] in card["metrics"]["models"]
    assert card["input"]["featureViewVersion"] == 1
    assert (out / "model.joblib").exists()


def test_real_runs_need_an_approval_reference(synth_120, tmp_path):
    site = synth_120["site"]
    real = type(site)(**{**site.__dict__, "data_kind": "real"})
    with pytest.raises(ValueError, match="same data kind"):
        run(real, synth_120["forecast"], RunConfig(target="pv"), tmp_path)
    with pytest.raises(ValueError, match="approval"):
        run(real, None, RunConfig(target="pv"), tmp_path)
    with pytest.raises(ValueError, match="synthetic site id"):
        run(real, None, RunConfig(target="pv", approval_ref="x"), tmp_path)


def test_fitted_forecaster_predicts_a_day(synth_120):
    d = build(synth_120["site"], "pv", synth_120["forecast"], 50.1, 8.7)
    last = sorted(d.frame["localDate"].unique())[-1]
    final = fit_final(d, "sklearn_hgb")
    p = predict_day(final, d, last)
    assert len(p) in (23, 24, 25) and (p >= 0).all()
    assert (p[d.frame.loc[p.index, "known_night"]] == 0).all()
    base = predict_day(fit_final(d, "base_platform_ratio"), d, last)
    assert len(base) == len(p)


def test_summary_keeps_the_synthetic_disclaimer(synth_120, tmp_path):
    from cz_forecast.__main__ import summary

    out = run(synth_120["site"], synth_120["forecast"],
              RunConfig(target="pv", models=["ridge"], min_train_days=60, retrain_every=30,
                        latitude=50.1, longitude=8.7), tmp_path)
    text = summary(json.loads((out / "model_card.json").read_text()))
    assert "[SYNTHETIC]" in text and "not evidence" in text
    assert "selected:" in text


def test_picks_the_best_model_that_qualifies_not_just_the_lowest_mae():
    """Lowest MAE but erratic (not significant) vs. slightly worse but
    consistently better than the baseline: the consistent one is chosen."""
    days = 60
    rng = np.random.default_rng(4)
    sign = np.where(np.arange(24 * days) % 2, 1.0, -1.0)
    base = 300 * sign
    steady = 280 * sign  # −20 Wh every day
    noisy_day = np.clip(279 + rng.normal(0, 150, days), 0, None)
    noisy_day += 279 - noisy_day.mean()  # mean 279: the lowest MAE
    noisy = np.repeat(noisy_day, 24) * sign
    s = select(_fake({"base_naive_d1": base, "steady": steady, "noisy": noisy}, days=days))
    assert s["comparisons"]["steady"]["significant"]
    assert not s["comparisons"]["noisy"]["significant"]
    assert s["selected"] == "steady"
    assert s["ciLevel"] == pytest.approx(1 - 0.05 / 2)

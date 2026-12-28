"""Scores and model selection from a walk-forward backtest.

All forecasters are scored on the SAME hours: usable hours where every
forecaster has a value (a baseline without enough history yet would
otherwise be scored on an easier subset).

Selection rule (per site and target): an ML model qualifies only if it beats
the best baseline with a moving-block bootstrap interval of its per-day MAE
difference entirely below zero. The interval is Bonferroni-corrected for the
number of ML models compared (95 % family-wise), so testing more models
doesn't make a lucky pass more likely. Among qualifying models the lowest
MAE wins; if none qualifies, the best baseline is kept. "Better on average"
alone is not enough.
"""

from __future__ import annotations

import numpy as np
import pandas as pd

from .backtest import BacktestResult

BLOCK_DAYS = 7
BOOTSTRAP = 4000
FAMILY_ALPHA = 0.05


def _scored(r: BacktestResult) -> tuple[pd.DataFrame, list[str]]:
    cols = r.baselines + r.ml_models
    p = r.predictions
    ok = p["usable"] & p[cols].notna().all(axis=1)
    return p[ok], cols


def metrics(r: BacktestResult) -> dict:
    s, cols = _scored(r)
    out = {"hoursScored": int(len(s)), "daysScored": int(s["localDate"].nunique())}
    if not len(s):
        return {**out, "models": {}}
    mean_actual = float(s["actual"].mean())
    day_actual = s.groupby("localDate")["actual"].sum()
    daylight = s[~s["known_night"]] if r.target == "pv" else None
    per = {}
    for c in cols:
        e = s[c] - s["actual"]
        day_err = s.groupby("localDate")[c].sum() - day_actual
        m = {
            "maeWh": float(e.abs().mean()),
            "rmseWh": float(np.sqrt((e**2).mean())),
            "biasWh": float(e.mean()),
            "nmae": float(e.abs().mean() / mean_actual) if mean_actual > 0 else None,
            "dailyEnergyMaeWh": float(day_err.abs().mean()),
        }
        if daylight is not None and len(daylight):
            de = daylight[c] - daylight["actual"]
            m["daylightMaeWh"] = float(de.abs().mean())
        per[c] = m
    return {**out, "meanActualWh": mean_actual, "models": per}


def _block_bootstrap_mean(x: np.ndarray, rng: np.random.Generator) -> np.ndarray:
    """Means of moving-block resamples of a daily series (keeps weekly autocorrelation)."""
    n = len(x)
    b = min(BLOCK_DAYS, n)
    starts_needed = int(np.ceil(n / b))
    means = np.empty(BOOTSTRAP)
    for k in range(BOOTSTRAP):
        starts = rng.integers(0, n - b + 1, starts_needed)
        idx = (starts[:, None] + np.arange(b)).ravel()[:n]
        means[k] = x[idx].mean()
    return means


def select(r: BacktestResult, seed: int = 0) -> dict:
    s, _ = _scored(r)
    m = metrics(r)["models"]
    if not m:
        return {"selected": None, "reason": "nothing could be scored"}
    best_base = min(r.baselines, key=lambda c: m[c]["maeWh"])
    result = {
        "bestBaseline": best_base,
        "rule": "lowest-MAE ML model among those whose Bonferroni-corrected block-bootstrap CI of the per-day MAE difference to the best baseline lies below 0",
        "comparisons": {},
    }
    if not r.ml_models:
        return {**result, "selected": best_base, "kind": "baseline", "reason": "no ML model available"}
    day_mae = s.assign(**{
        c: (s[c] - s["actual"]).abs() for c in r.baselines + r.ml_models
    }).groupby("localDate")[r.baselines + r.ml_models].mean()
    rng = np.random.default_rng(seed)
    alpha = FAMILY_ALPHA / len(r.ml_models)
    result["ciLevel"] = 1 - alpha
    for c in r.ml_models:
        diff = (day_mae[c] - day_mae[best_base]).to_numpy()
        boots = _block_bootstrap_mean(diff, rng)
        lo, hi = np.percentile(boots, [100 * alpha / 2, 100 * (1 - alpha / 2)])
        result["comparisons"][c] = {
            "maeDiffWh": float(diff.mean()),
            "ciWh": [float(lo), float(hi)],
            "skillVsBestBaseline": 1 - m[c]["maeWh"] / m[best_base]["maeWh"],
            "significant": bool(hi < 0),
        }
    qualified = [c for c in r.ml_models if result["comparisons"][c]["significant"]]
    if qualified:
        best = min(qualified, key=lambda c: m[c]["maeWh"])
        lo, hi = result["comparisons"][best]["ciWh"]
        return {**result, "selected": best, "kind": "ml",
                "reason": f"{best}: lowest MAE of the models that beat {best_base} (MAE diff CI {lo:.1f}…{hi:.1f} Wh)"}
    best_ml = min(r.ml_models, key=lambda c: m[c]["maeWh"])
    lo, hi = result["comparisons"][best_ml]["ciWh"]
    return {**result, "selected": best_base, "kind": "baseline",
            "reason": f"no ML model beat {best_base} reliably (best: {best_ml}, CI {lo:.1f}…{hi:.1f} Wh)"}

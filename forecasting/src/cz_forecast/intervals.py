"""Forecast ranges (M2b): P10 / P50 / P90 per hour, for the charge planner.

Two kinds of method, scored in the same walk-forward backtest:

- **Conformal ranges (statistics, not ML):** around any point forecaster,
  add the 10th / 50th / 90th percentile of that forecaster's own errors on
  the previous ``WINDOW_DAYS`` scored days, per hour of day. Those errors are
  out-of-sample (each comes from a model that had not seen its day), and only
  days before the forecast day are used.
- **Level-adjusted conformal ranges (statistics):** the same, but the P50
  also follows the last ``LEVEL_DAYS`` days: it moves by the median error of
  those days minus the median error of the whole window. P10 and P90 are
  unchanged (P50 is clipped into them), so coverage is exactly that of the
  plain conformal range. Reason: a point forecaster that lags the season (the
  4-week load profile under-forecasts while heating load rises) makes errors
  whose median drifts; a 56-day window carries the previous season's sign
  and pushed the load P50 too low (hit rate 0.41–0.44 on synthetic sites).
- **Quantile regression (ML):** gradient-boosted models trained on the
  pinball loss, one per quantile (models.QUANTILE_REGISTRY).

Scoring: the pinball loss averaged over the quantiles (a proper scoring rule:
it rewards ranges that are both calibrated and narrow), plus P10–P90
coverage (ideal 80 %), each quantile's hit rate and the mean width.
Solar night hours, known in advance, are left out of scoring.

Selection has two steps:

1. **Calibration gate.** A method is eligible only if its P10–P90 coverage
   lies within ``COVERAGE_OK``, each outer quantile's hit rate lies within
   ``TAIL_TOLERANCE`` of its nominal level (P10 in 0.03–0.17, P90 in
   0.83–0.97) and the P50 hit rate lies within ``MEDIAN_TOLERANCE`` of 0.5
   (0.45–0.55). The pinball loss alone does not enforce this: it also scores
   the median, so a range with a sharp median but too-narrow tails can win
   on pinball (seen on synthetic data: 53–61 % coverage instead of 80 %).
2. **Significance.** Among eligible methods, the same rule as the point
   forecasts (evaluate.py): the reference is the conformal range around the
   best baseline; another method is chosen only if its Bonferroni-corrected
   block-bootstrap CI of the per-day pinball difference lies below 0, and
   then the lowest pinball wins.

The reference is the comparison baseline; it is a candidate only while it
passes the gate itself:

- reference passes the gate: it competes normally, i.e. a calibrated method
  replaces it only by beating it reliably (step 2);
- reference fails the gate: the calibrated method with the lowest pinball
  among those *not significantly worse* than the reference (CI lower bound
  ≤ 0) is chosen;
- otherwise (no method passes the gate, or every calibrated method is
  significantly worse than a failing reference): status
  ``no_valid_calibrated_range`` and no range is selected. A failing range is
  never selected silently.

The P50 level adjustment of ``conformal-level`` ranges (``LEVEL_DAYS`` = 7)
was chosen after comparing 7, 14 and 28 days on the same three synthetic
sites it was then evaluated on. It is experimental: its benefit is not
independently validated and must be confirmed on approved real history.
"""

from __future__ import annotations

import numpy as np
import pandas as pd

from .backtest import BacktestResult, qcol
from .evaluate import FAMILY_ALPHA, _block_bootstrap_mean

WINDOW_DAYS = 56
MIN_DAYS = 14
#: An hour of day with fewer residuals than this uses the pooled residuals.
MIN_PER_HOUR = 10
#: Coverage outside this band is reported as a calibration warning.
COVERAGE_OK = (0.7, 0.9)
#: Largest allowed distance between an outer quantile's hit rate and its level.
TAIL_TOLERANCE = 0.07
#: Largest allowed distance between the P50 hit rate and 0.5.
MEDIAN_TOLERANCE = 0.05
#: Recent days that set the P50 level of the level-adjusted conformal ranges.
LEVEL_DAYS = 7


def calibration_check(hit_rate: dict, coverage: float | None, quantiles) -> list[str]:
    """Reasons a range fails the calibration gate; empty if it passes."""
    if coverage is None:
        return ["nothing scored"]
    fails = []
    if not (COVERAGE_OK[0] <= coverage <= COVERAGE_OK[1]):
        fails.append(f"P10-P90 coverage {coverage:.3f} outside {COVERAGE_OK[0]}-{COVERAGE_OK[1]}")
    for q in (min(quantiles), max(quantiles)):
        qn = f"p{round(q * 100):02d}"
        h = hit_rate.get(qn)
        if h is not None and abs(h - q) > TAIL_TOLERANCE:
            fails.append(f"{qn} hit rate {h:.3f} outside {q - TAIL_TOLERANCE:.2f}-{q + TAIL_TOLERANCE:.2f}")
    if 0.5 in quantiles:
        h = hit_rate.get("p50")
        if h is not None and abs(h - 0.5) > MEDIAN_TOLERANCE:
            fails.append(f"p50 hit rate {h:.3f} outside {0.5 - MEDIAN_TOLERANCE:.2f}-{0.5 + MEDIAN_TOLERANCE:.2f}")
    return fails


#: Status values of a range selection.
STATUS_SELECTED = "selected"
STATUS_NO_VALID = "no_valid_calibrated_range"


def choose_range(ref: str, methods: dict, comparisons: dict) -> tuple[str | None, str, str]:
    """The selection rule (see module docstring) on scored methods.

    Returns (selected method or None, status, reason). A method that fails the
    calibration gate is never returned, the reference included.
    """
    others = [n for n in methods if n != ref]
    gated = [n for n in others if methods[n]["calibrationGate"]["passed"]]
    ref_gate = methods[ref]["calibrationGate"]
    if ref_gate["passed"]:
        # The reference competes normally: a calibrated method must beat it reliably.
        qualified = [n for n in gated if comparisons[n]["significant"]]
        if qualified:
            best = min(qualified, key=lambda n: methods[n]["pinballWh"])
            return best, STATUS_SELECTED, f"{best}: lowest pinball of the calibrated methods that beat {ref}"
        if not gated:
            return ref, STATUS_SELECTED, f"{ref}: the only method that passed the calibration gate"
        return ref, STATUS_SELECTED, f"{ref}: no calibrated method beat it reliably"
    ref_fail = "; ".join(ref_gate["failures"])
    if not gated:
        return None, STATUS_NO_VALID, (
            f"no method passed the calibration gate; the reference {ref} fails it too ({ref_fail})"
        )
    not_worse = [n for n in gated if comparisons[n]["ciWh"][0] <= 0]
    if not_worse:
        best = min(not_worse, key=lambda n: methods[n]["pinballWh"])
        return best, STATUS_SELECTED, (
            f"the reference {ref} fails the calibration gate ({ref_fail}); {best}: lowest pinball of the "
            "calibrated methods not significantly worse than it"
        )
    return None, STATUS_NO_VALID, (
        f"the reference {ref} fails the calibration gate ({ref_fail}) and every calibrated method "
        "is significantly worse than it"
    )


def pinball(y: np.ndarray, f: np.ndarray, q: float) -> np.ndarray:
    d = y - f
    return np.maximum(q * d, (q - 1) * d)


def conformal_quantiles(values: np.ndarray, quantiles) -> np.ndarray:
    """Split-conformal order statistics of n residuals: the lower quantiles use
    the floor(q(n+1))-th smallest, the upper ones the ceil(q(n+1))-th, the
    median the plain median. For exchangeable errors this guarantees at least
    the nominal coverage; plain percentiles of a small sample under-cover
    (measured: 75 % instead of 80 % with 14–56 residuals per hour)."""
    v = np.sort(np.asarray(values, dtype=float))
    n = len(v)
    out = []
    for q in quantiles:
        if q < 0.5:
            k = max(1, int(np.floor(q * (n + 1))))
        elif q > 0.5:
            k = min(n, int(np.ceil(q * (n + 1))))
        else:
            out.append(float(np.median(v)))
            continue
        out.append(float(v[k - 1]))
    return np.array(out)


def _residual_quantiles(res: pd.DataFrame, quantiles) -> tuple[dict, np.ndarray]:
    pooled = conformal_quantiles(res["r"].to_numpy(), quantiles)
    table = {}
    for h, g in res.groupby("hourOfDay"):
        table[int(h)] = (
            conformal_quantiles(g["r"].to_numpy(), quantiles) if len(g) >= MIN_PER_HOUR else pooled
        )
    return table, pooled


def _daily_median_residuals(pred: pd.DataFrame, point: str, days: list) -> pd.Series:
    ok = pred["usable"] & pred[point].notna() & ~pred["known_night"]
    r = (pred.loc[ok, "actual"] - pred.loc[ok, point])
    return r.groupby(pred.loc[ok, "localDate"]).median().reindex(days)


def level_shift(daymed: pd.Series, i: int, window_days: int = WINDOW_DAYS, level_days: int = LEVEL_DAYS) -> float:
    """P50 shift for the day at position `i`: median daily error of the last
    `level_days` days minus that of the last `window_days` days (earlier days only)."""
    recent = daymed.iloc[max(0, i - level_days) : i].dropna()
    whole = daymed.iloc[max(0, i - window_days) : i].dropna()
    if len(recent) < (level_days + 1) // 2 or whole.empty:
        return 0.0
    return float(recent.median() - whole.median())


def conformal_bands(
    pred: pd.DataFrame, point: str, quantiles, window_days: int = WINDOW_DAYS,
    min_days: int = MIN_DAYS, level_days: int | None = None,
) -> pd.DataFrame:
    """P-quantile columns around `point` for every test day with enough history.
    With `level_days`, the P50 is level-adjusted (P10/P90 unchanged)."""
    out = pd.DataFrame(np.nan, index=pred.index, columns=[f"p{round(q * 100):02d}" for q in quantiles])
    ok = pred["usable"] & pred[point].notna() & ~pred["known_night"]
    res = pd.DataFrame({
        "localDate": pred.loc[ok, "localDate"],
        "hourOfDay": pred.loc[ok, "hourOfDay"],
        "r": (pred.loc[ok, "actual"] - pred.loc[ok, point]).to_numpy(),
    })
    days = sorted(pred["localDate"].unique())
    mid = list(quantiles).index(0.5) if (level_days and 0.5 in quantiles) else None
    daymed = _daily_median_residuals(pred, point, days) if mid is not None else None
    for i, day in enumerate(days):
        past = days[max(0, i - window_days) : i]
        hist = res[res["localDate"].isin(past)]
        if hist["localDate"].nunique() < min_days:
            continue
        table, pooled = _residual_quantiles(hist, quantiles)
        rows = pred.index[pred["localDate"] == day]
        hours = pred.loc[rows, "hourOfDay"].to_numpy()
        offs = np.array([table.get(int(h), pooled) for h in hours])
        band = pred.loc[rows, point].to_numpy()[:, None] + offs
        band = np.sort(np.clip(band, 0, None), axis=1)
        if mid is not None:
            shift = level_shift(daymed, i, window_days, level_days)
            band[:, mid] = np.clip(band[:, mid] + shift, band[:, 0], band[:, -1])
        out.loc[rows] = band
    out.loc[pred["known_night"]] = 0.0
    return out


def range_candidates(r: BacktestResult, point_selected: str, best_baseline: str) -> dict[str, pd.DataFrame]:
    """Every range method as a frame of P-columns, keyed by method name."""
    qs = r.quantiles or (0.1, 0.5, 0.9)
    points = [best_baseline] + ([point_selected] if point_selected != best_baseline else [])
    cands = {}
    for pt in points:
        cands[f"conformal:{pt}"] = conformal_bands(r.predictions, pt, qs)
    if 0.5 in qs:
        for pt in points:
            cands[f"conformal-level:{pt}"] = conformal_bands(r.predictions, pt, qs, level_days=LEVEL_DAYS)
    for name in r.quantile_models:
        cands[name] = pd.DataFrame(
            {f"p{round(q * 100):02d}": r.predictions[qcol(name, q)] for q in qs}
        )
    return cands


def evaluate_ranges(r: BacktestResult, point_selected: str, best_baseline: str, seed: int = 0) -> dict:
    qs = r.quantiles or (0.1, 0.5, 0.9)
    qnames = [f"p{round(q * 100):02d}" for q in qs]
    p = r.predictions
    cands = range_candidates(r, point_selected, best_baseline)
    scored = p["usable"] & ~p["known_night"]
    for c in cands.values():
        scored &= c[qnames].notna().all(axis=1)
    y = p.loc[scored, "actual"].to_numpy()
    days = p.loc[scored, "localDate"].to_numpy()

    methods, day_loss = {}, {}
    for name, c in cands.items():
        f = c.loc[scored, qnames].to_numpy()
        losses = np.column_stack([pinball(y, f[:, j], q) for j, q in enumerate(qs)])
        row_loss = losses.mean(axis=1)
        lo, hi = f[:, 0], f[:, -1]
        cover = float(np.mean((y >= lo) & (y <= hi))) if len(y) else None
        methods[name] = {
            "kind": "statistics" if name.startswith("conformal") else "ml",
            "pinballWh": float(row_loss.mean()) if len(y) else None,
            "pinballByQuantileWh": {qn: float(losses[:, j].mean()) for j, qn in enumerate(qnames)} if len(y) else {},
            "hitRate": {qn: float(np.mean(y <= f[:, j])) for j, qn in enumerate(qnames)} if len(y) else {},
            "coverageP10P90": cover,
            "meanWidthWh": float(np.mean(hi - lo)) if len(y) else None,
            "calibrationWarning": cover is not None and not (COVERAGE_OK[0] <= cover <= COVERAGE_OK[1]),
        }
        fails = calibration_check(methods[name]["hitRate"], cover, qs)
        methods[name]["calibrationGate"] = {"passed": not fails, "failures": fails}
        day_loss[name] = pd.Series(row_loss).groupby(days).mean()

    ref = f"conformal:{best_baseline}"
    result = {
        "quantiles": list(qs),
        "hoursScored": int(scored.sum()),
        "daysScored": int(len(set(days))),
        "reference": ref,
        "rule": (
            "calibration gate first (P10-P90 coverage within "
            f"{COVERAGE_OK[0]}-{COVERAGE_OK[1]}, outer hit rates within {TAIL_TOLERANCE} of nominal, "
            f"P50 hit rate within {MEDIAN_TOLERANCE} of 0.5); "
            "then lowest pinball among gated methods whose Bonferroni-corrected block-bootstrap CI "
            "of the per-day pinball difference to the reference lies below 0; otherwise the reference "
            "if it passes the gate, else the lowest-pinball gated method not significantly worse than it; "
            "otherwise status no_valid_calibrated_range (nothing selected)"
        ),
        "gate": {"coverage": list(COVERAGE_OK), "tailTolerance": TAIL_TOLERANCE,
                 "medianTolerance": MEDIAN_TOLERANCE},
        "levelDays": LEVEL_DAYS,
        "levelAdjustmentNote": (
            "experimental: the 7-day P50 level adjustment was chosen on the same synthetic sites; "
            "needs independent validation on approved real history"
        ),
        "methods": methods,
        "comparisons": {},
    }
    others = [n for n in cands if n != ref]
    if not len(y) or not others:
        result["referencePassesGate"] = methods[ref]["calibrationGate"]["passed"]
        selected, status, why = choose_range(ref, {ref: methods[ref]}, {})
        return {**result, "selected": selected, "status": status, "reason": why}
    alpha = FAMILY_ALPHA / len(others)
    result["ciLevel"] = 1 - alpha
    rng = np.random.default_rng(seed)
    for n in others:
        diff = (day_loss[n] - day_loss[ref]).to_numpy()
        lo, hi = np.percentile(_block_bootstrap_mean(diff, rng), [100 * alpha / 2, 100 * (1 - alpha / 2)])
        result["comparisons"][n] = {
            "pinballDiffWh": float(diff.mean()),
            "ciWh": [float(lo), float(hi)],
            "significant": bool(hi < 0),
        }
    result["gatedOut"] = [n for n in others if not methods[n]["calibrationGate"]["passed"]]
    result["referencePassesGate"] = methods[ref]["calibrationGate"]["passed"]
    selected, status, why = choose_range(ref, methods, result["comparisons"])
    return {**result, "selected": selected, "status": status, "reason": why}


def conformal_table(
    pred: pd.DataFrame, point: str, quantiles, window_days: int = WINDOW_DAYS, level_days: int | None = None,
) -> dict:
    """Residual quantiles of the last `window_days` scored days: the range to
    put around future forecasts of `point` (stored with the final forecaster)."""
    ok = pred["usable"] & pred[point].notna() & ~pred["known_night"]
    days = sorted(pred.loc[ok, "localDate"].unique())[-window_days:]
    res = pd.DataFrame({
        "localDate": pred.loc[ok, "localDate"],
        "hourOfDay": pred.loc[ok, "hourOfDay"],
        "r": (pred.loc[ok, "actual"] - pred.loc[ok, point]).to_numpy(),
    })
    res = res[res["localDate"].isin(days)]
    table, pooled = _residual_quantiles(res, quantiles)
    all_days = sorted(pred["localDate"].unique())
    shift = 0.0
    if level_days and 0.5 in quantiles:
        shift = level_shift(_daily_median_residuals(pred, point, all_days), len(all_days), window_days, level_days)
    return {
        "levelDays": level_days,
        "levelShiftWh": shift,
        "quantiles": list(quantiles),
        "byHour": {h: [float(x) for x in v] for h, v in table.items()},
        "pooled": [float(x) for x in pooled],
        "days": [days[0], days[-1]] if days else None,
    }

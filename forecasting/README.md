# cz-forecast: per-site solar and load forecasting (engine M2)

This package is stage M2 of the SolarAutopilot Learning Charging Engine, part of Phase 7 (Intelligence foundation). It makes day-ahead hourly forecasts of **solar generation** and **household load** for one site at a time.

It reads only the M1 site-hour feature view (contract v1) and weather files. It doesn't talk to the platform, a database, Redis, or the network.

> **Status: synthetic data only.** Every number this package has produced so far
> comes from an invented site. Those numbers show that the pipeline works. They
> are **not** evidence of forecast accuracy, and must not be quoted as such.
> Accuracy statements need a run on approved real historical data (see
> [Real data](#real-data)).

## Setup

```bash
python3 -m venv .venv
.venv/bin/pip install -r requirements-lock.txt   # exact versions used for M2
PYTHONPATH=src .venv/bin/python -m pytest -q
PYTHONPATH=src .venv/bin/python -m cz_forecast models   # which ML libraries can run here
```

LightGBM and XGBoost need an OpenMP runtime (`libomp`) on macOS, for example from `brew install libomp`. They work as installed on Linux. If a library can't be loaded, the model registry reports it as unavailable and gives the reason; the backtest runs without it.

## What is forecast, and how it is scored

- **Setting:** the forecast is issued at local midnight and covers each hour of that local day (23, 24 or 25 hours). It uses:
  - readings of earlier days;
  - the day-ahead **weather forecast** for the day;
  - the calendar;
  - with coordinates, the position of the sun.

  Observed weather is refused as a model input. Scoring on hindsight weather would overstate accuracy.
- **Baselines (not ML):**

  | Target | Baselines |
  |---|---|
  | Solar | Same hour yesterday; same hour last week; same-hour mean of the last 14 days; **the platform's current method**: forecast irradiance × the 80th percentile of PV/irradiance over the previous 7 days, as in `server-api/src/solar/read/weather.ts` |
  | Load | The first three solar baselines, plus the mean of the same hour on the same day type (weekday or weekend) over 4 weeks |

- **ML models:**
  - CatBoost, LightGBM, XGBoost and scikit-learn `HistGradientBoosting`, all gradient-boosted trees;
  - Ridge regression, as a linear reference.

  All of them get the same features. Hyper-parameters are fixed defaults; there is no tuning in M2.
- **Backtest:** walk-forward with an expanding window.
  - By default it trains on the first 56 days and retrains every 7 days.
  - A model never trains on a day it is scored on; a test checks this.
  - All forecasters are scored on the same hours.
- **Metrics:** MAE, RMSE, bias, normalised MAE and daily-energy MAE, plus daylight MAE for solar.
- **Selection, per site and target:** an ML model qualifies only if it beats the best baseline with a moving-block-bootstrap interval (7-day blocks) of its per-day MAE difference entirely below zero.
  - The interval is Bonferroni-corrected for the number of models compared (95 % family-wise), so adding models doesn't make a lucky pass more likely.
  - The lowest-MAE qualifying model wins. If none qualifies, the best baseline is kept, and the model card records why.

### Forecast ranges (P10 / P50 / P90)

The charge planner needs to know how wrong a forecast can be, so every run also measures range methods in the same backtest:

| Method | Kind | How |
|---|---|---|
| **Conformal range** around a point forecaster | statistics | Split-conformal order statistics of that forecaster's own out-of-sample errors over the previous 56 scored days, per hour of day. This guarantees at least nominal coverage *if* errors are exchangeable; a test on a known error distribution measures 82–83 % for the nominal 80 %. |
| **Level-adjusted conformal range** (`conformal-level:<point>`) | statistics | The same P10 and P90. The P50 also follows the last 7 days: it moves by those days' median error minus the 56-day median error, and stays between P10 and P90. Coverage is therefore exactly that of the plain range. **Experimental:** the 7-day window was chosen after comparing 7, 14 and 28 days on the same three synthetic sites it was then evaluated on. Its synthetic results therefore flatter it, and its benefit is not validated: it must be confirmed independently on approved real history before it is relied on. It exists because a forecaster that lags the season (the 4-week load profile while heating load rises or falls) has errors whose median drifts. The 56-day window then carries the previous season's sign: on synthetic sites the load P50 hit rate was 0.41–0.44 instead of 0.50. |
| **Quantile regression** (`q_catboost`, `q_sklearn_hgb`, `q_lightgbm`, `q_xgboost`) | ML | Gradient-boosted models trained on the pinball loss, one per quantile, sorted so the quantiles never cross. For PV they train on daylight hours only: with about half the hours exactly 0 at night, `q_sklearn_hgb`'s P10 and P50 otherwise stayed at 0. |

- **Scoring:**
  - mean pinball loss over the three quantiles (a proper scoring rule);
  - P10–P90 coverage (ideal 0.80; outside 0.70–0.90 is flagged as miscalibrated);
  - each quantile's hit rate;
  - mean width.

  Known solar night hours are left out.
- **Selection** has two steps:
  1. **Calibration gate.** A method is eligible only if:
     - its P10–P90 coverage is within 0.70–0.90;
     - its P10 and P90 hit rates are each within 0.07 of nominal (P10 0.03–0.17, P90 0.83–0.97);
     - its P50 hit rate is within 0.05 of 0.50. The pinball loss alone is not enough: it also scores the median, so a range with a sharp median but too-narrow tails can win on pinball. On synthetic data, without the gate, such ranges were selected with 53–61 % coverage instead of 80 %.
  2. **Significance.** Among eligible methods, the same Bonferroni block-bootstrap rule as for point forecasts. The reference is the conformal range around the best baseline.

  The reference is the comparison baseline. It is a candidate only while it passes the gate itself:
  - **Reference passes the gate:** it competes normally. A calibrated method replaces it only by beating it reliably (step 2).
  - **Reference fails the gate:** the lowest-pinball calibrated method that is *not significantly worse* than it is chosen (lower bound of the corrected CI ≤ 0).
  - **Otherwise** (no method passes the gate, or every calibrated method is significantly worse than a failing reference): the status is `no_valid_calibrated_range` and **no range is selected**. A range that fails the gate is never selected silently. `ranges.joblib` then records the status and reason, and `predict_day_range()` refuses to produce a range.

  The Bonferroni correction covers all compared methods.

  The card reports:
  - `status` and `reason`;
  - each method's gate result (`calibrationGate`);
  - the methods that were gated out (`gatedOut`);
  - `referencePassesGate`.
- **Limitation:** real errors drift with season and weather regime, so they are not exchangeable. The coverage guarantee then holds only approximately. Coverage on real data must be measured, not assumed.

The kept range method is saved as `ranges.joblib` in the run directory, and `pipeline.predict_day_range()` turns it into an hourly P10/P50/P90 for a day.

### What counts as ML here

The ML parts are the gradient-boosted and ridge models: their parameters are learned from each site's own history. The baselines and the platform method are rules or simple statistics.

The selection step isn't learning either: it is a measured comparison. "Learning from actual results" (M7–M8) will build on these backtests.

## Usage

```bash
export PYTHONPATH=src
python -m cz_forecast synth --seed 7 --days 365 --out runs/synthetic-input
python -m cz_forecast backtest --data-kind synthetic \
  --hours runs/synthetic-input/site_hours.json \
  --weather runs/synthetic-input/weather_forecast.json \
  --lat 50.1 --lon 8.7 --target both --out runs
```

When several backtests run at once, set `OMP_NUM_THREADS=1`. Otherwise each process starts one OpenMP thread per core for HistGradientBoosting, on top of CatBoost's threads, and the processes slow each other to a crawl. This was measured: three parallel runs made almost no progress in 22 minutes.

Each run writes these files to `runs/<dataKind>/<siteId>/<target>/<runId>/`:
- `model_card.json`: inputs, data range, excluded hours, models compared (and unavailable ones), metrics, selection and reason, code fingerprint, data kind;
- `model.joblib`: the selected forecaster, refitted on all usable history;
- `ranges.joblib`: the selected range method;
- `backtest_predictions.csv.gz`.

`runs/` is git-ignored.

## Synthetic data and real data are kept apart

- Every input file and result carries `dataKind`. A run refuses to mix kinds.
- Synthetic site ids start with `synthetic-`. Their model cards say `validatedOnRealData: false` and carry a fixed disclaimer.
- A `real` run needs `--approval-ref`, the reference of the approved read-only export. It refuses a synthetic site id, and files its results under `runs/real/`.

The synthetic generator (`synthetic.py`) invents its site's physics. Every parameter is an assumption. It deliberately includes:
- structure a model could learn: morning shading, day-type habits, temperature-driven heating, clipping, soiling;
- noise nobody can forecast: EV charging sessions, a holiday, outages;
- realistic forecast-versus-actual weather error.

Good results on it show only that the pipeline can find learnable structure.

## Data requirements and limitations

| Requirement | Why | Status / limitation |
|---|---|---|
| **Site coordinates** (lat/lon) | Weather forecasts are per location; sun position and clear-sky irradiance give the night mask and the clear-sky index | **Without them there is no weather input, and solar forecasting falls back to history-only baselines.** The reference production site has none (M1 quality report: `SITE_COORDINATES missing`). |
| **Weather forecast history, as issued** | Training and backtests must use the forecasts that existed at issue time | The platform caches today's Open-Meteo forecast, not a history of issued forecasts. Real backtests need forecasts archived from now on, or a historical-forecast source. Training on reanalysis or observed weather would overstate accuracy. Production use needs the commercial Open-Meteo plan (G12). Open-Meteo radiation is the mean of the preceding hour; the platform shifts it to the hour start, and this package expects that shift (`t` = hour start). |
| **Valid site time zone** | Daily patterns are local | A site without one is modelled in UTC; the loader warns. |
| **Historical readings** | Models learn per site | At least ~8 weeks for a first backtest (56 training days plus test days). A full year is needed before seasonal effects can be learned rather than extrapolated. Hours flagged `NO_DATA`, `PARTIAL` or `MULTIPLE_INSTALLATIONS` are never targets or history. |
| **Load signal** | Load target | Mapped from the inverter's load reading. Its values at the reference site are **unverified** (M1 quality report shows coverage). |
| **One installation per site** | Several would double-count | Blocked by M1 until Phase 1 source arbitration exists. |
| **PV is measured output, not potential** | Curtailment (full battery, export limit) lowers measured PV | Forecasts learn what the site *delivered*. Separating potential from curtailed output needs battery and grid context (M3/M5). The platform method's 80th percentile partly works around this. |
| **Grid measurement** | Not needed for forecasting | Needed later to evaluate savings (M6); not available at the reference site. |
| Data latency | The setting assumes yesterday's readings are complete at midnight | Real feeds can lag; lags then fall back to older data (the models handle missing values). |
| DST repeat hour | The day matrix keys by local hour | The two 02:00 hours of the autumn change are averaged in history features; both hours are still forecast and scored. |
| New sites (cold start) | Per-site models need history | Until there is enough history, the baselines serve. A pooled multi-site model would need consent and enough sites: a later decision, not assumed here. |

## Real data

Real validation needs:
1. approval for a read-only export (plan item **P12**);
2. the M1 `hours` endpoint output for the site (in pieces of up to 92 days);
3. archived weather forecasts with coordinates.

Run with `--data-kind real --approval-ref <ref>`. Results go to `runs/real/` and don't leave the machine. Any accuracy statement must quote the model card.

# Handover: SolarAutopilot Learning Charging Engine, M1 and M2

Status as of 28 Dec 2026. This covers the first two stages of the engine rebuild (Phase 7, "Intelligence foundation"):

- **M1:** a site-hour feature view in `server-api`;
- **M2:** a separate Python forecasting package in `forecasting/`.

> **Read this first.**
> - **The engine is not complete.** M1 and M2 are its data and forecasting foundation. There are no prices, charging plans, learning policy or inverter control yet. Those are M3 and later.
> - **Every forecasting result in this document comes from synthetic (invented) sites.** The results show that the pipeline works. They are **not** evidence of real-world accuracy, and must not be quoted as such.
> - Nothing here has been validated on real historical data.

## Contents

1. [What was built](#1-what-was-built)
2. [Architecture](#2-architecture)
3. [M1: site-hour feature view](#3-m1-site-hour-feature-view-server-api)
4. [M2: forecasting package](#4-m2-forecasting-package-forecasting)
5. [Forecast ranges, the calibration gate and `no_valid_calibrated_range`](#5-forecast-ranges-the-calibration-gate-and-no_valid_calibrated_range)
6. [Test results](#6-test-results)
7. [Synthetic results](#7-synthetic-results)
8. [Limitations](#8-limitations)
9. [Setup on a MacBook Pro M1 Pro (16 GB)](#9-setup-on-a-macbook-pro-m1-pro-16-gb)
10. [Current status and next steps](#10-current-status-and-next-steps)

## 1. What was built

| Stage | Where | What | Kind |
|---|---|---|---|
| **M1** | `server-api/src/intelligence/` | Admin-only, read-only API that turns raw readings into one row per complete local hour per site (contract v1), plus a data-quality report | Data engineering; no ML |
| **M2** | `forecasting/` (Python package `cz_forecast`) | Day-ahead hourly forecasts of **solar generation** and **household load**, per site. Baselines and ML models are compared in a walk-forward backtest and chosen by a statistical rule. P10/P50/P90 forecast ranges. | ML and statistics |

**Design rules that run through both stages:**

- **Real ML must earn its place.** Every ML model is compared against simple baselines on the same hours. It is chosen only if it beats the best baseline with a statistically reliable margin; otherwise the baseline is kept, and the model card says why.
- **No hindsight.** Models train only on days before the day they forecast. Weather inputs are forecasts as issued; observed weather is refused.
- **Synthetic and real data never mix.** Every file and result carries `dataKind`. Synthetic results are labelled as such.
- **Missing data is `null`, never `0`.**

## 2. Architecture

```
 MongoDB (SolarSample readings)                    weather forecasts (as issued)
            │                                                    │
            ▼                                                    │
 server-api  ── M1 ──────────────────────────────┐              │
   intelligence/feature-view   (pure functions)   │              │
   intelligence.service        (range checks)     │              │
   intelligence.controller     (ADMIN, behind     │              │
                                feature flag)     │              │
            │  GET …/hours  →  SiteHour v1 JSON   │              │
            ▼                                     │              │
 forecasting/ ── M2 (offline, no network, no DB) ─┴──────────────┘
   contract.py   load + validate SiteHour v1 and WeatherHour files
   features.py   leakage-safe features, baselines
   models.py     ML registry (CatBoost, LightGBM, XGBoost, sklearn HGB, ridge)
   backtest.py   walk-forward, expanding window
   evaluate.py   point metrics + selection rule
   intervals.py  P10/P50/P90 ranges, calibration gate, range selection
   pipeline.py   one run per site and target → model card + saved models
            │
            ▼
 runs/<dataKind>/<siteId>/<target>/<runId>/   (git-ignored, stays local)
   model_card.json · model.joblib · ranges.joblib · backtest_predictions.csv.gz
```

- **The only interface between M1 and M2 is the versioned contract** (`FEATURE_VIEW_VERSION = 1`).
- **M2 never calls the platform.** It reads JSON files exported from the M1 endpoint, so it can be developed, tested and evaluated with no access to production.
- The test fixture `forecasting/tests/fixtures/m1_series_v1.json` is produced by the real TypeScript builder, via `make_m1_fixture.ts`. That keeps the two sides of the contract in step.

## 3. M1: site-hour feature view (`server-api`)

- **Off by default.** It is enabled only when `INTELLIGENCE_FEATURE_VIEW_ENABLED` is exactly `true`. When the flag is off, the endpoints return 404 (tested).
- **Admin-only and read-only.** It writes nothing.

| Endpoint (ADMIN) | Returns |
|---|---|
| `GET /api/v1/admin/intelligence/sites/:siteId/hours?from=YYYY-MM-DD&to=YYYY-MM-DD` | Complete local hours (default: last 7 days; at most 92 days per request) |
| `GET /api/v1/admin/intelligence/sites/:siteId/quality?from&to` | Data-quality report (default: last 30 days) |

**Contract v1 (`feature-view/site-hour.ts`):**

- **Hours:** one row per complete local hour in the site's time zone, keyed like MongoDB `%Y-%m-%dT%H%z`.
  - A local day has 23, 24 or 25 rows (DST). Zones such as +05:30 work.
  - Hours without readings are listed, flagged `NO_DATA`, with `null` values.
- **Energy uses the same method as the energy history:** average power per installation-hour × 1 h, with charge and discharge split per reading. The hours of a day add up to the energy-history day (tested end to end).
- **Flags:** `NO_DATA`, `PARTIAL` (coverage < 0.9), `MULTIPLE_INSTALLATIONS`, `GRID_ESTIMATED`, `SOC_BATTERY_MISMATCH`, `SOC_OUT_OF_RANGE`, `PV_NEGATIVE`.
- **Grid:** measured grid power is reported as its positive and negative parts, without assuming which one is import. `gridEstimatedNetWh` is an energy-balance estimate, not a measurement.
- **Battery:** power follows the site's configured battery source (`solar/read/battery-source.ts`); + means charging.
- **Versioning:** any change in the meaning of a field bumps `FEATURE_VIEW_VERSION`.

**Quality report (`feature-view/quality.ts`):**

- coverage and gaps;
- reading interval;
- which signals are present;
- sign and range checks;
- a dependency list: time zone, coordinates, PV / load / battery / SoC signals, grid measurement and sign convention, battery source, sign and limits, tariff, weather.

**Files:**

- **New:**
  - `server-api/src/intelligence/` (module, controller, service, `feature-view/`, README, unit specs);
  - `server-api/test/intelligence-feature-view.e2e-spec.ts`;
  - `server-api/test/intelligence-disabled.e2e-spec.ts`.
- **Changed** (18 added lines):
  - `server-api/.env.example` (flag, default `false`);
  - `src/__shared__/config/app.config.ts`;
  - `src/__shared__/interfaces/index.ts`;
  - `src/app.module.ts`.

## 4. M2: forecasting package (`forecasting/`)

Full details are in [`forecasting/README.md`](forecasting/README.md). In short:

- **Setting:** forecasts are issued at local midnight, for every hour of that local day. Inputs:
  - readings from earlier days;
  - the day-ahead weather forecast;
  - the calendar;
  - sun position (when coordinates are known).

**Baselines (not ML):**

| Target | Baselines |
|---|---|
| Both | Same hour yesterday; same hour last week; same-hour mean of the last 14 days |
| Solar (PV) | The platform's current method (`base_platform_ratio`): forecast irradiance × the 80th percentile of PV/irradiance over 7 days |
| Load | The 4-week mean of the same hour on the same day type (weekday or weekend) |

**ML models:**

- CatBoost, LightGBM, XGBoost and scikit-learn HistGradientBoosting (gradient-boosted trees);
- ridge regression as a linear reference.
- Hyper-parameters are fixed; there is no tuning yet.

**Backtest:** walk-forward with an expanding window. It trains on the first 56 days and retrains every 7 days. A model never sees the day it is scored on, and a test checks this.

**Point selection, per site and target:**

1. An ML model qualifies only if the moving-block bootstrap confidence interval (7-day blocks, 4000 resamples) of its per-day MAE difference to the best baseline lies entirely below 0.
2. The interval is Bonferroni-corrected for the number of models (family-wise α = 0.05).
3. Among qualifying models, the lowest MAE wins. If none qualifies, the best baseline is kept.

**Outputs:** each run writes a **model card** (`model_card.json`). It records:
- inputs and data range;
- excluded hours;
- models compared and unavailable ones, with the reason;
- metrics, the selection and its reason;
- the code fingerprint;
- `dataKind`, plus `validatedOnRealData: false` and a fixed disclaimer for synthetic runs.

**Synthetic data:** `synthetic.py` invents a site. It includes learnable structure:
- morning shading;
- day-type habits;
- temperature-driven heating;
- inverter clipping;
- soiling.

It also includes noise nobody can forecast:
- EV charging sessions;
- a holiday;
- outages;
- realistic weather-forecast error.

**Real data:** a `real` run needs `--approval-ref <ref>` (the approved read-only export). It refuses `synthetic-` site ids and writes to `runs/real/`.

## 5. Forecast ranges, the calibration gate and `no_valid_calibrated_range`

The charge planner (M5) will need to know how wrong a forecast can be. Each run therefore also builds and scores **P10 / P50 / P90** ranges per hour.

| Method | Kind | How |
|---|---|---|
| `conformal:<point>` | statistics | Split-conformal order statistics of the point forecaster's own out-of-sample errors over the previous 56 scored days, per hour of day |
| `conformal-level:<point>` | statistics | The same P10 and P90. The P50 also follows the last 7 days (see below). **Experimental.** |
| `q_catboost`, `q_sklearn_hgb`, `q_lightgbm`, `q_xgboost` | ML | Quantile regression, one model per quantile. Sorted so quantiles never cross. For PV, trained on daylight hours only. |

- **Scoring:**
  - mean pinball loss over the three quantiles;
  - each quantile's hit rate (share of hours with actual ≤ forecast; ideal 0.10 / 0.50 / 0.90);
  - P10–P90 coverage (ideal 0.80);
  - mean width.
- Known solar night hours are excluded.
- The **reference** is the conformal range around the best baseline.

### Selection rule (implemented in `intervals.choose_range`)

1. **Calibration gate.** A range is eligible only if:
   - its P10–P90 coverage is within **0.70–0.90**;
   - its P10 hit rate is within **0.03–0.17** and its P90 hit rate within **0.83–0.97** (tolerance 0.07);
   - its P50 hit rate is within **0.45–0.55** (tolerance 0.05).
2. **Statistical comparison.** Each range is compared with the reference using a moving-block bootstrap interval of the per-day pinball difference. The interval is Bonferroni-corrected for all compared methods.
3. **Decision:**

| Situation | Result |
|---|---|
| The reference **passes** the gate | It competes normally. A calibrated range replaces it only if it is significantly better (interval entirely below 0); the lowest pinball among those wins. Otherwise the reference is selected. |
| The reference **fails** the gate | The calibrated range with the lowest pinball among those **not significantly worse** than the reference (interval lower bound ≤ 0) is selected. |
| No range passes the gate, **or** the reference fails and every calibrated range is significantly worse | **`status: no_valid_calibrated_range`**, and no range is selected. |

**What `no_valid_calibrated_range` means:**

- **There is no range for this site and target that can be trusted.** A range that fails the calibration gate is never selected silently, including the reference.
- **The run still completes,** and the point forecast is still selected and saved.
- The model card's `ranges` section records `status`, `reason` and each method's gate result (`calibrationGate`), plus `gatedOut` and `referencePassesGate`.
- `ranges.joblib` stores the status and reason.
- `pipeline.predict_day_range()` refuses to produce a range, with an error naming the status. Downstream code (M5) must treat this as "no range available", for example by planning conservatively. It must never fall back to an uncalibrated range.

**Why the gate exists:** pinball loss alone also rewards a sharp median. Without the gate, quantile models with only 53–61% coverage (instead of 80%) were selected on 4 of 6 synthetic site/target pairs.

### The 7-day level adjustment is experimental

- **Origin:** `conformal-level` was added after the load P50 on synthetic sites was found to be biased low (hit rates 0.41–0.44).
  - **Cause:** the 4-week load profile lags the seasons. Its median error is negative while heating load falls and positive while it rises.
  - The 56-day error window carried the previous season's sign, and pushed the P50 down while the baseline was already too low.
- **How it works:** the P50 moves by the median error of the last 7 days minus the median error of the whole 56-day window. It stays between P10 and P90, which are unchanged, so coverage is exactly that of the plain conformal range.
- **Its limitation:** **the 7-day window was chosen after comparing 7, 14 and 28 days on the same three synthetic sites it was then evaluated on.** Its synthetic results therefore flatter it.
  - It is **experimental** and still needs **independent validation on approved real-site history** before it is relied on.
  - Every model card carries this note (`ranges.levelAdjustmentNote`).
  - It is only a candidate: the selection rule decides per site whether it is used.

## 6. Test results

| Suite | Result | When |
|---|---|---|
| `forecasting/` pytest | **42 passed** | 28 Dec 2026 |
| `server-api` unit tests (`npx jest`) | **23 suites, 301 passed, 1 todo** | 28 Dec 2026 |
| `server-api` type check (`npx tsc --noEmit`) | clean | 28 Dec 2026 |
| `server-api` ESLint on all changed and new files (`npx eslint`, no `--fix`) | 0 errors, 2 warnings (non-null assertions in an e2e spec) | 28 Dec 2026 |
| `server-api` e2e, full (`npm run test:e2e`) | 27 suites passed, 1 skipped (272 tests passed, 2 skipped); includes the 9 new intelligence e2e tests | 16 Dec 2026. **Not rerun on 28 Dec:** the e2e stack needs `redis-server` and `redis-cli` on `PATH`, and they weren't available on the machine. Rerun it on the M1 Pro (section 9). |

**What the tests cover:**

- **M1:**
  - local-hour keys across DST and half-hour zones;
  - hour building and flags;
  - quality report;
  - range validation;
  - flag off → 404;
  - end to end, hours summing to the energy-history day.
- **M2:**
  - the contract loader against the real-builder fixture;
  - leakage (no future data in features; observed weather refused);
  - train-before-score in the backtest;
  - the selection rule (clear win, tie, Bonferroni);
  - synthetic/real separation and approval;
  - the platform-ratio baseline;
  - conformal order statistics and calibration on a known error;
  - quantile models trained on earlier days, never crossing, and PV daylight-only training;
  - the calibration gate, including the P50 check;
  - `choose_range`: every branch, including both `no_valid_calibrated_range` cases;
  - P10/P90 identical with and without the level adjustment;
  - saving and predicting a range, and refusing when there is none.

**A known flaky unit test (pre-existing, unchanged):** in `server-api`, `solar-live.service.spec.ts` "switches an open stream…" can exceed Jest's 5 s timeout on a heavily loaded machine. The failure was reproduced with a forced short timeout and gives the identical signature. It passes in ~0.2 s normally, and passed on 28 Dec.

## 7. Synthetic results

> **SYNTHETIC: three invented sites** (`synthetic-7`, `synthetic-11`, `synthetic-23`), 365 days each, with 56 training days.
> These numbers show the pipeline finds learnable structure. **They say nothing about accuracy on real sites.**

The runs used:
- inputs from `python -m cz_forecast synth --seed <7|11|23> --days 365`;
- `--lat 50.1 --lon 8.7`, both targets;
- the 21 Dec 2026 code (fingerprint `96fb3ca518ad82c7`).

The current code produces the same selections: the 28 Dec selection rule was re-applied to the saved predictions, with identical confidence intervals, and every status is `selected`. Run outputs stay local (`runs/` is git-ignored). Re-running the commands above reproduces them.

### Point forecasts (MAE in Wh per hour; scored on about 306–309 days)

| Site | Target | Best baseline (MAE) | Best ML (MAE, vs baseline) | Selected | Why |
|---|---|---|---|---|---|
| synthetic-7 | PV | same hour yesterday (155.4) | sklearn_hgb (119.4, −23%) | **sklearn_hgb** | significant; lowest MAE |
| synthetic-11 | PV | same hour yesterday (191.9) | ridge (130.5, −32%) | **ridge** | significant; lowest MAE |
| synthetic-23 | PV | same hour yesterday (176.5) | ridge (127.3, −28%) | **ridge** | significant; lowest MAE |
| synthetic-7 | Load | 4-week day-type profile (360.4) | ridge (328.5, −9%) | **ridge** | significant |
| synthetic-11 | Load | 4-week day-type profile (354.7) | sklearn_hgb (331.1, −7%) | **baseline kept** | no ML model was reliably better |
| synthetic-23 | Load | 4-week day-type profile (329.6) | ridge (308.0, −7%) | **ridge** | significant |

- **The platform's current PV method** (`base_platform_ratio`) scored 209.6–216.7 MAE, worse than "same hour yesterday" on these synthetic sites. The synthetic morning shading is one likely reason. Real data is needed to judge it.
- **CatBoost** qualified for PV on all three sites but never had the lowest MAE, and never qualified for load.
- **LightGBM and XGBoost were not run.** They need an OpenMP runtime that wasn't available on the development machine (section 10).

### Forecast ranges (selected range per site and target)

Hit rates are P10 / P50 / P90 (ideal 0.10 / 0.50 / 0.90). Coverage is the share inside P10–P90 (ideal 0.80). Pinball and width are in Wh.

| Site | Target | Selected range | Pinball | Hit rates | Coverage | Width | Why |
|---|---|---|---|---|---|---|---|
| synthetic-7 | PV | `conformal:sklearn_hgb` | 79.2 | .098 / .517 / .925 | .844 | 875 | calibrated, significantly better than the reference (−30.1) |
| synthetic-11 | PV | `conformal:ridge` | 81.3 | .106 / .516 / .916 | .827 | 881 | calibrated, significantly better (−51.5) |
| synthetic-23 | PV | `conformal:ridge` | 77.3 | .101 / .517 / .910 | .826 | 822 | calibrated, significantly better (−46.6) |
| synthetic-7 | Load | `conformal-level:ridge` | 106.5 | .074 / .486 / .896 | .822 | 1241 | reference fails the P50 check (.411); calibrated and not significantly worse |
| synthetic-11 | Load | `conformal-level:base_profile_daytype_4w` | 107.0 | .081 / .503 / .871 | .791 | 1175 | reference fails the P50 check (.416); calibrated and not significantly worse |
| synthetic-23 | Load | `conformal-level:ridge` | 95.9 | .101 / .507 / .918 | .818 | 1161 | calibrated, significantly better than the reference (−5.6) |

**Observations:**

- **Every selected range passes every calibration check on all 6 site/target pairs.**
- **For PV, the range around the ML forecast is 27–42% narrower** than the reference range (around "same hour yesterday": 1210–1524 Wh), at the same coverage.
- **Quantile models (`q_catboost`, `q_sklearn_hgb`) failed the gate everywhere.** Their coverage was 0.49–0.61: too narrow on both tails, even though their medians were good.
- **For load, the gains over the reference are small** (2–6 Wh pinball). The main gain is a calibrated median.
- **For PV, the level adjustment is slightly worse** (+1.5 to +2.3 Wh) and was not selected. PV errors show no seasonal drift to correct.

## 8. Limitations

- **Synthetic data only.** No accuracy, savings or performance claim can be made until the pipeline runs on approved real historical data.
- **The 7-day level adjustment is experimental** (section 5).
- **Site coordinates are required for weather-based forecasting.** Without them there is no weather input or sun position, and PV forecasting falls back to history-only baselines.
- **Weather forecast history:** training and backtests must use forecasts *as issued*. The platform caches only today's forecast, so real backtests need forecasts archived from now on, or a historical-forecast source. Observed or reanalysis weather would overstate accuracy.
- **History length:** at least about 8 weeks for a first backtest. A full year is needed before seasonal effects are learned rather than extrapolated.
- **One installation per site.** Hours with several installations are excluded until source arbitration exists.
- **PV is measured output, not potential:** curtailment (full battery, export limit) is learned as if it were the solar resource.
- **Fixed hyper-parameters; no tuning.** Quantile models are overconfident out of sample, and calibrated quantile regression was deliberately left out for now.
- **LightGBM and XGBoost are untested** in the backtests (OpenMP; section 10).
- **Real data path not exercised:** `--data-kind real` is implemented and tested on fixtures, but has never been run on a real export.

## 9. Setup on a MacBook Pro M1 Pro (16 GB)

Every pinned Python package has a native Apple Silicon (arm64) wheel for Python 3.14, so nothing needs compiling. 16 GB of RAM is plenty. A three-site backtest runs comfortably with one OpenMP thread per process (below).

### 9.1 Prerequisites

1. **Command-line tools** (git, compilers):
   ```bash
   xcode-select --install
   ```
2. **Node.js 20 LTS**, the version CI uses. Use the macOS **ARM64** installer from <https://nodejs.org>, or a version manager. Check:
   ```bash
   node -v            # v20.x
   node -p process.arch   # arm64
   ```
3. **Python 3.14** from <https://www.python.org/downloads/macos/> (universal2 installer). Check that it runs natively:
   ```bash
   python3.14 -c "import platform; print(platform.machine())"   # arm64
   ```
   python.org Python ships without CA certificates. Run the bundled `Install Certificates.command` once (in `/Applications/Python 3.14/`). Never disable certificate verification.
4. **For the server e2e tests only:** `redis-server` and `redis-cli` (7.x) on `PATH`. MongoDB is started automatically by `mongodb-memory-server`, which downloads a `mongod` binary on first run. Get Redis in either of these ways:
   - your usual package manager; or
   - from source: download `redis-7.2.x.tar.gz` from <https://download.redis.io/releases/>, check its SHA-256 against <https://github.com/redis/redis-hashes>, then `make` and add its `src/` folder (holding both binaries) to `PATH`.

Make sure no shell is running under Rosetta: `uname -m` must print `arm64`.

### 9.2 Clone

```bash
git clone https://github.com/CARBONOZ-RENEWABLES/login.carbonoz.com.git
cd login.carbonoz.com
git checkout feature/intelligence-feature-view
git log --oneline -1
```

### 9.3 Forecasting package (M2)

```bash
cd forecasting
python3.14 -m venv .venv
.venv/bin/python -m pip install --upgrade pip
.venv/bin/python -m pip install -r requirements-lock.txt
.venv/bin/python -c "import platform; print(platform.machine())"     # arm64
PYTHONPATH=src .venv/bin/python -m pytest -q                         # expect 42 passed
PYTHONPATH=src .venv/bin/python -m cz_forecast models                # which ML libraries can run here
```

- `cz_forecast models` will most likely list **LightGBM and XGBoost as unavailable**, because macOS has no OpenMP runtime (`libomp`) by default. That is expected; the tests and backtests run without them. Installing an OpenMP runtime is a separate decision that is on hold (section 10). Don't install one just for this.

**Reproduce the synthetic results** (section 7):

```bash
export PYTHONPATH=src OMP_NUM_THREADS=1
for s in 7 11 23; do
  .venv/bin/python -m cz_forecast synth --seed $s --days 365 --out runs/synthetic-input-$s
done
for s in 7 11 23; do
  .venv/bin/python -m cz_forecast backtest --data-kind synthetic \
    --hours runs/synthetic-input-$s/site_hours.json \
    --weather runs/synthetic-input-$s/weather_forecast.json \
    --lat 50.1 --lon 8.7 --target both --out runs &
done; wait
.venv/bin/python -m cz_forecast summary runs/synthetic/*/*/*
```

- Keep `OMP_NUM_THREADS=1` when running backtests in parallel. Otherwise each process starts one OpenMP thread per core and they slow each other down badly.
- Results go to `runs/synthetic/…`, which is git-ignored.

### 9.4 Server (M1)

```bash
cd server-api
npm ci
npx prisma generate
npx tsc --noEmit
npx eslint src/intelligence test/intelligence-*.ts     # do NOT use `npm run lint`: it runs with --fix
npx jest                                               # unit tests: 23 suites
npx jest src/intelligence                              # only the M1 unit tests
npm run test:e2e                                       # needs redis-server and redis-cli on PATH
```

- **Enabling the feature view in a local environment** is only for local testing: set `INTELLIGENCE_FEATURE_VIEW_ENABLED=true` in your local `.env`. Never enable it anywhere else without a decision to do so.
- The e2e suites start their own MongoDB (in memory), Redis and a mock Keycloak. They need no `.env` and touch no shared services.

## 10. Current status and next steps

**Status:**

| Item | Status |
|---|---|
| M1 feature view | Built and tested. Off by default. Not deployed. |
| M2 point forecasting | Built and tested on synthetic data. Not validated on real data. |
| M2 forecast ranges, calibration gate, `no_valid_calibrated_range` | Built and tested on synthetic data. |
| 7-day level adjustment | **Experimental.** Needs independent validation on approved real history. |
| LightGBM / XGBoost comparison | Not run (no OpenMP runtime on the development machine). |
| M3 and later (prices, plans, learning policy, control) | **Not started.** |

**Branch and dependencies:** this work is on `feature/intelligence-feature-view`. It is built on top of three earlier, still-open pull requests and needs them:
- #29, signed hourly energy averages;
- #31, per-site battery source; M1 imports `solar/read/battery-source.ts` from it;
- #32, CO₂ tracking.

Those must be reviewed and merged first, in order, or this branch rebased once they are.

**Next steps:**

1. **OpenMP for LightGBM and XGBoost.** Decide on the machine, then add a project-local OpenMP runtime whose architecture matches the venv (arm64 on the M1 Pro). Verify its SHA-256 against the package index's metadata. No Homebrew or system-wide change. Then run the full library comparison.
2. **Re-run the e2e suite** on the M1 Pro (section 9.4).
3. **Real-data validation** (needs approval for a read-only export):
   - export each site's hours through the M1 endpoint;
   - archive weather forecasts as issued, with site coordinates;
   - run with `--data-kind real --approval-ref <ref>`.

   This is also the independent validation the 7-day level adjustment needs.
4. **Optional, held back for now:** calibrated (conformalised) quantile regression as a further range candidate.
5. **Only then M3.**

"""Per-site run: backtest → select → fit the selected forecaster on all usable
history → write a model card. One run = one site, one target, one data kind.

Separation of synthetic and real results:
- output goes to ``<out>/<dataKind>/<siteId>/<target>/<runId>/``;
- every card and metrics file carries ``dataKind`` and, for synthetic data,
  ``validatedOnRealData: false`` with a fixed disclaimer;
- a ``real`` run needs an approval reference (the approved read-only export)
  and refuses a synthetic site id.
"""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path

import joblib
import numpy as np
import pandas as pd

from . import __version__
from . import models as M
from .backtest import QUANTILES, quantile_training_rows, walk_forward
from .contract import SiteHours, Weather
from .evaluate import metrics, select
from .features import Design, Target, build
from .intervals import LEVEL_DAYS, conformal_table, evaluate_ranges

SYNTHETIC_DISCLAIMER = (
    "SYNTHETIC DATA: these numbers test the pipeline only. They are not "
    "evidence of forecast accuracy on any real site."
)


def code_fingerprint() -> str:
    h = hashlib.sha256()
    for p in sorted(Path(__file__).parent.glob("*.py")):
        h.update(p.name.encode())
        h.update(p.read_bytes())
    return h.hexdigest()[:16]


#: Taken when the package is loaded, so a card names the code that actually ran.
CODE_FINGERPRINT = code_fingerprint()


@dataclass
class RunConfig:
    target: Target
    models: list[str] | None = None
    min_train_days: int = 56
    retrain_every: int = 7
    seed: int = 0
    latitude: float | None = None
    longitude: float | None = None
    approval_ref: str | None = None
    #: Quantile models for forecast ranges; None = every available one, [] = none
    #: (conformal ranges are always evaluated).
    quantile_models: list[str] | None = None


def _check_kind(site: SiteHours, weather: Weather | None, cfg: RunConfig):
    if weather is not None and weather.data_kind != site.data_kind:
        raise ValueError("site hours and weather must be the same data kind")
    if site.data_kind == "real":
        if not cfg.approval_ref:
            raise ValueError("a real-data run needs --approval-ref (the approved export)")
        if site.site_id.startswith("synthetic-"):
            raise ValueError("synthetic site id in a real-data run")


def run(site: SiteHours, weather: Weather | None, cfg: RunConfig, out_root: str | Path) -> Path:
    _check_kind(site, weather, cfg)
    design = build(site, cfg.target, weather, cfg.latitude, cfg.longitude)
    names = M.available_models(cfg.models)
    qnames = M.available_quantile_models(cfg.quantile_models)
    bt = walk_forward(
        design, names, cfg.min_train_days, cfg.retrain_every, cfg.seed,
        quantile_models=qnames,
    )
    met = metrics(bt)
    sel = select(bt, seed=cfg.seed)
    ranges = evaluate_ranges(bt, sel["selected"], sel["bestBaseline"], seed=cfg.seed) if sel.get("selected") else None

    created = datetime.now(timezone.utc)
    run_id = created.strftime("%Y%m%dT%H%M%SZ")
    out = Path(out_root) / site.data_kind / site.site_id / cfg.target / run_id
    out.mkdir(parents=True, exist_ok=False)

    final = fit_final(design, sel["selected"], cfg.seed)
    joblib.dump(final, out / "model.joblib")
    if ranges and ranges.get("selected"):
        final_range = fit_final_range(design, bt, ranges["selected"], cfg.seed)
    else:
        final_range = {"kind": "none", "status": ranges["status"] if ranges else "no_point_forecaster",
                       "reason": ranges["reason"] if ranges else "no point forecaster was selected"}
    joblib.dump(final_range, out / "ranges.joblib")
    bt.predictions.to_csv(out / "backtest_predictions.csv.gz")

    usable = design.frame[design.frame["usable"]]
    card = {
        "dataKind": site.data_kind,
        "validatedOnRealData": False,
        **({"disclaimer": SYNTHETIC_DISCLAIMER} if site.data_kind == "synthetic" else {
            "approvalRef": cfg.approval_ref,
            "note": "Real-data backtest. Accuracy statements need review of this card and the data-quality report.",
        }),
        "siteId": site.site_id,
        "target": cfg.target,
        "createdAt": created.isoformat(),
        "package": {"version": __version__, "codeFingerprint": CODE_FINGERPRINT},
        "input": {
            "featureViewVersion": site.version,
            "timezone": site.timezone,
            "from": str(design.frame["localDate"].min()),
            "to": str(design.frame["localDate"].max()),
            "hours": int(len(design.frame)),
            "usableHours": int(len(usable)),
            "excludedHours": int((~design.frame["usable"]).sum()),
            "weather": None if weather is None else {
                "kind": weather.kind, "source": weather.source, "dataKind": weather.data_kind,
            },
            "coordinates": design.has_coordinates,
            "warnings": site.meta.get("warnings", []),
        },
        "setting": "day-ahead, issued at local midnight, hourly",
        "backtest": {
            "method": "walk-forward, expanding window",
            "minTrainDays": cfg.min_train_days,
            "retrainEveryDays": cfg.retrain_every,
            "folds": len(bt.folds),
        },
        "modelsCompared": {"ml": names, "baselines": design.baselines,
                           "unavailable": {k: v for k, v in M.availability().items() if not v["available"]}},
        "features": design.features,
        "metrics": met,
        "selection": sel,
        "finalModel": {k: v for k, v in final.items() if k != "model"},
        "ranges": ranges,
        "rangeModelsCompared": {
            "ml": qnames,
            "unavailable": [n for n in M.QUANTILE_REGISTRY if n not in qnames and cfg.quantile_models is None],
        },
        "finalRange": {k: v for k, v in final_range.items() if k != "models"},
    }
    (out / "model_card.json").write_text(json.dumps(card, indent=2, default=str))
    return out


def fit_final(design: Design, selected: str | None, seed: int = 0) -> dict:
    """The forecaster to keep: an ML model trained on all usable hours, or a baseline rule."""
    if selected is None:
        return {"kind": "none"}
    if selected.startswith("base_"):
        return {"kind": "baseline", "name": selected, "target": design.target}
    f = design.frame[design.frame["usable"]]
    model = M.fit(selected, f[design.features], f["actual"].to_numpy(), seed=seed)
    return {
        "kind": "ml", "name": selected, "target": design.target, "model": model,
        "features": design.features, "trainedRows": int(len(f)),
        "trainedUntil": str(f["localDate"].max()),
    }


def predict_day(final: dict, design: Design, day: str) -> pd.Series:
    """Day-ahead forecast (Wh per hour) of local day `day` from a fitted forecaster.
    The design must contain the day (its weather forecast and calendar)."""
    rows = design.frame[design.frame["localDate"] == day]
    if rows.empty:
        raise ValueError(f"{day} is not in the design")
    if final["kind"] == "baseline":
        p = rows[final["name"]].to_numpy(dtype=float)
    elif final["kind"] == "ml":
        if final["features"] != design.features:
            raise ValueError("feature set differs from the one the model was trained on")
        p = M.predict(final["model"], rows[design.features])
    else:
        raise ValueError("no forecaster")
    p = np.where(rows["known_night"].to_numpy(), 0.0, np.clip(p, 0, None))
    return pd.Series(p, index=rows.index, name=f"{final['target']}_forecast_wh")


def fit_final_range(design: Design, bt, selected: str, seed: int = 0, quantiles=QUANTILES) -> dict:
    """The range method to keep: a residual table around a point forecaster
    (from the backtest's out-of-sample errors), or quantile models refitted
    on all usable hours that are not known night (as in the backtest)."""
    if selected.startswith("conformal"):
        method, point = selected.split(":", 1)
        level = LEVEL_DAYS if method == "conformal-level" else None
        return {"kind": "conformal", "method": method, "point": point,
                **conformal_table(bt.predictions, point, quantiles, level_days=level)}
    f = quantile_training_rows(design.frame)
    models_ = M.fit_quantiles(selected, f[design.features], f["actual"].to_numpy(), quantiles, seed=seed)
    return {
        "kind": "quantile_model", "name": selected, "quantiles": list(quantiles),
        "models": models_, "features": design.features, "trainedRows": int(len(f)),
    }


def predict_day_range(final_point: dict, final_range: dict, design: Design, day: str) -> pd.DataFrame:
    """P10 / P50 / P90 (Wh per hour) for local day `day`; night hours are 0."""
    rows = design.frame[design.frame["localDate"] == day]
    if rows.empty:
        raise ValueError(f"{day} is not in the design")
    cols = [f"p{round(q * 100):02d}" for q in final_range.get("quantiles", QUANTILES)]
    if final_range["kind"] == "conformal":
        point = final_range["point"]
        if point.startswith("base_"):
            base = rows[point].to_numpy(dtype=float)
        elif final_point.get("name") == point:
            base = predict_day(final_point, design, day).to_numpy()
        else:
            raise ValueError(f"range is built around {point}, which is not the kept forecaster")
        offs = np.array([final_range["byHour"].get(int(h), final_range["pooled"]) for h in rows["hourOfDay"]])
        band = np.sort(np.clip(base[:, None] + offs, 0, None), axis=1)
        shift = final_range.get("levelShiftWh") or 0.0
        qs_ = list(final_range.get("quantiles", QUANTILES))
        if shift and 0.5 in qs_:
            m = qs_.index(0.5)
            band[:, m] = np.clip(band[:, m] + shift, band[:, 0], band[:, -1])
    elif final_range["kind"] == "quantile_model":
        if final_range["features"] != design.features:
            raise ValueError("feature set differs from the one the range models were trained on")
        band = M.predict_quantiles(final_range["models"], rows[design.features])
    else:
        raise ValueError(f"no range method: {final_range.get('status', 'none')} ({final_range.get('reason', '')})")
    band[rows["known_night"].to_numpy()] = 0.0
    return pd.DataFrame(band, index=rows.index, columns=cols)

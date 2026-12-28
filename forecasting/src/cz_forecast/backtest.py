"""Walk-forward backtest: the only basis for choosing a model.

For each block of `retrain_every` test days, every ML model is trained on
usable hours of days strictly BEFORE the block (expanding window) and
predicts the block's days. Baselines are design columns built from earlier
days only. Every forecast of day D therefore uses information available at
local midnight of D (see features.py), and no model ever sees a day it is
scored on.
"""

from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np
import pandas as pd

from . import models as M
from .features import Design


@dataclass
class BacktestResult:
    target: str
    #: Per hour of the test days: actual, usable, known_night, and one column per forecaster.
    predictions: pd.DataFrame
    ml_models: list[str]
    baselines: list[str]
    folds: list[dict] = field(default_factory=list)
    #: Quantile models: columns ``<name>_p10`` / ``_p50`` / ``_p90`` (see qcol).
    quantile_models: list[str] = field(default_factory=list)
    quantiles: tuple[float, ...] = ()


QUANTILES = (0.1, 0.5, 0.9)


def qcol(name: str, q: float) -> str:
    return f"{name}_p{round(q * 100):02d}"


def quantile_training_rows(frame: pd.DataFrame) -> pd.DataFrame:
    """Rows quantile models learn from: usable hours that are not known night."""
    return frame[frame["usable"] & ~frame["known_night"].astype(bool)]


def walk_forward(
    design: Design,
    model_names: list[str],
    min_train_days: int = 56,
    retrain_every: int = 7,
    seed: int = 0,
    on_fit=None,
    quantile_models: list[str] | tuple = (),
    quantiles: tuple[float, ...] = QUANTILES,
) -> BacktestResult:
    f = design.frame
    days = sorted(pd.unique(f["localDate"]))
    if len(days) <= min_train_days:
        raise ValueError(
            f"{len(days)} days of data; the backtest needs more than {min_train_days}"
        )
    test_days = days[min_train_days:]
    pred = f.loc[f["localDate"].isin(test_days), ["localDate", "hourOfDay", "actual", "usable", "known_night"]].copy()
    for b in design.baselines:
        pred[b] = f.loc[pred.index, b]
    for name in model_names:
        pred[name] = np.nan
    qcols = [qcol(n, q) for n in quantile_models for q in quantiles]
    for c in qcols:
        pred[c] = np.nan

    folds = []
    for i in range(0, len(test_days), retrain_every):
        block = test_days[i : i + retrain_every]
        train = f[(f["localDate"] < block[0]) & f["usable"]]
        X_train, y_train = train[design.features], train["actual"].to_numpy()
        rows = pred.index[pred["localDate"].isin(block)]
        X_test = f.loc[rows, design.features]
        folds.append({
            "from": block[0], "to": block[-1], "trainRows": int(len(train)),
            "trainUntil": train["localDate"].max() if len(train) else None,
        })
        for name in model_names:
            model = M.fit(name, X_train, y_train, seed=seed)
            if on_fit is not None:
                on_fit(name, train.index, block)
            p = M.predict(model, X_test)
            pred.loc[rows, name] = p
        # Quantile models train on daylight hours only (PV): with ~half the rows
        # exactly 0 at night, the P10/P50 pinball optimum starts at 0 and
        # sklearn's quantile boosting never leaves it. Night is forced to 0
        # anyway and is not scored. For load, known_night is always False.
        qtrain = quantile_training_rows(train)
        for name in quantile_models:
            qm = M.fit_quantiles(name, qtrain[design.features], qtrain["actual"].to_numpy(), quantiles, seed=seed)
            if on_fit is not None:
                on_fit(name, qtrain.index, block)
            qp = M.predict_quantiles(qm, X_test)
            for j, q in enumerate(quantiles):
                pred.loc[rows, qcol(name, q)] = qp[:, j]

    # Night is known in advance: every forecaster says 0 there (PV only).
    for c in design.baselines + model_names + qcols:
        pred.loc[pred["known_night"], c] = 0.0
        pred[c] = pred[c].clip(lower=0)
    return BacktestResult(
        target=design.target, predictions=pred, ml_models=model_names,
        baselines=design.baselines, folds=folds,
        quantile_models=list(quantile_models), quantiles=tuple(quantiles) if quantile_models else (),
    )

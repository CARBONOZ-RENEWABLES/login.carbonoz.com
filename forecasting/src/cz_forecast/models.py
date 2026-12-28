"""ML model registry. Every model sees the same features and is scored by the
same backtest; nothing is preferred in code. Libraries are optional: a model
whose library can't be loaded is reported as unavailable, with the reason.

Hyper-parameters are fixed, moderate defaults (no tuning in M2). Tuning, if
it is ever done, must be nested inside the walk-forward backtest, or the
backtest stops measuring out-of-sample error.
"""

from __future__ import annotations

import importlib
from dataclasses import dataclass
from typing import Callable

import numpy as np
import pandas as pd


@dataclass
class ModelSpec:
    name: str
    library: str
    make: Callable[[int], object]
    #: True: needs NaN-free input (imputed inside its pipeline).
    handles_nan: bool = True


def _catboost(seed: int):
    from catboost import CatBoostRegressor

    return CatBoostRegressor(
        iterations=600, depth=6, learning_rate=0.05, loss_function="RMSE",
        random_seed=seed, verbose=False, allow_writing_files=False, thread_count=2,
    )


def _lightgbm(seed: int):
    from lightgbm import LGBMRegressor

    return LGBMRegressor(
        n_estimators=600, learning_rate=0.05, num_leaves=31, subsample=0.8,
        subsample_freq=1, colsample_bytree=0.9, random_state=seed, verbose=-1, n_jobs=2,
    )


def _xgboost(seed: int):
    from xgboost import XGBRegressor

    return XGBRegressor(
        n_estimators=600, learning_rate=0.05, max_depth=6, subsample=0.8,
        colsample_bytree=0.9, tree_method="hist", random_state=seed, n_jobs=2,
    )


def _sklearn_hgb(seed: int):
    from sklearn.ensemble import HistGradientBoostingRegressor

    return HistGradientBoostingRegressor(
        max_iter=400, learning_rate=0.05, max_leaf_nodes=31, l2_regularization=1.0,
        random_state=seed,
    )


def _ridge(seed: int):
    from sklearn.impute import SimpleImputer
    from sklearn.linear_model import Ridge
    from sklearn.pipeline import make_pipeline
    from sklearn.preprocessing import StandardScaler

    # Linear reference: shows how much the trees add over a linear model.
    return make_pipeline(
        SimpleImputer(strategy="median", add_indicator=True), StandardScaler(), Ridge(alpha=1.0)
    )


REGISTRY: dict[str, ModelSpec] = {
    "catboost": ModelSpec("catboost", "catboost", _catboost),
    "lightgbm": ModelSpec("lightgbm", "lightgbm", _lightgbm),
    "xgboost": ModelSpec("xgboost", "xgboost", _xgboost),
    "sklearn_hgb": ModelSpec("sklearn_hgb", "sklearn", _sklearn_hgb),
    "ridge": ModelSpec("ridge", "sklearn", _ridge, handles_nan=False),
}


def availability() -> dict[str, dict]:
    """Which models can run here, with library versions or the load error."""
    out = {}
    for name, spec in REGISTRY.items():
        try:
            mod = importlib.import_module(spec.library)
            out[name] = {"available": True, "version": getattr(mod, "__version__", "?")}
        except Exception as e:  # ImportError, or OSError for a missing libomp
            lines = [ln.strip() for ln in str(e).splitlines() if ln.strip()]
            text = " ".join(lines)
            # The useful part of a dlopen failure is the missing library / symbol.
            for key in ("Library not loaded", "Symbol not found"):
                if key in text:
                    text = key + text.split(key, 1)[1].split("Referenced", 1)[0]
                    break
            msg = (text.replace("\\n", " ").strip() or type(e).__name__)[:240]
            out[name] = {"available": False, "reason": msg}
    return out


def available_models(requested: list[str] | None = None) -> list[str]:
    av = availability()
    names = requested or list(REGISTRY)
    unknown = set(names) - set(REGISTRY)
    if unknown:
        raise ValueError(f"unknown models: {sorted(unknown)}")
    return [n for n in names if av[n]["available"]]


def fit(name: str, X: pd.DataFrame, y: np.ndarray, seed: int = 0):
    model = REGISTRY[name].make(seed)
    model.fit(X, y)
    return model


def predict(model, X: pd.DataFrame) -> np.ndarray:
    return np.clip(np.asarray(model.predict(X), dtype=float), 0, None)


# --- quantile models (forecast ranges, M2b) ------------------------------------------------
# Same libraries and settings as above, trained on the pinball (quantile) loss
# for one quantile each. Their predictions are sorted per hour afterwards, so
# P10 ≤ P50 ≤ P90 always holds (independently fitted quantiles can cross).


def _q_sklearn_hgb(seed: int, q: float):
    from sklearn.ensemble import HistGradientBoostingRegressor

    return HistGradientBoostingRegressor(
        loss="quantile", quantile=q, max_iter=400, learning_rate=0.05,
        max_leaf_nodes=31, l2_regularization=1.0, random_state=seed,
    )


def _q_catboost(seed: int, q: float):
    from catboost import CatBoostRegressor

    return CatBoostRegressor(
        iterations=600, depth=6, learning_rate=0.05, loss_function=f"Quantile:alpha={q}",
        random_seed=seed, verbose=False, allow_writing_files=False, thread_count=2,
    )


def _q_lightgbm(seed: int, q: float):
    from lightgbm import LGBMRegressor

    return LGBMRegressor(
        objective="quantile", alpha=q, n_estimators=600, learning_rate=0.05,
        num_leaves=31, subsample=0.8, subsample_freq=1, colsample_bytree=0.9,
        random_state=seed, verbose=-1, n_jobs=2,
    )


def _q_xgboost(seed: int, q: float):
    from xgboost import XGBRegressor

    return XGBRegressor(
        objective="reg:quantileerror", quantile_alpha=q, n_estimators=600,
        learning_rate=0.05, max_depth=6, subsample=0.8, colsample_bytree=0.9,
        tree_method="hist", random_state=seed, n_jobs=2,
    )


QUANTILE_REGISTRY: dict[str, ModelSpec] = {
    "q_catboost": ModelSpec("q_catboost", "catboost", _q_catboost),
    "q_lightgbm": ModelSpec("q_lightgbm", "lightgbm", _q_lightgbm),
    "q_xgboost": ModelSpec("q_xgboost", "xgboost", _q_xgboost),
    "q_sklearn_hgb": ModelSpec("q_sklearn_hgb", "sklearn", _q_sklearn_hgb),
}


def available_quantile_models(requested: list[str] | None = None) -> list[str]:
    names = requested if requested is not None else list(QUANTILE_REGISTRY)
    unknown = set(names) - set(QUANTILE_REGISTRY)
    if unknown:
        raise ValueError(f"unknown quantile models: {sorted(unknown)}")
    av = availability()
    lib_ok = {spec.library: av[n]["available"] for n, spec in REGISTRY.items()}
    return [n for n in names if lib_ok[QUANTILE_REGISTRY[n].library]]


def fit_quantiles(name: str, X: pd.DataFrame, y: np.ndarray, quantiles, seed: int = 0):
    out = []
    for q in quantiles:
        m = QUANTILE_REGISTRY[name].make(seed, q)
        m.fit(X, y)
        out.append(m)
    return out


def predict_quantiles(models_, X: pd.DataFrame) -> np.ndarray:
    """(rows × quantiles), clipped at 0 and sorted so the quantiles never cross."""
    p = np.column_stack([np.asarray(m.predict(X), dtype=float) for m in models_])
    return np.sort(np.clip(p, 0, None), axis=1)

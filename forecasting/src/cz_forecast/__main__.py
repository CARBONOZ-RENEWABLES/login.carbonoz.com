"""CLI.

  python -m cz_forecast models
  python -m cz_forecast synth --seed 7 --days 365 --out runs/synthetic-input
  python -m cz_forecast backtest --data-kind synthetic \\
      --hours runs/synthetic-input/site_hours.json \\
      --weather runs/synthetic-input/weather_forecast.json \\
      --lat 50.1 --lon 8.7 --target both --out runs

A real-data run is the same command with ``--data-kind real`` and
``--approval-ref <reference of the approved read-only export>``.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from . import models as M
from .contract import load_site_hours, load_weather
from .pipeline import RunConfig, run
from .synthetic import SyntheticSite, generate


def summary(card: dict) -> str:
    """Comparison table of one model card. Synthetic cards keep their disclaimer."""
    m, s = card["metrics"], card["selection"]
    lines = [
        f"== {card['siteId']} / {card['target']}  [{card['dataKind'].upper()}]",
        card.get("disclaimer") or f"approval: {card.get('approvalRef')}",
        f"{m['daysScored']} test days, {m['hoursScored']} hours, mean actual {m['meanActualWh']:.0f} Wh",
        f"{'forecaster':26}{'MAE':>8}{'RMSE':>8}{'bias':>8}{'nMAE':>7}{'day MAE':>9}",
    ]
    for k, v in sorted(m["models"].items(), key=lambda kv: kv[1]["maeWh"]):
        lines.append(
            f"{k:26}{v['maeWh']:8.0f}{v['rmseWh']:8.0f}{v['biasWh']:8.0f}"
            f"{(v['nmae'] or 0):7.3f}{v['dailyEnergyMaeWh']:9.0f}"
        )
    for k, v in s.get("comparisons", {}).items():
        lo, hi = v["ciWh"]
        lines.append(
            f"  {k:12} vs {s['bestBaseline']}: skill {v['skillVsBestBaseline']:+.3f}, "
            f"MAE diff {s.get('ciLevel', 0.95):.1%} CI [{lo:+.0f}, {hi:+.0f}] Wh"
            f"{'  significant' if v['significant'] else ''}"
        )
    lines.append(f"selected: {s['selected']} ({s['reason']})")
    unavailable = list(card["modelsCompared"].get("unavailable", {}))
    if unavailable:
        lines.append(f"not run here: {', '.join(unavailable)}")
    rg = card.get("ranges")
    if rg:
        lines.append(
            f"-- forecast ranges (P10/P50/P90), {rg['daysScored']} days; reference {rg['reference']}"
        )
        lines.append(f"{'method':34}{'pinball':>9}{'cover':>7}{'width':>8}")
        for k, v in sorted(rg["methods"].items(), key=lambda kv: kv[1]["pinballWh"] or 0):
            gate = v.get("calibrationGate")
            warn = ("  (fails calibration gate)" if gate and not gate["passed"]
                    else "  (miscalibrated)" if v["calibrationWarning"] else "")
            lines.append(
                f"{k:34}{v['pinballWh']:9.1f}{v['coverageP10P90']:7.2f}{v['meanWidthWh']:8.0f}{warn}"
            )
        for k, v in rg.get("comparisons", {}).items():
            lo, hi = v["ciWh"]
            lines.append(
                f"  {k:32} vs reference: pinball diff {rg.get('ciLevel', 0.95):.1%} CI "
                f"[{lo:+.1f}, {hi:+.1f}] Wh{'  significant' if v['significant'] else ''}"
            )
        if rg.get("selected"):
            lines.append(f"range selected: {rg['selected']} ({rg['reason']})")
        else:
            lines.append(f"NO RANGE: {rg.get('status')} ({rg['reason']})")
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="cz_forecast")
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("models", help="which ML libraries can run here")

    s = sub.add_parser("synth", help="write a synthetic site (feature view + weather)")
    s.add_argument("--seed", type=int, default=7)
    s.add_argument("--days", type=int, default=365)
    s.add_argument("--out", required=True)

    b = sub.add_parser("backtest", help="backtest, select and fit per site")
    b.add_argument("--data-kind", choices=["synthetic", "real"], required=True)
    b.add_argument("--hours", nargs="+", required=True, help="M1 series file(s) of one site")
    b.add_argument("--weather", help="weather FORECAST file (kind: forecast)")
    b.add_argument("--lat", type=float)
    b.add_argument("--lon", type=float)
    b.add_argument("--target", choices=["pv", "load", "both"], default="both")
    b.add_argument("--models", nargs="*")
    b.add_argument("--quantile-models", nargs="*", help="range models (default: all available; none: conformal only)")
    b.add_argument("--min-train-days", type=int, default=56)
    b.add_argument("--retrain-every", type=int, default=7)
    b.add_argument("--seed", type=int, default=0)
    b.add_argument("--approval-ref")
    b.add_argument("--out", required=True)

    r = sub.add_parser("summary", help="print the comparison table of run(s)")
    r.add_argument("runs", nargs="+", help="run directories (holding model_card.json)")

    a = ap.parse_args(argv)
    if a.cmd == "summary":
        for d in a.runs:
            print(summary(json.loads((Path(d) / "model_card.json").read_text())))
        return 0
    if a.cmd == "models":
        print(json.dumps(M.availability(), indent=2))
        return 0
    if a.cmd == "synth":
        out = Path(a.out)
        out.mkdir(parents=True, exist_ok=True)
        series, forecast, observed = generate(SyntheticSite(seed=a.seed, days=a.days))
        (out / "site_hours.json").write_text(json.dumps(series))
        (out / "weather_forecast.json").write_text(json.dumps(forecast))
        (out / "weather_observed.json").write_text(json.dumps(observed))
        print(f"wrote {out} ({len(series['hours'])} hours, site {series['siteId']})")
        return 0

    site = load_site_hours(a.hours, a.data_kind)
    weather = load_weather(a.weather, a.data_kind) if a.weather else None
    targets = ["pv", "load"] if a.target == "both" else [a.target]
    for t in targets:
        cfg = RunConfig(
            target=t, models=a.models, min_train_days=a.min_train_days,
            retrain_every=a.retrain_every, seed=a.seed, latitude=a.lat,
            longitude=a.lon, approval_ref=a.approval_ref,
            quantile_models=a.quantile_models,
        )
        path = run(site, weather, cfg, a.out)
        print(path)
    return 0


if __name__ == "__main__":
    sys.exit(main())

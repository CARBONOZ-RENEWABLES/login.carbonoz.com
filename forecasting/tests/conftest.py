import pytest

from cz_forecast.contract import site_hours_from_docs, weather_from_doc
from cz_forecast.synthetic import SyntheticSite, generate


@pytest.fixture(scope="session")
def synth_120():
    """A 120-day synthetic site (small enough for fast backtests)."""
    cfg = SyntheticSite(seed=3, days=120)
    series, forecast, observed = generate(cfg)
    return {
        "cfg": cfg,
        "series": series,
        "site": site_hours_from_docs([series], "synthetic"),
        "forecast": weather_from_doc(forecast, "synthetic"),
        "observed_doc": observed,
    }

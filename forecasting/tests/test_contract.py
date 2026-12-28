import copy
import json
from pathlib import Path

import pytest

from cz_forecast.contract import (
    ContractError,
    load_site_hours,
    site_hours_from_docs,
    weather_from_doc,
)

FIXTURE = Path(__file__).parent / "fixtures" / "m1_series_v1.json"


def test_reads_the_real_m1_output():
    """Fixture written by the TypeScript M1 builder (make_m1_fixture.ts)."""
    s = load_site_hours([FIXTURE], "real")
    assert s.site_id == "fixture-site-0000000000000000"
    assert s.version == 1 and s.timezone == "Europe/Berlin"
    days = s.frame.groupby("localDate").size().to_dict()
    assert days == {"2026-10-24": 24, "2026-10-25": 25, "2026-10-26": 24}
    assert s.frame.index.is_monotonic_increasing and s.frame.index.is_unique
    # NO_DATA and PARTIAL hours exist and are not usable.
    flags = s.frame["flags"]
    assert any("NO_DATA" in f for f in flags) and any("PARTIAL" in f for f in flags)
    assert not s.frame.loc[flags.apply(lambda f: "NO_DATA" in f), "usable"].any()
    assert s.frame.loc[s.frame["usable"], "pvWh"].notna().all()


def _doc():
    return json.loads(FIXTURE.read_text())["data"]


def test_refuses_other_versions_sites_and_kinds():
    d = _doc()
    with pytest.raises(ContractError, match="version"):
        site_hours_from_docs([{**d, "version": 2}], "real")
    with pytest.raises(ContractError, match="one site"):
        site_hours_from_docs([d, {**d, "siteId": "other"}], "real")
    with pytest.raises(ContractError, match="run declared"):
        site_hours_from_docs([{**d, "dataKind": "synthetic"}], "real")
    broken = copy.deepcopy(d)
    del broken["hours"][0]["pvWh"]
    with pytest.raises(ContractError, match="lack fields"):
        site_hours_from_docs([broken], "real")


def test_joins_several_exports_and_drops_overlap():
    d = _doc()
    a = {**d, "hours": d["hours"][:40]}
    b = {**d, "hours": d["hours"][30:]}
    s = site_hours_from_docs([a, b], "real")
    assert len(s.frame) == len(d["hours"])


def test_warns_about_a_site_without_time_zone():
    s = site_hours_from_docs([{**_doc(), "timezoneSource": "default"}], "real")
    assert s.meta["warnings"]


def test_weather_must_say_what_it_is():
    hours = [{"t": 0, "irradianceWm2": 1}]
    with pytest.raises(ContractError, match="kind"):
        weather_from_doc({"hours": hours}, "real")
    with pytest.raises(ContractError, match="run declared"):
        weather_from_doc({"kind": "forecast", "dataKind": "synthetic", "hours": hours}, "real")
    w = weather_from_doc({"kind": "observed", "hours": hours}, "real")
    assert w.kind == "observed" and w.frame.index[0].year == 1970

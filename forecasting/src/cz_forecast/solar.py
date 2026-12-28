"""Sun position and clear-sky irradiance from site coordinates.

Approximations (good to roughly a degree / a few percent), enough as model
features and for night masking; not for engineering yield studies. They need
latitude and longitude: without coordinates none of this exists, which is why
coordinates are a hard requirement for solar forecasting.
"""

from __future__ import annotations

import math
from datetime import datetime

import numpy as np


def solar_elevation_deg(t_utc: datetime, latitude: float, longitude: float) -> float:
    """Solar elevation (degrees) at a UTC instant."""
    doy = t_utc.timetuple().tm_yday
    g = 2 * math.pi / 365 * (doy - 1 + (t_utc.hour - 12) / 24)
    # NOAA approximations: declination and equation of time.
    decl = (
        0.006918 - 0.399912 * math.cos(g) + 0.070257 * math.sin(g)
        - 0.006758 * math.cos(2 * g) + 0.000907 * math.sin(2 * g)
        - 0.002697 * math.cos(3 * g) + 0.00148 * math.sin(3 * g)
    )
    eqt = 229.18 * (
        0.000075 + 0.001868 * math.cos(g) - 0.032077 * math.sin(g)
        - 0.014615 * math.cos(2 * g) - 0.040849 * math.sin(2 * g)
    )
    minutes = t_utc.hour * 60 + t_utc.minute + t_utc.second / 60
    true_solar = minutes + eqt + 4 * longitude
    ha = math.radians(true_solar / 4 - 180)
    lat = math.radians(latitude)
    sin_e = math.sin(lat) * math.sin(decl) + math.cos(lat) * math.cos(decl) * math.cos(ha)
    return math.degrees(math.asin(max(-1.0, min(1.0, sin_e))))


def clear_sky_ghi(elevation_deg) -> np.ndarray:
    """Haurwitz clear-sky global horizontal irradiance (W/m²); 0 below the horizon."""
    e = np.radians(np.asarray(elevation_deg, dtype=float))
    s = np.sin(e)
    out = np.zeros_like(s)
    up = s > 0.01
    out[up] = 1098 * s[up] * np.exp(-0.057 / s[up])
    return out

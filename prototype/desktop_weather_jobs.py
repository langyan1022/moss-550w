"""Thin backwards-compatible re-export facade for delegated_turn_jobs."""
from delegated_turn_jobs import (
    DelegatedJobLimit,
    DelegatedTurnJobs,
    Forecast,
    WeatherJobLimit,
    identify_forecast,
)

DesktopWeatherJobs = DelegatedTurnJobs

__all__ = [
    "DelegatedJobLimit",
    "DelegatedTurnJobs",
    "DesktopWeatherJobs",
    "Forecast",
    "WeatherJobLimit",
    "identify_forecast",
]

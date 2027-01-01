"""Garmin Personal API client and incremental FIT sync."""

from .client import GarminClient
from .sync import sync_activities

__all__ = ["GarminClient", "sync_activities"]

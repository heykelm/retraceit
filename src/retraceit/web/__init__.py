"""Local web interface package (FastAPI + Jinja2 + htmx + Leaflet)."""

from .app import create_app

__all__ = ["create_app"]

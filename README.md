# RetraceIt

**Audit & repair smartwatch `.FIT` activity files — in your browser or locally via CLI.**

Live web analyzer (beta): **[https://retraceit.smartsolutionz.fr](https://retraceit.smartsolutionz.fr)**

> RetraceIt is an independent open-source project and is **not affiliated with, endorsed by, or sponsored by Garmin Ltd.**

---

## Features

- **Browser Analyzer (`public-site/`)**
  - Reads `.FIT` files **locally inside your browser** using a clean-room MIT FIT codec (`public-site/vendor/fit-codec.js`) — no proprietary SDK bundled.
  - Detects GPS jumps, altitude spikes/drift, and stale session/lap totals.
  - One-click demo activity (no upload required).
  - Exports repaired `.FIT` and `.GPX` files without overwriting your original file.
  - Map tiles are loaded from OpenStreetMap; optional terrain elevation lookup via Open-Elevation requires **explicit user confirmation** (up to 150 track points).
- **Local Python CLI (`src/retraceit/`)**
  - Batch audit & repair for `.FIT` files.
  - Optional local DEM elevation correction with **Copernicus GLO-30** (`pip install 'retraceit[dem]'`).
  - Preserves original activities and reports before/after metrics (distance, D+, anomalies, reliability score).
- **Experimental Cloud Sync (Paused)**
  - Serverless Garmin OAuth/webhook routes exist in `public-site/api/` for reference, marked **experimental** and currently paused/hidden from the public navigation while awaiting provider approval.

---

## Quick Start (Python CLI)

Requires Python **3.12+**.

```bash
# Install with uv (recommended)
uv sync --extra dev

# Run tests & linter
uv run pytest
uv run ruff check src tests

# Analyze a .FIT file
uv run retraceit analyze path/to/activity.fit

# Optional: install Copernicus DEM support
uv sync --extra dem
```

## Quick Start (Web Analyzer & JS Tests)

Requires Node.js **22.14+**.

```bash
cd public-site
npm test
```

You can serve `public-site/` with any static HTTP server for local offline testing (no backend or database required for the `.FIT` analyzer).

---

## Privacy & Security

- Your `.FIT` file stays inside your browser in the web analyzer.
- Map display requests tiles from **OpenStreetMap**, which reveals the approximate geographic area being viewed.
- Optional terrain elevation checks call **Open-Elevation** only after explicit confirmation in a dialog.
- No analytics trackers or advertising cookies are used.
- To report a security issue, see [SECURITY.md](SECURITY.md).

---

## License

Released under the [MIT License](LICENSE).

# Security Policy

## Reporting a Vulnerability

If you discover a security issue in RetraceIt, please **do not** open a public GitHub issue.

Instead, report it privately via GitHub Security Advisories or email the maintainer directly with:
- A clear description of the vulnerability and its impact.
- Steps to reproduce (using synthetic data only — please do not send personal GPS traces or credentials).
- Any suggested fix, if available.

## Scope

- **In scope:** The local `.FIT` browser analyzer (`public-site/`), the clean-room FIT codec (`public-site/vendor/fit-codec.js`), and the Python CLI/library (`src/retraceit/`).
- **Experimental / paused:** Cloud Garmin OAuth and webhook handlers (`public-site/api/`) are paused pending provider approval and are not exposed in the public navigation.

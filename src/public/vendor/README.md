# Vendored frontend assets (E1)

Local copies of third-party browser libraries so the dashboard works offline
(on rigs without internet) and CDN outages/supply-chain drift can't break it.

| Library | Version | Source |
|---|---|---|
| Chart.js | 4.6.4 (pinned to 4.x line) | https://cdn.jsdelivr.net/npm/chart.js@4/dist/chart.umd.min.js |
| CoreUI CSS | 4.3.0 | https://cdn.jsdelivr.net/npm/@coreui/coreui@4.3.0/dist/css/coreui.min.css |
| Font Awesome | 6.0.0 | https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.0.0/ |

Updating: re-download the file from the source URL above, overwrite, and bump
the version in this table. `index.html` references these via `vendor/...`
relative paths; the build copies `src/public/` (including `vendor/`) to `dist/`.
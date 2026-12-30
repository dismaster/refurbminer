# Build Scripts

This directory contains build scripts for the refurbminer project.

## copy-public.js
A Node.js script that copies public files from `src/public` to `dist/public`.
This is the default method used by `npm run build`.

## copy-public.sh
A shell script that does the same copying using standard Unix commands.
This is useful for Termux and other Unix-like environments.

## Usage

The build process automatically uses `copy-public.js` via the `postbuild` script.

Build script overview (duplicates `build:smart`/`build:only` were removed in
Phase F — use the variants below):

- `npm run build` → smart-build: detects env; `prebuild` (clean-dist.js) runs
  first, so dist is always cleaned on the standard path
- `npm run build:termux` → shell-clean + Webpack + shell-copy (Termux path,
  same as smart-build's Termux branch)
- `npm run build:tsc` → plain tsc + `postbuild` (escape hatch)
- `npm run build:webpack` → Webpack only, no env detection (escape hatch;
  `nest-cli.json` keeps `"webpack": false` so `nest start` stays on tsc)

If you encounter issues on Termux or other environments, you can try:

```bash
# Use shell script version
npm run postbuild:shell

# Use copyfiles version
npm run postbuild:copyfiles

# Use inline Node.js fallback
npm run postbuild:fallback
```

## smart-build.js

Environment-detecting build dispatcher used by `npm run build`
(Termux → Webpack, fallback/no-SWC → tsc, otherwise Webpack+SWC).
Unit-tested (`smart-build.spec.ts`).

## test-ip-detection.js

Linux/Termux-only diagnostic: compares IP-detection methods (ifconfig,
ip route, …) against each other. Moved here from the repo root (Phase F3).
Run manually on a Linux/Termux rig: `node scripts/test-ip-detection.js`.

## Config backups (.bak)

`config.service.ts` creates timestamped `.bak` backups of `config/config.json`
(before each sync, at most one per 5 minutes) and prunes them automatically —
`MAX_BACKUPS = 3`, newest kept, older deleted (`cleanupConfigBackups`,
unit-tested). Corrupted configs get a separate `*.corrupted.*.bak` and are
restored from the newest valid backup.

## Troubleshooting

If public files are not being copied on Termux:

1. First try: `npm run postbuild:shell`
2. If that fails: `npm run postbuild:fallback`
3. Manual copy: `cp -r src/public/* dist/public/`

Make sure the `dist` directory exists before running copy commands.

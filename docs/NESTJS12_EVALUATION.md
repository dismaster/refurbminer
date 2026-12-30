# NestJS 12 Evaluations-Spike (G2)

Date: 2026-12-30 · Scope: Decision-Doku only, **kein Upgrade** (per Plan G2).
Current: NestJS 11.2.16 · v12.0.0 released 2026-08-27, latest 12.8.0 (2026-12-29).

## Decision: **NO-GO (currently)** — revisit mid-2027 or when a v12-only feature is needed.

## Why

1. **Lifecycle-hook ordering is a real risk here.** v12 runs hooks "by component
   hierarchy level" instead of module/import order. This codebase has 10 services
   with `onModuleInit` and `app.module.ts` explicitly comments on order dependence
   ("Core modules (order matters…)", "Bootstrap must run before MinerManager").
   Every one of those assumptions needs re-audit; the dependency-graph edge
   (Bootstrap injects MinerManager) already means MinerManager inits first in v11
   too — the comment's mental model is partly accidental today, which is exactly
   what v12 makes surface.
2. **Custom build pipeline.** `build:termux` and the standard path use
   `nest build --builder webpack` with a hand-rolled `webpack.config.js`
   (hardened in Phase F). v12's CLI direction is Rspack; webpack-builder support
   is not the documented path. Termux compatibility of any new builder is untested.
3. **No needed features from v12.** We don't use Terminus (custom `/health`),
   NATS, Fastify, or microservices. class-validator/class-transformer (added in
   Phase C) are fully supported in v12. No direct `axios` imports and no
   `instanceof AxiosError` anywhere (grep: 0) — the ESM/CJS axios split doesn't
   touch us.
4. **Pre-alpha stability > novelty.** The app is on-device mining software;
   breaking hook order or the build pipeline hurts rigs in the field.

## What v12 would force (audit summary)

| Area | Impact here |
|---|---|
| Lifecycle hooks by hierarchy level | **HIGH** — 10 `onModuleInit` services + order comments in `app.module.ts` |
| Core packages ship ESM (CJS still works via `require(esm)`) | LOW — optional; `nest upgrade` keeps module format |
| `@nestjs/axios` axios ESM/CJS split (`axios.isAxiosError`, defaults via `HttpModule.register`) | NONE — 0 direct axios usages |
| Webpack builder → Rspack direction | MEDIUM — custom `webpack.config.js` + `build:termux` need rework/testing |
| `@Optional()` not inherited by redeclared constructors (fixed in 12.1) | LOW — no subclass constructor redeclarations found |
| `@nestjs/config` Joi → Standard Schema validation | NONE — `ConfigModule.forRoot` used without validationSchema |
| Terminus `HealthIndicator` API removal | NONE — Terminus not used |
| Fastify plugins v10 | NONE — express platform |
| Node engines | OK — v12 supports Node ≥20; we pin `>=20.19` |

## Migration plan (if/when we go)

1. Branch, `npm i @nestjs/*@^12 @nestjs/cli@^12`, run `npx nest upgrade`.
2. Replace `nest build --builder webpack` with Rspack builder (or plain tsc);
   re-run Phase-F gate matrix incl. `build:termux` on a real Termux device.
3. Audit all 10 `onModuleInit` hooks: express needed order as explicit
   constructor-injection edges (never rely on import position).
4. `HttpModule.register()` defaults if axios config is ever needed.
5. Full gate: tsc, lint, 24 unit + 11 e2e, boot check, smoke on rig.
# Changelog

All notable changes to **astra-aigate** are documented here.
Version line continues from the OmniRoute seed (v3.8.50).

## [0.7.4] — Prefix-cache-preserving compression sync (2026-11-30)

The upstream v3.8.55 compression subsystem landed on the async database layer,
and the cache-hit collapse around it got fixed at the root: compaction that
rewrites the request prefix destroys upstream prompt caching, so the reactive
head-drop is now anchored and quantised (16-message buckets, no per-turn
numbers in the summary line) and the sent prompt stays byte-identical inside a
bucket. Measured on consecutive compressed requests, cache read went from 1.3%
to 99.9%. The compression engines stay off by design: with tool-output
truncation removed they only save ~0.1%, which is not worth risking a cache
that costs 10-100x more to re-buy. Cost effect (same window, official rates):
fresh input -26%, spend -22%.

### Added

- Upstream v3.8.55 compression port: the post-translation OmniGlyph stage, the
  combo policy (request header wins, lossy policy applies to operator layers),
  the measured image-transport allowlist and the live-zone cache-protection
  lane.

### Fixed

- `protectOpenCodePrefix` was referenced but never bound, so every compression
  run failed non-fatally and nothing actually compressed.
- `/api/compression/retrieve` never awaited the async block lookup and
  returned a production 500.
- The Auto-Clarity toggle never reached `applyOutputStyles`, so styles were
  dropped on security-topic turns even with the bypass off.
- Flat-rate providers booked dollar savings they cannot bill
  (`flatRateAsZero`), and `recordCacheStats` rejections escaped their own
  try/catch as unhandled rejections.
- The compression settings panel printed raw i18n keys for `i-have-adhd`,
  `antislop-ui` and `antislop-copy`; the panel now falls back to the catalog
  text in all 43 locales, with en/zh-CN/vi translated.

### Changed

- `package.json` version is the single source for the sidebar display
  (`APP_CONFIG.version`); bumped to 0.7.4 so the Web UI stops showing a stale
  release.

## [0.6.10] — Per-model cutoffs are configurable from the dashboard (2026-10-28)

The quota-cutoff modal listed only the windows that had a live percentage, so the
family wildcards a provider registers for per-model windows (`5h:*`,
`weekly:*`, `monthly:*`) were invisible there — configurable through the API
only. Settings that decide routing should not require knowing an endpoint.

### Added

- The modal merges two sources: the windows observed for the connection (they
  carry live numbers) and every window the provider registers with
  `quotaPreflight`. Registered-only families render as `5h — all models` and are
  saved through the same per-connection patch as any other window.

## [0.6.9] — One cutoff path (2026-10-28)

0.6.8's model-scope filter was written into `quotaWindowCutoffResult`, but
`preflightQuota` kept its own copy of the same per-window loop — the filter only
ran in tests. In production a `monthly:kimi-k3` cutoff still refused
`qwen3.8-flash`, and the refusal then persisted connection state, so later
requests were rejected from the stored lockout too.

### Fixed

- `preflightQuota` delegates to `evaluateQuotaCutoff`, which takes the model
  under evaluation from `connection.requestedModel`. The duplicate loop is gone
  — thresholds, model scope and warn logging are decided in one place.
- A model-scoped block therefore reaches the caller as
  `{ windowScope: "model" }` and no longer writes connection-wide state.

## [0.6.8] — A model's exhausted pool must not blacklist the connection (2026-10-28)

0.6.7 made model-scoped windows available, and an end-to-end probe showed the
rest of the stack was not ready for them: configuring one per-model cutoff
(`monthly:kimi-k3`) refused a `qwen3.8-flash` request too, and the block also
persisted `rateLimitedUntil` at the window's reset — 595 h away, i.e. the whole
connection out of rotation until the billing date.

### Fixed

- The per-connection quota-limit policy gate skips windows that do not apply to
  the requested model, using the scope carried by the cached window (the quota
  cache previously dropped `scope`/`model` on ingest).
- A model-scoped preflight block refuses only that request: no connection-wide
  `rateLimitedUntil` is written, siblings keep serving, and the next request
  re-evaluates the live window.
- `PreflightQuotaResult` names the blocking window and its scope, so the log
  line and the caller distinguish "this model is done" from "the account is
  done".

## [0.6.7] — Provider-truth quota for OpenCode Go (2026-10-28)

Quota decisions for the Go subscription rested on our own accounting, and that
accounting disagrees with the provider: over one measured window our ledger
reported 37 % more list-price spend than the console (up to +107 % on a single
model), because every retry is logged as its own row and cache tokens are
classified differently. Routing on it was therefore only ever an estimate.

The provider publishes the real numbers — three account meters in dollars and a
per-model usage endpoint whose cost column is the exact figure the plan meter is
derived from. This release routes on those.

### Added

- Windows declare their own scope (`account` / `model`), model id, provenance
  (`provider_reported` / `derived`) and, where relevant, their dollar amounts.
  Consumers no longer infer scope from a window's name.
- `WindowPeriod` (`rolling` / `calendar` / `billing`) plus `windowPeriods.ts`
  resolve window start and reset instants once for every provider. The weekly
  case matters: OpenCode's week is a calendar week (Monday 00:00 UTC), so
  measuring it with a rolling 7-day span mixes two periods.
- OpenCode Go's plan is catalogued from its own meter: $48/5h, $120/week,
  $240/month account limits plus per-model monthly pools and the 20 %/50 %
  window fractions.
- The OpenCode fetcher enriches its result with per-model windows built from
  `/console/api/usage/models` using the connection's own key — same fetcher,
  same cache, same monitor, same cutoff path.

### Changed

- Threshold lookup accepts `<window>:<model>` → `<window>:*` → `<window>`, so a
  per-model cutoff is configured once instead of per model.
- Preflight receives the requested model for providers whose windows are
  model-scoped (declared by the fetcher, not by provider name).

### Notes

- Fail-open is preserved: a key without the Usage permission, an unreachable
  console or an unknown model leaves the account meters as the only signal.
- The exact end-to-end effect: exhaustion of one model's pool now steers traffic
  to a sibling model instead of blocking the connection.

## [0.6.6] — Model-scoped quota windows in the cutoff (2026-10-25)

Enabling the quota cutoff exposed a scoping bug: providers that publish one window per
model (deepseek's free/experimental ids do) had every model on the connection blocked as
soon as a single sibling window hit zero — `deepseek/deepseek-flash` refused with
"Quota preflight blocked for deepseek-v4-flash-vision-exp".

### Fixed

- The cutoff now receives the target model and only evaluates generic account windows
  (`session` / `weekly` / `monthly` / `credits` / `window_*`) plus the target's own
  model-scoped window. Another model's exhausted window no longer strands the connection.
- Unit coverage for the sibling-window, own-window, generic-window and no-filter cases.

## [0.6.5] — Plan-first routing: fill-first + reset-aware spill (2026-10-25)

The main and coding combos now lead with the OpenCode Go plan and fall back to paid
providers, so subscription coverage drives routing instead of a static paid-first chain.

### Added

- **`fill-first` gains opt-in `resetAwareSpill`.** The head target stays sticky — that is
  where prompt-cache affinity lives — while the tail is re-ranked by "quota that expires
  soonest". A head that dies on the quota cutoff or a provider failure therefore hands over
  to the target whose 5h window would otherwise reset unused; when no window data exists the
  ordering degrades to the static chain.
- **`opencode-go` pricing rows**, transcribed from OpenCode's own published per-model table
  (vendor CN lists differ by ~30% for GLM/Qwen). In-file comments mark the values as
  estimates of plan consumption and spell out the per-model monthly pools.

## [0.6.4] — Official OpenCode Go usage API (2026-10-25)

OpenCode Go had no quota API when the fetcher was written, so the gate targeted a retired
`/quota` probe and kept a workspace-cookie dashboard scrape as the only live source.
OpenCode has since published `GET /zen/go/v1/usage` (API-key authenticated, rolling /
weekly / monthly windows); this release adopts it and retires the scrape.

### Changed

- **OpenCode Go usage, preflight and monitoring all read the official endpoint.** Windows
  are validated strictly (`status` / `percent` / `resetsAt`; a malformed or partial set is
  rejected instead of fabricating quota), a `rate-limited` window counts as exhausted, and
  the 60s cache is bound to the normalized API key so an in-place key edit cannot serve a
  stale window.
- The Provider Limits presentation keeps its `$12 / 5-hour`, `$30 / week`, `$60 / month`
  frames, fed by the official percentages.
- **The workspace-ID / auth-cookie scrape path is gone** — connection-modal fields, env
  rows and docs included; `OPENCODE_GO_WORKSPACE_ID` / `OPENCODE_GO_AUTH_COOKIE` are no
  longer read. `OMNIROUTE_OPENCODE_QUOTA_URL` still overrides the endpoint for relays.

### Fixed

- **A 410 for a retired OpenCode model locks that model only** (NVIDIA parity) instead of
  cooling the whole connection for a day. The OpenCode family also counts as a per-model
  provider now, so one dead model id no longer parks every healthy sibling.
- Quota preflight blocks when any official window is exhausted or rate-limited.

### Tests

- Ported the upstream suite (fetcher, usage shaping, default-endpoint, preflight cutoff)
  plus the 410 model-scope test — 56 unit tests across the touched surface.

## [0.6.3] — React Compiler ruleset at zero, high advisories cleared (2026-10-24)

The React Compiler rule family (eslint-plugin-react-hooks 7.1.x) reported 196 findings on a
tree that had not changed a line to earn them. This release pays that debt down to zero and
clears every dependency advisory that has an upstream fix.

### Changed

- **Zero findings under the React Compiler ruleset** (196 → 0), file by file: mount loads
  deferred a tick, defaults and countdowns derived instead of set from effects, declarations
  moved below their callers, refs passed explicitly where the compiler cannot see them.
  Behaviour is preserved; the ordering of the first paint after an effect-triggering change
  moves into a microtask or the render phase.
- `.nvmrc` / `.node-version` now pin 26.7.0, matching the image and every CI job.

### Fixed

- **Seven CLI cards declared their derived key as a self-reference** (`const activeApiKeyId =
activeApiKeyId || …`), which passed eslint and failed the dashboard typecheck.
- **OAuth modal: a stale macrotask reset cancelled a fresh flow** when a timer advanced
  between the reset being scheduled and the flow starting; those resets are microtasks now.
- **The memory edit form hydrated from an object reference**, so a parent re-render could
  re-hydrate and overwrite what the user had typed; it is keyed by the record now.
- **A comment naming a fleet host and its private domain** was removed from the public tree.
- **Migration runs retry on SQLITE_BUSY** (bounded, with backoff). The intermittent
  "no such table: model_intelligence" in CI was a migration run losing a write lock and
  being dropped by the error path; the retry removes the window. Surfacing a persistent
  failure to `awaitDbMigrations()` was attempted and reverted: callers rely on that promise
  never throwing, and changing it broke instance-close semantics.

### Security

- zod 4.6.7, undici 8.12.3, express 5.3.0, body-parser 2.4.0 (our override was pinning the
  vulnerable version), an `@ai-sdk/provider-utils` undici override, promptfoo 0.125.0 and the
  plugin workspace's zod. `npm audit`: **0 critical**, 7 high remaining, all inside
  promptfoo's own tree with no upstream fix.

### CI

- `node-dist` no longer claims to make the dist the runtime inside container jobs: the
  GuixSD image's profile resets `PATH`, and `guix shell` replaces `LD_LIBRARY_PATH`, so a
  nodejs.org build cannot load `libatomic` there (exit 127). Container jobs use the image's
  node; the provenance check asserts that per mode.
- actions/cache v6, scorecard-action 2.5.0, codecov-action 7.1.1, codeql-action 4.39.0.
- dependabot targets `development` for every ecosystem.

## [0.6.2] — Async-correctness sweep, test-suite repair (2026-10-21)

The async-DB migration (SQLite singleton → `getAsyncDb()` adapter, PG support)
left call sites that consumed Promises as if they were values. Because a
Promise is always truthy, those bugs failed silently: reads returned nothing,
writes were skipped, and guards short-circuited in the permissive direction.
This release closes that class across `src/`, `open-sse/` and the API routes,
and repairs the test suite that had accumulated around it.

### Fixed

- **Kimi founding-friend badge and card accent restored**: the consistency pass in
  `42c08e59` deleted the chip, its render site, the `isKimiPartner` local and the
  brand-blue accent branch while leaving the explanatory comments orphaned and
  `isKimiPartnerProviderId`/`KIMI_BRAND_COLOR` exported and documented as this
  component's only consumers — the signature of an accidental deletion.
- **Request-log detail no longer blanks on structured errors**: `errorText.toLowerCase()`
  ran on the raw `error`, so an `{ code, message }` payload threw during render
  (#7845) even though the same component already formats that shape for display
  further down.
- **Unawaited async reads and writes** (the dominant defect class): API routes
  and DB wrappers that called an `async` helper bare. Highest-impact instances:
  - `/api/db-backups/exportAll` threw `writeFileSync(undefined)` (destructuring
    a Promise yielded no rows), so the full-backup export was unusable;
    `src/lib/db/backup.ts` also swallowed every settings read into its own
    `catch`, silently reverting retention to defaults.
  - `GET /api/cache/entries` answered 200 with an empty body — the semantic
    cache list/delete helpers are async and were not awaited.
  - Provider quota limits never fell back to banked reset credits: the stale
    path read the previous cache entry without awaiting it.
  - Proxy assignment, param-filter and gamification writes were fire-and-forget,
    so a caller reading the row back immediately saw nothing.
  - The provider-plugin manifest treated an unreadable exposure store as "hide
    everything" and silently stripped every service model; it now behaves like
    "no row configured" (expose), matching the documented default.
- **Cold-cache config skips** (`open-sse/translator/index.ts`,
  `src/lib/db/paramFilters.ts`): `bumpCacheGeneration()` cleared the in-memory
  cache while the synchronous hot path read it, so the first request after a
  write used no resolved capabilities and no stored filters. Both now await the
  real resolver and re-warm immediately.
- **Thinking budget serialized as a Promise** (`open-sse/services/thinkingBudget.ts`,
  `open-sse/translator/request/openai-to-gemini.ts`): `getDefaultThinkingBudget()`
  became async at three call sites that still used it bare, so
  `thinkingConfig.thinkingBudget` carried a Promise (truthy) instead of a
  number, and the medium-effort mapping produced `NaN`. The three
  `openai-to-gemini` golden snapshots had been regenerated while the bug was
  live and contained `"thinkingBudget": {}`; they are regenerated against the
  fixed code (real cap 24576).
- **Reasoning cache expiry compared TEXT against INTEGER**
  (`src/lib/db/reasoningCache.ts`): SQLite's type ordering made every expired
  row look live. Expiry is now normalised in JS, keeping the query
  driver-agnostic for PG.
- **PG-mode SQL** (`open-sse/services/*`, compression stats): `instr()` is
  MySQL/SQLite-flavoured — `strpos()` is now selected per driver, and the
  compression statistics path avoids SQLite-only constructs.
- **Session account affinity** (`src/lib/db/*`) is fully async across the
  stack, and the core ↔ healthCheck import cycle is broken so the deferred
  startup barrier can be awaited.
- **Request headers** (`open-sse/utils/*`): the renamed `X-AI-Gate-*` headers
  are recognised alongside the legacy `x-omniroute-*` names, including the
  no-cache bypass header that the semantic cache had stopped honouring.
- **UI**: `bailian-coding-plan` now exposes the base-URL field when adding a
  connection (same #7447 gap as kimi/moonshot — the preset points at the
  international host and CN-console keys are rejected there); the six
  home-page quick-start links carry `prefetch={false}` like the sidebar, so
  production Next no longer prefetches the whole dashboard on first paint.
- **i18n**: Vietnamese locale completed (56 missing keys), four orphan keys
  removed across 41 locale files, nine broken ICU escapes repaired in `vi.json`;
  zh-CN/zh-TW copy uses the canonical term 提供者.
- **Packaging**: `npm pack --json` output is parsed robustly (npm 12 keyed
  payload, lifecycle-polluted stdout, flat file array) and the packed CLI bin is
  resolved from `package.json` instead of a hardcoded name.
- **Dead code / structure**: 79 unreachable modules removed; 40 files that knip
  misjudged restored; oversized modules split behind the file-size gate (db core,
  api-manager page, executors, dashboard tabs) and the extracted helpers
  re-exported from `localDb`.
- **Secrets scanning**: the public Firefly balance key is de-literalized from
  scanned comments; `.gitignore` root anchors restored six swallowed API routes.

### Tests

- Unit suite: ~90 files repaired — await barriers, migration-before-read
  ordering, `resetDbInstanceDrained` cache invalidation, and stale rebrand or
  label expectations (OmniRoute → AI Gate, sidebar group rework). Two cases that
  asserted on pending Promises were made to validate for real: the Vietnamese
  placeholder/ICU-parse guards (`flatMap(async …)` without `Promise.all`) and
  `getObsidianConfig` (`"connected" in <Promise>` is always false-yet-passing).
- E2E: delete now confirmed in the in-app `ConfirmModal` (not `window.confirm`),
  sidebar `Combos` locator disambiguated after the group rework, landing-page
  title follows the rebrand, and the "no stack traces" guard matches a real V8
  frame instead of the prose sequence `" at /"` (the page payload legitimately
  contains "…endpoint at /api/v1/chat/completions"). The Bailian case resolves
  the modal's real two-step shape: it opens as "Add Connection · Alibaba Token
  Plan" with a "Which region are you using?" chooser and no inputs at all, and
  only after a region is picked does the same dialog become "Add Alibaba Token
  Plan API Key" with Name/API Key/Validation Model/Priority/Base URL. It also has
  no `aria-label`, so the accessible name is derived from a heading that changes
  between those states — keying the locator on it is what kept the case red. The
  spec now addresses the dialog role, tolerates an entry point that already shows
  the form, and reports the dialogs on the page with their labels and text on
  timeout instead of a bare "element(s) not found".
- Vitest UI: five files had been silently red because the job never reached a
  verdict in CI (cancelled at its timeout every run). The test doubles for
  `next-intl` handed out a fresh translation closure on every call; components
  that keep `t` in a `useCallback`/`useEffect` dependency then re-fired their
  effect every render and `act()` never settled — 26 cases failed as bare 5s
  timeouts while a neighbouring case whose data never resolved passed (that
  inversion is the fingerprint). The mocks now memoise per namespace and
  resolve real English copy from `src/i18n/messages/en.json`; three further files
  mount inside `NextIntlClientProvider` because the components read copy through
  i18n and the tests rendered them bare; eight `act(async …)` calls were missing
  `await`, so assertions read the pre-click attribute. `runtime-page-client` was
  the same defect but worse: its first `await act(root.render())` never settled
  at all, so the file ran indefinitely and vitest could not even report its own
  test timeout — that hang, not the suite size, is what kept the CI UI job from
  ever producing a verdict (the file now finishes in 4.4s).
- Vitest UI suite is green end to end: `tests/unit/ui` 196 files / 1041 tests, and
  the MCP/autoCombo project 35 files, with no unhandled errors — several files had
  detached live React roots without unmounting, which surfaced _after_ the file
  finished as `ReferenceError: window is not defined` from react-dom's scheduler
  and failed the whole run while every case passed.
- Integration: the `POST /cert` 404 case supplies a sudo password so it tests
  the missing-certificate path rather than the runner's sudo configuration.
- Quality ratchets tightened (i18n UI coverage 75.5 → 99, file-size ceilings to
  binary integers, vuln baseline rebaselined with CVE-variance justification,
  bundle size 6762 → 7667) and inherited upstream OmniRoute checks adapted to
  this fork.

### Build & CI

- `fumadocs-mdx` is pinned to 15.2.0: 15.4.x imports the `fumadocs-core/server`
  subpath, which `fumadocs-core` no longer exports (checked against the registry
  for both the resolved 16.13.0 and the declared floor), so the build could not
  compile. A caret range cannot express this — `^15.0.7` re-resolves to 15.4.6.
- `vite` is declared explicitly. It is a peer of `vitest`, and `.npmrc` disables
  peer auto-install on purpose (`legacy-peer-deps=true`), so `npm ci` could not
  resolve it and the Vitest job died at startup with `Cannot find package 'vite'`.
- The `bun-dist` action records the 1.4.2 `bun-linux-x64.zip` digest from the
  release's `SHASUMS256.txt`; the action refuses to fetch a release without one.
- The lockfile stays on the public registry: regenerating it through a local
  mirror wrote 31 `resolved` URLs that CI's `EALLOWREMOTE` guard rejects, which
  failed every job that installs. Digests were re-verified against the tarballs.
- `upload-artifact` now includes hidden files so the ESLint JSON report from
  `.artifacts/` actually uploads; without it the quality gate silently re-ran
  ESLint over a tree carrying build output and reported warnings that do not
  exist in a clean checkout.
- Job ceilings raised where `npm ci` (measured 9–10.5 min) had eaten the budget:
  Bun 10 → 25, Vitest 15 → 30, Integration 15 → 30, Unit 25 → 40 minutes.

## [0.6.1] — PG-mode async guards + gamification upsert fix (2026-08-22)

Bug-fix release, both fixes landed in the self-hosted **PostgreSQL** run mode:

### Fixed

- **Async proxy guards never awaited** (`src/lib/db/proxies/guards.ts`,
  `src/lib/db/domainState.ts`, `src/lib/db/proxies.ts`, `src/sse/handlers/chatHelpers.ts`):
  the `DatabaseAdapter` PreparedStatement `.get()`/`.all()` always returns a
  Promise (PG and SQLite async interface), but the three guards consumed the
  results without `await` — so `Promise` was truthy and every DIRECT-only
  provider was rejected with `PROXY_ASSIGNED_UNAVAILABLE` even with zero
  proxy-assignment rows (and the provider-level guard inverted the fault,
  never failing closed). Guards are now `async` and `await` every read through
  `getAsyncDb()`; the PG-mode scratch `.raw` is guarded so `no such table:
domain_budgets` no longer escapes as an unhandledRejection and
  `loadCostTotal` degrades to 0 instead of throwing.
- **Postgres dialect mangled `datetime('now')` on `ON CONFLICT ... DO UPDATE`
  RHS** (`src/lib/db/adapters/postgresDialect.ts`): `rewriteConflictAssignments`
  qualified every bare identifier on the right-hand side, so `datetime('now')`
  got a table prefix and the time function was then mis-translated into
  `to_timestamp('user_levels.now')` — Postgres failed every gamification upsert
  with `schema "user_levels" does not exist`. The qualifier now skips function
  calls (identifier followed by `(`) and quoted strings, so `NOW()` /
  `datetime('now')` survive intact while bare-column sliding counters
  (`consumed = consumed + EXCLUDED.consumed`) still get the required table
  qualification.

---

## [0.5.2] — Provider-limits cache persistence + read fix, admission lease TTL (2026-08-11)

Bug-fix release: on self-hosted PG deployments the provider-limits
(balance/quota) cache froze, sync 500'd, and the dashboard read an empty
map even though rows were present in Postgres. Also fixes a 503 admission
regression from tight heavy-request limits.

### Fixed

- **Cloud-detection short-circuit**: the probe (`typeof globalThis.caches ===
"object"`) fired on every standalone server because Next 16 polyfills the
  Web Cache API, making balance/limit cache reads return empty and writes
  silently no-op. Cloud semantics now require the edge runtime
  (`NEXT_RUNTIME=nodejs` excluded) or explicit `OMNIROUTE_CLOUD=true`.
- **SiliconFlow balance guard**: the `/v1/user/info` payload now reports a
  degenerate all-string-zero shape as unavailable instead of a genuine 0
  balance.
- **`INSERT OR REPLACE` upsert broke under webpack module duplication**: the
  Postgres adapter (and its module-scoped pk-cache) is bundled into several
  chunks, each holding its own copy; a route served through a different chunk
  held a cold pk-cache and degraded to `ON CONFLICT DO NOTHING`, so
  already-cached connections never updated. Each adapter now warms its pk-cache
  lazily on first use and re-translates to a real `ON CONFLICT (...) DO UPDATE`.
- **Named-placeholder regression**: the adapter rework dropped the SQL rewrite
  mapping named SQLite placeholders (`@name`/`:name`) to positional `$N`, so
  queries like `is_active = @isActive` hit Postgres with `column "isactive"
does not exist` and provider-limits sync returned 500. `buildBinder` now
  returns both the positional SQL and the binder.
- **Read path surfaced an empty map**: `getSanitizedCachedProviderLimitsMap`
  consumed `await getAllProviderLimitsCache()` synchronously (no `await`), so
  `Object.keys(caches)` ran against a Promise and the map degraded to `{}`
  even though rows were present in Postgres.
- **Admission lease TTL**: the chat heavyweight admission lease is now
  force-released after a configurable TTL
  (`OMNIROUTE_CHAT_HEAVY_LEASE_TTL_MS`, default 10 min) as a defensive
  backstop against a stuck upstream SSE stream permanently occupying one of
  the heavy in-flight slots, which would otherwise push legitimate concurrent
  heavy traffic into retryable 503s (`chat_admission_busy`).

### Changed

- Version bump to 0.5.2.

## [0.5.1] — Cross-provider context fixes + chat admission relaxation (2026-08-10)

Bug-fix release: combo targets whose context length was unknown were silently
dropped for large-context requests; new model steps defaulted to weight 0 and
were never selected by weighted routing; and the chat body admission limiter
rejected legitimate high-tool-count coding traffic with retryable 503s.

### Fixed

- Model context resolution for resellers: `deepseek-v4-flash-0731` is now a spec
  alias of `deepseek-v4-flash` (1M context), so any provider serving it (e.g.
  dmxapi-cn) resolves the correct context window instead of being excluded by
  large-context request compatibility filtering.
- Glm model context sync: models.dev `glm` provider map now includes zhipu/zhipuai,
  so zhipu/glm-* combo targets gain their context window from the automatic sync.
- Local model context override for the bundled llamacpp Ternary-Bonsai model (8192).
- New model steps (manual, batch, string-form, and combo references) now default
  to weight 1 so weighted routing selects them immediately; existing weight-0
  rows were backfilled in production.
- Chat admission (`chatBodyAdmission.ts`): raised the heavy-request tool threshold
  from 64 to 400 and the heavy in-flight capacity from 1 to 3, so normal
  high-tool-count coding traffic no longer exhausts the single heavy slot and
  evicts ordinary large-body requests with a 503.

### Changed

- Version bump to 0.5.1.

## [0.5.0] — Skill Hub + routing fixes (2026-08-09)

Skill Hub (M0-M5): multi-source skill aggregation with sources, artifacts,
and navigation. Routing fixes for manual model weight and PG bootstrap.

### Added

- **Skill Hub**: multi-source skill aggregation — pull skills from git repos
  (tarball), SSH hosts, or built-in catalogs; register sources, discover and
  install skills, package dependency-aware artifacts for AI agents
  (`48be66a0`)
- Skill sources dashboard page + `/api/skills` sources/artifacts routes +
  DB migration 138 (`skill_sources`)
- Data-driven sidebar order: LLM → Skill → MCP → services (`sections.ts`,
  `types.ts` registration fix for `skill-sources`)
- `docs/reference/WS_TROUBLESHOOTING.md` — WebSocket failure runbook
  (loopback bind vs LAN exposure, Origin allow-list 4003, missing-token 4001,
  why curl's 101 is not proof of a healthy connection) (`21121f44`)

### Fixed

- `fix(combos)`: manual/batch model additions defaulted `weight: 0` — the
  weighted strategy never selected them. Now `weight: 1` (`8e12f1d2`)
- `fix(db)`: `featureFlags.syncAll` awaited instead of fire-and-forget; PG
  bootstrap waits for connectivity with clearer failures; regex fix for the
  doubled-backslash schema match (`79fc6667`)

### Chore

- Privacy scrub: internal device names and LAN IPs replaced with neutral
  examples across docs, CLI, tests, migration seed data (`37ddc271`)
- `.gitignore` ignores auto-generated SQLite backups (`86f8d225`)
- Version bump 0.5.0

### 验证

- typecheck clean (sections.ts/types.ts zero errors); smoke 18/18 (historical)
- v102 production deploy verified: Skill Hub pages 200, WS Origin allow-list
  (LAN/domain allowed, evil.com 4003), migrations 136/137/138 applied

---

## [0.4.4] — PG 模式收敛 + 空对象修复 (2026-08-09)

Phase 2 (Provider Access Layer) 修复收敛：PostgreSQL 模式下媒体提供商列表、combo
构建、WebSocket 绑定、权限同步的四类问题全数修复，并定位/修复媒体模型列表空对象的系统性根因。

### Fixed

- **WS 绑定**: `fix(ws)` — 绑定 0.0.0.0 时自动接受 loopback/LAN origin（`cb63c2e6`，Combo Studio「实时已禁用」）
- **模型静默丢失（Systematic Async bug）**: `fix(catalog)` — `getModelIsHidden` 等 13 处 async 检查未 await，导致 provider 模型被静默 drop（`f01b25d5`）
- **同型 async bug**: `fix(authz)` — key 权限与别名同步的 hidden 检查未 await（`4dea8ca1`）；`fix(combo)` — combo builder 的 hidden/capability 查询未 await（`03b91cda`）；`fix(models)` — persisting synced models 的 deleted 检查未 await（`01af7d05`）
- **空对象根因（最关键）**: `fix(catalog)` — `catalogResponse.ts` 的 `enrichCatalogModelEntry`（async）在 `array.map` 里未 await，被序列化成 `{}`，导致 `/v1/providers/{id}/models` 的 `owned_by` filter 得 0、媒体页 embedding 只显示一种（`4640345d`）。修复后 `/v1/models` 1361 模型 0 空对象，硅基流动 embedding 全显（含 bge-m3）
- **媒体 UI 同步**: `fix(media)` — provider detail/card 的 service-kind UI 与 media registries 对齐（`ca6a5002`）

### Chore

- 版本 bump 0.4.4（`f51e0c30`）

### 验证

- 本机回归: PG 模式 `/v1/models`=1361 全非空、combo 48 个、WS 0.0.0.0:20132、searxng/camofox up
- 双端推送（private mirror + github）+ tag `v0.4.4`

---

## [Unreleased]

### Added

- Data-driven sidebar: `sections.ts` is the single source of truth for navigation
- Collapsible sub-groups in the sidebar (`Routing & Access`, `Combos`) with per-group toggle state
- Independent scrolling layout: fixed-height container, sidebar-internal scroll, main-content scroll reset on route change
- 22 new i18n keys across en/zh-CN/zh-TW (section titles, group titles, collapse labels); `auth.signingIn` backfilled
- Playwright regression suite (`scripts/test/regression-final.mjs`, 17 assertions)
- `Dockerfile.slim` for pre-built standalone deployment

### Changed

- Branding: user-facing default app name is now "Astra AI Gate" (was "OmniRoute" in 8 hard-coded places); "OmniRoute" remains only as the provider-logic identifier (`custom:OmniRoute` prefix)
- Sidebar section renamed OmniProxy → OmniRoute
- `en.json` fully converted to British English (`-ise`, `-our`, `-re`, `-ence`); filename stays `en.json`
- Contrast fixes: muted-button text, disabled-state opacity floor, sidebar inactive items

### Removed

- 6 redundant nav items (pure redirect stubs or placeholder jumps): Auto Combo, Compression group entry, MITM Proxy, 1Proxy, Limits, Settings Pricing (routes kept for old bookmarks)
- Dead code: `Header.tsx` + orphaned `TokenHealthBadge.tsx` / `DegradationBadge.tsx` (zero imports project-wide)

---

## [3.8.50] — Phase 1 complete (2026-07-31)

Initial bootstrap and Phase 1 (Foundation: Expo Shell + Branding + UI Polish).

### Added

- Project bootstrap from OmniRoute seed (`a5f447e`) — full source preserved, independent identity
- `DESIGN.md` — IBM Carbon design system spec, later superseded by Expo (see below)
- `Dockerfile` multi-stage build (webpack-only, `OMNIROUTE_USE_TURBOPACK=0`)
- Stub directories for MCP, services and lib
- Self-hosted IBM Plex fonts, Carbon palette, onboarding flow

### Changed

- Carbon Design System shell replaced by **Expo design language** (luminous monochrome, pure-black #000000 primary actions) — `1d29e38`
- Fonts: Inter + JetBrains Mono (`d85d2ea`)
- Dev phases restructured in `PLAN.md` (`eff98b7`)

### Fixed

- Carbon components wrapped in client boundary; CSS import (`0d74fac`)
- DESIGN.md colors/fonts/onboarding — self-hosted fonts, proper spacing (`e47de0e`)
- Tier-1 branding cleanup: removed `CLAUDE.md`, renamed build-time env vars, binary, container labels (`eede327`)

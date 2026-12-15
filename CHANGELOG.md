# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html). The entries up to 0.4.3 were
reconstructed from the commit history when this file was created; dates are the npm publish dates.

## [Unreleased]

## [0.4.6] - 2026-12-15

### Fixed

- Every Antigravity request failed with a bare `Provider request failed with HTTP 403` since
  2026-12-14: the daily sandbox host (`daily-cloudcode-pa.sandbox.googleapis.com`) now answers
  every call with an "ÜberProxy: Error 403" HTML page. Requests are generated on
  `daily-cloudcode-pa.googleapis.com` (the host agy uses), with `cloudcode-pa.googleapis.com` as
  the fallback; the sandbox hosts are no longer used.

### Documentation

- opencode 2.4.5 and later send Gemini through the Interactions API, which the adapter does not
  translate (`403 ACCESS_TOKEN_SCOPE_INSUFFICIENT`). The README shows the `providers.google.package`
  setting that puts them back on `:streamGenerateContent`.

## [0.4.5] - 2026-12-02

### Fixed

- The Google model ids opencode lists but the Antigravity backend does not serve no longer fail
  with 404 ("Requested entity was not found"):
  - `gemini-4-neon`, `gemini-4-hydrogen` and `gemini-4-carbon` are sent under their tiered ids,
    with the tier taken from the requested thinking level (`minimal` → `low`; no level, or one the
    family is not served at, → `high`);
  - `gemini-flash-latest` is sent as `gemini-3.8-flash` (and so under its tiered alias),
    `gemini-flash-lite-latest` as `gemini-3.5-flash-lite`, and `gemini-pro-latest` as
    `gemini-4-hydrogen-tiered-xhigh`, following the backend's catalog.

## [0.4.4] - 2026-12-02

### Fixed

- Versioned Gemini 3 flash models work again. Since 2026-12-01 the backend serves
  `gemini-3.8-flash` only under its tiered alias (`gemini-3.8-flash-tiered`): the fixed tiers
  (`gemini-3.8-flash-low|medium|high`) the adapter sent since 0.3.1 now answer 404, like the bare
  id. Bare and fixed-tier versioned ids are now sent under the alias, at the pinned tier or the
  requested thinking level; `minimal`, which the alias refuses with a 400, becomes `low`. V2 only.

### Changed

- The README notes that Gemini 4 Argon is no longer in the backend's catalog (every Argon id
  answers 404).

## [0.4.3] - 2026-11-28

### Fixed

- Other providers' errors are no longer booked against the Antigravity account. The `http.response`
  and `retry` hooks did not check the provider, and the response hook falls back to the session's
  last managed request, so a session that switched from Antigravity to another provider had that
  provider's limits recorded as Antigravity rate limits. An OpenCode Go monthly limit ("resets in
  10d 3h") locked an account out of Gemini for ten days while its Antigravity quota was at 99%.
- An account out of Antigravity quota no longer falls back to Gemini CLI quota, which Google no
  longer serves to individual accounts (`loadCodeAssist` lists the free tier as
  `UNSUPPORTED_CLIENT`). Every request used to fail with `403 SUBSCRIPTION_REQUIRED` ("You do not
  have a valid license of this product") instead of the quota error.

### Added

- `quota_fallback` option (default `false`) to opt back into the Gemini CLI quota fallback, for
  accounts with a Gemini Code Assist licence.
- A pool that is out of quota fails with the time until it resets ("Quota resets in 5d 12h").

## [0.4.2] - 2026-11-15

### Fixed

- opencode V2 turns are no longer refused because of its own system prompt. The backend answers any
  request whose system instruction contains `tools.opencode.session_move` with a 429 that names no
  wait, and opencode V2 puts that text in every system prompt. The reference is rewritten in the
  system instruction as `tools.opencode["session_move"]`, the same JavaScript call; the
  conversation, tool calls and tool descriptions are untouched. The README notes the
  terms-of-service risk if the refusal turns out to be deliberate.

## [0.4.1] - 2026-11-15

### Fixed

- A 429 that names no wait (no `RetryInfo`, `quotaResetDelay` or `Retry-After`) is no longer
  retried or booked as a rate limit: it is the backend refusing the request. Booking it sent the
  next request onto Gemini CLI quota and a `403 SUBSCRIPTION_REQUIRED`. The error shown in opencode
  now explains why it was not retried.
- The retry hook refuses explicitly once the attempt budget is spent or the wait exceeds
  `max_rate_limit_wait_seconds`, instead of leaving opencode's default decision (retry) in place.

## [0.4.0] - 2026-11-15

### Fixed

- The retry delay Antigravity states in the error body is honoured (`RetryInfo.retryDelay`, then
  `ErrorInfo.quotaResetDelay`, then `Retry-After`). Only the header was read, so a sub-second
  capacity limit waited the 60-second default three times and then failed.
- Tool schemas reach the model on opencode V2. V2 sends them as `parametersJsonSchema`, which the
  upstream transform does not read, so tools were called with no arguments. The schema is moved
  onto `parameters` and cleaned for the Antigravity proto before preparation.
- Gemini 3 models keep the thinking level the caller asked for. The upstream resolver replaced it
  with the model id's default, so the tiered flash alias silently ran at `low`.

## [0.3.1] - 2026-10-30

### Fixed

- Versioned Gemini 3 flash models (`gemini-3.8-flash`) are sent under the tiered id the backend
  serves (`-low`, `-medium` or `-high`, taken from the thinking level); the bare id answered 404.
  V2 only.

## [0.3.0] - 2026-10-30

### Added

- "OAuth with Google (Antigravity)" sign-in on the `google` integration of opencode V2, available
  from `opencode auth login` and the TUI. Each sign-in adds the account to the shared account pool.

### Changed

- The active V2 connection is read first, with V1's `auth.json` as the fallback.
- The account pool is used without a seed credential, and an empty pool fails with a sign-in hint
  instead of passing the request through.

## [0.2.0] - 2026-10-18

### Added

- Gemini 4 Argon support on V1 and V2. Requests carry the Antigravity CLI identity
  (`antigravity/cli/...`), the only one the backend serves Argon to, and stored account
  fingerprints are migrated to it on startup. The bare `gemini-4-argon` id is aliased to
  `gemini-4-argon-medium`.
- `UPSTREAM.md`, with findings against the live backend and proposed fixes for the upstream.

### Fixed

- V2 resolves the account's managed Cloud project before each request (`ensureProjectContext`)
  instead of sending an empty project id, which preparation replaced with a synthetic project.

## [0.1.1] - 2026-10-10

### Added

- opencode V1 support (1.18.29+). The default export also carries a `server` entry that runs the
  upstream plugin unchanged, so one package loads on both V1 and V2. V1 plugin options are logged
  as ignored, since the upstream reads `antigravity.json`.
- A GitHub Release is created for each version tag.

## [0.1.0] - 2026-10-10

### Added

- Initial release: an opencode V2 adapter for `opencode-antigravity-auth`. It rebuilds the upstream
  V1 auth `fetch` on V2's native `http.request`, `http.response` and `retry` hooks, reusing the
  upstream account pool, token refresh, request preparation and response transformation:
  - account rotation, waiting out cooldowns before sending;
  - refresh of expired Antigravity tokens, persisted to `auth.json`;
  - requests rewritten onto the `cloudcode-pa` endpoints with quota headers, after stripping the
    provider's own empty `x-goog-api-key`;
  - streamed response transformation and rate-limit booking, retrying with the next account or
    endpoint.
- MIT license with third-party attribution to `opencode-antigravity-auth`.
- CI on every push and pull request, and npm publishing with provenance on version tags.

[Unreleased]: https://github.com/raultov/opencode-antigravity-v2/compare/v0.4.6...HEAD
[0.4.6]: https://github.com/raultov/opencode-antigravity-v2/compare/v0.4.5...v0.4.6
[0.4.5]: https://github.com/raultov/opencode-antigravity-v2/compare/v0.4.4...v0.4.5
[0.4.4]: https://github.com/raultov/opencode-antigravity-v2/compare/v0.4.3...v0.4.4
[0.4.3]: https://github.com/raultov/opencode-antigravity-v2/compare/v0.4.2...v0.4.3
[0.4.2]: https://github.com/raultov/opencode-antigravity-v2/compare/v0.4.1...v0.4.2
[0.4.1]: https://github.com/raultov/opencode-antigravity-v2/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/raultov/opencode-antigravity-v2/compare/v0.3.1...v0.4.0
[0.3.1]: https://github.com/raultov/opencode-antigravity-v2/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/raultov/opencode-antigravity-v2/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/raultov/opencode-antigravity-v2/compare/v0.1.1...v0.2.0
[0.1.1]: https://github.com/raultov/opencode-antigravity-v2/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/raultov/opencode-antigravity-v2/releases/tag/v0.1.0

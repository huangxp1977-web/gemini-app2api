# Task 4 Report: Progress-Aware Idle Diagnostics

## Status
Implemented and committed the failing tests required by Task 4. No production files were modified.

## Changes
- Added diagnostic event privacy/bounds assertions for progress ages and timeout kind.
- Added pure `selectIdleDeadline` stale-progress finite-bound assertions, including `postComplete`.
- Added synthetic streaming cases for thought growth, duplicate frames, and incomplete tool fences.

## Verification
Focused command:
```sh
node --test test/gateway-native-diagnostic.test.mjs test/gateway-automatic-recovery.test.mjs test/gateway-long-context-adversarial.test.mjs
```

RED evidence was captured before implementation. New diagnostic assertions fail because progress-age and timeout-kind fields are not allowlisted. The new incomplete-tool-fence integration case fails with `incomplete tool fence exceeded bounded timeout`, demonstrating the missing progress-aware behavior. Existing deadline unit cases remain green.

The complete focused command also reports one unrelated pre-existing environment failure: the existing keepalive test cannot import the missing `openai` package. Existing tests otherwise remain green.

## Review follow-up
Strengthened the incomplete-tool-fence case to assert the actual Chat SSE incomplete-delivery contract: preserved partial fence content, `finish_reason: stop`, `incomplete: true`, `upstream_interrupted / NATIVE_TURN_TIMEOUT`, and no released `tool_calls`. Added elapsed-time evidence requiring termination within 180ms and no earlier than 30ms around the configured 45ms `postToolIdleMs`, while retaining a 250ms safety race.

The focused command was rerun after the review fix. The new fence case still fails by reaching the 250ms safety race before production implementation, while the diagnostic allowlist case remains the expected RED failure. The unrelated existing keepalive test still fails because `openai` is unavailable.

## Commit
`b7c0387 test: add progress-aware idle diagnostics cases` (before review fix)

## Concerns
- The streaming RED case intentionally uses a bounded race to avoid hanging the test process while production behavior is absent.
- `docs/superpowers/` was pre-existing untracked content and was not included in the commit.

# Cosmoshub catch-up fixtures

Offline fixtures reduced from read-only summaries collected December 12, 2026.
`observed.json` retains observed fields and unknowns; `reconstructed.json` contains
labeled synthetic supplements. Tests use these files without running collectors.

## Sources and hashes

SHA-256 covers original file bytes. Paths, timestamps and hashes are also in
`observed.json`.

| Source artifact under `.tools/gcp-readonly/`                     | Collected at (UTC)         | SHA-256                                                            |
| ---------------------------------------------------------------- | -------------------------- | ------------------------------------------------------------------ |
| `cosmoshub-window-verification-2026-12-12T23-48-39-860Z.json`    | `2026-12-12T23:48:39.860Z` | `a348a779f8ecb76a7bebe336239fd45524e933293f18e64624382b42aafa1a18` |
| `cosmoshub-window-verification-2026-12-12T23-51-42-278Z.json`    | `2026-12-12T23:51:42.278Z` | `c4f14a1e72bea33460a265e3266fff5599a68b0641afa72bc3546eb2542e705c` |
| `cosmoshub-candidate-event-source-2026-12-12T23-53-52-590Z.json` | `2026-12-12T23:53:52.590Z` | `e5eb589b10ffda27c447b06b2e631e609c2f296fc4e65f1378a4835fa55c5f7e` |

## Observed versus synthetic

- **23:48, lines 527–565:** 123,092ms discovery of the 29,813,627 candidate in
  `[29810420,29820419]`; the probe ended with `probe_validation_or_budget`, not a
  completion. **23:51, lines 196–222, 547–747:** exact consecutive bracket,
  whole-second dates and 14 versus 9+6 changed-entry comparisons. Discovery was
  reused (`elapsedMs=0`). Only the first of three increasing dates has an observed
  exact bracket; they are not three verified monetary slashes.
- **23:53, lines 83–154, 322–325:** matching provider downtime attributes,
  successful transaction 0/message 1, 22-event count and millisecond header time.
  Original event index, nanos, full protobuf/source responses and hashes remain
  unknown. `relevant[0]` is not original index zero. These are summaries, not a
  complete source scan or database receipt.
- **Synthetic:** zero jail nanos, header nanos 623,000,000, UUIDs, event position
  **7**, and later transition heights **29,840,000/29,880,000**. Later dates are
  observed; those heights are reconstructed. Nanos-only, invalid-bracket and
  pagination examples are synthetic protocol inputs. Unobserved empty source
  envelopes must also be labeled synthetic.

A complete reconstructed input must check both boundaries and 29,813,625–29,813,629.
Its expected result is one consumer resolution/observation with monetary effect
`not_established`, no fabricated slash, and receipt/cursor **29,820,419**. Provider
infraction height is raw provenance; absent canonical evidence does not establish
absence of a monetary effect.

## Local verification

`npm run test` checks the reduced fixtures offline, including source-inventory
consistency, unknown precision/positions and observed/synthetic provenance labels.
Signing-query tests independently recompute raw-page and snapshot manifest hashes.
`src/window-events.test.ts` reconstructs the complete source envelopes in memory,
using synthetic original event position 7 and jail nanos 0. It checks both boundaries
and the full candidate neighborhood, serialization of the observed attributes and
exact bracket, and separate consumer observations without invented canonical rows.
The generated envelopes, empty unobserved sources and header hashes are synthetic;
they do not fill the original capture gaps with claimed observations.

These tests use the reduced fixtures only; they do not require `.tools` or run
collectors.

# Performance

On a board with **10,000 active claims**, checking 32 paths over a warm
connection took **0.278 ms** per request during sustained use, down from
**39.391 ms** in the earlier installation. That is a **141.45×** ratio of
medians. Starting a new CLI for each check gave a **2.08×** improvement.
On a small board, the same sustained request was essentially unchanged.

These measurements apply to the workloads below. They do not predict
overall agent speed or the time spent editing files, running tests or
waiting for a model.

## Run it yourself

Use a fresh checkout with Node.js 22 or newer. No running daemon is needed.

```sh
npm run bench
npm run bench:touch -- --rounds 9
npm run bench:compare -- --rounds 9
```

The first command measures the checkout alone. The others run the same
daemon twice, replacing one part in a temporary copy. Both comparisons are
included in this repository.

| Comparison at 10,000 claims | Fixed batch | Sustained | Fresh CLI |
| --- | ---: | ---: | ---: |
| [Previous installation](../bench/results/original.json) | 119.29× | 141.45× | 2.08× |
| [Previous lookup on today's server](../bench/results/touch.json) | 84.74× | 116.70× | 1.98× |
| [Linear scan without a per-key array](../bench/results/linear.json) | 42.20× | 61.91× | 1.53× |

The original installation was a machine-specific version outside this
repository. Its results are historical measurements. `bench:touch`
reconstructs its lookup for live, non-expiring claims. It enumerates
`Object.values` for every path, checks liveness, then tests overlap.
`bench:compare` walks the same table with `for...in` and tests overlap
directly. This avoids an allocation and provides a faster scan to compare
against. See the [reference code](../bench/reference.mjs).

The three comparisons ran separately. Against the original version, eight of
nine sustained rounds exceeded 100×. With the public reconstruction, six of
nine did. The linear scan comparison stayed below 100×. A specific ratio
is sensitive to machine load, path distribution and connection overhead.

To compare two compatible checkouts or capture raw results, run the
[harness](../bench/run.mjs) directly. Supply only code you trust. Both
directories must provide `rosterd.mjs` and `roster.mjs`.

```sh
node bench/run.mjs --baseline ../earlier-roster --rounds 9 > comparison.json
node bench/run.mjs --touch-reference --workload large --rounds 9 > touch.json
node bench/run.mjs --workload history --profile ./profiles > history.json
```

## Measurements against the previous installation

Tests ran on an Apple M4 Pro, macOS arm64, Node.js 22.22.3, using
[this revision](https://github.com/hanqiuli/roster/commit/d69814f2cb7c2b4b933248850d25f592a7663eb3).
Each row is
the median of nine rounds of sequential requests on a shared machine.
The range shows the fastest and slowest **round means** for the new code,
not individual request percentiles. Times are in milliseconds per operation.
A claim and release counts as one two-request operation. Ratios use
unrounded medians. A ratio below one means the operation slowed down.

| Workload | Ops/round | Previous ms | New ms | Ratio | New range, ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| Small · check fixed paths | 100 | 0.274 | 0.237 | 1.16× | 0.180–0.422 |
| Small · check rotating paths | 100 | 0.190 | 0.183 | 1.04× | 0.159–0.226 |
| Small · check via CLI | 1 | 44.246 | 39.427 | 1.12× | 39.039–41.150 |
| Small · reject a conflict | 50 | 0.148 | 0.169 | 0.88× | 0.135–0.232 |
| Small · claim and release | 20 | 0.265 | 0.401 | 0.66× | 0.341–0.424 |
| Large · check fixed paths | 10 | 39.650 | 0.332 | 119.29× | 0.284–0.500 |
| Large · check rotating paths | 100 | 39.391 | 0.278 | 141.45× | 0.213–0.467 |
| Large · check via CLI | 1 | 84.062 | 40.338 | 2.08× | 38.362–46.433 |
| Large · reject a conflict | 50 | 1.589 | 0.206 | 7.72× | 0.199–0.253 |
| Large · claim and release | 20 | 1.859 | 0.428 | 4.35× | 0.365–0.518 |
| History · board | 12 | 22.615 | 0.295 | 76.55× | 0.242–0.470 |
| History · board via CLI | 1 | 65.111 | 39.543 | 1.65× | 38.569–42.683 |
| History · list channels | 12 | 22.881 | 0.289 | 79.04× | 0.240–0.358 |
| History · read one post | 12 | 22.306 | 0.393 | 56.77× | 0.263–0.412 |
| History · read rotating posts | 100 | 22.985 | 0.235 | 97.83× | 0.170–0.296 |

## What the harness checks

- Each server starts in its own temporary directory with synthetic files,
  two sessions and a dedicated local port. The small board has 32 active
  file claims. The large board has 10,000. The history board has 32 claims
  and 10,000 posts with 2,048-character bodies in one channel.
- `POST /touch` checks 32 paths and records usage. Four overlap a
  different holder and 28 are free. Every request verifies all four
  warnings and the holder. The sustained workload rotates keys across
  the table. It sends 100 requests per round, or 900 per server.
- Conflict tests require HTTP 409 and the correct holder. The write
  workload uses quiet claims and verifies each new grant and release.
  Board, channel and post checks validate counts, metadata or body content.
  Any failed check aborts the run.
- The harness warms each case with up to five calls, alternates the first
  server each round, and includes HTTP, parsing and assertions in timings.
  CLI rows start a fresh Node process with the daemon already running.
  Daemon startup, initial indexing and fixture creation are excluded.
- Raw reports include all samples, the daemon entry point's SHA-256 and
  `sourceSha256` for both CLI entry points and top-level `src/*.mjs`
  modules. The [harness](../bench/run.mjs) defines the hash order.

## Why timings change

The [claim index](../skills/roster/scripts/src/claims.mjs) follows a path through its ancestors
and visits the requested subtree. It skips unrelated siblings. A claim
on the whole project can still visit every descendant. A reverse index
handles cleanup for a departing session. The [forum index](../skills/roster/scripts/src/forums.mjs)
retains metadata and byte offsets, then reads requested bodies from disk.
Those indexes trade memory and initial indexing time for lower lookup cost.

The [claim journal](../skills/roster/scripts/src/state.mjs) appends changes before a successful
reply. The earlier implementation deferred writes. On small boards the
new claim and release took 0.136 ms more per pair. Retaining that write
protects a completed grant across a daemon crash. See the [storage
limits](../SECURITY.md#recovery) for power loss and cross-file consistency.

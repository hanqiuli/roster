# Performance

On a board with **10,000 active claims**, checking 32 paths over a warm
connection took **0.274 ms** per request during sustained use, down from
**41.529 ms** in the earlier installation. That is a **151.36×** ratio of
medians. Starting a new CLI for each check gave a **2.12×** improvement.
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
| [Previous installation](../bench/results/original.json) | 116.09× | 151.36× | 2.12× |
| [Previous lookup on today's server](../bench/results/touch.json) | 83.72× | 123.91× | 2.05× |
| [Linear scan without a per-key array](../bench/results/linear.json) | 42.24× | 60.28× | 1.53× |

The original installation was a machine-specific version outside this
repository. Its results are historical measurements. `bench:touch`
reconstructs its lookup for live, non-expiring claims. It enumerates
`Object.values` for every path, checks liveness, then tests overlap.
`bench:compare` walks the same table with `for...in` and tests overlap
directly. This avoids an allocation and provides a faster scan to compare
against. See the [reference code](../bench/reference.mjs).

The three comparisons ran separately. On the original comparison, all nine
sustained rounds exceeded 100×. With the public reconstruction, eight of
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

Tests ran on an Apple M4 Pro, macOS arm64, Node.js 22.22.3. Each row is
the median of nine rounds of sequential requests on a shared machine.
The range shows the fastest and slowest **round means** for the new code,
not individual request percentiles. Times are in milliseconds per operation.
A claim and release counts as one two-request operation. Ratios use
unrounded medians. A ratio below one means the operation slowed down.

| Workload | Ops/round | Previous ms | New ms | Ratio | New range, ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| Small · check fixed paths | 100 | 0.277 | 0.241 | 1.15× | 0.198–0.425 |
| Small · check rotating paths | 100 | 0.205 | 0.203 | 1.01× | 0.165–0.246 |
| Small · check via CLI | 1 | 43.587 | 38.050 | 1.15× | 37.238–40.589 |
| Small · reject a conflict | 50 | 0.162 | 0.177 | 0.92× | 0.150–0.236 |
| Small · claim and release | 20 | 0.255 | 0.365 | 0.70× | 0.305–0.437 |
| Large · check fixed paths | 10 | 37.416 | 0.322 | 116.09× | 0.246–0.438 |
| Large · check rotating paths | 100 | 41.529 | 0.274 | 151.36× | 0.212–0.327 |
| Large · check via CLI | 1 | 83.722 | 39.576 | 2.12× | 38.428–41.407 |
| Large · reject a conflict | 50 | 1.645 | 0.204 | 8.07× | 0.188–0.241 |
| Large · claim and release | 20 | 1.794 | 0.424 | 4.23× | 0.333–0.506 |
| History · board | 12 | 22.653 | 0.354 | 63.97× | 0.253–0.491 |
| History · board via CLI | 1 | 66.307 | 38.663 | 1.72× | 36.871–51.292 |
| History · list channels | 12 | 24.463 | 0.288 | 84.89× | 0.261–0.404 |
| History · read one post | 12 | 23.883 | 0.335 | 71.32× | 0.249–0.462 |
| History · read rotating posts | 100 | 23.153 | 0.244 | 94.97× | 0.187–0.298 |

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

The [claim index](../src/claims.mjs) follows a path through its ancestors
and visits the requested subtree. It skips unrelated siblings. A claim
on the whole project can still visit every descendant. A reverse index
handles cleanup for a departing session. The [forum index](../src/forums.mjs)
retains metadata and byte offsets, then reads requested bodies from disk.
Those indexes trade memory and initial indexing time for lower lookup cost.

The [claim journal](../src/state.mjs) appends changes before a successful
reply. The earlier implementation deferred writes. On small boards the
new claim and release took 0.110 ms more per pair. Retaining that write
protects a completed grant across a daemon crash. See the [storage
limits](../SECURITY.md#recovery) for power loss and cross-file consistency.

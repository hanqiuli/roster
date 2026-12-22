# Performance

On a board with **10,000 active claims**, checking 32 paths over a warm
connection took **0.256 ms** per request during sustained use, down from
**38.086 ms** in the earlier installation. That is a **148.58×** ratio of
medians. Starting a new CLI for each check gave a **2.15×** improvement.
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
| [Previous installation](../bench/results/original.json) | 120.57× | 148.58× | 2.15× |
| [Previous lookup on today's server](../bench/results/touch.json) | 82.34× | 126.42× | 2.00× |
| [Linear scan without a per-key array](../bench/results/linear.json) | 49.05× | 66.49× | 1.59× |

The original installation was a machine-specific version outside this
repository. Its results are historical measurements. `bench:touch`
reconstructs its lookup for live, non-expiring claims. It enumerates
`Object.values` for every path, checks liveness, then tests overlap.
`bench:compare` walks the same table with `for...in` and tests overlap
directly. This avoids an allocation and provides a faster scan to compare
against. See the [reference code](../bench/reference.mjs).

The three comparisons ran separately. Against the original version, all
nine sustained rounds exceeded 100×. With the public reconstruction, eight of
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
[this revision](https://github.com/hanqiuli/roster/commit/f09d46ca0b9c3953483a8e7bcc1b8f2bb0ef6b6c).
Each row is the median of nine rounds of sequential requests on a shared machine.
The range shows the fastest and slowest **round means** for the new code,
not individual request percentiles. Times are in milliseconds per operation.
A claim and release counts as one two-request operation. Ratios use
unrounded medians. A ratio below one means the operation slowed down.

| Workload | Ops/round | Previous ms | New ms | Ratio | New range, ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| Small · check fixed paths | 100 | 0.290 | 0.261 | 1.11× | 0.204–0.430 |
| Small · check rotating paths | 100 | 0.207 | 0.215 | 0.96× | 0.173–0.229 |
| Small · check via CLI | 1 | 41.397 | 36.770 | 1.13× | 36.074–41.229 |
| Small · reject a conflict | 50 | 0.161 | 0.166 | 0.97× | 0.156–0.200 |
| Small · claim and release | 20 | 0.266 | 0.382 | 0.70× | 0.329–0.465 |
| Large · check fixed paths | 10 | 38.086 | 0.316 | 120.57× | 0.248–0.633 |
| Large · check rotating paths | 100 | 38.086 | 0.256 | 148.58× | 0.186–0.320 |
| Large · check via CLI | 1 | 83.318 | 38.798 | 2.15× | 37.783–42.721 |
| Large · reject a conflict | 50 | 1.628 | 0.213 | 7.64× | 0.192–0.239 |
| Large · claim and release | 20 | 1.781 | 0.449 | 3.97× | 0.390–0.760 |
| History · board | 12 | 22.417 | 0.304 | 73.86× | 0.231–0.446 |
| History · board via CLI | 1 | 63.346 | 37.586 | 1.69× | 37.110–38.414 |
| History · list channels | 12 | 22.670 | 0.335 | 67.77× | 0.227–0.407 |
| History · read one post | 12 | 22.885 | 0.343 | 66.72× | 0.260–0.529 |
| History · read rotating posts | 100 | 23.363 | 0.245 | 95.37× | 0.189–0.329 |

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
  `sourceSha256` for both CLI entry points and the `src/*.mjs`
  modules in the skill's `scripts` directory. The [harness](../bench/run.mjs) defines the hash order.

## Why timings change

The [claim index](../skills/roster/scripts/src/claims.mjs) follows a path through its ancestors
and visits the requested subtree. It skips unrelated siblings. A claim
on the whole project can still visit every descendant. A reverse index
handles cleanup for a departing session. The [forum index](../skills/roster/scripts/src/forums.mjs)
retains metadata and byte offsets, then reads requested bodies from disk.
Those indexes trade memory and initial indexing time for lower lookup cost.

The [claim journal](../skills/roster/scripts/src/state.mjs) appends changes before a successful
reply. The earlier implementation deferred writes. On small boards the
new claim and release took 0.116 ms more per pair. Retaining that write
protects a completed grant across a daemon crash. See the [storage
limits](../SECURITY.md#recovery) for power loss and cross-file consistency.

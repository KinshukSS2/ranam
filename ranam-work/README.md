# Ranam

**Find out which generated files are stale, why, and what to rerun.**

A catalog edit can leave a generated API index and its Markdown docs out of sync while every test still passes. Ranam records the file hashes from each successful generator run. It catches changed inputs, hand-edited outputs, and missing files before they ship.

Ranam figures out the run order from your file declarations. If an upstream generator produces identical bytes, dependent generators can stay current. The CI check reads only the declared files and receipts, so it can run without installing your generators.

## Try it in 10 seconds

From the repository root, with Node.js 20 or newer:

```sh
node "ranam-work/demo/play.js"
```

The demo uses a temporary copy. It changes a catalog entry, refreshes the generated index and docs, then makes a whitespace-only edit and shows that the docs generator gets skipped.

## Use it in your repository

Install it as a dev dependency:

```sh
npm install --save-dev ranam
```

Declare each generator once with `ranam add`: its inputs, its outputs, and the command you already use. Put the command after `--`:

```sh
npx ranam add index --input scripts/build-index.mjs --input "catalog/**" --output generated/errors.json -- node scripts/build-index.mjs
npx ranam add docs --input scripts/build-docs.mjs --input generated/errors.json --output generated/errors.md -- node scripts/build-docs.mjs
```

That writes `ranam.json`. You can also edit it by hand. This is the same configuration:

```json
{
  "version": 1,
  "jobs": {
    "docs": {
      "command": ["node", "scripts/build-docs.mjs"],
      "inputs": ["scripts/build-docs.mjs", "generated/errors.json"],
      "outputs": ["generated/errors.md"]
    },
    "index": {
      "command": ["node", "scripts/build-index.mjs"],
      "inputs": ["scripts/build-index.mjs", "catalog/**"],
      "outputs": ["generated/errors.json"]
    }
  }
}
```

```sh
ranam refresh
ranam check
```

Commit `ranam.json`, `ranam.lock.json`, and the generated files together. To inspect a change before regenerating, run `ranam plan`. To focus on one generator and its prerequisites, run `ranam plan docs` or `ranam refresh docs`.

## CI

Run `ranam check` after checkout. It returns **0** if all selected jobs are current, **1** if any needs attention, and **2** for an invocation, configuration, or filesystem error. `check`, `plan`, and `refresh` support `--json` for machine-readable results.

In your own workflow, add one step. It only reads files and receipts, so your generators don't need to be installed:

```yaml
- run: npx --yes ranam check
```

The [GitHub Actions example](examples/github-actions.yml) checks the included demo.

## How receipts work

- Declare repo-relative files or use `directory/**` for the files in a recursive directory tree. Each declared path must exist, and trees must contain at least one regular file. Use a dedicated directory for tree outputs so unrelated files stay out of the receipt.
- A job depends on every other job whose declared outputs overlap its inputs. Ranam rejects dependency cycles and outputs claimed by multiple jobs. Match the spelling and case of your file paths and use regular files and directories.
- Include the generator scripts, templates, configuration, and dependency lockfiles your generators read. Ranam hashes file contents and the declared command. Pin tool versions separately and keep line endings consistent across clones.
- `refresh` runs declared argument arrays from the directory containing `ranam.json`, with the current environment and with shell expansion disabled. Treat generator commands as repository code. Keep `check` in CI when you only need drift detection.
- Each job earns a receipt after a successful exit, with stable inputs and all outputs present. If a refresh fails, completed jobs keep their receipts and the failed job remains stale. Fix the cause and run `ranam refresh` again. If a refresh is killed, the next one clears the leftover `.ranam-refresh/` directory automatically once the old process is gone.
- Receipts cover declared files and commands. For a reproducibility audit, run the generators in a clean, pinned environment and compare the outputs.

## Develop

From this directory:

```sh
npm test
node demo/play.js
npm pack --dry-run
```

Ranam has zero runtime dependencies and is released under the [MIT License](LICENSE).

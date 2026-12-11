# Ranam

Ranam tells you when a checked-in generated file is out of date and which file changed. Use it for jobs like turning an API schema into a client or an error catalog into reference docs.

Suppose your docs are built from a generated JSON index. Edit an error message and both the index and the docs need rebuilding. Reformat the catalog and only the index generator needs to run. Once Ranam sees that the new index contains the same bytes, it skips the docs.

## Try it locally

With Node.js 20 or newer, run the included example from the repository root.

```sh
node ranam-work/demo/play.js
```

The example makes both edits in a temporary directory. For the formatting change, the terminal shows:

```text
$ ranam refresh
   RUN  error-index
  SKIP  error-docs (current)
Generated files are current.
```

## Use it on your own project

Install it with `npm install --save-dev ranam`. Declare each generator once with `npx ranam add <job> --input <path> --output <path> -- <command>`, or write `ranam.json` by hand. Ranam uses overlapping paths to figure out which job runs first. See the [working configuration](ranam-work/demo/ranam.json).

| Command | When to use it |
| --- | --- |
| `ranam add <job>` | Declare a generator's inputs, outputs, and command in `ranam.json`. |
| `ranam refresh` | Run stale generators and record the file hashes after each successful run. |
| `ranam check` | Check the recorded hashes in CI (`npx --yes ranam check`). Exit code 1 means a job needs attention. |
| `ranam plan <job>` | See which files changed and which prerequisites need refreshing. |

Commit the generated files and `ranam.lock.json` together so the next checkout can check freshness.

[Configuration guide](ranam-work/README.md) · [CI example](ranam-work/examples/github-actions.yml) · [MIT license](ranam-work/LICENSE)

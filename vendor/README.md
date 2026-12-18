# Upstream source snapshots

These directories preserve the editable sources corresponding to Markman's
bundled JavaScript. Files are copied unchanged from the pinned upstream tags;
upstream examples, tests, documentation sites, and CI settings are omitted.
The source, license, lockfile, and configuration needed to rebuild each runtime
bundle are included. Markman's normal Swift build uses the already bundled JS
and does not run npm or download anything.

| Directory | Source release | Bundled runtime |
| --- | --- | --- |
| `marked-18.0.13` | [markedjs/marked v18.0.13](https://github.com/markedjs/marked/tree/v18.0.13) | `Sources/Markman/Resources/marked.js` (`lib/marked.umd.js` from npm) |
| `DOMPurify-3.2.7` | [cure53/DOMPurify 3.2.7](https://github.com/cure53/DOMPurify/tree/3.2.7) | `Sources/Markman/Resources/purify.js` (`dist/purify.min.js` from npm) |

## The editor's libraries

`Sources/Markman/Resources/editor.js` is Markman's own editor (`editor/src/`)
bundled with the libraries below, each at the exact version in
`editor/package-lock.json`. Their sources, as published in the npm release, are
in `vendor/editor/<name>-<version>/`; all are MIT-licensed, and their licence
texts ship together as `Sources/Markman/Resources/editor-LICENSES`. marked is
not bundled a second time: the editor uses the copy above.

| Library | Version |
| --- | --- |
| prosemirror-model, -state, -view, -transform | 1.25.13, 1.4.4, 1.44.4, 1.13.0 |
| prosemirror-commands, -keymap, -history, -inputrules | 1.7.2, 1.2.3, 1.5.3, 1.7.0 |
| prosemirror-schema-list, -tables, -gapcursor | 1.6.1, 1.8.5, 1.4.1 |
| orderedmap, rope-sequence, w3c-keyname | 2.1.1, 1.3.4, 2.2.8 |

To rebuild the editor and refresh these snapshots (Node.js 20+, npm, network):

```sh
./scripts/vendor-editor.sh
./scripts/test.sh
```

`provenance.json` records download URLs and SHA-256 hashes. The source archive
hashes identify the inspected upstream downloads; the expanded subset is
committed here. Complete upstream licenses are also retained alongside the
runtime files. DOMPurify is incorporated under its Apache-2.0 licensing option.

## Rebuilding the JavaScript

Use Node.js 20 or newer and npm. These commands install upstream development
tools from the included lockfiles; network access is required for that step.
Run from the Markman repository root:

```sh
(cd vendor/marked-18.0.13 && npm ci --ignore-scripts && node esbuild.config.js)
(cd vendor/DOMPurify-3.2.7 && npm ci --ignore-scripts && npm run build)
cp vendor/marked-18.0.13/lib/marked.umd.js Sources/Markman/Resources/marked.js
cp vendor/DOMPurify-3.2.7/dist/purify.min.js Sources/Markman/Resources/purify.js
./scripts/test.sh
```

The build scripts can add timestamps/year metadata or produce different bytes
with different toolchain versions; the checked-in runtime hashes refer to the
original upstream distributions, not to a promise of byte-for-byte reproducible
builds. If changing a dependency, update its runtime, source snapshot, license,
version references, and provenance together. Keep upstream attribution and mark
any upstream source modifications as required by the dependency's license.

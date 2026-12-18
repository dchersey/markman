#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-only
# Refreshes vendor/editor/ (the sources of the libraries in editor.js), their
# checksums and their licences, then rebuilds editor.js. Needs Node.js 20+, npm
# and network access; the normal Swift build needs none of them.
set -euo pipefail
cd "$(cd "$(dirname "$0")/.." && pwd)"
(cd editor && npm ci --ignore-scripts --no-audit --no-fund && npm test && node build.mjs)
node editor/vendor.mjs

#!/usr/bin/env bash
# check-release-tag-version.sh — release-integrity guard.
#
# Verifies the git tag pointing at the current commit matches
# package.json's version, so a mismatched tarball can never be published
# again (see version-drift-cache-mismatch fix).
#
# Called from both:
#   - package.json's `prepublishOnly` (runs only on `npm publish`, NOT on
#     `npm pack` — npm only fires prepublishOnly for publish, which is why
#     this is safe to add without breaking ci.yml's `npm pack` job or
#     src/__tests__/npm-package-bin-surface.test.ts, both of which call
#     `npm pack` on ordinary untagged commits).
#   - .github/workflows/release.yml's "Verify tag matches package.json
#     version" step, triggered by `push: tags: 'v*'`.
#
# Derives the tag from the current commit via `git describe` rather than
# trusting an env var (e.g. GITHUB_REF_NAME), so the exact same logic works
# both locally (a maintainer running `npm publish` with a valid NPM_TOKEN)
# and in CI.
#
# Operates relative to the current working directory (expects to be invoked
# with cwd = the package/repo root, which is true for both call sites above
# and lets tests point it at a fake repo).
#
# Exits non-zero if there is no exact tag match on the current commit, or if
# the tag's version doesn't match package.json's version.

set -euo pipefail

TAG="$(git describe --tags --exact-match --match 'v*' 2>/dev/null || true)"

if [ -z "$TAG" ]; then
  echo "::error::No exact tag match (vX.Y.Z) found for the current commit." >&2
  echo "Publishing must happen from a commit that is exactly tagged; refusing to publish an untagged version." >&2
  exit 1
fi

TAG_VERSION="${TAG#v}"
PKG_VERSION="$(node -p "require('./package.json').version")"

if [ "$TAG_VERSION" != "$PKG_VERSION" ]; then
  echo "::error::Release tag v$TAG_VERSION does not match package.json version $PKG_VERSION" >&2
  echo "The tag being published must exactly match package.json's version at the tagged commit." >&2
  echo "Do not re-tag; fix package.json (or delete/re-cut the tag against the correct commit) and re-push." >&2
  exit 1
fi

echo "Tag v$TAG_VERSION matches package.json version $PKG_VERSION"

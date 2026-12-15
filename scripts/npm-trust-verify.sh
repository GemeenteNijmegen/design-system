#!/bin/sh
# Check that the published packages of this repository came from trusted
# publishing with a provenance attestation, and that npm can verify their
# signatures and attestations.
#
# Per package this checks, on the given version or on the `latest` dist-tag:
# - the publisher is a trusted publisher of type github
#   (`_npmUser.trustedPublisher` in the registry metadata), and
# - the version has a SLSA provenance attestation (`dist.attestations`).
# Then it installs all packages in a new, empty directory and runs
# `npm audit signatures` there. A package without that version on npm is
# reported, the other packages are still checked, and the signature check is
# skipped.
#
# Only the public registry is read; no npm login is needed.
#
# Usage:
#   scripts/npm-trust-verify.sh            check the latest version of each package
#   scripts/npm-trust-verify.sh 0.1.32     check this version of each package

set -eu

REGISTRY="https://registry.npmjs.org/"
PROVENANCE_TYPE="https://slsa.dev/provenance/v1"

# The public packages of this repository. Keep this list in sync with
# scripts/npm-trust-setup.sh and with the release artifact in
# .github/workflows/continuous-deployment.yml.
PACKAGES="
@gemeentenijmegen/components-css
@gemeentenijmegen/design-tokens
@gemeentenijmegen/design-tokens-dark
@gemeentenijmegen/font
@gemeentenijmegen/layout-css
@gemeentenijmegen/semantic-html
@gemeentenijmegen/web-components
"

# A version is digits first, then only characters that can appear in a semver
# version. This also guards the value that comes back from the registry.
is_version() {
  case "$1" in
    "" | [!0-9]* | *[!0-9A-Za-z.+-]*) return 1 ;;
    *) return 0 ;;
  esac
}

version="${1-}"
if [ -n "$version" ] && ! is_version "$version"; then
  echo "Usage: $0 [version]" >&2
  exit 2
fi

failed=""
specs=""
missing=false
for package in $PACKAGES; do
  echo
  if [ -n "$version" ]; then
    spec_version="$version"
  else
    spec_version=$(npm view "$package" dist-tags.latest --registry "$REGISTRY" 2> /dev/null || true)
    if ! is_version "$spec_version"; then
      echo "== $package"
      echo "latest version: NOT FOUND"
      failed="$failed $package"
      missing=true
      continue
    fi
  fi
  spec="$package@$spec_version"
  echo "== $spec"

  # npm view fails with E404 when the version does not exist.
  published=$(npm view "$spec" version --registry "$REGISTRY" 2> /dev/null || true)
  if [ "$published" != "$spec_version" ]; then
    echo "version: NOT PUBLISHED"
    failed="$failed $spec"
    missing=true
    continue
  fi
  specs="$specs $spec"

  npm view "$spec" _npmUser.trustedPublisher dist.attestations --json --registry "$REGISTRY"

  publisher=$(npm view "$spec" _npmUser.trustedPublisher.id --registry "$REGISTRY" || true)
  provenance=$(npm view "$spec" dist.attestations.provenance.predicateType --registry "$REGISTRY" || true)

  ok=true
  if [ "$publisher" = "github" ]; then
    echo "trusted publisher: github"
  else
    echo "trusted publisher: MISSING"
    ok=false
  fi
  if [ "$provenance" = "$PROVENANCE_TYPE" ]; then
    echo "provenance: $provenance"
  else
    echo "provenance: MISSING"
    ok=false
  fi
  if [ "$ok" = false ]; then
    failed="$failed $spec"
  fi
done

echo
if [ "$missing" = true ]; then
  echo "== npm audit signatures: skipped, not every package has this version on npm"
else
  # A new, empty directory, so no project .npmrc or lockfile takes part.
  workdir=$(mktemp -d)
  trap 'rm -rf "$workdir"' EXIT INT TERM
  echo "== npm audit signatures in $workdir"
  (
    cd "$workdir"
    npm init --yes > /dev/null
    # Word splitting of $specs is intended: one argument per package.
    # shellcheck disable=SC2086
    npm install --ignore-scripts --no-audit --no-fund --registry "$REGISTRY" $specs
    npm audit signatures --registry "$REGISTRY"
  ) || failed="$failed npm-audit-signatures"
fi

echo
if [ -n "$failed" ]; then
  echo "FAILED:$failed" >&2
  exit 1
fi
echo "All packages were published with trusted publishing and provenance, and their signatures verify."

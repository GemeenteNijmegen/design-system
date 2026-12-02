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
# `npm audit signatures` there.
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

version="${1-}"
case "$version" in
  "") ;;
  [!0-9]* | *[!0-9A-Za-z.+-]*)
    echo "Usage: $0 [version]" >&2
    exit 2
    ;;
esac

failed=""
specs=""
for package in $PACKAGES; do
  if [ -n "$version" ]; then
    spec="$package@$version"
  else
    latest=$(npm view "$package" dist-tags.latest --registry "$REGISTRY")
    spec="$package@$latest"
  fi
  specs="$specs $spec"

  echo
  echo "== $spec"
  npm view "$spec" _npmUser.trustedPublisher dist.attestations --json --registry "$REGISTRY"

  publisher=$(npm view "$spec" _npmUser.trustedPublisher.id --registry "$REGISTRY")
  provenance=$(npm view "$spec" dist.attestations.provenance.predicateType --registry "$REGISTRY")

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

# A new, empty directory, so no project .npmrc or lockfile takes part.
workdir=$(mktemp -d)
trap 'rm -rf "$workdir"' EXIT INT TERM
echo
echo "== npm audit signatures in $workdir"
(
  cd "$workdir"
  npm init --yes > /dev/null
  # Word splitting of $specs is intended: one argument per package.
  # shellcheck disable=SC2086
  npm install --ignore-scripts --no-audit --no-fund --registry "$REGISTRY" $specs
  npm audit signatures --registry "$REGISTRY"
) || failed="$failed npm-audit-signatures"

echo
if [ -n "$failed" ]; then
  echo "FAILED:$failed" >&2
  exit 1
fi
echo "All packages were published with trusted publishing and provenance, and their signatures verify."

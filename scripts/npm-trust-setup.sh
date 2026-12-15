#!/bin/sh
# Create the npm trusted publisher configuration for every public package in
# this repository, so the publish-npm job in continuous-deployment.yml can
# publish them with OIDC instead of an npm token.
#
# Who runs this: an npm user with write access to all packages listed below,
# with two-factor authentication enabled on the account, and npm 11.15.0 or
# later (the first version of `npm trust` with the --allow-publish flag).
# npm asks for two-factor authentication on the first package. The npm website
# then offers to skip it for the next five minutes, which covers the rest.
#
# A new configuration expires when it has not been used for a successful
# publish within two days. Run this on the day of the first release with
# trusted publishing, shortly before that release.
#
# npm allows one configuration per package. If a package already has one, npm
# refuses to create another; `npm trust list <package>` shows it and
# `npm trust revoke <package> --id <id>` removes it.
#
# Usage:
#   scripts/npm-trust-setup.sh --dry-run   show what would be configured
#   scripts/npm-trust-setup.sh             create the configurations

set -eu

REPOSITORY="GemeenteNijmegen/design-system"
WORKFLOW_FILE="continuous-deployment.yml"
ENVIRONMENT="publish"
REGISTRY="https://registry.npmjs.org/"

# The public packages of this repository: the packages in packages/ and
# proprietary/ that are not private. Keep this list in sync with
# scripts/npm-trust-verify.sh and with the release artifact in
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

dry_run=false
case "${1-}" in
  "") ;;
  --dry-run) dry_run=true ;;
  *)
    echo "Usage: $0 [--dry-run]" >&2
    exit 2
    ;;
esac

npm_version=$(npm --version)
npm_major=${npm_version%%.*}
npm_rest=${npm_version#*.}
npm_minor=${npm_rest%%.*}
case "$npm_major$npm_minor" in
  "" | *[!0-9]*)
    echo "Cannot read the npm version: $npm_version" >&2
    exit 1
    ;;
esac
if [ "$npm_major" -lt 11 ] || { [ "$npm_major" -eq 11 ] && [ "$npm_minor" -lt 15 ]; }; then
  echo "npm $npm_version is too old: npm trust with --allow-publish needs npm 11.15.0 or later." >&2
  echo "Update with: npm install --global npm@^11.15.0" >&2
  exit 1
fi

echo "npm $npm_version"
echo "Repository:  $REPOSITORY"
echo "Workflow:    $WORKFLOW_FILE"
echo "Environment: $ENVIRONMENT"
echo "Packages:"
for package in $PACKAGES; do
  echo "  $package"
done

if [ "$dry_run" = false ]; then
  echo
  echo "Each configuration expires if no publish succeeds with it within two days."
  printf 'Type "yes" to create the configurations now: '
  read -r answer
  if [ "$answer" != "yes" ]; then
    echo "Nothing changed."
    exit 1
  fi
fi

failed=""
for package in $PACKAGES; do
  echo
  if [ "$dry_run" = true ]; then
    if ! npm trust github "$package" \
      --file "$WORKFLOW_FILE" \
      --repo "$REPOSITORY" \
      --env "$ENVIRONMENT" \
      --allow-publish \
      --registry "$REGISTRY" \
      --dry-run; then
      failed="$failed $package"
    fi
  else
    if ! npm trust github "$package" \
      --file "$WORKFLOW_FILE" \
      --repo "$REPOSITORY" \
      --env "$ENVIRONMENT" \
      --allow-publish \
      --registry "$REGISTRY" \
      --yes; then
      failed="$failed $package"
    fi
    # npm recommends a short pause between calls to avoid rate limiting.
    sleep 2
  fi
done

echo
if [ -n "$failed" ]; then
  echo "Failed for:$failed" >&2
  exit 1
fi
if [ "$dry_run" = true ]; then
  echo "Dry run: nothing was created."
else
  echo "Trusted publishing is configured for all packages."
  echo "Check with: npm trust list <package>"
fi

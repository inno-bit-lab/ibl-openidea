#!/usr/bin/env bash
set -euo pipefail

# tauri-action invokes its runner with "build" and the target arguments.
# Compile in the preceding step, before the signing environment is available.
if [[ "${1:-}" != build ]]; then
  exit 2
fi
shift

# IBLOpenIdea fork: the workflow passes the secrets the fork does not have as empty variables,
# and Tauri takes an empty one as a value (it would import an empty certificate and notarize
# with a blank account). Drop them; with no certificate, sign ad hoc, since Apple Silicon runs
# no unsigned app.
for name in APPLE_CERTIFICATE APPLE_CERTIFICATE_PASSWORD APPLE_SIGNING_IDENTITY \
  APPLE_ID APPLE_PASSWORD APPLE_TEAM_ID; do
  [[ -n "${!name:-}" ]] || unset "$name"
done
if [[ -z "${APPLE_CERTIFICATE:-}${APPLE_SIGNING_IDENTITY:-}" ]]; then
  export APPLE_SIGNING_IDENTITY=-
fi

exec pnpm exec tauri bundle "$@"

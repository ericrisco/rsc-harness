#!/usr/bin/env bash
# Smoke-test of the connection to <TOOL_NAME>.
#
# Confirms the co-located .env credentials are valid by making a cheap
# read-only call. No parameters.
#
# Exit code: 0 if the API responds, ≠ 0 with detail on stderr otherwise.
#
# Usage:
#   ./test_connection.sh
set -euo pipefail

# Replace this stub with a credential check for the selected provider.
echo 'Connection check not implemented. Add a read-only API request before reporting success.' >&2
exit 1

# Example implementation after replacing the stub above:
# SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# set -a
# source "$SCRIPT_DIR/.env"
# set +a
# : "${DEMO_API_KEY:?DEMO_API_KEY is required}"
# curl -fsS --max-time 15 "https://api.<provider>.com/v1/me" \
#   -H "Authorization: Bearer $DEMO_API_KEY" >/dev/null
# echo "OK — credentials valid."

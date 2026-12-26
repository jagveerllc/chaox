#!/usr/bin/env bash
# Prints an access token (five minutes) or an API key (a day, every scope) of a person on the test stack, who is made
# at the stand-in for Accounts when the username is new. For the scripts that call the API or /mcp (README.md).
#
#   test/e2e/credentials.sh token|key USERNAME [http://localhost:8080 [http://localhost:8081]]
set -euo pipefail

kind=$1 username=$2 app=${3:-http://localhost:8080} accounts=${4:-http://localhost:8081}
json=(-fsS -H 'Content-Type: application/json')

curl -fsS -o /dev/null "$accounts/test/people/$username" 2>/dev/null ||
	curl "${json[@]}" -o /dev/null --data "{\"username\": \"$username\"}" "$accounts/test/people"
token=$(curl -fsS -X POST "$accounts/test/people/$username/tokens" | jq -r .access_token)
[[ "$kind" == key ]] || { echo "$token"; exit; }

authorization="Authorization: Bearer $token"
workspace=$(curl -fsS -H "$authorization" "$app/api/workspaces" | jq -r '.[] | select(.kind == "Personal").slug')
curl "${json[@]}" -H "$authorization" "$app/api/workspaces/$workspace/api-keys" \
	--data "{\"name\": \"$username\", \"scopes\": [\"read\", \"run\", \"write\"], \"expiresInDays\": 1}" |
	jq -r .secret

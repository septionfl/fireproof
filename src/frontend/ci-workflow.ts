// The example workflow of the read-only gate, from its name on, as Settings shows it. A test holds
// it to examples/github-actions/fireproof-gate.yml. It names the secrets and the variable, so it
// holds no token and no URL.
export const GATE_WORKFLOW = `name: Fireproof gate
on:
  push:
    branches: [main]
  workflow_dispatch:
jobs:
  gate:
    runs-on: ubuntu-latest
    steps:
      - name: Ask Fireproof
        env:
          GATE_URL: \${{ secrets.FIREPROOF_GATE_URL }}
          ASSESSMENT_ID: \${{ vars.FIREPROOF_ASSESSMENT_ID }}
          GATE_TOKEN: \${{ secrets.FIREPROOF_TOKEN }}
        run: |
          status=$(curl -s -o answer.json -w '%{http_code}' -H "Authorization: Bearer $GATE_TOKEN" "$GATE_URL?assessmentId=$ASSESSMENT_ID") || { echo "Fireproof could not evaluate the gate."; exit 2; }
          [ "$status" = "200" ] || { echo "Fireproof could not evaluate the gate (HTTP $status)."; exit 2; }
          answer=$(jq -cs 'select(length == 1) | .[0] | select(. == {gate: "pass"} or (type == "object" and keys == ["blocking", "gate"] and .gate == "fail" and (.blocking | type == "array" and length > 0 and (. - ["Confirmed conflict", "Revalidation required", "Insufficient context"]) == [])))' answer.json 2>/dev/null) || answer=""
          [ -n "$answer" ] || { echo "Fireproof could not evaluate the gate."; exit 2; }
          echo "$answer"
          [ "$answer" = '{"gate":"pass"}' ] && exit 0
          exit 1
`;

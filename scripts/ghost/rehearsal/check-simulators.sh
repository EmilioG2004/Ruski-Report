#!/bin/bash
# Run from an Xcode Mac. Only create, use and delete our own simulators.
set -eo pipefail
umask 077
cd "$(dirname "$0")/../../.."
work=$(mktemp -d /tmp/ruski-ghost-preview.XXXXXXXX)
runtime=${GHOST_SIM_RUNTIME:-com.apple.CoreSimulator.SimRuntime.iOS-26-5}
compact=
large=
cleanup() {
  for id in "$compact" "$large"; do
    if [[ -n "$id" ]]; then
      xcrun simctl shutdown "$id" >/dev/null 2>&1 || true
      xcrun simctl delete "$id"
    fi
  done
  rm -rf "$work"
}
trap cleanup EXIT

# No DATABASE_URL, scored workbook, developer account or device required.
(cd backend && npm run lint && npm run build && npm test -- src/ghost/)
(cd scripts/ghost/rehearsal && npm ci --ignore-scripts --no-audit --no-fund && npm test)
node --test scripts/ghost/integration/*.test.cjs
compact=$(xcrun simctl create 'GHOST Compact' com.apple.CoreSimulator.SimDeviceType.iPhone-SE-3rd-generation "$runtime")
large=$(xcrun simctl create 'GHOST Large' com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro-Max "$runtime")
xcrun simctl bootstatus "$compact" -b
xcrun simctl bootstatus "$large" -b
base=(-project 'Ruski Report.xcodeproj' -scheme 'Ruski Report')
for role in release scorer spectator; do
  args=(-configuration Release -destination 'generic/platform=iOS Simulator' build)
  if [[ "$role" != release ]]; then
    flags=SCORING_REHEARSAL
    action=(-destination 'generic/platform=iOS Simulator' build)
    if [[ "$role" == spectator ]]; then
      flags=GHOST_PREVIEW
      action=(-destination "platform=iOS Simulator,id=$compact" -parallel-testing-enabled NO
        '-only-testing:Ruski ReportTests/GhostPreviewTests' test)
    fi
    args=(-configuration Debug "SWIFT_ACTIVE_COMPILATION_CONDITIONS=DEBUG $flags"
          "RUSKI_APP_BUNDLE_IDENTIFIER=com.emiliogarcia.ruskireport.$role" "${action[@]}")
  fi
  xcodebuild -quiet "${base[@]}" -derivedDataPath "$work/$role" "${args[@]}"
done

# Inspect the linked code, including Xcode's Debug dylib. Positive checks
# prevent a renamed or missing binary from silently passing a negative check.
node - "$work" <<'NODE'
const assert = require('node:assert/strict');
const fs = require('node:fs');
for (const role of ['scorer','spectator','release']) {
  const configuration = role==='release'?'Release':'Debug';
  const dir = process.argv[2]+'/'+role+'/Build/Products/'+configuration+'-iphonesimulator/Ruski Report.app/';
  const files = fs.readdirSync(dir).filter(name=>name==='Ruski Report'||name.endsWith('.dylib'));
  const code = Buffer.concat(files.map(name=>fs.readFileSync(dir+name)));
  assert(code.length>0);
  for (const name of ['GhostSpectatorView','ghost-preview.json','ghost-displayed.json','ghost-live-lead-v1'])
    assert.equal(code.includes(name),role==='spectator',role+' '+name);
  for (const name of ['RehearsalScorerView','scoring-rehearsal.json'])
    assert.equal(code.includes(name),role==='scorer',role+' '+name);
}
NODE
caffeinate -i node scripts/ghost/rehearsal/simulator.cjs "$work" "$compact" "$large"
if [[ -n "${GHOST_EVIDENCE_DIR:-}" ]]; then
  # Require a new destination, never overwrite earlier checks.
  mkdir "$GHOST_EVIDENCE_DIR"
  cp -R "$work/evidence/." "$GHOST_EVIDENCE_DIR/"
fi

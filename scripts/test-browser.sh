#!/bin/sh
# Real-browser tests, as CI runs them. Each suite starts its own headless Chrome with a private
# profile. Pass file paths to run only those suites.
set -eu

# Named-session tests write to ~/.browser-pilot, so give them a disposable home. The short /tmp
# path keeps the daemon's Unix socket below the platform's path limit (104 bytes on macOS).
HOME=$(mktemp -d /tmp/fp-home.XXXXXX)
trap 'rm -rf "$HOME"' EXIT
export HOME
export FLIGHTPLAN_BROWSER_INTEGRATION=1 FLIGHTPLAN_RECIPE_BROWSER=1 FLIGHTPLAN_BP_OWNER_BROWSER=1
# browser-pilot waits only 1 s for a daemon lease by default, too short for a busy CI runner.
export BROWSER_PILOT_DAEMON_TIMEOUT_MS=15000

if [ "$#" -eq 0 ]; then
  set -- \
    src/driver/challenge-regressions.integration.test.ts \
    src/driver/browser-pilot-driver.integration.test.ts \
    src/driver/extract.integration.test.ts \
    src/driver/named-session.integration.test.ts \
    src/driver/owner-action.integration.test.ts \
    src/driver/jev-fixtures.integration.test.ts \
    src/cli/signals.integration.test.ts
fi

node scripts/build.mjs # signals.integration runs the built CLI
# Print the counts: these suites skip without the flags above, and a silent skip would look green.
bun test "$@"

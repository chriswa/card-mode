#!/bin/bash
# Fill a board with a few sample cards from a sample agent, "Sample" (the board must be running:
# `node tools/board.mjs serve`). Handy for trying the page without a real session attached.
set -e
cd "$(dirname "$0")/.."
export BOARD_AGENT=sample
b() { node tools/board.mjs "$@"; }
b register --name Sample --color purple --project demo >/dev/null
C1=$(b create --kind decision --title "Where should the settings page live?" --body "Option A: a separate view behind the gear (what's built). Option B: a side panel next to the cards. Option C: inline at the top of the board.")
b ask "$C1" samples/ask-decision.json
b create --kind question --title "Should edits apply automatically?" --body "Right now an agent's rewrite of a card waits behind an Update button. Should it apply on its own once the card is off-screen?" >/dev/null
C3=$(b create --kind update --priority 8 --title "Release notes drafted" --body "The notes for this week's changes are written up and ready for a look.")
b reply "$C3" "Drafted in docs/release-notes.md; nothing needs you." --done "Just an FYI, nothing to decide."
C4=$(b create --kind concern --title "Flaky test in the nightly run" --body "One of the browser tests fails about one run in ten. I think it's a timing issue in the test, not the code.")
b propose "$C4" --priority 4
echo "Seeded 4 sample cards from the Sample agent."

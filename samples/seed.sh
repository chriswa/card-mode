#!/bin/bash
# Fill an empty board with sample topics (the server must be running).
cd "$(dirname "$0")/.." && b() { node tools/board.mjs "$@"; }
C1=$(b create --kind decision --priority 80 --title "Where should A2UI live on a card?" --body "Option A: only in an 'ask' slot under the thread (what's built now). Option B: the agent may also draw the card body with A2UI (tables, checklists). Option C: drop A2UI, plain text only.")
b ask "$C1" samples/ask-decision.json
b create --kind question --priority 60 --title "How should content edits land?" --body "Right now an agent edit to a card is held behind 'The agent updated this card — show it'. Should it instead apply automatically once the card scrolls off-screen?" >/dev/null
C3=$(b create --kind update --priority 40 --title "Voice mode changes shipped" --body "Per-session voices and cut-ins, Operator, focus follows whoever you addressed or who last spoke, launch waits for headphones to settle. All pushed.")
b reply "$C3" "Seven Voice mode commits pushed; the other ones are separate."
b propose "$C3" --dismiss --reason "Just an FYI, nothing to decide."
C4=$(b create --kind concern --priority 70 --title "Listener expiry drops events" --body "My event listener expires every 30 minutes; messages that arrive before I re-arm it are only caught if I re-read the log. Twice now I missed you briefly.")
b propose "$C4" --priority 90

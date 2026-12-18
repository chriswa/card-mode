#!/usr/bin/env node
// A stand-in for the model in Decker's tests (DECKER_MODEL_CMD): answers by simple rules on the prompt, and
// appends every request to $FAKE_LOG so the test can see what Decker told the model.
import fs from 'node:fs';
let input = '';
for await (const c of process.stdin) input += c;
const req = JSON.parse(input);
const p = req.prompt;
if (process.env.FAKE_LOG) fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(req) + '\n');
const says = (m) => p.includes(`THE USER SAYS: ${m}`);
const card = (name) => p.match(new RegExp(`(c\\d+) ${name} \\(`))?.[1];
let reply;
const on = (w) => p.match(new RegExp(`THE USER SAYS: ${w} (c\\d+)`))?.[1];
const asked = p.match(/THE USER SAYS: (dismiss|pretend to dismiss) (c\d+)/);
const addAs = p.match(/THE USER SAYS: add project (\S+) as (.+)/);
if (p.includes('THE HELPER ANSWERS')) reply = { tools: [{ tool: 'add_project', dir: p.match(/THE HELPER ANSWERS[^\n]*Confident: (\S+)/)[1] }], say: [{ from: 'decker', text: 'Added laser-printer.' }] };
else if (p.includes('THE HELPER TIMED OUT')) reply = { tools: [], say: [{ from: 'decker', text: 'The helper timed out.' }] };
else if (p.includes('FAILED: add_project')) reply = { tools: [], say: [{ from: 'decker', text: `Refused: ${p.match(/FAILED: add_project[^:]*: ([^\n]*)/)[1]}` }] };
else if (says('find the laser printer project')) reply = { tools: [{ tool: 'ask_helper', question: 'Where is the laser printer project?' }], say: [{ from: 'decker', text: 'Asked the helper.' }] };
else if (says('find the slow project')) reply = { tools: [{ tool: 'ask_helper', question: 'be slow' }], say: [{ from: 'decker', text: 'Asked the helper.' }] };
else if (addAs) reply = { tools: [{ tool: 'add_project', dir: addAs[1], name: addAs[2].trim() }], say: [{ from: 'decker', text: 'Added it.' }] };
else if (p.startsWith('DONE: dismissed') && p.includes('TOOL RESULTS')) reply = { tools: [], say: [{ from: 'decker', text: 'Dismissed the last one. Nothing else is open.' }] };
else if (p.startsWith('NOTHING YOU SAID WAS SPOKEN')) reply = { tools: [], say: [{ from: 'decker', text: 'That was not done.' }] };
else if (asked?.[1] === 'dismiss') reply = { tools: [{ tool: 'dismiss', card: asked[2] }, { tool: 'list_cards' }], say: [] }; // an action beside a lookup, as Sonnet did on c2174
else if (asked) reply = { tools: [], say: [{ from: 'decker', text: 'Dismissed it.' }] }; // a confirmation with nothing behind it
else if (says('aside start a topic')) reply = { tools: [{ tool: 'new_topic', agent: 'alice', text: 'Look into the logs' }], say: [{ from: 'decker', text: 'Started the card.' }, { from: 'decker', text: 'Back to the card you were on.', card: p.match(/You are on card (c\d+)/)?.[1] }] };
else if (on('summarize')) reply = { tools: [{ tool: 'summarize', card: on('summarize') }], say: [{ from: 'decker', text: 'Asked Alice to summarize it.' }] };
else if (on('skip')) reply = { tools: [{ tool: 'skip', card: on('skip') }], say: [{ from: 'decker', text: 'Skipped it.' }] };
else if (on('snooze')) reply = { tools: [{ tool: 'snooze', card: on('snooze'), until: new Date(Date.now() + 3000).toISOString() }], say: [{ from: 'decker', text: 'Snoozed it.' }] };
else if (on('tell me more about')) reply = { tools: [{ tool: 'ask_agent', card: on('tell me more about'), text: 'What else is there?' }], say: [{ from: 'decker', text: 'Asked Alice.' }] };
else if (p.includes("answers the user's question")) reply = { tools: [], say: [{ from: 'alice', text: p.match(/answers the user's question: ([^\n]*)/)[1] }] };
else if (p.startsWith('TOOL RESULTS')) reply = { tools: [], say: [{ from: 'decker', text: `Looked: ${p.includes('list_cards (') ? 'cards listed' : 'nothing'}.` }] };
else if (p.startsWith('NOTHING WAS DONE')) reply = { tools: [], say: [{ from: 'decker', text: 'Sorry, I could not find that card.' }] };
else if (says('tell alice go with b')) reply = { tools: [{ tool: 'reply', card: p.match(/go with b on (c\d+)/)?.[1], text: 'Go with B' }], say: [{ from: 'decker', text: 'Told Alice.' }] };
else if (says('start an agent in alpha')) reply = { tools: [{ tool: 'start_agent', project: 'alpha', text: 'Look at the logs' }], say: [] };
else if (says('start ghost')) reply = { tools: [{ tool: 'start_agent', project: 'alpha', name: 'Ghost' }], say: [] };
else if (says("what's new")) reply = { tools: [{ tool: 'list_cards' }], say: [] };
else if (says('bad card')) reply = { tools: [{ tool: 'dismiss', card: 'c99999' }], say: [{ from: 'decker', text: 'Dismissed.' }] };
else if (says('read it long')) reply = { tools: [], say: [{ from: 'decker', text: 'Here is a long one.' }, { from: 'alice', card: card('Alice') ?? p.match(/(c\d+)/)?.[1], text: 'one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty' }] };
else if (p.includes('EVENTS:') && (says('next') || !/THE USER SAYS/.test(p))) {
  // A card's news on its own, or with "next": read it.
  const id = p.match(/EVENTS:\n[^\n]*card (c\d+)/)?.[1];
  reply = { tools: [], say: p.match(/EVENTS:\n[^\n]*needs you/) ? [{ from: 'decker', text: 'A card needs you.' }, { from: 'alice', card: id, text: 'Which **one** do you want?' }]
    : id ? [{ from: 'decker', text: `News on ${id}.`, card: id }] : [{ from: 'decker', text: 'Heard the news.' }] };
} else if (says('next')) reply = { tools: [], say: [{ from: 'decker', text: 'Nothing is waiting.' }] };
else if (/^THE USER SAYS/m.test(p)) reply = { tools: [], say: [{ from: 'decker', text: 'Okay.' }] };
else reply = { tools: [], say: [] };
console.log(JSON.stringify({ result: JSON.stringify(reply), session_id: req.sessionId ?? 'fake-session', context_tokens: 1000 }));

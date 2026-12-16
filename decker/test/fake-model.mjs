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
if (p.startsWith('TOOL RESULTS')) reply = { tools: [], say: [{ from: 'decker', text: `Looked: ${p.includes('list_cards (') ? 'cards listed' : 'nothing'}.` }] };
else if (p.startsWith('NOTHING WAS DONE')) reply = { tools: [], say: [{ from: 'decker', text: 'Sorry, I could not find that card.' }] };
else if (says('tell alice go with b')) reply = { tools: [{ tool: 'reply', card: card('Alice'), text: 'Go with B' }], say: [{ from: 'decker', text: 'Told Alice.' }] };
else if (says('start an agent in alpha')) reply = { tools: [{ tool: 'start_agent', project: 'alpha', text: 'Look at the logs' }], say: [] };
else if (says('start ghost')) reply = { tools: [{ tool: 'start_agent', project: 'alpha', name: 'Ghost' }], say: [] };
else if (says("what's new")) reply = { tools: [{ tool: 'list_cards' }], say: [] };
else if (says('bad card')) reply = { tools: [{ tool: 'dismiss', card: 'c99999' }], say: [{ from: 'decker', text: 'Dismissed.' }] };
else if (says('read it long')) reply = { tools: [], say: [{ from: 'decker', text: 'Here is a long one.' }, { from: 'alice', card: card('Alice') ?? p.match(/(c\d+)/)?.[1], text: 'one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty' }] };
else if (/^THE USER SAYS/m.test(p)) reply = { tools: [], say: [{ from: 'decker', text: 'Okay.' }] };
else if (p.includes('needs you')) {
  const id = p.match(/card (c\d+)/)?.[1];
  reply = { tools: [], say: [{ from: 'decker', text: 'A card needs you.' }, { from: 'alice', card: id, text: 'Which **one** do you want?' }] };
} else reply = { tools: [], say: [] };
console.log(JSON.stringify({ result: JSON.stringify(reply), session_id: req.sessionId ?? 'fake-session', context_tokens: 1000 }));

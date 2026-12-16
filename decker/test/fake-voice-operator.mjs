// A stand-in for Voice Operator in Decker's tests: its discovery file, the speech API (jobs "play" at a fixed
// pace, so a stop reports how far they got) and the hands-free socket (hello, welcome, speaker, transcripts,
// cut-ins), and /v1/status's hands-free sessions (set `handsFree`). Records what Decker sent.
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';

export async function fakeVoiceOperator(dir, { charsPerSecond = 40, taken = {} } = {}) {
  const jobs = new Map();
  const vo = { hellos: [], speeches: [], deletes: [], clients: new Set(), speakerOn: true, muted: false,
    handsFree: [{ source: 'mac', client: 'operator' }] }; // /v1/status hands_free.sessions: [] = hands-free off everywhere
  let seq = 0;
  const offsetOf = (j, at = Date.now()) => Math.min(j.text.length, Math.max(0, Math.floor((at - j.started) / 1000 * charsPerSecond)));
  const view = (j) => {
    if (j.state === 'in_progress' && offsetOf(j) >= j.text.length) j.state = 'completed';
    return { id: j.id, state: j.state, character_offset: j.state === 'completed' ? j.text.length : j.offset ?? offsetOf(j), version: 1 };
  };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    let body = '';
    for await (const c of req) body += c;
    const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.method === 'GET' && url.pathname === '/v1/status') return send(200, { version: 2, status: 'idle', hands_free: { sessions: vo.handsFree, idleOff: !vo.handsFree.length, clients: [], focus: null } });
    if (req.method === 'POST' && url.pathname === '/v1/speech') {
      if (vo.muted) return send(503, { error: 'speech_muted' });
      const b = JSON.parse(body);
      vo.speeches.push(b);
      const j = { id: `sp_${++seq}`, text: b.parts.map((p) => p.text).join(' '), started: Date.now(), state: 'in_progress' };
      jobs.set(j.id, j);
      return send(202, view(j));
    }
    const m = url.pathname.match(/^\/v1\/speech\/(.+)$/);
    const j = m && jobs.get(decodeURIComponent(m[1]));
    if (!j) return send(404, { error: 'not_found' });
    if (req.method === 'DELETE') {
      const at = Number(url.searchParams.get('heard_until')) || Date.now();
      vo.deletes.push({ id: j.id, at });
      if (j.state === 'in_progress') { j.offset = offsetOf(j, at); j.state = 'cancelled_by_client'; }
      return send(410, view(j));
    }
    // Long poll: until it ends, or `wait` seconds.
    const until = Date.now() + Number(url.searchParams.get('wait') || 0) * 1000;
    while (view(j).state === 'in_progress' && Date.now() < until) await new Promise((r) => setTimeout(r, 25));
    const v = view(j);
    return send(v.state === 'in_progress' ? 202 : v.state === 'completed' ? 200 : 410, v);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const sock = path.join(dir, 'hf.sock');
  const conns = new Set();
  const hf = net.createServer((c) => {
    let buf = '';
    c.setEncoding('utf8');
    c.on('data', (d) => {
      buf += d;
      for (let i; (i = buf.indexOf('\n')) >= 0;) {
        const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
        if (m.type !== 'hello') continue;
        vo.hellos.push(m);
        const clash = [m.trigger, ...(m.aliases ?? [])].find((w) => taken[w]);
        if (clash) { c.write(JSON.stringify({ type: 'refused', error: 'trigger_taken', detail: `"${clash}" belongs to ${taken[clash]}` }) + '\n'); c.end(); continue; }
        conns.add(c);
        c.write(JSON.stringify({ type: 'welcome', protocol: 1, voice: m.voice === 'male' ? 'am_adam' : m.voice }) + '\n');
        c.write(JSON.stringify({ type: 'speaker', on: vo.speakerOn }) + '\n');
      }
    });
    c.on('close', () => conns.delete(c));
    c.on('error', () => {});
  });
  await new Promise((r) => hf.listen(sock, r));
  const discovery = path.join(dir, 'speech-service.json');
  fs.writeFileSync(discovery, JSON.stringify({ version: 1, port: server.address().port, pid: 4242, hands_free_socket: sock }));
  const toAll = (m) => { for (const c of conns) c.write(JSON.stringify(m) + '\n'); };
  return Object.assign(vo, {
    discovery,
    connected: () => conns.size > 0,
    send: toAll,
    say: (text, body = text.replace(/^decker[,.]?\s*/i, '')) => toAll({ type: 'transcript', text, body, trigger: 'decker', interrupted: false, reason: null, command: null }),
    cutIn: (msAgo = 0) => toAll({ type: 'cut-in', msAgo, at: Date.now() - msAgo }),
    speaker: (on) => { vo.speakerOn = on; toAll({ type: 'speaker', on }); if (!on) toAll({ type: 'transcript', text: '', body: '', trigger: null, interrupted: false, reason: 'lock', command: 'quiet' }); },
    drop: () => { for (const c of conns) c.destroy(); }, // the hands-free connection breaks (Voice Operator restarting)
    close: () => { server.close(); hf.close(); for (const c of conns) c.destroy(); },
  });
}

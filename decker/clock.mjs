// Time, as Decker reads it and the user means it: the Mac's own zone and UTC offset (Node's bundled zone data can be
// stale). Its own file so prompt.mjs, tools.mjs and decker.mjs can all use it without importing each other.
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

// The time where the user is, said the way Decker reads it aloud: "Friday, December 18, 3:45 pm, Vancouver time".
// The Mac's own zone, read fresh each time (it follows the Mac when it changes zone), formatted by the system's
// time zone data (current; Node's bundled copy can be stale).
export function clockLine() {
  try {
    let place = 'local';
    try { place = fs.readlinkSync('/etc/localtime').split('/zoneinfo/')[1]?.split('/').pop()?.replace(/_/g, ' ') || 'local'; } catch {}
    const t = execFileSync('date', ['+%A, %B %-d, %-I:%M %p']).toString().trim().replace(/ (AM|PM)$/, (m) => m.toLowerCase());
    return `${t}, ${place} time`;
  } catch { return new Date().toString(); }
}

// A time as the user's local wall time, from the OS's UTC offset.
const OFFSET = (() => { try { const o = execFileSync('date', ['+%z']).toString().trim(); return (o[0] === '-' ? -1 : 1) * (Number(o.slice(1, 3)) * 60 + Number(o.slice(3, 5))); } catch { return 0; } })();
export const localTime = (iso) => { const t = new Date(Date.parse(iso) + OFFSET * 60e3); const h = t.getUTCHours(), m = t.getUTCMinutes();
  return `${t.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' })}, ${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`; };

// snooze's "for" (15m, 2h, 3d) or "until" (local, "2026-12-16 09:00", or with a zone) as { until (ISO), relative }, or null.
export function snoozeUntil({ for: dur, until }) {
  if (dur !== undefined) {
    const m = String(dur).trim().match(/^(\d+)\s*(m|h|d)$/);
    return m ? { until: new Date(Date.now() + Number(m[1]) * { m: 60e3, h: 3600e3, d: 86400e3 }[m[2]]).toISOString(), relative: true } : null;
  }
  let text = String(until ?? '').trim();
  if (!text) return null;
  if (!/[zZ]|[+-]\d\d:?\d\d$/.test(text)) {
    if (!text.includes('T')) text = text.replace(' ', 'T');
    const a = Math.abs(OFFSET);
    text += `${OFFSET < 0 ? '-' : '+'}${String(Math.floor(a / 60)).padStart(2, '0')}:${String(a % 60).padStart(2, '0')}`;
  }
  const t = new Date(text);
  return isNaN(t) || t <= Date.now() ? null : { until: t.toISOString(), relative: false };
}

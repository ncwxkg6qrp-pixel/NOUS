// Netlify Function: Kalender-Feed (ICS) zum Abonnieren in Outlook & Co.
//
// Aufruf (über die Weiterleitung in netlify.toml):
//   /cal/<person>/<kalender>/<token>/nous.ics
//   <person>   johann | toja        – aus wessen Sicht der Feed gebaut wird
//   <kalender> eigene               – gemeinsame Termine + eigene Termine
//              partner              – nur die Termine der anderen Person
//
// Der Feed ist nur in eine Richtung gedacht: Nous → Kalender. Outlook kann
// beim Abonnieren keine Anmeldung, deshalb schützt ein geheimes Token in der
// URL den Feed. Wer die URL kennt, sieht die Termine (Titel, Zeit, Ort).
// Notizen, To-dos, Kosten und Anhänge werden bewusst NICHT ausgegeben.
//
// Umgebungsvariablen in Netlify:
//   SUPABASE_SERVICE_ROLE_KEY  – Lesezugriff auf nous_event trotz RLS
//   CAL_TOKEN_JOHANN           – Token für Johanns Feeds (lang & zufällig)
//   CAL_TOKEN_TOJA             – Token für Tojas Feeds (optional, erst später)
//   SUPABASE_URL               – optional, Standard ist das Nous-Projekt
//
// Darstellung:
//   „eigene“: Haupttermin ganztägig (bzw. mehrtägig), Untertermine als eigene
//             Einträge mit Uhrzeit. Hat ein Termin keine Untertermine, aber eine
//             Uhrzeit, wird er als einstündiger Termin eingetragen. Vor jedem
//             Titel steht der Status der Person in [ ], bei gemeinsamen
//             Terminen deren persönlicher Status und deren eigene An-/Abreise.
//   „partner“: nur Haupttermine, als „Frei“ markiert, ohne Statuspräfix.

const crypto = require('crypto');

const DEFAULT_SUPABASE_URL = 'https://uojnjhpvwmgslerallxj.supabase.co';
const T_EVENT = 'nous_event';
const LEDGER_ID = '__ledger__';
const PERSONS = ['johann', 'toja'];
const CALS = ['eigene', 'partner'];
const TZID = 'Europe/Berlin';
const DEFAULT_DURATION_MIN = 60;

const STATUS_LABEL = {
  blocker: 'Blocker',
  save: 'Save the Date',
  zugesagt: 'Zugesagt',
  teilweise: 'Teilweise gebucht',
  final: 'Final',
};
const NAME = { johann: 'Johann', toja: 'Toja' };

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^\d{1,2}:\d{2}$/;

// ── Helfer ───────────────────────────────────────────────────────────────

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

// RFC 5545, 3.3.11: Backslash, Semikolon, Komma und Zeilenumbrüche maskieren
function escText(s) {
  return String(s == null ? '' : s)
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r?\n/g, '\\n');
}

// RFC 5545, 3.1: Zeilen nach 75 Oktetten falten, ohne UTF-8-Zeichen zu zerteilen
function fold(line) {
  const out = [];
  let cur = '';
  let bytes = 0;
  let limit = 75;
  for (const ch of line) {
    const n = Buffer.byteLength(ch);
    if (bytes + n > limit) {
      out.push(cur);
      cur = '';
      bytes = 0;
      limit = 74; // Folgezeilen beginnen mit einem Leerzeichen
    }
    cur += ch;
    bytes += n;
  }
  out.push(cur);
  return out.join('\r\n ');
}

const ymd = (d) => d.replace(/-/g, '');

function addDays(dateStr, n) {
  const d = new Date(dateStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function normTime(t) {
  const [h, m] = t.split(':');
  return h.padStart(2, '0') + m;
}

function toMin(t) {
  const [h, m] = t.split(':').map(Number);
  return h * 60 + m;
}

function minToTime(min) {
  const h = Math.floor(min / 60);
  const m = min % 60;
  return String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0');
}

// Lokales Start-/Enddatum mit Uhrzeit; Ende über Mitternacht → Folgetag
function timedRange(date, time, timeEnd) {
  const start = toMin(time);
  let endDate = date;
  let end;
  if (timeEnd && TIME_RE.test(timeEnd)) {
    end = toMin(timeEnd);
    if (end <= start) endDate = addDays(date, 1);
  } else {
    end = start + DEFAULT_DURATION_MIN;
    if (end >= 24 * 60) {
      end -= 24 * 60;
      endDate = addDays(date, 1);
    }
  }
  return {
    start: `${ymd(date)}T${normTime(time)}00`,
    end: `${ymd(endDate)}T${normTime(minToTime(end))}00`,
  };
}

function utcStamp(iso) {
  const d = iso ? new Date(iso) : new Date();
  const v = isNaN(d) ? new Date() : d;
  return v.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

// Zeitraum, in dem `person` an einem Termin teilnimmt (wie personRange in app.js)
function personRange(ev, person) {
  const from = ev.dateFrom || ev.date || '';
  if (!from) return null;
  const full = { from, to: ev.dateTo || ev.date || from };
  const owner = ev.owner || 'gemeinsam';
  if (owner !== 'gemeinsam') return owner === person ? full : null;
  const d = ev.personDates && ev.personDates[person];
  return d && d.from && d.to ? { from: d.from, to: d.to } : full;
}

// Status aus Sicht von `person` (wie effectiveStatus in app.js)
function personStatus(ev, person) {
  if ((ev.owner || 'gemeinsam') === 'gemeinsam') {
    const own = person === 'toja' ? ev.statusToja : ev.statusJohann;
    return own || ev.status || 'save';
  }
  return ev.status || 'save';
}

// ── Aufbau der Einträge ──────────────────────────────────────────────────

function vevent({ uid, stamp, summary, location, allDay, from, to, start, end, free }) {
  const l = ['BEGIN:VEVENT', `UID:${uid}`, `DTSTAMP:${stamp}`];
  if (allDay) {
    l.push(`DTSTART;VALUE=DATE:${ymd(from)}`);
    l.push(`DTEND;VALUE=DATE:${ymd(addDays(to, 1))}`); // Ende ist exklusiv
  } else {
    l.push(`DTSTART;TZID=${TZID}:${start}`);
    l.push(`DTEND;TZID=${TZID}:${end}`);
  }
  l.push(`SUMMARY:${escText(summary)}`);
  if (location) l.push(`LOCATION:${escText(location)}`);
  l.push(`TRANSP:${free ? 'TRANSPARENT' : 'OPAQUE'}`);
  l.push(`X-MICROSOFT-CDO-BUSYSTATUS:${free ? 'FREE' : 'BUSY'}`);
  if (allDay) l.push('X-MICROSOFT-CDO-ALLDAYEVENT:TRUE');
  l.push('END:VEVENT');
  return l;
}

function buildEntries(ev, person, cal) {
  const owner = ev.owner || 'gemeinsam';
  const other = person === 'johann' ? 'toja' : 'johann';
  const belongs = cal === 'eigene' ? owner === 'gemeinsam' || owner === person : owner === other;
  if (!belongs) return [];

  const range = cal === 'eigene' ? personRange(ev, person) : personRange(ev, other);
  if (!range || !DATE_RE.test(range.from) || !DATE_RE.test(range.to)) return [];
  if (range.to < range.from) range.to = range.from;

  const stamp = utcStamp(ev.updatedAt);
  const title = ev.title || 'Termin';
  const free = cal === 'partner';
  const prefix = cal === 'eigene' ? `[${STATUS_LABEL[personStatus(ev, person)] || 'Save the Date'}] ` : '';
  const subs = cal === 'eigene'
    ? (ev.subevents || []).filter((s) => s && (s.title || s.time || s.date))
    : [];

  const out = [];
  const timed = !ev.multiday && !ev.allday && subs.length === 0
    && ev.time && TIME_RE.test(ev.time);

  if (timed) {
    const r = timedRange(range.from, ev.time, null);
    out.push(...vevent({ uid: `${ev.id}@nous`, stamp, summary: prefix + title,
      location: ev.location, allDay: false, start: r.start, end: r.end, free }));
  } else {
    out.push(...vevent({ uid: `${ev.id}@nous`, stamp, summary: prefix + title,
      location: ev.location, allDay: true, from: range.from, to: range.to, free }));
  }

  subs.forEach((s, i) => {
    const date = DATE_RE.test(s.date || '') ? s.date : range.from;
    const summary = `${prefix}${s.title || 'Untertermin'} (${title})`;
    const uid = `${ev.id}-sub${i}@nous`;
    const location = s.location || '';
    if (s.time && TIME_RE.test(s.time)) {
      const r = timedRange(date, s.time, s.timeEnd);
      out.push(...vevent({ uid, stamp, summary, location, allDay: false, start: r.start, end: r.end, free }));
    } else {
      out.push(...vevent({ uid, stamp, summary, location, allDay: true, from: date, to: date, free }));
    }
  });

  return out;
}

const VTIMEZONE = [
  'BEGIN:VTIMEZONE',
  `TZID:${TZID}`,
  'BEGIN:DAYLIGHT',
  'TZOFFSETFROM:+0100',
  'TZOFFSETTO:+0200',
  'TZNAME:CEST',
  'DTSTART:19700329T020000',
  'RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU',
  'END:DAYLIGHT',
  'BEGIN:STANDARD',
  'TZOFFSETFROM:+0200',
  'TZOFFSETTO:+0100',
  'TZNAME:CET',
  'DTSTART:19701025T030000',
  'RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU',
  'END:STANDARD',
  'END:VTIMEZONE',
];

function buildCalendar(events, person, cal) {
  const name = cal === 'eigene' ? 'Nous' : `Nous – ${NAME[person === 'johann' ? 'toja' : 'johann']}`;
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Nous//Nous Kalender-Feed//DE',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${escText(name)}`,
    `X-WR-TIMEZONE:${TZID}`,
    'REFRESH-INTERVAL;VALUE=DURATION:PT1H',
    'X-PUBLISHED-TTL:PT1H',
    ...VTIMEZONE,
  ];
  for (const ev of events) lines.push(...buildEntries(ev, person, cal));
  lines.push('END:VCALENDAR');
  return lines.map(fold).join('\r\n') + '\r\n';
}

// ── Handler ──────────────────────────────────────────────────────────────

const text = (statusCode, body) => ({
  statusCode,
  headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
  body,
});

exports.handler = async (event) => {
  if (event.httpMethod !== 'GET' && event.httpMethod !== 'HEAD') return text(405, 'Method Not Allowed');

  const q = event.queryStringParameters || {};
  const person = String(q.user || '').toLowerCase();
  const cal = String(q.cal || '').toLowerCase();
  if (!PERSONS.includes(person) || !CALS.includes(cal)) return text(404, 'Not Found');

  const expected = process.env[`CAL_TOKEN_${person.toUpperCase()}`];
  // Ohne gesetztes Token ist der Feed dieser Person schlicht nicht vorhanden.
  if (!expected || expected.length < 24 || !q.token || !safeEqual(q.token, expected)) {
    return text(404, 'Not Found');
  }

  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!key) return text(500, 'SUPABASE_SERVICE_ROLE_KEY ist in Netlify nicht gesetzt');
  const base = (process.env.SUPABASE_URL || DEFAULT_SUPABASE_URL).replace(/\/$/, '');

  let rows;
  try {
    const res = await fetch(`${base}/rest/v1/${T_EVENT}?select=id,data,updated_at,deleted`, {
      headers: { apikey: key, Authorization: `Bearer ${key}` },
    });
    if (!res.ok) return text(502, `Supabase antwortete mit ${res.status}`);
    rows = await res.json();
  } catch (e) {
    return text(502, 'Supabase nicht erreichbar');
  }

  const events = (Array.isArray(rows) ? rows : [])
    .filter((r) => r && r.id !== LEDGER_ID && !r.deleted && r.data && !r.data.ledger)
    .map((r) => Object.assign({}, r.data, { id: r.id, updatedAt: r.updated_at }));

  return {
    statusCode: 200,
    headers: {
      'Content-Type': 'text/calendar; charset=utf-8',
      'Content-Disposition': 'inline; filename="nous.ics"',
      'Cache-Control': 'private, no-store',
      'X-Robots-Tag': 'noindex',
    },
    body: event.httpMethod === 'HEAD' ? '' : buildCalendar(events, person, cal),
  };
};

// Für Tests
exports._buildCalendar = buildCalendar;

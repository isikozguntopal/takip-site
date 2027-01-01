import { getAll, put, remove } from './db.js';
import { computeSummary, monthNetsOf, payStateOf, payDateOf, monthOfIso, monthlyNet, debtorsOf, roomPctOf, shiftMonth } from './totals.js';
import { expandSeries, extraSeriesIds, seriesDayKey, doubledSessionIds, nextWeekday, afterDeletionIds, toKey } from './schedule.js';
import { displayName, TITLES } from './profile.js';
import { buildReminder, shouldRemind, readPrefs, writePrefs, showReminder, serverReady, subscribeToServer, unsubscribeFromServer, sessionDays, sendSessionDays, saveReminderTexts } from './reminder.js';
import { CONFIG } from '../config.js';
import { AREAS, FLAGS, ACTIVITIES, activitiesFor, adaptationsFor, areaLabel } from './activities.js';
import { illustration } from './illustrations.js';
import { buildHomePdf, savePdf, pdfFileName } from './homePdf.js';

const DAY_MS = 86400000;
// Sessions are written this far ahead, so any month in the next year shows its sessions.
const HORIZON_DAYS = 400;
const ICON = {
  program: '<path d="M3 5h18v16H3zM3 10h18M8 3v4M16 3v4"/>',
  sessions: '<path d="M4 12l5 5L20 6"/>',
  summary: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
  clients: '<circle cx="9" cy="8" r="4"/><path d="M2 21c0-4 3-6 7-6s7 2 7 6"/><path d="M16 4.5a4 4 0 0 1 0 7M22 21c0-3-2-5-5-5.5"/>',
  me: '<circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 4-6 8-6s8 2 8 6"/>',
  activities: '<path d="M12 3l1.9 4.6 4.6 1.9-4.6 1.9L12 16l-1.9-4.6L5.5 9.5l4.6-1.9z"/><path d="M19 14l.9 2.1 2.1.9-2.1.9L19 20l-.9-2.1-2.1-.9 2.1-.9z"/>',
};
const TABS = [
  ['program', 'Program'],
  ['sessions', 'Seanslar'],
  ['summary', 'Özet'],
  ['clients', 'Danışan'],
  ['activities', 'Aktivite'],
  ['me', 'Ben'],
];
const AUTHOR_KEY = 'takip-pdf-author';
const PROFILE_KEY = 'takip-profile';
// How often the open app checks whether the evening reminder is due.
const REMINDER_CHECK_MS = 60000;
// Sunday is 0 in Date.getDay(), so the week starts on Monday and ends on Sunday.
const WEEKDAYS = [[1, 'Pzt'], [2, 'Sal'], [3, 'Çar'], [4, 'Per'], [5, 'Cum'], [6, 'Cmt'], [0, 'Paz']];
const NEW_CLIENT = '__new';
const DEFAULT_DURATION = 40;
const MONTH_RANGE = { back: 6, forward: 12 };

const state = {
  tab: 'program',
  clients: [],
  sessions: [],
  series: [],
  payments: [],
  programClientId: '',
  month: toKey(new Date()).slice(0, 7),
  rescheduleId: '',
  clientId: '',
  search: '',
  actClientId: '',
  showAllActs: false,
  // { clientId, status: 'working' | 'ready' | 'error', name, error }
  pdf: null,
  notice: '',
  // Seanslar shows a list of the month, or a calendar with the sessions of one day below it.
  sessionView: 'calendar',
  calDay: '',
};
// The last PDF made, kept until the user downloads it or changes the client's program.
let pdfBlob = null;
let root;
// Only the first render of a tab plays the entrance animation, so typing and saving do not replay it.
let lastTab = null;

export async function startUi(el) {
  root = el;
  root.addEventListener('click', onClick);
  root.addEventListener('input', onInput);
  root.addEventListener('change', onChange);
  root.addEventListener('submit', onSubmit);
  root.addEventListener('touchstart', onTouchStart, { passive: true });
  root.addEventListener('touchend', onTouchEnd, { passive: true });
  root.addEventListener('touchstart', onSwipeStart, { passive: true });
  root.addEventListener('touchmove', onSwipeMove, { passive: true });
  root.addEventListener('touchend', onSwipeEnd, { passive: true });
  root.addEventListener('touchcancel', onSwipeEnd, { passive: true });
  await reload();
  // The reminder is checked on open, every minute while open, and when the app comes back to the front.
  checkReminder();
  setInterval(checkReminder, REMINDER_CHECK_MS);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) checkReminder();
  });
}

async function reload() {
  [state.clients, state.sessions, state.series, state.payments] = await Promise.all(
    ['clients', 'sessions', 'series', 'payments'].map(getAll),
  );
  if (!state.programClientId) {
    state.programClientId = (activeClients().find((c) => !c.evaluation) ?? activeClients()[0])?.id ?? NEW_CLIENT;
  }
  await generateSessions();
  await removeExtraSeries();
  await removeDoubledSessions();
  await removeAfterDeletion();
  render();
  syncSessionDays();
  saveTexts();
}

// Drops a weekday that was written twice, and the sessions it doubled. When only the doubled copy has a status or a
// payment, that copy takes its twin's place, so what was recorded stays and the day shows once. A session with no twin
// at the same start is kept as it is.
async function removeExtraSeries() {
  const extra = new Set(extraSeriesIds(state.series, toKey(new Date())));
  if (!extra.size) return;
  const plain = (s) => s.status === 'planned' && !s.moved && payStateOf(s) !== 'paid';
  const startOf = (s) => `${s.clientId}_${s.start}`;
  const twins = new Map(state.sessions.filter((s) => !extra.has(s.seriesId)).map((s) => [startOf(s), s]));
  for (const s of state.sessions.filter((x) => extra.has(x.seriesId))) {
    const twin = twins.get(startOf(s));
    if (!twin) continue;
    if (plain(s)) await remove('sessions', s.id);
    else if (plain(twin)) {
      await put('sessions', { ...s, id: twin.id, seriesId: twin.seriesId });
      await remove('sessions', s.id);
    }
  }
  for (const id of extra) await remove('series', id);
  [state.series, state.sessions] = await Promise.all(['series', 'sessions'].map(getAll));
}

// Repairs clients deleted before every coming session was removed with them.
async function removeAfterDeletion() {
  const ids = afterDeletionIds(state.clients, state.sessions);
  if (!ids.length) return;
  for (const id of ids) await remove('sessions', id);
  const gone = new Set(ids);
  state.sessions = state.sessions.filter((x) => !gone.has(x.id));
}

// Repairs days that got two weekly sessions when the program was changed on a session day.
async function removeDoubledSessions() {
  const plain = (s) => s.status === 'planned' && !s.moved && payStateOf(s) === 'none';
  const today = toKey(new Date());
  const current = new Set(state.series.filter((x) => !x.endDate || x.endDate >= today).map((x) => x.id));
  const ids = doubledSessionIds(state.sessions, plain, current);
  if (!ids.length) return;
  for (const id of ids) await remove('sessions', id);
  const gone = new Set(ids);
  state.sessions = state.sessions.filter((x) => !gone.has(x.id));
}

// Writes the planned sessions of every weekly series up to HORIZON_DAYS ahead. Sessions that already exist are left alone,
// so statuses, fees and payments recorded on them are never overwritten.
async function generateSessions() {
  const horizon = toKey(new Date(Date.now() + HORIZON_DAYS * DAY_MS));
  const known = new Set(state.sessions.map((s) => s.id));
  // A child who becomes regular on the weekday of their evaluation gets no weekly session on the evaluation day itself.
  const evaluationDays = new Set(state.sessions
    .filter((s) => s.kind === 'evaluation')
    .map((s) => `${s.clientId}_${toKey(new Date(s.start))}`));
  // A day that already has a weekly session keeps just that one. Changing the program on a session day, after
  // the session was marked, used to add a second one that day at the new time.
  const taken = new Set(state.sessions.map(seriesDayKey).filter(Boolean));
  const created = [];
  for (const series of state.series) {
    for (const occurrence of expandSeries(series, series.startDate, horizon)) {
      const day = `${occurrence.clientId}_${toKey(new Date(occurrence.start))}`;
      if (known.has(occurrence.id) || evaluationDays.has(day) || taken.has(day)) continue;
      taken.add(day);
      created.push(occurrence);
    }
  }
  for (const session of created) await put('sessions', session);
  state.sessions = [...state.sessions, ...created];
}

function render() {
  const enter = lastTab !== state.tab;
  lastTab = state.tab;
  root.innerHTML = `
    <section class="screen ${enter ? 'enter' : ''}">
      ${motto()}
      ${screen()}
    </section>
    <nav class="tabs">${TABS.map(
      ([id, label]) => `
        <button type="button" data-tab="${id}" class="${state.tab === id ? 'active' : ''}" aria-current="${state.tab === id}">
          <svg viewBox="0 0 24 24" aria-hidden="true">${ICON[id]}</svg>
          <span>${label}</span>
        </button>`,
    ).join('')}</nav>`;
}

// The user's title and name at the top of every screen, once entered on Ben.
function motto() {
  const shown = displayName(readProfile());
  if (!shown) return '';
  return `
    <aside class="motto">
      <span class="heart" aria-hidden="true">♥</span>
      <p>${esc(shown)}</p>
    </aside>`;
}

function screen() {
  switch (state.tab) {
    case 'sessions': return sessionsScreen();
    case 'summary': return summaryScreen();
    case 'clients': return clientsScreen();
    case 'activities': return activitiesScreen();
    case 'me': return meScreen();
    default: return programScreen();
  }
}

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

// A deleted client is only hidden: its past sessions and payments still count in the summary and the debts.
function activeClients() {
  return state.clients.filter((c) => !c.deleted);
}

function clientName(id) {
  return state.clients.find((c) => c.id === id)?.name ?? '—';
}

function money(n) {
  return `${Number(n).toLocaleString('tr-TR')} ₺`;
}

function hm(iso) {
  const d = new Date(iso);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

// "3 Kas 2026 09:00 - 3 Kas 2026 09:50", the end follows from the session length.
function fmtRange(s) {
  const day = (iso) => new Date(iso).toLocaleDateString('tr-TR', { day: 'numeric', month: 'short', year: 'numeric' });
  return s.end ? `${day(s.start)} ${hm(s.start)} - ${day(s.end)} ${hm(s.end)}` : `${day(s.start)} ${hm(s.start)}`;
}

function durationMinOf(s) {
  return s.end ? Math.round((new Date(s.end) - new Date(s.start)) / 60000) : DEFAULT_DURATION;
}

function activeSeriesOf(clientId) {
  const todayKey = toKey(new Date());
  return state.series.filter((s) => s.clientId === clientId && (!s.endDate || s.endDate >= todayKey));
}

// One entry per weekday: the time, length and fee of the client's session on that day.
function currentDays(clientId) {
  return activeSeriesOf(clientId).map((s) => ({
    w: s.weekdays[0],
    time: s.time ?? '',
    duration: s.durationMin ?? DEFAULT_DURATION,
    fee: s.fee ?? null,
    every: s.everyWeeks ?? 1,
    anchor: s.anchor ?? null,
  }));
}

// A newly chosen day takes the value of the nearest earlier day that has one, then the nearest later one.
function nearestValue(w, days, key) {
  const order = WEEKDAYS.map(([v]) => v);
  const pos = order.indexOf(w);
  const has = days.filter((d) => d[key] != null && d[key] !== '');
  const earlier = has.filter((d) => order.indexOf(d.w) < pos).sort((a, b) => order.indexOf(b.w) - order.indexOf(a.w));
  if (earlier.length) return earlier[0][key];
  const later = has.filter((d) => order.indexOf(d.w) > pos).sort((a, b) => order.indexOf(a.w) - order.indexOf(b.w));
  return later[0]?.[key] ?? null;
}

// Accepts 9:30 or 09:30 and returns 09:30, or null when it is not a valid time.
function normalizeTime(value) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(value).trim());
  if (!match) return null;
  const h = Number(match[1]);
  const m = Number(match[2]);
  if (h > 23 || m > 59) return null;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function monthLabel(key) {
  const [y, m] = key.split('-').map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString('tr-TR', { month: 'long', year: 'numeric' });
}

// One month at a time: arrows on either side, or swipe left and right on the screen.
function monthStrip() {
  return `
    <div class="month-bar">
      <button type="button" data-action="prev-month" aria-label="Önceki ay">‹</button>
      <strong>${monthLabel(state.month)}</strong>
      <button type="button" data-action="next-month" aria-label="Sonraki ay">›</button>
    </div>
    ${state.month === toKey(new Date()).slice(0, 7)
      ? ''
      : '<div class="today-row"><button type="button" class="today-btn" data-action="this-month">Bu aya dön</button></div>'}`;
}

// A one-off visit: a session that is not part of a weekly program. It counts in the summary like any other session.
function extraSessionForm() {
  if (!activeClients().length) return '';
  const options = activeClients().map((c) => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('');
  return `
    <details class="card extra">
      <summary>＋ Ek seans ekle</summary>
      <form data-form="extraSession">
        <label>Danışan <select name="clientId">${options}</select></label>
        <label>Tarih <input type="date" name="date" value="${toKey(new Date())}" required></label>
        <div class="day-fields">
          <label>Saat <input name="time" data-field="extraTime" inputmode="numeric" placeholder="09:00" maxlength="5" required></label>
          <label>Süre (dk) <input name="duration" type="number" min="5" step="5" inputmode="numeric" value="${DEFAULT_DURATION}"></label>
          <label>Ücret (₺) <input name="fee" type="number" min="0" step="1" inputmode="numeric" required></label>
        </div>
        <button type="submit" class="wide">Seansı ekle</button>
      </form>
    </details>`;
}

// An evaluation is a new child's first, one-off visit. It makes a client marked as in evaluation, with no weekly
// program, and one session whose fee is typed in. Choosing days in Program later makes them a regular client.
function evaluationForm() {
  return `
    <details class="card extra">
      <summary>＋ Değerlendirme ekle</summary>
      <form data-form="evaluation">
        <label>Danışanın adı <input name="name" required></label>
        <label>Oda payı (%) <input name="pct" type="number" min="0" max="100" step="1" inputmode="numeric" value="${esc(usualRoomPct())}"></label>
        <label>Tarih <input type="date" name="date" value="${toKey(new Date())}" required></label>
        <div class="day-fields">
          <label>Saat <input name="time" data-field="extraTime" inputmode="numeric" placeholder="09:00" maxlength="5" required></label>
          <label>Süre (dk) <input name="duration" type="number" min="5" step="5" inputmode="numeric" value="${DEFAULT_DURATION}"></label>
          <label>Ücret (₺) <input name="fee" type="number" min="0" step="1" inputmode="numeric" required></label>
        </div>
        <button type="submit" class="wide">Değerlendirmeyi ekle</button>
      </form>
    </details>`;
}

// The room share most clients have, offered for a new evaluation.
function usualRoomPct() {
  const counts = new Map();
  for (const c of activeClients()) if (c.roomPct != null && c.roomPct !== '') counts.set(c.roomPct, (counts.get(c.roomPct) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? '';
}

// The client picker also adds new clients. A new client starts with every field empty.
function programScreen() {
  const selected = state.programClientId;
  const option = (c) => `<option value="${esc(c.id)}" ${c.id === selected ? 'selected' : ''}>${esc(c.name)}</option>`;
  const options = activeClients().filter((c) => !c.evaluation).map(option).join('');
  const evaluated = activeClients().filter((c) => c.evaluation).map(option).join('');
  const client = state.clients.find((c) => c.id === selected);
  return `
    <h2>Program</h2>
    <label class="card">Danışan
      <select data-field="pick">
        ${options}
        ${evaluated ? `<optgroup label="Değerlendirmede">${evaluated}</optgroup>` : ''}
        <option value="${NEW_CLIENT}" ${selected === NEW_CLIENT ? 'selected' : ''}>+ Yeni danışan</option>
      </select>
    </label>
    ${selected === NEW_CLIENT
      ? `<form class="card" data-form="newClient">
           <label>Yeni danışanın adı <input name="name" required></label>
           <button type="submit">Danışanı ekle</button>
         </form>`
      : ''}
    ${client ? programCard(client) : ''}
    ${state.notice ? `<p class="notice">${esc(state.notice)}</p>` : ''}`;
}

// Days are listed top to bottom. A selected day opens its time, length and fee in a row under its name.
function programCard(client) {
  const byDay = new Map(currentDays(client.id).map((d) => [d.w, d]));
  const days = WEEKDAYS.map(([w, l]) => {
    const day = byDay.get(w);
    return `
      <div class="day ${day ? 'on' : ''}">
        <button type="button" data-action="toggle-day" data-w="${w}" aria-pressed="${!!day}" class="${day ? 'active' : ''}">
          <span>${l}</span>
          <span class="day-state">${day ? (day.time || 'saat seç') : 'boş'}</span>
        </button>
        ${day ? `
          <div class="day-fields">
            <label>Saat <input type="text" inputmode="numeric" placeholder="09:00" maxlength="5" aria-label="${l} saati" data-field="time" data-w="${w}" value="${esc(day.time)}"></label>
            <label>Süre (dk) <input type="number" min="5" step="5" inputmode="numeric" aria-label="${l} süresi (dk)" data-field="duration" data-w="${w}" value="${esc(day.duration)}"></label>
            <label>Ücret (₺) <input type="number" min="0" step="1" inputmode="numeric" placeholder="ücret" aria-label="${l} ücreti" data-field="fee" data-w="${w}" value="${esc(day.fee ?? '')}"></label>
            <label>Sıklık
              <select aria-label="${l} sıklığı" data-field="every" data-w="${w}">
                <option value="1" ${day.every === 2 ? '' : 'selected'}>Her hafta</option>
                <option value="2" ${day.every === 2 ? 'selected' : ''}>2 haftada bir</option>
              </select>
            </label>
            ${day.every === 2 ? biweeklyNote(day, w, l) : ''}
          </div>` : ''}
      </div>`;
  }).join('');
  return `
    <section class="card program" data-client="${esc(client.id)}">
      <h3>${esc(client.name)}</h3>
      <label>Oda payı (%) <input type="number" min="0" max="100" step="1" inputmode="numeric" data-field="pct" value="${esc(client.roomPct ?? '')}"></label>
      ${client.evaluation ? '<p class="notice">Değerlendirmeye geldi. Gelmeye devam edecekse günlerini seçin; düzenli danışan olur.</p>' : ''}
      <p class="hint">Gelen günlere dokunun. Seçilen günün altına saati, süreyi ve ücreti yazın. Her değişiklik otomatik kaydedilir.</p>
      <div class="week">${days}</div>
    </section>`;
}

// For an every-other-week day: the next date it is held, and a button to move it to the other week.
function biweeklyNote(day, w, l) {
  const next = nextBiweekly(day, w);
  const shown = fromDayKey(next).toLocaleDateString('tr-TR', { day: 'numeric', month: 'long' });
  return `
    <p class="biweekly">Sıradaki: <strong>${esc(shown)}</strong>
      <button type="button" data-action="shift-week" data-w="${w}" aria-label="${l} seansını bir hafta kaydır">Bir hafta kaydır</button>
    </p>`;
}

function fromDayKey(key) {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(y, m - 1, d);
}

// The first date from today on that an every-other-week day is held.
function nextBiweekly(day, w) {
  const key = nextWeekday(w, toKey(new Date()));
  if (!day.anchor) return key;
  const weeks = Math.round((fromDayKey(key) - fromDayKey(day.anchor)) / (7 * DAY_MS));
  if (weeks % 2 === 0) return key;
  const later = fromDayKey(key);
  later.setDate(later.getDate() + 7);
  return toKey(later);
}

function sessionsScreen() {
  const inMonth = [...state.sessions]
    .filter((s) => monthOfIso(s.start) === state.month)
    .sort((a, b) => a.start.localeCompare(b.start));
  const calendar = state.sessionView === 'calendar';
  const day = calendar ? shownDay(inMonth) : '';
  const shown = calendar ? inMonth.filter((s) => toKey(new Date(s.start)) === day) : inMonth;
  const items = shown.map(sessionCard).join('');
  return `
    <h2>Seanslar</h2>
    ${monthStrip()}
    <div class="view-switch" role="group" aria-label="Görünüm">
      <button type="button" data-action="session-view" data-value="list" aria-pressed="${!calendar}" class="${calendar ? '' : 'active'}">☰ Liste</button>
      <button type="button" data-action="session-view" data-value="calendar" aria-pressed="${calendar}" class="${calendar ? 'active' : ''}">▦ Takvim</button>
    </div>
    ${calendar ? monthGrid(inMonth, day) : ''}
    ${state.notice ? `<p class="notice">${esc(state.notice)}</p>` : ''}
    ${calendar
      ? `<h3 class="day-title">${esc(dayLabel(day))}</h3>
         ${items || '<p class="empty">Bu günde seans yok.</p>'}
         ${extraSessionForm()}
         ${evaluationForm()}`
      : `${extraSessionForm()}
         ${evaluationForm()}
         ${items || '<p class="empty">Bu ayda seans yok.</p>'}`}`;
}

// The day the calendar shows below the grid: the one tapped, else today in this month, else the month's first session day.
function shownDay(inMonth) {
  if (state.calDay.startsWith(state.month)) return state.calDay;
  const today = toKey(new Date());
  if (today.startsWith(state.month)) return today;
  return inMonth.length ? toKey(new Date(inMonth[0].start)) : `${state.month}-01`;
}

// "16 Kasım Pazartesi"
function dayLabel(key) {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString('tr-TR', { day: 'numeric', month: 'long', weekday: 'long' });
}

// The month as a Monday-first grid. Each day shows a dot per session: purple planned, green held, red cancelled.
function monthGrid(inMonth, selected) {
  const [y, m] = state.month.split('-').map(Number);
  const today = toKey(new Date());
  const byDay = new Map();
  for (const s of inMonth) {
    const key = toKey(new Date(s.start));
    byDay.set(key, [...(byDay.get(key) ?? []), s]);
  }
  const blanks = (new Date(y, m - 1, 1).getDay() + 6) % 7;
  const daysInMonth = new Date(y, m, 0).getDate();
  const cells = Array.from({ length: blanks }, () => '<span class="cal-cell blank"></span>');
  for (let d = 1; d <= daysInMonth; d++) {
    const key = `${state.month}-${String(d).padStart(2, '0')}`;
    const list = byDay.get(key) ?? [];
    const dots = list.slice(0, 4).map((s) => `<i class="dot ${s.status}"></i>`).join('');
    const more = list.length > 4 ? `<small>+${list.length - 4}</small>` : '';
    const cls = ['cal-cell', key === today ? 'today' : '', key === selected ? 'selected' : '', list.length ? 'busy' : ''].join(' ');
    cells.push(`
      <button type="button" class="${cls}" data-action="pick-day" data-day="${key}" aria-pressed="${key === selected}" aria-label="${esc(dayLabel(key))}, ${list.length} seans">
        <span>${d}</span><span class="dots">${dots}${more}</span>
      </button>`);
  }
  return `
    <section class="card calendar">
      <div class="cal-head">${WEEKDAYS.map(([, l]) => `<span>${l}</span>`).join('')}</div>
      <div class="cal-grid">${cells.join('')}</div>
    </section>`;
}

function sessionCard(s) {
    const status = s.status;
    const pay = payStateOf(s);
    const date = payDateOf(s);
    const payControls = status === 'done'
      ? `<div class="pay">
           <div class="status-buttons">
             <button type="button" data-action="pay-state" data-value="due" aria-pressed="${pay === 'due'}" class="${pay === 'due' ? 'active' : ''}">Ödenmedi</button>
             <button type="button" data-action="pay-state" data-value="paid" aria-pressed="${pay === 'paid'}" class="${pay === 'paid' ? 'active' : ''}">Ödendi</button>
           </div>
           ${pay === 'due' || pay === 'paid'
             ? `<label>${pay === 'paid' ? 'Ödeme tarihi' : 'Ödenecek tarih (isteğe bağlı)'} <input type="date" data-field="payDate" value="${esc(date)}"></label>`
             : ''}
         </div>`
      : '';
    const reschedule = status === 'cancelled'
      ? (state.rescheduleId === s.id
          ? `<div class="reschedule">
               <label>Yeni tarih <input type="date" data-field="rsDate" value="${toKey(new Date(s.start))}"></label>
               <label>Yeni saat <input type="text" inputmode="numeric" placeholder="09:00" maxlength="5" data-field="rsTime" value="${hm(s.start)}"></label>
               <div class="status-buttons">
                 <button type="button" data-action="confirm-reschedule">Planla</button>
                 <button type="button" data-action="cancel-reschedule">Vazgeç</button>
               </div>
             </div>`
          : `<button type="button" class="wide" data-action="reschedule">Yeniden planla</button>`)
      : '';
    return `
      <article class="card session ${status === 'cancelled' ? 'cancelled' : ''}" data-session="${esc(s.id)}" data-day="${toKey(new Date(s.start))}">
        <div class="row"><strong>${esc(clientName(s.clientId))}${s.kind === 'evaluation' ? ' <em class="eval-tag">Değerlendirme</em>' : ''}</strong><span>${esc(fmtRange(s))}</span></div>
        ${status === 'cancelled' ? '<p class="cancel-mark">✕ İptal</p>' : ''}
        <label>Ücret (₺) <input type="number" min="0" step="1" inputmode="numeric" data-field="fee" value="${esc(s.fee ?? 0)}"></label>
        <div class="status-buttons">
          <button type="button" data-action="status" data-value="done" aria-pressed="${status === 'done'}" class="ok ${status === 'done' ? 'active' : ''}">✓ Gerçekleşti</button>
          <button type="button" data-action="status" data-value="cancelled" aria-pressed="${status === 'cancelled'}" class="bad ${status === 'cancelled' ? 'active' : ''}">✕ İptal</button>
        </div>
        ${reschedule}
        ${payControls}
        ${s.seriesId ? '' : '<button type="button" class="session-delete" data-action="delete-session">Seansı sil</button>'}
      </article>`;
}

function summaryScreen() {
  const t = computeSummary({ clients: state.clients, sessions: state.sessions, month: state.month, monthNets: monthNetsOf(state.payments) });
  // Tapping a client's name opens the breakdown: sessions, what was received, the room share paid, and what is left.
  const perClient = t.perClient
    .filter((c) => c.sessionCount)
    .map((c) => `
      <details class="card client-sum">
        <summary><strong>${esc(c.name)}</strong><span>${money(c.net)}</span></summary>
        <dl class="sum-detail">
          <div><dt>Seans</dt><dd>${c.sessionCount}</dd></div>
          <div><dt>Alınan</dt><dd>${money(c.gross)}</dd></div>
          <div><dt>Oda payı (%${c.pct})</dt><dd>${money(c.room)}</dd></div>
          <div class="sum-net"><dt>Kalan</dt><dd>${money(c.net)}</dd></div>
        </dl>
      </details>`).join('');
  return `
    <h2>Özet</h2>
    ${monthStrip()}
    <section class="card total">
      <p>Net toplam <strong>${money(t.overall.net)}</strong></p>
    </section>
    ${monthNetCard(t.overall.manualNet)}
    ${trendChart()}
    ${perClient || (t.overall.manualNet ? '' : '<p class="empty">Bu ayda gerçekleşen seans yok.</p>')}`;
}

// For a past month whose sessions were never entered: one amount, with the room share already taken out.
function monthNetCard(net) {
  if (state.month >= toKey(new Date()).slice(0, 7)) return '';
  return `
    <label class="card month-net">Toplu net kazanç (₺)
      <input type="number" min="0" step="1" inputmode="numeric" placeholder="Oda payı düşülmüş tutar" data-field="monthNet" value="${net || ''}">
      <small>Yazdığınız tutar oda payı düşülmeden bu ayın net toplamına ve grafiğe eklenir. Silmek için boş bırakın.</small>
    </label>`;
}

// Stops a client's weekly series from today on. Completed, cancelled and paid sessions are kept.
async function cancelActiveSeries(clientId) {
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  for (const series of activeSeriesOf(clientId)) {
    await put('series', { ...series, endDate: toKey(yesterday) });
  }
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);
  for (const s of state.sessions) {
    if (s.clientId === clientId && s.seriesId && !s.moved && s.status === 'planned' && new Date(s.start) >= startOfToday) {
      await remove('sessions', s.id);
    }
  }
}

// Every program change goes through here: the client's days are rewritten in one step.
// A day with no time is kept but makes no sessions until its time is entered.
async function saveProgram(clientId, days) {
  const startDate = toKey(new Date());
  await cancelActiveSeries(clientId);
  for (const d of days) {
    await put('series', {
      id: crypto.randomUUID(),
      clientId,
      startDate,
      time: d.time || null,
      durationMin: Math.max(5, Number(d.duration) || DEFAULT_DURATION),
      weekdays: [d.w],
      fee: d.fee === '' || d.fee == null ? null : Math.max(0, Number(d.fee) || 0),
      everyWeeks: d.every === 2 ? 2 : 1,
      anchor: d.every === 2 ? (d.anchor || nextWeekday(d.w, startDate)) : null,
      endDate: null,
    });
  }
  const client = state.clients.find((c) => c.id === clientId);
  if (client?.evaluation && days.length) await put('clients', { ...client, evaluation: false });
  state.notice = '';
  return reload();
}

// Changing a day's time, length or fee on that very day, after today's session was marked, leaves today's session as
// it is: the change is for the following weeks. The user is told so and can take the change back.
function confirmSameDayChange(clientId, w) {
  const now = new Date();
  if (now.getDay() !== w) return true;
  const today = toKey(now);
  const marked = state.sessions.some((s) => s.clientId === clientId && s.seriesId
    && seriesDayKey(s) === `${clientId}_${today}`
    && !(s.status === 'planned' && !s.moved && payStateOf(s) === 'none'));
  if (!marked) return true;
  return confirm('Bugünkü seans işaretlendiği için olduğu gibi kalır.\n\nBu değişiklik bundan sonraki seanslar için yapılacak.\n\nTamam: değişikliği kaydet\nİptal: değişikliği geri al');
}

// Program changes run one at a time, and each reads the days only when its turn comes. Two quick edits (the time,
// then the fee) used to overlap: both started from the same old days and each wrote its own copy of them.
let programQueue = Promise.resolve();
function changeProgram(clientId, update) {
  programQueue = programQueue
    .then(() => saveProgram(clientId, update(currentDays(clientId))))
    .catch((err) => console.error(err));
  return programQueue;
}

// Deleting keeps the client's record, marked deleted, so past sessions, payments and debts stay in the summary.
// The weekly program stops today. Every session whose time has not come yet is removed, marked or not; earlier
// today, only planned unpaid ones go.
async function deleteClient(id) {
  const client = state.clients.find((c) => c.id === id);
  if (!client) return;
  const ok = confirm(`${client.name} silinsin mi?\n\nGeçmiş seansları ve aldığınız ödemeler özette kalır. Saati henüz gelmemiş bütün seansları silinir.`);
  if (!ok) {
    root.querySelector('.client-item.open')?.classList.remove('open');
    return;
  }
  await cancelActiveSeries(id);
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);
  const now = new Date();
  for (const s of state.sessions) {
    if (s.clientId !== id) continue;
    const start = new Date(s.start);
    const todayPlain = start >= startOfToday && s.status === 'planned' && payStateOf(s) !== 'paid';
    if (start > now || todayPlain) await remove('sessions', s.id);
  }
  await put('clients', { ...client, deleted: toKey(new Date()) });
  if (state.programClientId === id) state.programClientId = '';
  if (state.actClientId === id) state.actClientId = '';
  state.clientId = '';
  return reload();
}

// A one-off session (an evaluation or an extra session) can be removed for good, for example one entered by mistake.
// Its fee and payment leave the summary with it. Weekly sessions are not offered this: the program would make them again.
async function deleteSession(id) {
  const session = state.sessions.find((s) => s.id === id);
  if (!session || session.seriesId) return;
  const what = session.kind === 'evaluation' ? 'değerlendirme seansı' : 'seans';
  const ok = confirm(`${clientName(session.clientId)}, ${fmtRange(session)}\n\nBu ${what} silinsin mi? Ücreti ve ödemesi özetten de çıkar. Geri alınamaz.`);
  if (!ok) return;
  await remove('sessions', id);
  return reload();
}

async function saveClient(clientId, changes) {
  const client = state.clients.find((c) => c.id === clientId);
  await put('clients', { ...client, ...changes });
  return reload();
}

async function setStatus(id, value) {
  const session = state.sessions.find((s) => s.id === id);
  // Pressing the active button again clears it.
  const status = session.status === value ? 'planned' : value;
  await put('sessions', { ...session, status });
  return reload();
}

// Moves a cancelled session to a new day and time, keeping its length. It becomes planned again and is marked moved,
// so a later program change does not delete it.
async function rescheduleSession(card) {
  const session = state.sessions.find((s) => s.id === card.dataset.session);
  const date = card.querySelector('[data-field="rsDate"]').value;
  const time = normalizeTime(card.querySelector('[data-field="rsTime"]').value);
  if (!date) {
    state.notice = 'Yeni tarihi seçin.';
    return render();
  }
  if (time === null) {
    state.notice = 'Saati 09:30 biçiminde yazın.';
    return render();
  }
  const [y, m, d] = date.split('-').map(Number);
  const [hh, mm] = time.split(':').map(Number);
  const start = new Date(y, m - 1, d, hh, mm);
  const end = new Date(start.getTime() + durationMinOf(session) * 60000);
  await put('sessions', { ...session, start: start.toISOString(), end: end.toISOString(), status: 'planned', moved: true });
  state.rescheduleId = '';
  state.notice = '';
  state.month = monthOfIso(start.toISOString());
  return reload();
}

async function setPayState(id, value) {
  const session = state.sessions.find((s) => s.id === id);
  const current = payStateOf(session);
  const next = current === value ? 'none' : value;
  // Paying with no date entered counts as paid today; a due date is optional.
  const payDate = next === 'paid' ? toKey(new Date()) : '';
  await put('sessions', { ...session, payState: next, payDate });
  return reload();
}

async function onClick(e) {
  const tab = e.target.closest('[data-tab]');
  if (tab) {
    state.tab = tab.dataset.tab;
    state.notice = '';
    state.clientId = '';
    // Seanslar always opens as the calendar on today.
    if (state.tab === 'sessions') {
      state.sessionView = 'calendar';
      state.calDay = '';
    }
    render();
    return state.tab === 'sessions' ? scrollToToday() : window.scrollTo(0, 0);
  }

  const action = e.target.closest('[data-action]');
  if (!action) return;

  if (action.dataset.action === 'delete-client') return deleteClient(action.dataset.id);
  // Opens Program on the evaluated client, where choosing days makes them regular.
  if (action.dataset.action === 'make-regular') {
    state.programClientId = action.dataset.id;
    state.tab = 'program';
    state.clientId = '';
    state.notice = '';
    render();
    return window.scrollTo(0, 0);
  }
  if (action.dataset.action === 'open-client') {
    // A tap on a swiped card closes it, and the tap that ends a swipe opens nothing.
    if (Date.now() - swipedAt < 400) return;
    if (action.classList.contains('open')) return action.classList.remove('open');
    state.clientId = action.dataset.id;
    return render();
  }
  if (action.dataset.action === 'close-client') {
    state.clientId = '';
    return render();
  }
  if (action.dataset.action === 'pick-month') {
    state.month = action.dataset.month;
    render();
    return scrollToToday();
  }
  const actClient = e.target.closest('[data-act-client]')?.dataset.actClient;
  if (actClient && action.dataset.action === 'toggle-area') {
    return updateActivityProfile(actClient, (p) => ({ ...p, areas: toggled(p.areas, action.dataset.id) }));
  }
  if (actClient && action.dataset.action === 'toggle-flag') {
    return updateActivityProfile(actClient, (p) => ({ ...p, flags: toggled(p.flags, action.dataset.id) }));
  }
  if (actClient && action.dataset.action === 'toggle-activity') {
    return updateHomeProgram(actClient, (p) => ({ ...p, selected: toggled(p.selected, action.dataset.id) }));
  }
  if (action.dataset.action === 'toggle-all-acts') {
    state.showAllActs = !state.showAllActs;
    return render();
  }
  if (actClient && action.dataset.action === 'make-pdf') return makePdf(actClient);
  if (action.dataset.action === 'download-pdf') return downloadPdf();

  if (action.dataset.action === 'session-view') {
    state.sessionView = action.dataset.value;
    render();
    return scrollToToday();
  }
  if (action.dataset.action === 'pick-day') {
    state.calDay = action.dataset.day;
    render();
    // The day's sessions are right below the grid; bring them into view when they start off screen.
    const title = root.querySelector('.day-title');
    if (title && title.getBoundingClientRect().top > window.innerHeight * 0.6) {
      window.scrollTo({ top: title.getBoundingClientRect().top + window.scrollY - 16, behavior: 'smooth' });
    }
    return;
  }
  if (action.dataset.action === 'this-month') {
    state.month = toKey(new Date()).slice(0, 7);
    state.calDay = '';
    render();
    return scrollToToday();
  }
  if (action.dataset.action === 'toggle-reminder') return toggleReminder();
  if (action.dataset.action === 'test-reminder') return testReminder();

  if (action.dataset.action === 'prev-month') {
    state.month = shiftMonth(state.month, -1);
    render();
    return scrollToToday();
  }
  if (action.dataset.action === 'next-month') {
    state.month = shiftMonth(state.month, 1);
    render();
    return scrollToToday();
  }

  const card = e.target.closest('[data-session]');
  if (card && action.dataset.action === 'status') return setStatus(card.dataset.session, action.dataset.value);
  if (card && action.dataset.action === 'pay-state') return setPayState(card.dataset.session, action.dataset.value);
  if (card && action.dataset.action === 'pay-toggle') {
    const session = state.sessions.find((s) => s.id === card.dataset.session);
    return setPayState(session.id, payStateOf(session) === 'paid' ? 'due' : 'paid');
  }

  if (card && action.dataset.action === 'delete-session') return deleteSession(card.dataset.session);

  if (card && action.dataset.action === 'reschedule') {
    state.rescheduleId = card.dataset.session;
    return render();
  }
  if (action.dataset.action === 'cancel-reschedule') {
    state.rescheduleId = '';
    return render();
  }
  if (card && action.dataset.action === 'confirm-reschedule') return rescheduleSession(card);

  const clientEl = e.target.closest('[data-client]');
  if (clientEl && action.dataset.action === 'shift-week') {
    const w = Number(action.dataset.w);
    // The new anchor is the week after the next held date, so the sessions move to the other week.
    return changeProgram(clientEl.dataset.client, (days) => days.map((d) => {
      if (d.w !== w || d.every !== 2) return d;
      const next = fromDayKey(nextBiweekly(d, w));
      next.setDate(next.getDate() + 7);
      return { ...d, anchor: toKey(next) };
    }));
  }
  if (clientEl && action.dataset.action === 'toggle-day') {
    const clientId = clientEl.dataset.client;
    const w = Number(action.dataset.w);
    return changeProgram(clientId, (days) => (days.some((d) => d.w === w)
      ? days.filter((d) => d.w !== w)
      : [...days, {
          w,
          time: nearestValue(w, days, 'time') ?? '',
          duration: nearestValue(w, days, 'duration') ?? DEFAULT_DURATION,
          fee: nearestValue(w, days, 'fee'),
        }]));
  }
}

// Swiping left goes to the next month, swiping right to the previous one. Only on the screens that have a month.
let touchStartX = null;
let touchStartY = null;

function onTouchStart(e) {
  touchStartX = e.touches[0].clientX;
  touchStartY = e.touches[0].clientY;
}

function onTouchEnd(e) {
  if (touchStartX === null || !['sessions', 'summary'].includes(state.tab)) return;
  const dx = e.changedTouches[0].clientX - touchStartX;
  const dy = e.changedTouches[0].clientY - touchStartY;
  touchStartX = null;
  if (Math.abs(dx) < 60 || Math.abs(dy) > 40) return;
  state.month = shiftMonth(state.month, dx < 0 ? 1 : -1);
  render();
  if (state.tab === 'sessions') scrollToToday();
}

// Swiping a client card to the left uncovers its Sil button. Only the client list has these cards.
const SWIPE_OPEN = 96;
let swipe = null;
let swipedAt = 0;

function onSwipeStart(e) {
  const el = e.target.closest('.swipe-row .client-item');
  // Touching another row closes an open card. The open card's own row is left alone: closing it on the touch of its
  // Sil button slid the card back under the finger, and the tap opened the client instead of deleting.
  const row = e.target.closest('.swipe-row');
  for (const open of root.querySelectorAll('.client-item.open')) if (open.parentElement !== row) open.classList.remove('open');
  if (!el) return;
  const t = e.touches[0];
  swipe = { el, x: t.clientX, y: t.clientY, dx: 0, base: el.classList.contains('open') ? -SWIPE_OPEN : 0, sideways: null };
}

function onSwipeMove(e) {
  if (!swipe) return;
  const t = e.touches[0];
  const dx = t.clientX - swipe.x;
  const dy = t.clientY - swipe.y;
  // The first clear movement decides: sideways drags the card, up and down scrolls the page.
  if (swipe.sideways === null && Math.hypot(dx, dy) > 8) swipe.sideways = Math.abs(dx) > Math.abs(dy);
  if (!swipe.sideways) return;
  swipe.dx = dx;
  swipe.el.style.transition = 'none';
  swipe.el.style.transform = `translateX(${Math.min(0, Math.max(-SWIPE_OPEN * 1.3, swipe.base + dx))}px)`;
}

function onSwipeEnd() {
  if (!swipe) return;
  const { el, sideways, base, dx } = swipe;
  swipe = null;
  if (!sideways) return;
  swipedAt = Date.now();
  el.style.transition = '';
  el.style.transform = '';
  el.classList.toggle('open', base + dx < -SWIPE_OPEN / 2);
}

// Seanslar opens at today: the first session of today or later in the month shown, if the month shown is this one.
function scrollToToday() {
  const today = toKey(new Date());
  if (state.tab !== 'sessions' || state.clientId || state.month !== today.slice(0, 7)) return window.scrollTo(0, 0);
  // The calendar opens on today already, so it starts from the top.
  if (state.sessionView === 'calendar') return window.scrollTo(0, 0);
  const first = [...root.querySelectorAll('.card.session[data-day]')].find((el) => el.dataset.day >= today);
  if (!first) return window.scrollTo(0, 0);
  window.scrollTo({ top: first.getBoundingClientRect().top + window.scrollY - 16, behavior: 'instant' });
}

// Typing digits fills in the colon: 0900 shows as 09:00 while the user types.
function formatTyping(value, deleting) {
  const digits = value.replace(/\D/g, '').slice(0, 4);
  // While deleting, a lone two-digit hour keeps no colon, so the user can still erase it.
  if (digits.length <= 2) return digits.length === 2 && !deleting ? `${digits}:` : digits;
  if (digits.length === 3) return `${digits.slice(0, 2)}:${digits.slice(2)}`;
  return `${digits.slice(0, 2)}:${digits.slice(2)}`;
}

function onInput(e) {
  // Search only redraws the list, so the field keeps its focus while typing.
  if (e.target.dataset.field === 'search') {
    state.search = e.target.value;
    const list = root.querySelector('#client-list');
    if (list) list.innerHTML = clientList();
    return;
  }
  if (!['time', 'rsTime', 'extraTime'].includes(e.target.dataset.field)) return;
  e.target.value = formatTyping(e.target.value, e.inputType?.startsWith('delete'));
}

async function onChange(e) {
  const field = e.target.dataset.field;

  if (field === 'actClient') {
    state.actClientId = e.target.value;
    return render();
  }
  if (field === 'actAuthor') return writeAuthor(e.target.value.trim());
  if (field === 'profileTitle' || field === 'profileName') {
    const key = field === 'profileTitle' ? 'title' : 'name';
    writeProfile({ ...readProfile(), [key]: e.target.value.trim() });
    return render();
  }
  const actClient = e.target.closest('[data-act-client]')?.dataset.actClient;
  if (actClient && field === 'actNote') {
    const id = e.target.dataset.id;
    return updateHomeProgram(actClient, (p) => ({ ...p, notes: { ...p.notes, [id]: e.target.value } }));
  }
  if (actClient && field === 'actIntro') {
    return updateHomeProgram(actClient, (p) => ({ ...p, intro: e.target.value }));
  }

  if (field === 'monthNet') {
    const id = `net_${state.month}`;
    const net = Math.max(0, Math.round(Number(e.target.value)) || 0);
    if (net) await put('payments', { id, kind: 'monthNet', month: state.month, net });
    else await remove('payments', id);
    return reload();
  }

  if (field === 'pick') {
    state.programClientId = e.target.value;
    state.notice = '';
    return render();
  }

  const clientEl = e.target.closest('[data-client]');
  if (clientEl) {
    const clientId = clientEl.dataset.client;

    if (field === 'pct') {
      const pct = Math.min(100, Math.max(0, Number(e.target.value) || 0));
      return saveClient(clientId, { roomPct: pct });
    }

    if (field === 'every') {
      const w = Number(e.target.dataset.w);
      const every = Number(e.target.value) === 2 ? 2 : 1;
      // Switching to every other week starts with the next date that weekday comes round.
      return changeProgram(clientId, (days) => days.map((d) => (d.w === w
        ? { ...d, every, anchor: every === 2 ? nextWeekday(w, toKey(new Date())) : null }
        : d)));
    }

    if (['time', 'duration', 'fee'].includes(field)) {
      const w = Number(e.target.dataset.w);
      let value = e.target.value;

      if (field === 'time') {
        value = normalizeTime(value);
        if (value === null) {
          state.notice = 'Saati 09:30 biçiminde yazın.';
          return render();
        }
      }
      if (field === 'duration') value = Math.max(5, Number(value) || DEFAULT_DURATION);
      if (field === 'fee') value = value === '' ? null : Math.max(0, Number(value) || 0);

      const key = field;
      const before = currentDays(clientId).find((d) => d.w === w);
      if (before && String(before[key] ?? '') === String(value ?? '')) return;
      if (!confirmSameDayChange(clientId, w)) return render();
      return changeProgram(clientId, (days) => days.map((d) => (d.w === w ? { ...d, [key]: value } : d)));
    }
    return;
  }

  const card = e.target.closest('[data-session]');
  if (card && field === 'fee') {
    const session = state.sessions.find((s) => s.id === card.dataset.session);
    await put('sessions', { ...session, fee: Math.max(0, Number(e.target.value) || 0) });
    return reload();
  }
  if (card && field === 'payDate') {
    const session = state.sessions.find((s) => s.id === card.dataset.session);
    const value = e.target.value;
    // A paid session always keeps a date; clearing it falls back to today.
    const payDate = payStateOf(session) === 'paid' ? value || toKey(new Date()) : value;
    await put('sessions', { ...session, payDate });
    return reload();
  }
}

// ---- Aktivite: home activity programs and their PDF ----

const toggled = (list, id) => (list.includes(id) ? list.filter((x) => x !== id) : [...list, id]);

// What is marked about the child: the areas to work on and the things to keep in mind. Saved on the client.
function profileOf(client) {
  return { areas: client.profile?.areas ?? [], flags: client.profile?.flags ?? [] };
}

// The chosen activities, a note per activity and a general note to the family. Saved on the client.
function homeProgramOf(client) {
  return {
    selected: client.homeProgram?.selected ?? [],
    notes: client.homeProgram?.notes ?? {},
    intro: client.homeProgram?.intro ?? '',
  };
}

// Any change to what goes into the PDF makes the last PDF out of date.
function dropPdf(clientId) {
  if (state.pdf?.clientId === clientId) {
    state.pdf = null;
    pdfBlob = null;
  }
}

function updateActivityProfile(clientId, change) {
  const client = state.clients.find((c) => c.id === clientId);
  dropPdf(clientId);
  return saveClient(clientId, { profile: change(profileOf(client)) });
}

function updateHomeProgram(clientId, change) {
  const client = state.clients.find((c) => c.id === clientId);
  dropPdf(clientId);
  return saveClient(clientId, { homeProgram: change(homeProgramOf(client)) });
}

function readAuthor() {
  try {
    return localStorage.getItem(AUTHOR_KEY) ?? '';
  } catch {
    return '';
  }
}

function writeAuthor(value) {
  try {
    localStorage.setItem(AUTHOR_KEY, value);
  } catch {
    // Storage can be blocked; the name is then simply asked again next time.
  }
}

// Title and name live on this phone only.
function readProfile() {
  try {
    const p = JSON.parse(localStorage.getItem(PROFILE_KEY) ?? '{}');
    return { title: String(p.title ?? ''), name: String(p.name ?? '') };
  } catch {
    return { title: '', name: '' };
  }
}

function writeProfile(profile) {
  try {
    localStorage.setItem(PROFILE_KEY, JSON.stringify(profile));
  } catch {
    // Blocked storage: the name is simply not kept.
  }
}

function activitiesScreen() {
  if (!activeClients().length) {
    return '<h2>Ev Aktiviteleri</h2><p class="empty">Önce Program sekmesinden bir danışan ekleyin.</p>';
  }
  const client = activeClients().find((c) => c.id === state.actClientId) ?? activeClients()[0];
  const id = esc(client.id);
  const profile = profileOf(client);
  const program = homeProgramOf(client);
  const options = activeClients()
    .map((c) => `<option value="${esc(c.id)}" ${c.id === client.id ? 'selected' : ''}>${esc(c.name)}</option>`)
    .join('');
  const chip = (action, item, on, kind) => `
    <button type="button" class="chip ${kind} ${on ? 'active' : ''}" data-action="${action}" data-id="${item.id}" aria-pressed="${on}">${esc(item.label)}</button>`;
  const filtered = profile.areas.length && !state.showAllActs;
  const shown = filtered ? activitiesFor(profile.areas) : ACTIVITIES;
  const groups = AREAS
    .filter((area) => shown.some((a) => a.area === area.id))
    .map((area) => `
      <h3 class="act-group">${esc(area.label)}</h3>
      ${shown.filter((a) => a.area === area.id).map((a) => activityCard(a, program, profile)).join('')}`)
    .join('');
  return `
    <h2>Ev Aktiviteleri</h2>
    <label class="card">Danışan
      <select data-field="actClient">${options}</select>
    </label>
    <section class="card" data-act-client="${id}">
      <h3>Çalışılacak alanlar</h3>
      <div class="chips">${AREAS.map((a) => chip('toggle-area', a, profile.areas.includes(a.id), 'area')).join('')}</div>
      <h3>Dikkat edilecekler</h3>
      <div class="chips">${FLAGS.map((f) => chip('toggle-flag', f, profile.flags.includes(f.id), 'flag')).join('')}</div>
      <p class="hint">İşaretledikleriniz bu danışan için saklanır. Önerilen aktiviteleri ve PDF'teki çocuğa özel ipuçlarını belirler.</p>
    </section>
    <div class="act-filter">
      <h3>${filtered ? 'Önerilen aktiviteler' : 'Tüm aktiviteler'}</h3>
      ${profile.areas.length ? `<button type="button" class="link" data-action="toggle-all-acts">${filtered ? 'Tümünü göster' : 'Önerilenleri göster'}</button>` : ''}
    </div>
    <div data-act-client="${id}">${groups}</div>
    ${pdfCard(client, program)}`;
}

function activityCard(activity, program, profile) {
  const on = program.selected.includes(activity.id);
  const adaptations = on ? adaptationsFor(activity, profile.flags) : [];
  return `
    <article class="card act ${on ? 'on' : ''}">
      <div class="act-head">
        <div class="act-art" aria-hidden="true">${illustration(activity.id)}</div>
        <div><strong>${esc(activity.title)}</strong><p>${esc(activity.goal)}</p></div>
      </div>
      <button type="button" class="act-pick ${on ? 'active' : ''}" data-action="toggle-activity" data-id="${activity.id}" aria-pressed="${on}">
        ${on ? '✓ Programda' : '+ Programa ekle'}
      </button>
      ${on ? `
        ${adaptations.length ? `<ul class="act-adapt">${adaptations.map((a) => `<li><b>${esc(a.label)}:</b> ${esc(a.text)}</li>`).join('')}</ul>` : ''}
        <label>Bu aktivite için not
          <textarea data-field="actNote" data-id="${activity.id}" placeholder="Örn. Günde 2 kez, 5'er dakika">${esc(program.notes[activity.id] ?? '')}</textarea>
        </label>` : ''}
    </article>`;
}

function pdfCard(client, program) {
  const count = program.selected.length;
  const pdf = state.pdf?.clientId === client.id ? state.pdf : null;
  const working = pdf?.status === 'working';
  return `
    <section class="card pdf-card" data-act-client="${esc(client.id)}">
      <h3>PDF</h3>
      <p>${count ? `${count} aktivite seçildi.` : 'PDF için en az bir aktiviteyi programa ekleyin.'}</p>
      <label>Aileye genel not
        <textarea data-field="actIntro" placeholder="Örn. Bu ay ince motor becerilere odaklanıyoruz.">${esc(program.intro)}</textarea>
      </label>
      <label>Hazırlayan (PDF'te görünür)
        <input data-field="actAuthor" value="${esc(readAuthor())}" placeholder="Adınız ve unvanınız">
      </label>
      <button type="button" class="wide" data-action="make-pdf" ${count && !working ? '' : 'disabled'}>${working ? 'Hazırlanıyor…' : 'PDF oluştur'}</button>
      ${pdf?.status === 'ready' ? `
        <button type="button" class="wide download" data-action="download-pdf">İndir</button>
        <p class="hint">Telefonda açılan menüden "Dosyalara Kaydet" ile indirebilir ya da aileye doğrudan gönderebilirsiniz.</p>` : ''}
      ${pdf?.status === 'error' ? `<p class="notice">${esc(pdf.error)}</p>` : ''}
    </section>`;
}

async function makePdf(clientId) {
  const client = state.clients.find((c) => c.id === clientId);
  const profile = profileOf(client);
  const program = homeProgramOf(client);
  const items = ACTIVITIES
    .filter((a) => program.selected.includes(a.id))
    .map((activity) => ({ activity, note: program.notes[activity.id] ?? '' }));
  if (!items.length) return;
  state.pdf = { clientId, status: 'working' };
  render();
  try {
    const today = new Date();
    pdfBlob = await buildHomePdf({
      childName: client.name,
      author: readAuthor(),
      dateLabel: today.toLocaleDateString('tr-TR', { day: 'numeric', month: 'long', year: 'numeric' }),
      intro: program.intro,
      flags: profile.flags,
      items,
      areaLabels: AREAS.filter((area) => items.some((i) => i.activity.area === area.id)).map((area) => areaLabel(area.id)),
    });
    state.pdf = { clientId, status: 'ready', name: pdfFileName(client.name, toKey(today)) };
  } catch {
    pdfBlob = null;
    state.pdf = { clientId, status: 'error', error: 'PDF oluşturulamadı. İnternet bağlantınızı kontrol edip tekrar deneyin.' };
  }
  render();
}

async function downloadPdf() {
  if (!pdfBlob || state.pdf?.status !== 'ready') return;
  try {
    await savePdf(pdfBlob, state.pdf.name);
  } catch {
    state.pdf = { ...state.pdf, status: 'error', error: 'PDF indirilemedi. Tekrar deneyin.' };
    render();
  }
}

// ---- Danışanlarım: list with search, and one client's detail page ----

function clientsScreen() {
  if (state.clientId) return clientDetail(state.clientId);
  return `
    <h2>Danışanlarım</h2>
    <label class="card search">Ara
      <input type="search" placeholder="İsme göre ara" data-field="search" value="${esc(state.search)}">
    </label>
    <div id="client-list">${clientList()}</div>`;
}

function clientList() {
  const q = state.search.trim().toLocaleLowerCase('tr-TR');
  const debtors = new Map(debtorsOf({ clients: state.clients, sessions: state.sessions }).map((d) => [d.clientId, d]));
  const shown = activeClients().filter((c) => c.name.toLocaleLowerCase('tr-TR').includes(q));
  if (!shown.length) {
    return `<p class="empty">${activeClients().length ? 'Bu isimde danışan yok.' : 'Henüz danışan yok. Program sekmesinden ekleyebilirsiniz.'}</p>`;
  }
  return shown.map((c) => {
    const debt = debtors.get(c.id);
    const held = state.sessions.filter((s) => s.clientId === c.id && s.status === 'done').length;
    return `
      <div class="swipe-row">
        <button type="button" class="swipe-delete" data-action="delete-client" data-id="${esc(c.id)}" tabindex="-1">Sil</button>
        <button type="button" class="client-item" data-action="open-client" data-id="${esc(c.id)}">
          <span><strong>${esc(c.name)}</strong><small>%${roomPctOf(c)} oda payı · ${held} seans${c.evaluation ? ' · Değerlendirmede' : ''}</small></span>
          ${debt ? `<span class="owe-badge">${money(debt.owed)}</span>` : ''}
        </button>
      </div>`;
  }).join('');
}

function clientDetail(id) {
  const client = state.clients.find((c) => c.id === id);
  if (!client) {
    state.clientId = '';
    return clientsScreen();
  }
  const sessions = state.sessions
    .filter((s) => s.clientId === id)
    .sort((a, b) => a.start.localeCompare(b.start));
  const held = sessions.filter((s) => s.status === 'done');
  const paid = held.filter((s) => payStateOf(s) === 'paid');
  const owing = held.filter((s) => payStateOf(s) !== 'paid');
  const total = (list) => list.reduce((sum, s) => sum + (Number(s.fee) || 0), 0);
  // A held session's payment line is a button: one tap switches it between paid and unpaid.
  const rows = sessions.map((s) => {
    const tag = s.kind === 'evaluation' ? '<em class="eval-tag">Değerlendirme</em> ' : '';
    const isPaid = payStateOf(s) === 'paid';
    const line = s.status === 'done'
      ? `<p>${tag}<button type="button" class="pay-toggle ${isPaid ? 'paid' : 'due'}" data-action="pay-toggle" aria-pressed="${isPaid}">${esc(sessionStateText(s))} <small>· değiştir</small></button></p>`
      : `<p>${tag}${esc(sessionStateText(s))}</p>`;
    return `
    <article class="card session-row" data-session="${esc(s.id)}">
      <div class="row"><strong>${esc(fmtRange(s))}</strong></div>
      ${line}
    </article>`;
  }).join('');
  return `
    <button type="button" class="back" data-action="close-client">‹ Danışanlarım</button>
    <h2>${esc(client.name)}</h2>
    ${client.evaluation && !client.deleted
      ? `<section class="card eval-card">
           <p>Değerlendirmeye geldi, henüz haftalık programı yok.</p>
           <button type="button" class="wide" data-action="make-regular" data-id="${esc(client.id)}">Düzenli programa al</button>
         </section>`
      : ''}
    <section class="card" data-client="${esc(client.id)}">
      <label>Oda payı (%) <input type="number" min="0" max="100" step="1" inputmode="numeric" data-field="pct" value="${esc(client.roomPct ?? '')}"></label>
    </section>
    <section class="card stats">
      <div><span>Seans</span><strong>${held.length}</strong></div>
      <div><span>Alınan</span><strong>${money(total(paid))}</strong></div>
      <div><span>Borç</span><strong>${money(total(owing))}</strong></div>
    </section>
    <h3>Seanslar</h3>
    ${rows || '<p class="empty">Henüz seans yok.</p>'}
    ${client.deleted ? '' : `<button type="button" class="wide danger" data-action="delete-client" data-id="${esc(client.id)}">Danışanı sil</button>`}`;
}

function sessionStateText(s) {
  if (s.status === 'cancelled') return 'İptal edildi';
  if (s.status !== 'done') return 'Planlı';
  return payStateOf(s) === 'paid' ? `Ödendi · ${fmtDay(payDateOf(s))}` : 'Ödenmedi';
}

function fmtDay(key) {
  if (!key) return '';
  const [y, m, d] = key.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString('tr-TR', { day: 'numeric', month: 'short', year: 'numeric' });
}

// ---- Özet: last twelve months of net income as bars ----

function monthShort(key) {
  const [y, m] = key.split('-').map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString('tr-TR', { month: 'short' });
}

function trendChart() {
  const months = monthlyNet({
    clients: state.clients,
    sessions: state.sessions,
    monthNets: monthNetsOf(state.payments),
    endMonth: toKey(new Date()).slice(0, 7),
    count: 12,
  });
  const max = Math.max(1, ...months.map((m) => m.net));
  const selected = computeSummary({ clients: state.clients, sessions: state.sessions, month: state.month, monthNets: monthNetsOf(state.payments) }).overall.net;
  const bars = months.map((m, i) => {
    const height = Math.max(4, Math.round((m.net / max) * 100));
    return `
      <button type="button" class="bar ${m.month === state.month ? 'current' : ''}" data-action="pick-month" data-month="${m.month}"
        style="--h:${height}%;--d:${i * 45}ms" aria-label="${monthLabel(m.month)}: ${money(m.net)}">
        <span class="bar-track"><span class="bar-fill"></span></span>
        <span class="bar-label">${monthShort(m.month)}</span>
      </button>`;
  }).join('');
  return `
    <section class="card chart">
      <h3>Son 12 ay net gelir</h3>
      <p class="chart-note">${monthLabel(state.month)}: <strong>${money(selected)}</strong></p>
      <div class="bars">${bars}</div>
    </section>`;
}

// ---- Ben: debtors and the evening reminder ----

function meScreen() {
  const debtors = debtorsOf({ clients: state.clients, sessions: state.sessions });
  const list = debtors.map((d) => `
    <button type="button" class="client-item" data-action="open-client" data-id="${esc(d.clientId)}">
      <span><strong>${esc(d.name)}</strong><small>${d.count} seans ödenmedi</small></span>
      <span class="owed"><strong>${money(d.owed)}</strong></span>
    </button>`).join('');
  const profile = readProfile();
  return `
    <h2>Ben</h2>
    <h3>Adım</h3>
    <section class="card profile">
      <p class="hint">İsterseniz adınızı yazın; her ekranın üstünde görünür. Boş bırakırsanız orada bir şey çıkmaz.</p>
      <label>Unvan
        <input data-field="profileTitle" list="title-options" value="${esc(profile.title)}" placeholder="Örn. Uzm. Erg." autocomplete="off">
      </label>
      <datalist id="title-options">${TITLES.map((t) => `<option value="${esc(t)}"></option>`).join('')}</datalist>
      <label>Ad Soyad
        <input data-field="profileName" value="${esc(profile.name)}" placeholder="Adınız ve soyadınız" autocomplete="name">
      </label>
    </section>
    <h3>Borçlular</h3>
    ${list || '<p class="empty">Ödenmemiş seans yok. Harika!</p>'}
    <h3>Hatırlatma</h3>
    <section class="card reminder">
      <p>Ertesi gün seansınız varsa akşam 21:00'de hatırlatır; seansınız olmayan akşamlar bildirim gelmez.</p>
      ${reminderControls()}
      ${state.notice ? `<p class="notice">${esc(state.notice)}</p>` : ''}
    </section>`;
}

function reminderControls() {
  if (!('Notification' in window)) {
    return '<p class="hint">Bu cihazda bildirim desteklenmiyor. Uygulamayı ana ekrana ekleyip oradan açın.</p>';
  }
  const on = readPrefs().enabled && Notification.permission === 'granted';
  return `
    <div class="status-buttons two">
      <button type="button" data-action="toggle-reminder" aria-pressed="${on}" class="${on ? 'active' : ''}">${on ? 'Bildirimler açık' : 'Bildirimler kapalı'}</button>
      <button type="button" data-action="test-reminder">Önizleme</button>
    </div>`;
}

// The message for the sessions of tomorrow, built from what is on the phone.
function tomorrowMessage() {
  const now = new Date();
  return messageFor(toKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1)));
}

// The reminder for the evening before dayKey: its planned sessions by time, and what those clients still owe.
function messageFor(dayKey) {
  const sessions = state.sessions
    .filter((s) => s.status === 'planned' && toKey(new Date(s.start)) === dayKey)
    .sort((a, b) => a.start.localeCompare(b.start))
    .map((s) => ({ clientId: s.clientId, name: clientName(s.clientId), time: hm(s.start) }));
  return buildReminder({ sessions, debtors: debtorsOf({ clients: state.clients, sessions: state.sessions }) });
}

// Runs the reminder once a day after the reminder hour, while reminders are switched on and permission is granted.
async function checkReminder() {
  // With the server running, the 21:00 push comes from it, so the phone must not show a second one.
  if (serverReady(CONFIG)) return;
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  const prefs = readPrefs();
  const now = new Date();
  const todayKey = toKey(now);
  if (!shouldRemind({ now, enabled: prefs.enabled, lastDay: prefs.lastDay, todayKey })) return;
  writePrefs({ ...prefs, lastDay: todayKey });
  await showReminder(tomorrowMessage());
}

// Saves on the phone the reminder text of every coming session day, for the 21:00 push to show.
// Runs after every change and writes only when a text changed.
let savedTexts = null;
async function saveTexts() {
  if (!('caches' in window) || !readPrefs().enabled) return;
  const texts = {};
  for (const day of sessionDays(state.sessions, toKey(new Date()), 60)) texts[day] = messageFor(day);
  const key = JSON.stringify(texts);
  if (key === savedTexts) return;
  try {
    await saveReminderTexts(texts, location.href);
    savedTexts = key;
  } catch {
    // Storage blocked: the push then shows its fixed text.
  }
}

// Keeps the server's list of session dates current, so the 21:00 reminder comes only on the evening before a session day.
// Runs after every change and sends only when the dates changed.
let sentDays = null;
async function syncSessionDays() {
  if (!serverReady(CONFIG) || !readPrefs().enabled) return;
  const days = sessionDays(state.sessions, toKey(new Date()));
  const key = days.join(',');
  if (key === sentDays) return;
  sentDays = key;
  try {
    if (!await sendSessionDays(CONFIG, days)) sentDays = null;
  } catch {
    // Offline: the next change or the next opening sends them.
    sentDays = null;
  }
}

async function toggleReminder() {
  const prefs = readPrefs();
  if (prefs.enabled) {
    writePrefs({ ...prefs, enabled: false });
    if (serverReady(CONFIG)) await unsubscribeFromServer(CONFIG).catch(() => {});
    state.notice = 'Bildirimler kapatıldı.';
    return render();
  }
  if (!('Notification' in window)) {
    state.notice = 'Bildirimler bu cihazda desteklenmiyor. Uygulamayı ana ekrana ekleyip oradan açın.';
    return render();
  }
  const permission = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
  if (permission !== 'granted') {
    state.notice = 'Bildirim izni verilmedi. Telefon ayarlarından Takip için bildirimlere izin verebilirsiniz.';
    return render();
  }
  writePrefs({ ...prefs, enabled: true });
  savedTexts = null;
  await saveTexts();
  if (serverReady(CONFIG)) {
    try {
      await subscribeToServer(CONFIG);
      sentDays = null;
      await syncSessionDays();
    } catch {
      state.notice = 'Bildirim sunucusuna bağlanılamadı. İnternet bağlantınızı kontrol edip tekrar deneyin.';
      return render();
    }
  }
  state.notice = "Bildirimler açıldı. Ertesi gün seansınız olan akşamlarda 21:00'de hatırlatacağım.";
  return render();
}

async function testReminder() {
  if (!('Notification' in window) || Notification.permission !== 'granted') {
    state.notice = 'Önizleme için önce bildirimleri açın.';
    return render();
  }
  await showReminder(tomorrowMessage());
}

// Adds a one-off session. It is saved as planned; marking it held and paid works the same as for weekly sessions.
async function addExtraSession(form) {
  const data = new FormData(form);
  const session = oneOffSession(data, String(data.get('clientId')));
  if (!session) return render();
  await put('sessions', session);
  state.notice = '';
  state.month = monthOfIso(session.start);
  return reload();
}

async function addEvaluation(form) {
  const data = new FormData(form);
  const name = String(data.get('name') ?? '').trim();
  if (!name) return;
  const id = crypto.randomUUID();
  const session = oneOffSession(data, id);
  if (!session) return render();
  const pct = data.get('pct') === '' ? null : Math.min(100, Math.max(0, Number(data.get('pct')) || 0));
  await put('clients', { id, name, roomPct: pct, evaluation: true });
  await put('sessions', { ...session, kind: 'evaluation' });
  state.notice = '';
  state.month = monthOfIso(session.start);
  return reload();
}

// A session outside the weekly program, from the date, time, length and fee of a form. Null when the time is unreadable.
function oneOffSession(data, clientId) {
  const time = normalizeTime(data.get('time'));
  if (time === null) {
    state.notice = 'Saati 09:30 biçiminde yazın.';
    return null;
  }
  const [y, m, d] = String(data.get('date')).split('-').map(Number);
  const [hh, mm] = time.split(':').map(Number);
  const start = new Date(y, m - 1, d, hh, mm);
  const duration = Math.max(5, Number(data.get('duration')) || DEFAULT_DURATION);
  return {
    id: crypto.randomUUID(),
    clientId,
    start: start.toISOString(),
    end: new Date(start.getTime() + duration * 60000).toISOString(),
    status: 'planned',
    fee: Math.max(0, Number(data.get('fee')) || 0),
    payState: 'none',
    payDate: '',
  };
}

async function onSubmit(e) {
  e.preventDefault();
  const form = e.target;
  if (form.dataset.form === 'extraSession') return addExtraSession(form);
  if (form.dataset.form === 'evaluation') return addEvaluation(form);
  if (form.dataset.form !== 'newClient') return;

  const name = String(new FormData(form).get('name') ?? '').trim();
  if (!name) return;
  const id = crypto.randomUUID();
  await put('clients', { id, name });
  state.programClientId = id;
  return reload();
}

'use strict';

const STORAGE_KEY = 'natsec-quiz-v1';
const EXAM_YEAR = 2026;
const EXAM_MONTH = 11; // December (0-indexed)
const EXAM_DAY = 15;
const LETTERS = ['א', 'ב', 'ג', 'ד'];
const UNIT_IDS = ['u1', 'u2', 'u3', 'u4', 'u5', 'u6'];
const DAY_MS = 86400000;
// Days until a question comes back, by box: missed today, learning tomorrow, then 3 and 6 days.
const BOX_GAP_DAYS = [0, 0, 1, 3, 6];
const KINDS = ['slides', 'reading', 'class'];
const KIND_LABEL = { slides: 'מצגות', reading: 'קריאה', class: 'דיון בכיתה' };
// Questions of each kind in the real quiz, from the lecturer's sheet.
const QUIZ_COUNT = { slides: 10, reading: 2, class: 4 };
// Where a quoted line comes from. The words are the lecturer's or the reading's, not ours.
const QUOTE_LABEL = {
  slide: 'בלשון המרצה · מהמצגת',
  class: 'בלשון המרצה · נאמר בשיעור',
  reading: 'בלשון הקריאה',
  sample: 'בלשון המרצה · שאלה לדוגמה',
  sheet: 'בלשון המרצה · דף ההנחיות',
};
const UNOFFICIAL = 'לא רשמי. נכתב על ידי סטודנט בקורס, ייתכנו טעויות. המקור מופיע ליד כל שאלה.';

const app = {
  units: [],
  unitById: new Map(),
  questionById: new Map(),
  skippedUnits: [],
  lecturer: null,
  locked: false,
  state: loadState(),
  cleanup: null,
};

function defaultState() {
  return {
    english: false,
    intro: false,
    progress: {},
    cards: {},
    days: {},
    mocks: [],
    activeMock: null,
    episodes: {},
  };
}

function loadState() {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return defaultState();
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return defaultState();
    return {
      english: Boolean(parsed.english),
      intro: Boolean(parsed.intro),
      progress: parsed.progress && typeof parsed.progress === 'object' ? parsed.progress : {},
      cards: parsed.cards && typeof parsed.cards === 'object' ? parsed.cards : {},
      days: parsed.days && typeof parsed.days === 'object' ? parsed.days : {},
      mocks: Array.isArray(parsed.mocks) ? parsed.mocks.slice(0, 10) : [],
      activeMock: parsed.activeMock && typeof parsed.activeMock === 'object' ? parsed.activeMock : null,
      episodes: parsed.episodes && typeof parsed.episodes === 'object' ? parsed.episodes : {},
    };
  } catch {
    return defaultState();
  }
}

function saveState() {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(app.state));
  } catch {
    // Storage blocked or full; keep working in memory.
  }
}

function getProgress(qid) {
  const p = app.state.progress[qid];
  if (!p || typeof p !== 'object') {
    return { box: 0, seen: 0, right: 0, wrong: 0, last: 0 };
  }
  return {
    box: Number.isInteger(p.box) ? p.box : 0,
    seen: Number.isInteger(p.seen) ? p.seen : 0,
    right: Number.isInteger(p.right) ? p.right : 0,
    wrong: Number.isInteger(p.wrong) ? p.wrong : 0,
    last: typeof p.last === 'number' ? p.last : 0,
  };
}

function recordAnswer(qid, isCorrect) {
  const p = getProgress(qid);
  const nextBox = isCorrect ? (p.box === 0 ? 2 : Math.min(4, p.box + 1)) : 1;
  app.state.progress[qid] = {
    box: nextBox,
    seen: p.seen + 1,
    right: p.right + (isCorrect ? 1 : 0),
    wrong: p.wrong + (isCorrect ? 0 : 1),
    last: Date.now(),
  };
  const day = todayRecord();
  day.answered += 1;
  if (isCorrect) day.right += 1;
  saveState();
}

function startOfDay(ts) {
  const d = new Date(ts);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

function dayKey(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function todayRecord() {
  const key = dayKey(Date.now());
  const rec = app.state.days[key];
  if (!rec || typeof rec !== 'object') {
    app.state.days[key] = { answered: 0, right: 0, sessions: 0 };
  }
  return app.state.days[key];
}

// A question is due when it was missed (box 1) or when its gap has passed.
function isDue(p, now = Date.now()) {
  if (p.box < 1) return false;
  return now >= startOfDay(p.last) + BOX_GAP_DAYS[Math.min(4, p.box)] * DAY_MS;
}

// A right answer that was a guess goes back to "learning" and returns tomorrow.
function markGuessed(qid) {
  const p = getProgress(qid);
  app.state.progress[qid] = { ...p, box: Math.min(p.box, 2), last: Date.now() };
  saveState();
}

function getCard(cardId) {
  const c = app.state.cards[cardId];
  if (!c || typeof c !== 'object') return { seen: 0, last: 0, rating: null };
  return {
    seen: Number.isInteger(c.seen) ? c.seen : 0,
    last: typeof c.last === 'number' ? c.last : 0,
    rating: Number.isInteger(c.rating) ? c.rating : null,
  };
}

// rating: 2 remembered all, 1 part, 0 almost nothing, null first reading.
function recordCard(cardId, rating) {
  const c = getCard(cardId);
  app.state.cards[cardId] = { seen: c.seen + 1, last: Date.now(), rating: rating === null ? c.rating : rating };
  saveState();
}

// A card read before comes back for recall from memory: the next day while it is weak,
// after 3 days once it was fully remembered.
function cardDue(cardId, now = Date.now()) {
  const c = getCard(cardId);
  if (c.seen === 0) return false;
  const gap = c.rating === 2 ? 3 : 1;
  return now >= startOfDay(c.last) + gap * DAY_MS;
}

// --- DOM helpers (never innerHTML) ---

function el(tag, attrs, ...children) {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'className') node.className = v;
      else if (k === 'textContent') node.textContent = v;
      else if (k.startsWith('on') && typeof v === 'function') {
        node.addEventListener(k.slice(2).toLowerCase(), v);
      } else if (v === true) {
        node.setAttribute(k, '');
      } else {
        node.setAttribute(k, String(v));
      }
    }
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    if (Array.isArray(child)) {
      for (const c of child) {
        if (c !== null && c !== undefined && c !== false) {
          node.append(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
        }
      }
    } else {
      node.append(typeof child === 'string' || typeof child === 'number' ? document.createTextNode(String(child)) : child);
    }
  }
  return node;
}

function bdi(value) {
  return el('bdi', null, String(value));
}

function icon(name, mirrored = false) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.75');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', mirrored ? 'icon reverse' : 'icon');

  const addPath = (d) => {
    const p = document.createElementNS(ns, 'path');
    p.setAttribute('d', d);
    svg.appendChild(p);
  };

  const addCircle = (r) => {
    const c = document.createElementNS(ns, 'circle');
    c.setAttribute('cx', '12');
    c.setAttribute('cy', '12');
    c.setAttribute('r', String(r));
    svg.appendChild(c);
  };

  if (name === 'check') {
    addPath('M20 6 9 17l-5-5');
  } else if (name === 'x') {
    addPath('M18 6 6 18');
    addPath('m6 6 12 12');
  } else if (name === 'arrow') {
    addPath('M19 12H5');
    addPath('m12 19-7-7 7-7');
  } else if (name === 'book') {
    addPath('M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H19a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H6.5a1 1 0 0 1 0-5H20');
  } else if (name === 'clock') {
    addCircle(9);
    addPath('M12 7v5l3 2');
  } else if (name === 'repeat') {
    addPath('m17 2 4 4-4 4');
    addPath('M3 11v-1a4 4 0 0 1 4-4h14');
    addPath('m7 22-4-4 4-4');
    addPath('M21 13v1a4 4 0 0 1-4 4H3');
  } else if (name === 'shuffle') {
    addPath('m18 14 4 4-4 4');
    addPath('m18 2 4 4-4 4');
    addPath('M2 18h2a4 4 0 0 0 3.3-1.7l5.4-8.6A4 4 0 0 1 16 6h6');
    addPath('M2 6h2a4 4 0 0 1 3.6 2.2');
    addPath('M22 18h-6a4 4 0 0 1-3.3-1.8l-.4-.5');
  } else if (name === 'flag') {
    addPath('M4 22V4');
    addPath('M4 4c5-3 9 3 16 0v10c-7 3-11-3-16 0');
  } else if (name === 'sun') {
    addCircle(4);
    addPath('M12 2v2');
    addPath('M12 20v2');
    addPath('m4.93 4.93 1.41 1.41');
    addPath('m17.66 17.66 1.41 1.41');
    addPath('M2 12h2');
    addPath('M20 12h2');
    addPath('m6.34 17.66-1.41 1.41');
    addPath('m19.07 4.93-1.41 1.41');
  } else if (name === 'miss') {
    addCircle(9);
    addPath('m15 9-6 6');
    addPath('m9 9 6 6');
  } else if (name === 'quiz') {
    addPath('M9 2h6a1 1 0 0 1 1 1v2a1 1 0 0 1-1 1H9a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1z');
    addPath('M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2');
    addPath('m9 14 2 2 4-4');
  } else if (name === 'play') {
    addPath('M7 4.5v15l12-7.5z');
  } else if (name === 'said') {
    addPath('M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z');
  }
  return svg;
}

function englishBlock(text) {
  return el('p', { className: 'english', dir: 'ltr', lang: 'en' }, text);
}

function renderEnglishToggleable(container, text) {
  if (!text) return;
  // Both nodes are always rendered; the English switch shows or hides them with CSS,
  // so switching mid-question does not redraw the screen.
  const block = englishBlock(text);
  block.hidden = true;
  const btn = el('button', {
    type: 'button',
    className: 'text-action english-help',
    textContent: 'English',
    onClick: () => {
      block.hidden = false;
      btn.remove();
    },
  });
  container.append(btn, block);
}

// --- Utilities ---

function shuffle(arr) {
  const copy = arr.slice();
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function shuffleOptionIndices(optsCount, correctIdx, lockLast) {
  const indices = Array.from({ length: optsCount }, (_, i) => i);
  const limit = lockLast ? optsCount - 1 : optsCount;
  for (let i = limit - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [indices[i], indices[j]] = [indices[j], indices[i]];
  }
  return {
    order: indices,
    correctDisplayIdx: indices.indexOf(correctIdx),
  };
}

function formatDuration(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function formatDate(ts) {
  try {
    return new Intl.DateTimeFormat('he-IL', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
    }).format(new Date(ts));
  } catch {
    const d = new Date(ts);
    return `${d.getDate()}.${d.getMonth() + 1}.${d.getFullYear()}`;
  }
}

// --- Content Loading ---

function isValidUnit(data) {
  if (!data || typeof data !== 'object') return false;
  if (typeof data.id !== 'string' || !data.id) return false;
  if (typeof data.title !== 'string' || !data.title) return false;
  if (!Array.isArray(data.cards) || !Array.isArray(data.questions)) return false;

  for (const c of data.cards) {
    if (!c || typeof c !== 'object' || typeof c.id !== 'string' || typeof c.title !== 'string' || !Array.isArray(c.points)) {
      return false;
    }
  }
  for (const q of data.questions) {
    if (
      !q ||
      typeof q !== 'object' ||
      typeof q.id !== 'string' ||
      typeof q.q !== 'string' ||
      !Array.isArray(q.opts) ||
      q.opts.length !== 4 ||
      !Number.isInteger(q.a) ||
      q.a < 0 ||
      q.a >= 4
    ) {
      return false;
    }
  }
  return true;
}

// --- Access key (hosted copy) ---
// On the hosted site the unit files are AES-GCM ciphertext: {v, iv, ct}. The key reaches a
// browser in one of three ways and is then kept there: once in the link (#k=..., removed from
// the address bar), by typing the site password, which opens the wrapped copy of the key
// in content/lock.json, or through the class door: content/class.json holds the key wrapped
// with the class Drive folder id, which the class site on this same origin keeps in the
// browser, and which a link may carry as &d=... Local files are plain JSON and need no key.

const ACCESS_KEY_STORAGE = 'natsec-quiz-k';
// The key opened with the password, for a browser that blocks storage.
let typedAccessKey = null;

function takeAccessKey() {
  const match = /[#&]k=([A-Za-z0-9_-]{43})(?:&|$)/.exec(window.location.hash);
  try {
    if (match) {
      window.localStorage.setItem(ACCESS_KEY_STORAGE, match[1]);
      window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#home`);
    }
    return typedAccessKey || window.localStorage.getItem(ACCESS_KEY_STORAGE);
  } catch {
    return match ? match[1] : typedAccessKey;
  }
}

// Where the class site (orihamo.github.io/tzofen) keeps the class Drive folder id.
const CLASS_ID_STORAGE = 'tzofen-home-v1-drive';

// The class id from the link (taken out of the address bar, the route before it stays) or
// from the class site's storage. Read only: this page never writes it.
function takeClassId() {
  const pattern = /[#&]d=([A-Za-z0-9_-]{20,80})(?=&|$)/;
  const match = pattern.exec(window.location.hash);
  if (match) {
    const rest = window.location.hash.replace(pattern, '').replace(/^[#&]+/, '');
    window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#${rest || 'home'}`);
    return match[1];
  }
  try {
    return window.localStorage.getItem(CLASS_ID_STORAGE);
  } catch {
    return null;
  }
}

function keepAccessKey(raw) {
  typedAccessKey = window
    .btoa(String.fromCharCode(...new Uint8Array(raw)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  try {
    window.localStorage.setItem(ACCESS_KEY_STORAGE, typedAccessKey);
  } catch {
    // Storage blocked; the key stays in memory until the page closes.
  }
}

// Opens content/class.json with the class id. False when there is no id, no file, or the id does not open it.
async function unlockWithClass(classId) {
  if (!classId) return false;
  try {
    // One failed load would leave a classmate at a password box they have no password for: three tries.
    let res = null;
    for (let attempt = 0; attempt < 3 && !(res && res.ok); attempt += 1) {
      if (attempt) await new Promise((done) => window.setTimeout(done, 700));
      res = await fetch('content/class.json', { cache: 'no-store' }).catch(() => null);
    }
    if (!res || !res.ok) return false;
    const lock = await res.json();
    const subtle = window.crypto.subtle;
    const digest = await subtle.digest('SHA-256', new TextEncoder().encode(classId));
    const wrapper = await subtle.importKey('raw', digest, 'AES-GCM', false, ['decrypt']);
    keepAccessKey(await subtle.decrypt({ name: 'AES-GCM', iv: fromBase64(lock.iv) }, wrapper, fromBase64(lock.ct)));
    return true;
  } catch {
    return false;
  }
}

function fromBase64(text) {
  const binary = window.atob(text.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
}

// Opens content/lock.json with the typed password and keeps the key it holds.
// Returns 'ok', 'wrong' (the password does not open it) or 'failed' (the file did not load).
async function unlockWithPassword(password) {
  let lock;
  try {
    const res = await fetch('content/lock.json', { cache: 'no-store' });
    if (!res.ok) return 'failed';
    lock = await res.json();
  } catch {
    return 'failed';
  }
  try {
    const subtle = window.crypto.subtle;
    const typed = new TextEncoder().encode(password.normalize('NFC').trim());
    const base = await subtle.importKey('raw', typed, 'PBKDF2', false, ['deriveKey']);
    const wrapper = await subtle.deriveKey(
      { name: 'PBKDF2', hash: 'SHA-256', salt: fromBase64(lock.salt), iterations: lock.iter },
      base,
      { name: 'AES-GCM', length: 256 },
      false,
      ['decrypt']
    );
    keepAccessKey(await subtle.decrypt({ name: 'AES-GCM', iv: fromBase64(lock.iv) }, wrapper, fromBase64(lock.ct)));
  } catch {
    return 'wrong';
  }
  return 'ok';
}

async function openUnit(box, accessKey) {
  if (!accessKey) throw new Error('locked');
  const key = await window.crypto.subtle.importKey('raw', fromBase64(accessKey), 'AES-GCM', false, ['decrypt']);
  const plain = await window.crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromBase64(box.iv) }, key, fromBase64(box.ct));
  return JSON.parse(new TextDecoder().decode(plain));
}

// One content file: plain JSON locally, AES-GCM ciphertext on the hosted copy.
async function fetchContent(path, accessKey) {
  try {
    const res = await fetch(path, { cache: 'no-store' });
    if (!res.ok) return null;
    const raw = await res.json();
    if (!raw || typeof raw.ct !== 'string') return raw;
    try {
      return await openUnit(raw, accessKey);
    } catch {
      app.locked = true;
      return null;
    }
  } catch {
    return null;
  }
}

async function loadUnits() {
  const accessKey = takeAccessKey();
  app.locked = false;
  const params = new URLSearchParams(window.location.search);
  const isFixture = params.get('fixture') === '1';
  const ids = isFixture ? ['u1'] : UNIT_IDS;
  const base = isFixture ? 'dev/fixture' : 'content';

  const [results, lecturer] = await Promise.all([
    Promise.all(
      ids.map(async (id) => {
        const data = await fetchContent(`${base}/${id}.json`, accessKey);
        return { id, unit: isValidUnit(data) ? data : null };
      })
    ),
    isFixture ? null : fetchContent('content/lecturer.json', accessKey),
  ]);
  app.lecturer = lecturer && Array.isArray(lecturer.sections) ? lecturer : null;

  app.units = [];
  app.unitById.clear();
  app.questionById.clear();
  app.skippedUnits = [];

  for (const { id, unit } of results) {
    if (!unit) {
      app.skippedUnits.push(id);
      continue;
    }
    app.units.push(unit);
    app.unitById.set(unit.id, unit);
    for (const q of unit.questions) {
      app.questionById.set(q.id, { unit, question: q });
    }
  }
}

// --- The bar: five places, the days left, English ---

const PLACE_ICON = { today: 'sun', material: 'book', episodes: 'play', errors: 'miss', mock: 'quiz', lecturer: 'said' };

function initChrome() {
  for (const a of document.querySelectorAll('#places a')) {
    const name = PLACE_ICON[a.dataset.place];
    if (name) a.prepend(icon(name));
  }
}

function placeOf(route) {
  if (route.name === 'material' || route.name === 'learn') return 'material';
  if (route.name === 'practice') {
    if (route.query.get('weak') === '1') return 'errors';
    return route.query.get('flagged') === '1' ? 'lecturer' : 'material';
  }
  if (route.name === 'errors') return 'errors';
  if (route.name === 'mock' || route.name === 'review') return 'mock';
  if (route.name === 'lecturer') return 'lecturer';
  if (route.name === 'episodes') return 'episodes';
  return 'today';
}

// Marks the place the screen belongs to. The places are hidden during a mock quiz and while locked.
function syncChrome() {
  const route = parseRoute();
  const place = placeOf(route);
  for (const a of document.querySelectorAll('#places a')) {
    if (a.dataset.place === place) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  const inMock = route.name === 'mock' && Boolean(app.state.activeMock);
  document.documentElement.classList.toggle('no-places', inMock || (app.locked && app.units.length === 0));
  document.documentElement.classList.toggle('in-player', route.name === 'episodes' && route.arg !== '');
}

// The second pill: the cards of the unit that is open.
function setSubnav(nodes) {
  const nav = document.getElementById('subnav');
  if (!nav) return;
  nav.textContent = '';
  nav.hidden = !nodes;
  if (nodes) nav.append(...nodes);
}


function updateDeadline() {
  const elDeadline = document.getElementById('deadline');
  if (!elDeadline) return;
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const exam = new Date(EXAM_YEAR, EXAM_MONTH, EXAM_DAY);
  const days = Math.round((exam - today) / 86400000);

  elDeadline.textContent = '';
  if (days < 0) {
    elDeadline.textContent = 'הבוחן עבר';
  } else {
    elDeadline.append(bdi(days), ' ימים לבוחן');
  }
}

function initLanguageSwitch() {
  const input = document.getElementById('language');
  if (!input) return;
  input.checked = app.state.english;
  document.documentElement.classList.toggle('english-on', app.state.english);
  input.addEventListener('change', () => {
    app.state.english = input.checked;
    document.documentElement.classList.toggle('english-on', app.state.english);
    saveState();
    if (['home', 'material'].includes(parseRoute().name)) renderCurrentRoute(false);
  });
}

// --- Router ---

function parseRoute() {
  const raw = window.location.hash.replace(/^#/, '');
  const [pathPart, queryPart] = raw.split('?');
  const segments = (pathPart || 'home').split('/').filter(Boolean);
  const query = new URLSearchParams(queryPart || '');
  return { name: segments[0] || 'home', arg: segments[1] || '', query };
}

function renderScreen(node, focusMain = true, subnav = null) {
  if (app.cleanup) {
    app.cleanup();
    app.cleanup = null;
  }
  const main = document.getElementById('main');
  main.textContent = '';
  node.classList.add('screen');
  main.append(node);
  setSubnav(subnav);
  syncChrome();
  if (focusMain) {
    window.scrollTo(0, 0);
    main.focus({ preventScroll: true });
  }
}

function renderCurrentRoute(focusMain = true) {
  const route = parseRoute();
  if (route.name === 'learn' && route.arg) {
    renderLearn(route.arg, route.query.get('card'), route.query.get('recall') === '1', focusMain);
  } else if (route.name === 'practice') {
    renderPractice(route.query.get('unit'), route.query.get('weak') === '1', route.query.get('kind'), route.query.get('flagged') === '1', focusMain);
  } else if (route.name === 'session') {
    renderSession(focusMain);
  } else if (route.name === 'errors') {
    renderErrors(focusMain);
  } else if (route.name === 'material') {
    renderMaterial(focusMain);
  } else if (route.name === 'lecturer') {
    renderLecturer(focusMain);
  } else if (route.name === 'episodes') {
    renderEpisodes(route.arg, focusMain);
  } else if (route.name === 'mock') {
    renderMock(focusMain);
  } else if (route.name === 'review' && route.arg !== '') {
    renderReview(Number(route.arg), focusMain);
  } else {
    renderHome(focusMain);
  }
}

// --- #home ---

function countKnown() {
  let known = 0;
  let total = 0;
  for (const unit of app.units) {
    for (const q of unit.questions) {
      total += 1;
      if (getProgress(q.id).box >= 3) known += 1;
    }
  }
  return { known, total };
}

function unitStats(unit) {
  let unseen = 0;
  let missed = 0;
  let learning = 0;
  let known = 0;
  for (const q of unit.questions) {
    const box = getProgress(q.id).box;
    if (box === 0) unseen += 1;
    else if (box === 1) missed += 1;
    else if (box === 2) learning += 1;
    else known += 1;
  }
  return { unseen, missed, learning, known };
}

function kindStats(unit, kind) {
  let total = 0;
  let known = 0;
  for (const q of unit.questions) {
    if (q.kind !== kind) continue;
    total += 1;
    if (getProgress(q.id).box >= 3) known += 1;
  }
  return { total, known };
}

function progressLine() {
  const { known, total } = countKnown();
  return el(
    'p',
    { className: 'progress' },
    el('span', { className: 'number' }, bdi(known)),
    ' מתוך ',
    bdi(total),
    ' שאלות נענו נכון פעמיים ברצף'
  );
}

// The guided session of the day, as three numbered steps and one button.
function sessionCard() {
  const plan = buildSession();
  const today = app.state.days[dayKey(Date.now())];
  const doneToday = today && today.sessions > 0;
  const sec = el('section', { className: 'sheet stack' });
  sec.append(
    el(
      'div',
      { className: 'between' },
      el('h2', null, 'המפגש של היום'),
      el('span', { className: 'quiet' }, 'כ-', bdi(plan.minutes), ' דקות (הערכה)')
    )
  );

  const row = (n, name, detail, empty) =>
    el(
      'li',
      { className: empty ? 'empty' : null },
      el('span', { className: 'num' }, bdi(n)),
      el('div', null, el('strong', null, name), el('p', { className: 'quiet' }, detail))
    );

  const reviewDetail = [];
  if (plan.due.length === 0 && plan.recallCards.length === 0) {
    reviewDetail.push('עדיין אין על מה לחזור. מחר יהיה.');
  } else {
    reviewDetail.push(bdi(plan.due.length), ' שאלות שהגיע זמנן לחזור');
    if (plan.recallCards.length > 0) reviewDetail.push(', ', bdi(plan.recallCards.length), ' כרטיסיות לשליפה מהזיכרון');
  }

  const newDetail = [];
  if (plan.unit) {
    const cards = plan.chunks.reduce((n, c) => n + c.cards.length, 0);
    const qs = plan.chunks.reduce((n, c) => n + c.questions.length, 0);
    newDetail.push(plan.unit.title, ': ', bdi(cards), ' כרטיסיות ו-', bdi(qs), ' שאלות עליהן');
  } else {
    newDetail.push('כל הכרטיסיות נקראו. נשארו חזרות ובחנים.');
  }

  const mixDetail = plan.mix.length > 0 ? [bdi(plan.mix.length), ' שאלות מכמה יחידות יחד, כמו בבוחן'] : ['יתווסף אחרי היחידה הראשונה'];

  sec.append(
    el(
      'ol',
      { className: 'steps' },
      row(1, 'חזרה', reviewDetail, plan.due.length + plan.recallCards.length === 0),
      row(2, 'חומר חדש', newDetail, !plan.unit),
      row(3, 'ערבוב', mixDetail, plan.mix.length === 0)
    )
  );
  const actions = el(
    'div',
    { className: 'actions' },
    el('a', { href: '#session', className: 'button primary' }, doneToday ? 'מפגש נוסף' : 'התחלת המפגש')
  );
  if (doneToday) actions.append(el('span', { className: 'quiet' }, icon('check'), 'מפגש הושלם היום'));
  sec.append(actions);
  return sec;
}

// A suggested pace from today to the quiz. It is ours, not the lecturer's.
function planDays() {
  const n = daysToExam();
  if (n < 0) return [];
  const now = new Date();
  const remaining = app.units.filter((u) => unseenCards(u).length > 0);
  const newDays = Math.max(1, n - 3);
  const out = [];
  for (let i = 0; i <= n; i += 1) {
    const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() + i);
    let label;
    if (i === n) label = 'הבוחן';
    else if (i === n - 1 || i === n - 3) label = 'בוחן דמה';
    else if (i === n - 2) label = 'טעויות';
    else if (remaining.length === 0) label = 'חזרה';
    else {
      const u = remaining[Math.min(remaining.length - 1, Math.floor((i * remaining.length) / newDays))];
      label = `יחידה ${UNIT_IDS.indexOf(u.id) + 1}`;
    }
    out.push({ date, label, today: i === 0, exam: i === n });
  }
  return out;
}

function paceStrip() {
  const days = planDays();
  const sec = el('section', { className: 'stack' }, el('h2', null, 'הדרך לבוחן'));
  if (days.length === 0) return sec;
  const list = el('ol', { className: 'days' });
  const weekday = ['א', 'ב', 'ג', 'ד', 'ה', 'ו', 'ש'];
  for (const d of days) {
    const rec = app.state.days[dayKey(d.date.getTime())];
    const cls = d.today ? 'now' : d.exam ? 'exam' : null;
    list.append(
      el(
        'li',
        { className: cls, 'aria-current': d.today ? 'date' : null },
        el('span', { className: 'quiet' }, `יום ${weekday[d.date.getDay()]}`),
        el('strong', null, bdi(`${d.date.getDate()}.${d.date.getMonth() + 1}`)),
        el('span', null, d.label),
        rec && rec.sessions > 0 ? el('span', { className: 'did' }, icon('check'), 'נלמד') : null
      )
    );
  }
  sec.append(
    list,
    el('p', { className: 'quiet' }, 'קצב שהאתר מציע, לא הנחיה של המרצה: יחידה אחר יחידה, ושלושת הימים האחרונים לבחנים ולטעויות.')
  );
  return sec;
}

// Units against the three kinds of question in the quiz. Each cell opens practice on exactly that.
function matrix() {
  const table = el('table', { className: 'matrix' });
  const head = el('tr', null, el('th', { scope: 'col' }, 'יחידה'));
  for (const kind of KINDS) {
    head.append(
      el('th', { scope: 'col' }, KIND_LABEL[kind], el('span', { className: 'quiet' }, bdi(QUIZ_COUNT[kind]), ' בבוחן'))
    );
  }
  table.append(el('thead', null, head));
  const body = el('tbody');
  for (const unit of app.units) {
    const tr = el(
      'tr',
      null,
      el(
        'th',
        { scope: 'row' },
        el('a', { href: `#learn/${unit.id}`, className: 'text-action' }, `${UNIT_IDS.indexOf(unit.id) + 1}. ${unit.title}`)
      )
    );
    for (const kind of KINDS) {
      const st = kindStats(unit, kind);
      if (st.total === 0) {
        tr.append(el('td', null, el('span', { className: 'quiet' }, 'אין')));
        continue;
      }
      tr.append(
        el(
          'td',
          null,
          el(
            'a',
            {
              href: `#practice?unit=${unit.id}&kind=${kind}`,
              className: 'cellbox',
              'aria-label': `${KIND_LABEL[kind]}, ${unit.title}: ${st.known} ידועות מתוך ${st.total}. לתרגול`,
            },
            el('strong', null, bdi(`${st.known}/${st.total}`)),
            meter(st.known, st.total)
          )
        )
      );
    }
    body.append(tr);
  }
  table.append(body);
  return el(
    'section',
    { className: 'stack' },
    el('h2', null, 'החומר מול מבנה הבוחן'),
    el('p', { className: 'quiet' }, 'בכל תא: כמה שאלות ידועות מתוך כמה. לחיצה על תא פותחת תרגול בדיוק עליו.'),
    el('div', { className: 'table-wrap' }, table)
  );
}

// The cell where the largest share of the quiz is still unknown.
function weakestCell() {
  const kindTotals = {};
  for (const kind of KINDS) kindTotals[kind] = app.units.reduce((n, u) => n + kindStats(u, kind).total, 0);
  let best = null;
  for (const unit of app.units) {
    for (const kind of KINDS) {
      const st = kindStats(unit, kind);
      if (st.total === 0 || kindTotals[kind] === 0) continue;
      const gap = QUIZ_COUNT[kind] * (st.total / kindTotals[kind]) * (1 - st.known / st.total);
      if (!best || gap > best.gap) best = { unit, kind, st, gap };
    }
  }
  return best && best.gap > 0 ? best : null;
}

function nextStepPanel() {
  const box = el('section', { className: 'sheet stack' }, el('h2', null, 'הצעד הבא'));
  const cell = weakestCell();
  if (!cell) {
    box.append(el('p', null, 'כל השאלות ידועות. נשארו בחנים וחזרות.'));
  } else {
    box.append(
      el('p', null, el('strong', null, KIND_LABEL[cell.kind]), ' · ', cell.unit.title),
      el('p', { className: 'quiet' }, 'כאן החלק הגדול ביותר של הבוחן שעדיין לא ידוע: ', bdi(cell.st.known), ' מתוך ', bdi(cell.st.total), ' ידועות.')
    );
    const actions = el(
      'div',
      { className: 'actions' },
      el('a', { href: `#practice?unit=${cell.unit.id}&kind=${cell.kind}`, className: 'button primary' }, 'תרגול')
    );
    if (unseenCards(cell.unit).length > 0) {
      actions.append(el('a', { href: `#learn/${cell.unit.id}`, className: 'button' }, 'לקרוא קודם'));
    }
    box.append(actions);
  }
  return box;
}

function flaggedItems() {
  return allItems().filter((it) => it.question.flag);
}

function openNow() {
  const list = el('ul', { className: 'links' });
  const add = (href, label, count) =>
    list.append(el('li', null, el('a', { href }, label), el('span', { className: 'quiet' }, bdi(count))));
  add('#errors', 'מחברת טעויות', openErrors().length);
  add('#session', 'חזרה שהגיע זמנה', allItems().filter((it) => isDue(it.progress)).length);
  const flagged = flaggedItems().length;
  if (flagged > 0) add('#practice?flagged=1', 'נושאים שהמרצה קשר לשאלה', flagged);
  return el('section', { className: 'stack' }, el('h2', null, 'פתוח כרגע'), list);
}

function mockHistory(limit) {
  const sec = el('section', { className: 'stack' }, el('h2', null, 'בחני דמה'));
  if (app.state.mocks.length === 0) {
    sec.append(el('p', { className: 'quiet' }, 'עוד לא נעשה בוחן דמה.'));
    return sec;
  }
  const list = el('ul', { className: 'links' });
  app.state.mocks.slice(0, limit).forEach((m, i) => {
    const kinds = [];
    for (const kind of KINDS) {
      const c = m.byKind && m.byKind[kind];
      if (c && c.asked > 0) kinds.push(`${KIND_LABEL[kind]} ${c.got}/${c.asked}`);
    }
    list.append(
      el(
        'li',
        null,
        el('span', null, bdi(formatDate(m.date)), ' · ', el('strong', null, bdi(`${m.score}/${m.total}`)), el('span', { className: 'quiet line' }, kinds.join(' · '))),
        el('a', { href: `#review/${i}`, className: 'text-action' }, 'סקירה')
      )
    );
  });
  sec.append(list);
  return sec;
}

function unitList() {
  const unitsSec = el('section', null, el('h2', null, 'יחידות הלימוד'));
  if (app.units.length === 0) {
    unitsSec.append(el('p', { className: 'quiet' }, 'לא נמצאו יחידות לימוד זמינות'));
    return unitsSec;
  }
  for (const unit of app.units) {
    const stats = unitStats(unit);
    const row = el('div', { className: 'unit' });
    row.append(el('h3', null, unit.title));
    if (app.state.english && unit.title_en) {
      row.append(englishBlock(unit.title_en));
    }
    row.append(
      el('p', { className: 'meta' }, bdi(unit.cards.length), ' כרטיסיות · ', bdi(unit.questions.length), ' שאלות')
    );

    const stripLabel = `שליטה ביחידה: ${stats.known} ידועות, ${stats.learning} בלמידה, ${stats.missed} שגויות, ${stats.unseen} לא נראו`;
    const strip = el('div', { className: 'strip', role: 'img', 'aria-label': stripLabel });
    for (const q of unit.questions) {
      const box = getProgress(q.id).box;
      let cls = 'cell';
      if (box === 1) cls += ' missed';
      else if (box === 2) cls += ' learning';
      else if (box >= 3) cls += ' known';
      strip.append(el('span', { className: cls }));
    }
    row.append(strip);

    const unitActions = el(
      'div',
      { className: 'actions' },
      el('a', { href: `#learn/${unit.id}`, className: 'text-action' }, 'לקרוא'),
      el('a', { href: `#practice?unit=${unit.id}`, className: 'text-action' }, 'לתרגל')
    );
    if (unseenCards(unit).length < unit.cards.length) {
      unitActions.append(el('a', { href: `#learn/${unit.id}?recall=1`, className: 'text-action' }, 'לשחזר מהזיכרון'));
    }
    if (stats.missed > 0) {
      unitActions.append(el('a', { href: `#practice?unit=${unit.id}&weak=1`, className: 'text-action' }, 'נקודות חלשות'));
    }
    row.append(unitActions);
    unitsSec.append(row);
  }
  unitsSec.append(
    el(
      'div',
      { className: 'legend' },
      el('span', null, el('span', { className: 'cell' }), 'לא נראו'),
      el('span', null, el('span', { className: 'cell missed' }), 'שגויות'),
      el('span', null, el('span', { className: 'cell learning' }), 'בלמידה'),
      el('span', null, el('span', { className: 'cell known' }), 'ידועות')
    )
  );
  if (app.skippedUnits.length > 0) {
    unitsSec.append(el('p', { className: 'quiet' }, 'יחידות שלא נטענו: ', bdi(app.skippedUnits.join(', '))));
  }
  return unitsSec;
}

function quizNote() {
  return el(
    'section',
    { className: 'note stack' },
    el('h2', null, 'מה בבוחן'),
    el(
      'p',
      null,
      bdi(16),
      ' שאלות רב-ברירה, ',
      bdi(10),
      ' על חומר שנלמד בכיתה ומופיע במצגות או בקריאה, ',
      bdi(2),
      ' על חומר הקריאה בלבד, ',
      bdi(4),
      ' על חומר שנדון בכיתה.'
    ),
    el('p', null, 'האתר מכסה מצגות, קריאת חובה ושאלות על דברי המרצה בהקלטות השיעורים (מתמלול אוטומטי של ההקלטות).')
  );
}

// Shown until it is closed once: what the site is, where progress lives, and that it is not official.
function introNote() {
  if (app.state.intro) return null;
  const box = el(
    'section',
    { className: 'sheet stack' },
    el('h2', null, 'על האתר'),
    el(
      'p',
      null,
      'אתר תרגול לבוחן בקורס יסודות הביטחון הלאומי בישראל, ',
      bdi('15.12'),
      ': כרטיסיות על החומר, שאלות רב-ברירה ובוחן דמה, בלשון המצגות והשיעורים.'
    ),
    el('p', null, 'ההתקדמות נשמרת רק בדפדפן הזה, במכשיר הזה. היא לא עוברת למכשיר אחר.'),
    el('p', null, UNOFFICIAL),
    el(
      'div',
      { className: 'actions' },
      el(
        'button',
        {
          type: 'button',
          className: 'button',
          onClick: () => {
            app.state.intro = true;
            saveState();
            box.remove();
          },
        },
        'סגירה'
      )
    )
  );
  return box;
}

function renderHome(focusMain) {
  const root = el(
    'div',
    { className: 'wide-screen home' },
    el('div', null, el('h1', null, 'מה לומדים היום'), progressLine()),
    introNote(),
    el('div', { className: 'two' }, sessionCard(), el('aside', { className: 'stack' }, nextStepPanel(), openNow())),
    paceStrip(),
    el('p', { className: 'quiet unofficial' }, UNOFFICIAL)
  );
  renderScreen(root, focusMain);
}

// --- #material: the map against the quiz, then every unit ---

function renderMaterial(focusMain) {
  renderScreen(el('div', { className: 'wide-screen' }, el('h1', null, 'החומר'), matrix(), unitList()), focusMain);
}

// --- #episodes: the video series. #episodes/4 plays episode 4 ---

let episodesLoading = null;

function loadEpisodes() {
  if (!episodesLoading) {
    episodesLoading = fetchContent('content/episodes.json', takeAccessKey()).then((data) =>
      data && Array.isArray(data.episodes) ? data.episodes : []
    );
  }
  return episodesLoading;
}

function clock(seconds) {
  return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;
}

// A video of the hosted copy: 12 bytes of iv, then AES-GCM ciphertext. Returns an address the player can use.
async function openMedia(path, accessKey, onProgress, signal) {
  const res = await fetch(path, { signal });
  if (!res.ok) throw new Error('missing');
  const total = Number(res.headers.get('content-length')) || 0;
  const reader = res.body.getReader();
  const chunks = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    got += value.length;
    if (total) onProgress(Math.min(99, Math.floor((got / total) * 100)));
  }
  const data = new Uint8Array(got);
  let at = 0;
  for (const c of chunks) {
    data.set(c, at);
    at += c.length;
  }
  const key = await window.crypto.subtle.importKey('raw', fromBase64(accessKey), 'AES-GCM', false, ['decrypt']);
  const plain = await window.crypto.subtle.decrypt({ name: 'AES-GCM', iv: data.subarray(0, 12) }, key, data.subarray(12));
  return URL.createObjectURL(new Blob([plain], { type: 'video/mp4' }));
}

function reelCard(e) {
  const seen = app.state.episodes[e.n] || {};
  const part = !seen.done && seen.t > 5 ? Math.min(100, Math.round((seen.t / e.seconds) * 100)) : 0;
  return el(
    'li',
    null,
    el(
      'a',
      { className: 'reel', href: `#episodes/${e.n}` },
      el(
        'span',
        { className: 'cover' },
        el('img', { src: e.poster, alt: '', width: 540, height: 960, loading: 'lazy' }),
        el('span', { className: 'badge' }, icon('play'), bdi(clock(e.seconds))),
        seen.done ? el('span', { className: 'badge seen' }, icon('check'), 'נצפה') : null,
        part ? el('span', { className: 'bar' }, el('span', { style: `inline-size: ${part}%` })) : null
      ),
      el('strong', null, 'פרק ', bdi(e.n), ': ', e.title),
      el('span', { className: 'quiet small' }, e.chapters.join(' · '))
    )
  );
}

function renderEpisode(episodes, e, focusMain) {
  const at = episodes.indexOf(e);
  const prev = episodes[at - 1];
  const next = episodes[at + 1];
  const saved = app.state.episodes[e.n] || {};
  const status = el('p', { className: 'quiet', role: 'status' });
  const video = el('video', { controls: true, playsinline: true, preload: 'metadata', poster: e.poster });
  const nextLink = next
    ? el('a', { className: 'button', href: `#episodes/${next.n}` }, 'פרק ', bdi(next.n), ': ', next.title, icon('arrow', false))
    : null;
  const root = el(
    'div',
    { className: 'player' },
    el('a', { className: 'text-action', href: '#episodes' }, icon('arrow', true), 'כל הפרקים'),
    el('div', { className: 'stage' }, video),
    status,
    el('h1', null, 'פרק ', bdi(e.n), ': ', e.title),
    el('p', { className: 'quiet' }, e.chapters.join(' · ')),
    el(
      'div',
      { className: 'between' },
      prev ? el('a', { className: 'text-action', href: `#episodes/${prev.n}` }, icon('arrow', true), 'הפרק הקודם') : el('span'),
      nextLink
    )
  );

  let shown = saved.t || 0;
  video.addEventListener('loadedmetadata', () => {
    if (!saved.done && saved.t > 5 && saved.t < video.duration - 5) video.currentTime = saved.t;
  });
  video.addEventListener('timeupdate', () => {
    if (Math.abs(video.currentTime - shown) < 5) return;
    shown = video.currentTime;
    app.state.episodes[e.n] = { ...app.state.episodes[e.n], t: Math.floor(shown) };
    saveState();
  });
  video.addEventListener('ended', () => {
    app.state.episodes[e.n] = { t: 0, done: true };
    saveState();
    if (nextLink) nextLink.classList.add('primary');
  });

  renderScreen(root, focusMain);
  const stop = new AbortController();
  let address = null;
  app.cleanup = () => {
    stop.abort();
    video.pause();
    video.removeAttribute('src');
    video.load();
    if (address) URL.revokeObjectURL(address);
  };
  const start = (src) => {
    video.src = src;
    // A phone may refuse to start with sound after the wait; the play button of the player then starts it.
    video.play().catch(() => {});
  };
  if (!e.locked) {
    start(e.video);
    return;
  }
  status.textContent = 'מוריד את הפרק…';
  openMedia(e.video, takeAccessKey(), (pct) => {
    status.textContent = `מוריד את הפרק: ${pct}%`;
  }, stop.signal)
    .then((src) => {
      address = src;
      status.textContent = '';
      start(src);
    })
    .catch((err) => {
      if (err.name !== 'AbortError') status.textContent = 'הפרק לא נטען. בדקו את החיבור ונסו שוב.';
    });
}

async function renderEpisodes(arg, focusMain) {
  if (!episodesLoading) renderScreen(el('p', null, 'טוען את הפרקים…'), focusMain);
  const episodes = await loadEpisodes();
  const route = parseRoute();
  if (route.name !== 'episodes' || route.arg !== arg) return; // the reader moved on while the list loaded
  const one = episodes.find((e) => String(e.n) === arg);
  if (one) {
    renderEpisode(episodes, one, focusMain);
    return;
  }
  const minutes = Math.round(episodes.reduce((sum, e) => sum + e.seconds, 0) / 60);
  const root = el(
    'div',
    { className: 'wide-screen' },
    el('h1', null, 'הסדרה'),
    episodes.length
      ? el('p', { className: 'progress' }, bdi(episodes.length), ' פרקים, ', bdi(minutes), ' דקות יחד. בכל פרק שלושה חלקים, סיכום ושתי שאלות.')
      : el('p', { className: 'progress' }, 'הפרקים עוד לא עלו.'),
    el('ul', { className: 'reels' }, episodes.map(reelCard)),
    el('p', { className: 'quiet unofficial' }, 'הפרקים נכתבו מכרטיסי הלימוד שבאתר. הקריינות ממוחשבת, ולכן ייתכנו שגיאות הגייה.')
  );
  renderScreen(root, focusMain);
}

// --- #lecturer: how the lecturer words things ---

function quoteBlock(q) {
  const hebrew = /[א-ת]/.test(q.text);
  return el(
    'figure',
    { className: 'quote' },
    el('figcaption', null, QUOTE_LABEL[q.kind] || 'ציטוט'),
    el('blockquote', hebrew ? null : { dir: 'ltr', lang: 'en' }, q.text),
    q.src ? el('p', { className: 'source' }, q.src) : null
  );
}

function pairsTable(pairs, heads) {
  const body = el('tbody');
  for (const [a, b] of pairs) body.append(el('tr', null, el('td', null, a), el('td', null, b)));
  return el(
    'div',
    { className: 'table-wrap' },
    el(
      'table',
      { className: 'pairs' },
      el('thead', null, el('tr', null, el('th', { scope: 'col' }, heads[0]), el('th', { scope: 'col' }, heads[1]))),
      body
    )
  );
}

function renderLecturer(focusMain) {
  const page = app.lecturer;
  const root = el('div', { className: 'stack lect' });
  if (!page) {
    root.append(el('h1', null, 'איך המרצה מנסח'), el('p', null, 'הדף לא נטען.'));
    renderScreen(root, focusMain);
    return;
  }
  const toc = el('nav', { className: 'toc', 'aria-label': 'בדף הזה' });
  root.append(el('h1', null, page.title), el('p', null, page.lead), el('p', { className: 'quiet' }, page.note), toc);

  for (const s of page.sections) {
    const heading = el('h2', { tabindex: '-1' }, s.title);
    const sec = el('section', { className: 'stack' }, heading);
    toc.append(
      el(
        'button',
        {
          type: 'button',
          className: 'text-action',
          onClick: () => {
            heading.scrollIntoView({ block: 'start' });
            heading.focus({ preventScroll: true });
          },
        },
        s.title
      )
    );
    if (s.lead) sec.append(el('p', { className: 'quiet' }, s.lead));
    if (Array.isArray(s.pairs)) sec.append(pairsTable(s.pairs, s.pair_heads || ['במצגת', 'בשיעור']));
    for (const item of s.items || []) {
      const box = el('div', { className: 'item stack' });
      if (item.text) box.append(el('p', null, item.text));
      for (const q of item.quotes || []) box.append(quoteBlock(q));
      sec.append(box);
    }
    if (s.practice) {
      const count = flaggedItems().length;
      if (count > 0) {
        sec.append(
          el(
            'div',
            { className: 'actions' },
            el('a', { href: '#practice?flagged=1', className: 'button primary' }, 'תרגול ', bdi(count), ' השאלות על הנושאים האלה')
          )
        );
      }
    }
    root.append(sec);
  }
  root.append(el('p', { className: 'quiet unofficial' }, UNOFFICIAL));
  renderScreen(root, focusMain);
}

// --- #learn/<unit> ---

function renderLearn(unitId, cardId, recallMode, focusMain) {
  const unit = app.unitById.get(unitId);
  if (!unit || unit.cards.length === 0) {
    const empty = el(
      'div',
      { className: 'stack' },
      el('p', null, 'היחידה לא נמצאה'),
      el('a', { href: '#material', className: 'button' }, 'כל היחידות')
    );
    renderScreen(empty, focusMain);
    return;
  }

  if (recallMode) {
    // Recall from memory: only cards that were read before.
    const cards = unit.cards.filter((c) => getCard(c.id).seen > 0);
    const screen = el(
      'div',
      { className: 'stack' },
      el('div', { className: 'between' }, el('h1', null, 'שחזור מהזיכרון'), el('a', { href: '#material', className: 'text-action' }, 'כל היחידות'))
    );
    const host = el('div', { className: 'stack' });
    screen.append(host);
    if (cards.length === 0) {
      host.append(el('p', null, 'עוד לא נקראו כרטיסיות ביחידה הזו.'), el('a', { href: `#learn/${unit.id}`, className: 'button primary' }, 'לקרוא את היחידה'));
    } else {
      cardRound(host, unit, cards, {
        recall: true,
        onDone: () => {
          host.textContent = '';
          host.append(
            el('p', null, 'עברת על כל הכרטיסיות שנקראו ביחידה.'),
            el('div', { className: 'actions' }, el('a', { href: `#practice?unit=${unit.id}`, className: 'button primary' }, 'לתרגל את היחידה'), el('a', { href: '#home', className: 'button' }, 'חזרה להיום'))
          );
        },
      });
    }
    renderScreen(screen, focusMain);
    return;
  }

  let index = 0;
  if (cardId) {
    const found = unit.cards.findIndex((c) => c.id === cardId);
    if (found >= 0) index = found;
  }

  const root = el('div', { className: 'stack' });
  const header = el(
    'div',
    { className: 'between' },
    el('h1', null, unit.title),
    el('a', { href: '#material', className: 'text-action' }, 'כל היחידות')
  );
  root.append(header);

  const go = (i) => {
    index = i;
    drawCard();
    window.scrollTo(0, 0);
  };
  // Two sets of the same numbers: the floating pill on wide screens, a plain row under the title on phones.
  const makeChips = () => unit.cards.map((card, i) =>
    el('button', { type: 'button', title: card.title, 'aria-label': `כרטיסייה ${i + 1}: ${card.title}`, onClick: () => go(i) }, bdi(i + 1))
  );
  const chips = makeChips();
  const rowChips = makeChips();
  root.append(el('nav', { className: 'cardrow', 'aria-label': 'כרטיסיות היחידה' }, ...rowChips));

  const cardHost = el('div');
  const navHost = el('div', { className: 'between' });
  const afterHost = el('div', { className: 'actions' });
  root.append(cardHost, navHost, afterHost);

  function drawCard() {
    const card = unit.cards[index];
    if (getCard(card.id).seen === 0) recordCard(card.id, null);
    cardHost.textContent = '';
    navHost.textContent = '';
    afterHost.textContent = '';

    cardHost.append(el('article', { className: 'sheet stack' }, el('h2', null, card.title), cardBody(card)));
    [chips, rowChips].forEach((set) => {
      set.forEach((chip, i) => {
        if (i === index) chip.setAttribute('aria-current', 'true');
        else chip.removeAttribute('aria-current');
      });
      if (set[index].isConnected) set[index].scrollIntoView({ block: 'nearest', inline: 'center' });
    });

    const prevBtn = el(
      'button',
      {
        type: 'button',
        disabled: index === 0,
        onClick: () => {
          if (index > 0) go(index - 1);
        },
      },
      icon('arrow', true),
      'הקודם'
    );

    const pos = el('span', { className: 'quiet' }, bdi(`${index + 1} / ${unit.cards.length}`));

    const nextBtn = el(
      'button',
      {
        type: 'button',
        disabled: index === unit.cards.length - 1,
        onClick: () => {
          if (index < unit.cards.length - 1) go(index + 1);
        },
      },
      'הבא',
      icon('arrow', false)
    );

    navHost.append(prevBtn, pos, nextBtn);

    if (index === unit.cards.length - 1) {
      afterHost.append(
        el('a', { href: `#practice?unit=${unit.id}`, className: 'button primary' }, 'לתרגל את היחידה')
      );
    }
  }

  const onKeyDown = (e) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key === 'ArrowRight' && index > 0) {
      e.preventDefault();
      go(index - 1);
    } else if (e.key === 'ArrowLeft' && index < unit.cards.length - 1) {
      e.preventDefault();
      go(index + 1);
    }
  };

  drawCard();
  renderScreen(root, focusMain, chips);
  chips[index].scrollIntoView({ block: 'nearest', inline: 'center' });
  rowChips[index].scrollIntoView({ block: 'nearest', inline: 'center' });
  window.addEventListener('keydown', onKeyDown);
  app.cleanup = () => window.removeEventListener('keydown', onKeyDown);
}

// --- Shared study pieces ---

function meter(done, total) {
  const fill = el('span');
  fill.style.inlineSize = `${total > 0 ? Math.round((done / total) * 100) : 0}%`;
  return el('div', { className: 'bar', 'aria-hidden': 'true' }, fill);
}

// The lecturer's or the reading's own words first, then our summary, marked as ours.
function cardBody(card) {
  const ul = el('ul');
  for (const pt of card.points) ul.append(el('li', null, pt));
  const box = el('div', { className: 'stack' });
  const quotes = Array.isArray(card.quotes) ? card.quotes : [];
  for (const q of quotes) box.append(quoteBlock(q));
  if (quotes.some((q) => q.kind === 'class')) {
    box.append(el('p', { className: 'quiet small' }, 'הציטוט מהשיעור לקוח מתמלול אוטומטי של ההקלטה, אחרי ניקוי. מילה בסוגריים מרובעים היא שלנו.'));
  }
  if (quotes.length > 0) box.append(el('p', { className: 'ours' }, 'הסיכום שלנו'));
  box.append(ul);
  if (card.src) box.append(el('p', { className: 'source' }, 'מקור: ', card.src));
  renderEnglishToggleable(box, card.en);
  return box;
}

// The card a question belongs to, opened in place so the round is not left.
function cardPeek(unit, cardId) {
  const card = unit.cards.find((c) => c.id === cardId);
  if (!card) return [];
  const box = el('div', { className: 'peek stack', hidden: true }, el('strong', null, card.title), cardBody(card));
  const btn = el(
    'button',
    {
      type: 'button',
      className: 'text-action',
      'aria-expanded': 'false',
      onClick: () => {
        box.hidden = !box.hidden;
        btn.setAttribute('aria-expanded', String(!box.hidden));
      },
    },
    icon('book'),
    'הכרטיסייה של השאלה'
  );
  return [el('div', null, btn), box];
}

function flagLine(question) {
  return question.flag ? el('p', { className: 'flagline' }, icon('flag'), el('span', null, question.flag)) : null;
}

function missedList(missed) {
  const sec = el('section', { className: 'stack' }, el('h2', null, 'שאלות שטעית בהן'));
  for (const m of missed) {
    const item = el('div', { className: 'review-item stack' });
    item.append(el('h3', null, m.question.q));
    item.append(el('p', null, 'התשובה שלך: ', m.chosenText));
    item.append(el('p', null, el('strong', null, 'התשובה הנכונה: '), m.correctText));
    if (m.question.why) item.append(el('p', null, m.question.why));
    if (m.question.flag) item.append(flagLine(m.question));
    if (m.question.src) item.append(el('p', { className: 'source' }, 'מקור: ', m.question.src));
    renderEnglishToggleable(item, m.question.why_en);
    sec.append(item);
  }
  return sec;
}

// One round of questions with feedback after each answer.
// Calls onDone({ right, total, missed }) and returns a function that removes its key handler.
function questionRound(host, items, { onDone }) {
  let idx = 0;
  let rightCount = 0;
  let answered = false;
  const missed = [];
  let currentShuffle = null;
  let optionButtons = [];
  let nextBtnRef = null;

  function drawQuestion() {
    host.textContent = '';
    answered = false;
    optionButtons = [];
    nextBtnRef = null;

    if (idx >= items.length) {
      onDone({ right: rightCount, total: items.length, missed });
      return;
    }

    const { unit, question } = items[idx];
    currentShuffle = shuffleOptionIndices(question.opts.length, question.a, Boolean(question.lock_last));

    host.append(
      el(
        'div',
        { className: 'between' },
        el('span', { className: 'quiet' }, `${unit.title} · ${question.topic || ''}`),
        el('span', { className: 'quiet' }, 'שאלה ', bdi(idx + 1), ' מתוך ', bdi(items.length))
      ),
      meter(idx, items.length),
      el('p', { className: 'question' }, question.q)
    );

    const optionsWrap = el('div', { className: 'options' });
    const feedbackHost = el('div', { 'aria-live': 'polite' });

    currentShuffle.order.forEach((origIdx, dispIdx) => {
      const btn = el(
        'button',
        {
          type: 'button',
          className: 'option',
          onClick: () => chooseOption(dispIdx),
        },
        el('span', { className: 'letter' }, LETTERS[dispIdx]),
        el('span', null, question.opts[origIdx])
      );
      optionButtons.push(btn);
      optionsWrap.append(btn);
    });

    function chooseOption(dispIdx) {
      if (answered) return;
      answered = true;
      const isCorrect = dispIdx === currentShuffle.correctDisplayIdx;
      if (isCorrect) rightCount += 1;
      else {
        missed.push({
          unit,
          question,
          chosenText: question.opts[currentShuffle.order[dispIdx]],
          correctText: question.opts[question.a],
        });
      }
      recordAnswer(question.id, isCorrect);

      optionButtons.forEach((btn, i) => {
        btn.disabled = true;
        if (i === dispIdx) btn.classList.add('chosen');
        if (i === currentShuffle.correctDisplayIdx) {
          btn.classList.add('correct');
          btn.append(el('span', { className: 'status' }, icon('check'), 'נכון'));
        } else if (i === dispIdx && !isCorrect) {
          btn.classList.add('wrong');
          btn.append(el('span', { className: 'status' }, icon('x'), 'לא נכון'));
        }
      });

      const fb = el('div', { className: 'feedback stack' });
      if (question.why) fb.append(el('p', null, question.why));
      if (question.flag) fb.append(flagLine(question));
      if (question.src) fb.append(el('p', { className: 'source' }, 'מקור: ', question.src));
      renderEnglishToggleable(fb, question.why_en);
      if (question.card) fb.append(...cardPeek(unit, question.card));
      if (!isCorrect) {
        fb.append(el('p', { className: 'quiet' }, 'השאלה נכנסה למחברת הטעויות ותחזור עוד היום.'));
      }

      const nextBtn = el(
        'button',
        {
          type: 'button',
          className: 'button primary',
          onClick: () => {
            idx += 1;
            drawQuestion();
          },
        },
        idx === items.length - 1 ? 'סיום' : 'הבא'
      );
      nextBtnRef = nextBtn;
      const actions = el('div', { className: 'actions' }, nextBtn);
      if (isCorrect) {
        const guess = el(
          'button',
          {
            type: 'button',
            className: 'text-action',
            onClick: () => {
              markGuessed(question.id);
              guess.replaceWith(el('span', { className: 'quiet' }, 'נרשם. השאלה תחזור מחר.'));
            },
          },
          'ניחשתי'
        );
        actions.append(guess);
      }
      fb.append(actions);
      feedbackHost.append(fb);
      nextBtn.focus({ preventScroll: true });
    }

    host.append(optionsWrap, feedbackHost);
  }

  const onKeyDown = (e) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    if (!answered && ['1', '2', '3', '4'].includes(e.key)) {
      const idxChoice = Number(e.key) - 1;
      if (optionButtons[idxChoice]) {
        e.preventDefault();
        optionButtons[idxChoice].click();
      }
    } else if (answered && e.key === 'Enter' && nextBtnRef) {
      e.preventDefault();
      nextBtnRef.click();
    }
  };

  window.addEventListener('keydown', onKeyDown);
  drawQuestion();
  return () => window.removeEventListener('keydown', onKeyDown);
}

// Cards one by one. A card read before is hidden first: recall it, then check and rate.
function cardRound(host, unit, cards, { onDone, recall }) {
  let i = 0;

  function draw() {
    host.textContent = '';
    if (i >= cards.length) {
      onDone();
      return;
    }
    const card = cards[i];
    const hideFirst = recall && getCard(card.id).seen > 0;

    host.append(
      el(
        'div',
        { className: 'between' },
        el('span', { className: 'quiet' }, unit.title),
        el('span', { className: 'quiet' }, 'כרטיסייה ', bdi(i + 1), ' מתוך ', bdi(cards.length))
      ),
      meter(i, cards.length)
    );

    const sheet = el('article', { className: 'sheet stack' }, el('h2', null, card.title));
    const body = el('div', { className: 'stack' });
    const actions = el('div', { className: 'actions' });
    sheet.append(body, actions);

    const go = (rating) => {
      recordCard(card.id, rating);
      i += 1;
      draw();
    };
    const rateBtn = (text, rating, primary) =>
      el('button', { type: 'button', className: primary ? 'button primary' : 'button', onClick: () => go(rating) }, text);

    function showPoints(askRating) {
      body.textContent = '';
      actions.textContent = '';
      body.append(cardBody(card));
      if (askRating) {
        actions.append(
          el('span', { className: 'quiet' }, 'כמה מזה זכרת?'),
          rateBtn('הכול', 2, true),
          rateBtn('חלק', 1, false),
          rateBtn('כמעט כלום', 0, false)
        );
      } else {
        actions.append(rateBtn(i === cards.length - 1 ? 'לשאלות' : 'הלאה', null, true));
      }
    }

    if (hideFirst) {
      body.append(el('p', null, 'לפני שמגלים: אמרו בקול או כתבו את הנקודות העיקריות של הכרטיסייה.'));
      actions.append(
        el('button', { type: 'button', className: 'button primary', onClick: () => showPoints(true) }, 'הצגת הנקודות')
      );
    } else {
      showPoints(false);
    }
    host.append(sheet);
    const first = actions.querySelector('button');
    if (first) first.focus({ preventScroll: true });
  }

  draw();
  return () => {};
}

// --- #practice ---

function selectPracticeQuestions(unitId, weakOnly, kind, flagged) {
  if (flagged) return shuffle(flaggedItems());
  let pool = [];
  const sourceUnits = unitId ? (app.unitById.has(unitId) ? [app.unitById.get(unitId)] : []) : app.units;
  for (const unit of sourceUnits) {
    for (const q of unit.questions) {
      const p = getProgress(q.id);
      if (weakOnly && p.box !== 1) continue;
      if (kind && q.kind !== kind) continue;
      pool.push({ unit, question: q, progress: p });
    }
  }

  if (weakOnly) {
    return shuffle(pool).slice(0, 10);
  }

  const box1 = shuffle(pool.filter((item) => item.progress.box === 1));
  const box0 = shuffle(pool.filter((item) => item.progress.box === 0));
  const rest = shuffle(pool.filter((item) => item.progress.box >= 2)).sort((a, b) => {
    if (a.progress.box !== b.progress.box) return a.progress.box - b.progress.box;
    return a.progress.last - b.progress.last;
  });

  return [...box1, ...box0, ...rest].slice(0, 10);
}

function renderPractice(unitId, weakOnly, kind, flagged, focusMain) {
  const kindFilter = KINDS.includes(kind) ? kind : null;
  const items = selectPracticeQuestions(unitId, weakOnly, kindFilter, flagged);
  if (items.length === 0) {
    const empty = el(
      'div',
      { className: 'stack' },
      el('p', null, weakOnly ? 'אין שאלות במחברת הטעויות כרגע' : 'אין שאלות זמינות לתרגול'),
      el('a', { href: '#home', className: 'button' }, 'חזרה להיום')
    );
    renderScreen(empty, focusMain);
    return;
  }

  const host = el('div', { className: 'stack' });
  const root = el(
    'div',
    { className: 'stack' },
    flagged ? el('p', { className: 'quiet' }, 'שאלות על נושאים שהמרצה קשר לשאלה. מה שהוא אמר מופיע אחרי כל תשובה.') : null,
    host
  );
  const stop = questionRound(host, items, {
    onDone: ({ right, total, missed }) => {
      host.textContent = '';
      host.append(el('h1', null, 'סיכום תרגול'), el('p', { className: 'score' }, bdi(`${right} מתוך ${total}`)));
      if (missed.length > 0) host.append(missedList(missed));
      host.append(
        el(
          'section',
          { className: 'actions' },
          el(
            'button',
            {
              type: 'button',
              className: 'button primary',
              onClick: () => renderPractice(unitId, weakOnly, kindFilter, flagged, true),
            },
            'סבב נוסף'
          ),
          el('a', { href: '#home', className: 'button' }, 'חזרה להיום')
        )
      );
    },
  });
  renderScreen(root, focusMain);
  app.cleanup = stop;
}

// --- #session: the guided daily session ---

function allItems() {
  const out = [];
  for (const unit of app.units) {
    for (const q of unit.questions) out.push({ unit, question: q, progress: getProgress(q.id) });
  }
  return out;
}

function unseenCards(unit) {
  return unit.cards.filter((c) => getCard(c.id).seen === 0);
}

function daysToExam() {
  const exam = new Date(EXAM_YEAR, EXAM_MONTH, EXAM_DAY).getTime();
  return Math.round((exam - startOfDay(Date.now())) / DAY_MS);
}

// New cards per session: enough to finish the material three days before the quiz.
function cardsPerSession() {
  const left = app.units.reduce((n, u) => n + unseenCards(u).length, 0);
  const days = Math.max(1, daysToExam() - 3);
  return Math.max(4, Math.min(10, Math.ceil(left / days)));
}

function buildSession() {
  const all = allItems();
  const taken = new Set();
  const take = (list) => {
    list.forEach((it) => taken.add(it.question.id));
    return list;
  };

  // 1. Review: cards to recall from memory, then questions that are due.
  const recall = [];
  for (const unit of app.units) {
    for (const card of unit.cards) {
      if (cardDue(card.id)) recall.push({ unit, card, state: getCard(card.id) });
    }
  }
  recall.sort((a, b) => (a.state.rating ?? 1) - (b.state.rating ?? 1) || a.state.last - b.state.last);
  const recallCards = recall.slice(0, 3);

  const due = take(
    all
      .filter((it) => isDue(it.progress))
      .sort((a, b) => a.progress.box - b.progress.box || a.progress.last - b.progress.last)
      .slice(0, 12)
  );

  // 2. New material: the next unit with unread cards, in chunks of up to 5 cards,
  //    each chunk followed at once by its questions.
  const unit = app.units.find((u) => unseenCards(u).length > 0) || null;
  const chunks = [];
  if (unit) {
    const cards = unseenCards(unit).slice(0, cardsPerSession());
    for (let i = 0; i < cards.length; i += 5) {
      const part = cards.slice(i, i + 5);
      const ids = new Set(part.map((c) => c.id));
      const qs = take(
        shuffle(all.filter((it) => it.unit === unit && ids.has(it.question.card) && it.progress.box === 0)).slice(0, 6)
      );
      chunks.push({ unit, cards: part, questions: qs });
    }
  }

  // 3. Mix: questions from every unit already started, across the three kinds of the quiz.
  const started = new Set(app.units.filter((u) => u === unit || unseenCards(u).length < u.cards.length).map((u) => u.id));
  const pool = all.filter((it) => !taken.has(it.question.id) && started.has(it.unit.id));
  const fresh = shuffle(pool.filter((it) => it.progress.box === 0)).sort(
    (a, b) => Number(Boolean(a.question.card)) - Number(Boolean(b.question.card))
  );
  const older = pool.filter((it) => it.progress.box >= 2).sort((a, b) => a.progress.last - b.progress.last);
  let mix = [...fresh.slice(0, 3), ...older.slice(0, 3)];
  if (mix.length < 6) {
    const have = new Set(mix.map((it) => it.question.id));
    mix = mix.concat([...fresh.slice(3), ...older.slice(3)].filter((it) => !have.has(it.question.id)).slice(0, 6 - mix.length));
  }
  if (!unit && mix.length < 6) {
    const have = new Set(mix.map((it) => it.question.id));
    mix = mix.concat(shuffle(all.filter((it) => !taken.has(it.question.id) && !have.has(it.question.id))).slice(0, 6 - mix.length));
  }
  mix = shuffle(mix);

  const cardCount = recallCards.length + chunks.reduce((n, c) => n + c.cards.length, 0);
  const questionCount = due.length + chunks.reduce((n, c) => n + c.questions.length, 0) + mix.length;
  return {
    recallCards,
    due,
    unit,
    chunks,
    mix,
    cardCount,
    questionCount,
    minutes: Math.max(5, Math.round((cardCount + questionCount * 0.75) / 5) * 5),
  };
}

const PHASES = [
  { id: 'review', name: 'חזרה', why: 'קודם שולפים מהזיכרון את מה שכבר נלמד. מה שנשלף שוב ושוב נשאר.' },
  { id: 'new', name: 'חומר חדש', why: 'קוראים כמה כרטיסיות ועונים מיד על שאלות עליהן, כל עוד החומר טרי.' },
  { id: 'mix', name: 'ערבוב', why: 'שאלות מכמה יחידות יחד, כמו בבוחן: צריך לזהות לבד מאיזה נושא השאלה.' },
];

function renderSession(focusMain) {
  const plan = buildSession();
  const steps = [];
  if (plan.recallCards.length > 0) {
    const byUnit = new Map();
    for (const rc of plan.recallCards) {
      if (!byUnit.has(rc.unit)) byUnit.set(rc.unit, []);
      byUnit.get(rc.unit).push(rc.card);
    }
    for (const [unit, cards] of byUnit) steps.push({ phase: 'review', type: 'cards', unit, cards });
  }
  if (plan.due.length > 0) steps.push({ phase: 'review', type: 'questions', items: plan.due });
  for (const chunk of plan.chunks) {
    steps.push({ phase: 'new', type: 'cards', unit: chunk.unit, cards: chunk.cards });
    if (chunk.questions.length > 0) steps.push({ phase: 'new', type: 'questions', items: chunk.questions });
  }
  if (plan.mix.length > 0) steps.push({ phase: 'mix', type: 'questions', items: plan.mix });

  const root = el('div', { className: 'stack' });
  if (steps.length === 0) {
    root.append(
      el('h1', null, 'אין מה ללמוד כרגע'),
      el('p', null, 'כל החומר נקרא ואין שאלות שהגיע זמנן. זה זמן טוב לבוחן דמה.'),
      el(
        'div',
        { className: 'actions' },
        el('a', { href: '#mock', className: 'button primary' }, 'בוחן דמה'),
        el('a', { href: '#home', className: 'button' }, 'חזרה להיום')
      )
    );
    renderScreen(root, focusMain);
    return;
  }

  const phasesInPlan = PHASES.filter((ph) => steps.some((s) => s.phase === ph.id));
  const stepper = el('ol', { className: 'stepper' });
  const whyLine = el('p', { className: 'quiet' });
  const host = el('div', { className: 'stack' });
  root.append(
    el('h1', null, 'המפגש של היום'),
    stepper,
    whyLine,
    host
  );

  let stepIdx = 0;
  let stop = null;
  let right = 0;
  let total = 0;
  const missed = [];

  function drawStepper(phaseId) {
    stepper.textContent = '';
    const at = phasesInPlan.findIndex((ph) => ph.id === phaseId);
    phasesInPlan.forEach((ph, i) => {
      const state = phaseId === null || i < at ? 'done' : i === at ? 'now' : '';
      stepper.append(
        el(
          'li',
          { className: state, 'aria-current': state === 'now' ? 'step' : null },
          el('span', { className: 'num' }, state === 'done' ? icon('check') : bdi(i + 1)),
          ph.name
        )
      );
    });
  }

  function runStep() {
    if (stop) stop();
    stop = null;
    if (stepIdx >= steps.length) {
      finish();
      return;
    }
    const step = steps[stepIdx];
    drawStepper(step.phase);
    whyLine.textContent = PHASES.find((ph) => ph.id === step.phase).why;
    window.scrollTo(0, 0);
    const next = () => {
      stepIdx += 1;
      runStep();
    };
    if (step.type === 'cards') {
      stop = cardRound(host, step.unit, step.cards, { onDone: next, recall: step.phase === 'review' });
    } else {
      stop = questionRound(host, step.items, {
        onDone: (res) => {
          right += res.right;
          total += res.total;
          missed.push(...res.missed);
          next();
        },
      });
    }
  }

  function finish() {
    todayRecord().sessions += 1;
    saveState();
    drawStepper(null);
    whyLine.textContent = '';
    host.textContent = '';
    const tomorrow = startOfDay(Date.now()) + DAY_MS;
    const dueTomorrow = allItems().filter((it) => isDue(it.progress, tomorrow)).length;
    host.append(el('h2', null, 'המפגש הושלם'));
    if (total > 0) host.append(el('p', { className: 'score' }, bdi(`${right} מתוך ${total}`)));
    host.append(
      el('p', null, 'מחר יחכו לחזרה ', bdi(dueTomorrow), ' שאלות. חזרה ביום אחר מועילה יותר מעוד סבב היום.')
    );
    if (missed.length > 0) host.append(missedList(missed));
    host.append(
      el(
        'section',
        { className: 'actions' },
        el('a', { href: '#home', className: 'button primary' }, 'חזרה להיום'),
        el('button', { type: 'button', className: 'button', onClick: () => renderSession(true) }, 'מפגש נוסף')
      )
    );
  }

  renderScreen(root, focusMain);
  app.cleanup = () => {
    if (stop) stop();
  };
  runStep();
}

// --- #errors: the error notebook ---

function openErrors() {
  return allItems().filter((it) => it.progress.box === 1);
}

function renderErrors(focusMain) {
  const items = openErrors();
  const root = el('div', { className: 'stack' });
  root.append(el('h1', null, 'מחברת טעויות'));
  if (items.length === 0) {
    root.append(
      el('p', null, 'אין טעויות פתוחות.'),
      el('p', { className: 'quiet' }, 'שאלה נכנסת לכאן כשעונים עליה לא נכון, ויוצאת אחרי תשובה נכונה. היא חוזרת שוב למחרת כדי לוודא שנשארה.')
    );
    renderScreen(root, focusMain);
    return;
  }
  root.append(
    el('p', null, bdi(items.length), ' טעויות פתוחות. קוראים את ההסבר, ואז עונים שוב בלי לחזור אליו.'),
    el('div', { className: 'actions' }, el('a', { href: '#practice?weak=1', className: 'button primary' }, 'לענות עליהן שוב'))
  );
  for (const unit of app.units) {
    const mine = items.filter((it) => it.unit === unit);
    if (mine.length === 0) continue;
    const sec = el('section', { className: 'stack' }, el('h2', null, unit.title));
    for (const { question } of mine) {
      const item = el('div', { className: 'review-item stack' });
      item.append(el('h3', null, question.q));
      item.append(el('p', null, el('strong', null, 'התשובה הנכונה: '), question.opts[question.a]));
      if (question.why) item.append(el('p', null, question.why));
      if (question.flag) item.append(flagLine(question));
      if (question.src) item.append(el('p', { className: 'source' }, 'מקור: ', question.src));
      renderEnglishToggleable(item, question.why_en);
      if (question.card) item.append(...cardPeek(unit, question.card));
      sec.append(item);
    }
    root.append(sec);
  }
  renderScreen(root, focusMain);
}

// --- #mock ---

function drawMockItems() {
  const slidesByUnit = new Map();
  const readingByUnit = new Map();

  for (const unit of app.units) {
    const s = shuffle(unit.questions.filter((q) => q.kind === 'slides'));
    const r = shuffle(unit.questions.filter((q) => q.kind === 'reading'));
    if (s.length > 0) slidesByUnit.set(unit.id, s);
    if (r.length > 0) readingByUnit.set(unit.id, r);
  }

  // Up to 4 class-discussion questions, as in the real quiz; slides fill the rest of the 14.
  const classDrawn = shuffle(
    app.units.flatMap((unit) =>
      unit.questions.filter((q) => q.kind === 'class').map((question) => ({ unitId: unit.id, question }))
    )
  ).slice(0, 4);
  const slideTarget = 14 - classDrawn.length;

  const drawn = [];
  // Slides spread evenly across units
  const slideUnitIds = shuffle(Array.from(slidesByUnit.keys()));
  while (drawn.length < slideTarget && slideUnitIds.length > 0) {
    let added = false;
    for (const uid of slideUnitIds) {
      if (drawn.length >= slideTarget) break;
      const list = slidesByUnit.get(uid);
      if (list && list.length > 0) {
        drawn.push({ unitId: uid, question: list.pop() });
        added = true;
      }
    }
    if (!added) break;
  }

  // 2 reading from two different units if possible
  const readingUnitIds = shuffle(Array.from(readingByUnit.keys()));
  const readingDrawn = [];
  for (const uid of readingUnitIds) {
    if (readingDrawn.length >= 2) break;
    const list = readingByUnit.get(uid);
    if (list && list.length > 0) {
      readingDrawn.push({ unitId: uid, question: list.pop() });
    }
  }
  if (readingDrawn.length < 2) {
    for (const uid of readingUnitIds) {
      const list = readingByUnit.get(uid);
      while (readingDrawn.length < 2 && list && list.length > 0) {
        readingDrawn.push({ unitId: uid, question: list.pop() });
      }
    }
  }

  const combined = shuffle([...drawn, ...readingDrawn, ...classDrawn]);
  return combined.map(({ unitId, question }) => {
    const { order, correctDisplayIdx } = shuffleOptionIndices(
      question.opts.length,
      question.a,
      Boolean(question.lock_last)
    );
    return {
      id: question.id,
      unitId,
      kind: question.kind,
      order,
      correctDisplayIdx,
      chosen: null,
    };
  });
}

function renderMock(focusMain) {
  if (app.state.activeMock) {
    // Validate that all items still exist in loaded units
    const valid =
      Array.isArray(app.state.activeMock.items) &&
      app.state.activeMock.items.length > 0 &&
      app.state.activeMock.items.every((it) => app.questionById.has(it.id));
    if (valid) {
      renderMockActive(focusMain);
      return;
    }
    app.state.activeMock = null;
    saveState();
  }

  const root = el(
    'div',
    { className: 'stack' },
    el('h1', null, 'בוחן דמה'),
    el(
      'div',
      { className: 'sheet stack' },
      el('p', null, 'בבוחן ', bdi(16), ' שאלות, מתוכן מדלגים על שאלה אחת. הציון הוא מתוך ', bdi(15), '.'),
      el('p', null, 'אין משוב במהלך הבוחן, אלא רק בסיומו. שעון עצר ימדוד את משך הזמן ללא מגבלת זמן.')
    ),
    el(
      'div',
      { className: 'actions' },
      el(
        'button',
        {
          type: 'button',
          className: 'button primary',
          onClick: () => {
            const items = drawMockItems();
            if (items.length < 2) {
              root.append(el('p', { className: 'quiet' }, 'אין מספיק שאלות במאגר לפתיחת בוחן'));
              return;
            }
            app.state.activeMock = {
              startedAt: Date.now(),
              current: 0,
              skippedIndex: null,
              items,
            };
            saveState();
            renderMockActive(true);
          },
        },
        'התחלת בוחן'
      )
    ),
    quizNote(),
    mockHistory(5)
  );
  renderScreen(root, focusMain);
}

function renderMockActive(focusMain) {
  const mock = app.state.activeMock;
  const root = el('div', { className: 'stack' });
  const timerValue = el('span', null, formatDuration(Date.now() - mock.startedAt));
  const timerWrap = el('div', { className: 'meta' }, icon('clock'), timerValue);

  const timerId = window.setInterval(() => {
    timerValue.textContent = formatDuration(Date.now() - mock.startedAt);
  }, 1000);

  const header = el('div', { className: 'between' }, el('h1', null, 'בוחן דמה'), timerWrap);
  root.append(header);

  if (mock.items.length < 16) {
    root.append(
      el('p', { className: 'quiet' }, 'נמשכו ', bdi(mock.items.length), ' שאלות מתוך ', bdi(16), ' הזמינות במאגר')
    );
  }

  const gridHost = el('div', { className: 'grid' });
  const questionHost = el('div', { className: 'stack' });
  const submitHost = el('div', { className: 'stack' });
  root.append(gridHost, questionHost, submitHost);

  function submitMock(force = false) {
    let leftOutIdx = mock.skippedIndex;
    if (leftOutIdx === null) {
      const firstUnanswered = mock.items.findIndex((it) => it.chosen === null);
      leftOutIdx = firstUnanswered >= 0 ? firstUnanswered : mock.items.length - 1;
    }

    const byUnit = {};
    const byKind = {
      slides: { got: 0, asked: 0 },
      reading: { got: 0, asked: 0 },
      class: { got: 0, asked: 0 },
    };
    let score = 0;
    let total = 0;

    mock.items.forEach((it, i) => {
      if (i === leftOutIdx) return;
      total += 1;
      const isRight = it.chosen !== null && it.chosen === it.correctDisplayIdx;
      if (isRight) score += 1;

      if (!byUnit[it.unitId]) byUnit[it.unitId] = { got: 0, asked: 0 };
      byUnit[it.unitId].asked += 1;
      if (isRight) byUnit[it.unitId].got += 1;

      const kindKey = byKind[it.kind] ? it.kind : 'slides';
      byKind[kindKey].asked += 1;
      if (isRight) byKind[kindKey].got += 1;

      recordAnswer(it.id, isRight);
    });

    const result = {
      date: Date.now(),
      score,
      total,
      elapsedMs: Date.now() - mock.startedAt,
      byUnit,
      byKind,
      skippedIndex: leftOutIdx,
      items: mock.items.map((it, i) => ({
        id: it.id,
        unitId: it.unitId,
        kind: it.kind,
        order: it.order,
        correctDisplayIdx: it.correctDisplayIdx,
        chosen: it.chosen,
        skipped: i === leftOutIdx,
      })),
    };

    app.state.mocks = [result, ...app.state.mocks].slice(0, 10);
    app.state.activeMock = null;
    saveState();
    renderResultView(result, true, true);
  }

  function draw() {
    gridHost.textContent = '';
    questionHost.textContent = '';
    submitHost.textContent = '';

    // 16 numbered squares
    mock.items.forEach((it, i) => {
      let cls = 'square';
      if (i === mock.current) cls += ' current';
      if (i === mock.skippedIndex) cls += ' skipped';
      else if (it.chosen !== null) cls += ' answered';

      const sq = el(
        'button',
        {
          type: 'button',
          className: cls,
          'aria-label': `שאלה ${i + 1}`,
          onClick: () => {
            mock.current = i;
            saveState();
            draw();
          },
        },
        bdi(i + 1)
      );
      gridHost.append(sq);
    });

    const curItem = mock.items[mock.current];
    const entry = app.questionById.get(curItem.id);
    const { question } = entry;
    const isSkipped = mock.skippedIndex === mock.current;

    questionHost.append(
      el('p', { className: 'quiet' }, 'שאלה ', bdi(mock.current + 1), ' מתוך ', bdi(mock.items.length)),
      el('p', { className: 'question' }, question.q)
    );

    const optionsWrap = el('div', { className: 'options' });
    curItem.order.forEach((origIdx, dispIdx) => {
      const cls = curItem.chosen === dispIdx ? 'option chosen' : 'option';
      const btn = el(
        'button',
        {
          type: 'button',
          className: cls,
          onClick: () => {
            curItem.chosen = dispIdx;
            if (mock.skippedIndex === mock.current) {
              mock.skippedIndex = null;
            }
            saveState();
            draw();
          },
        },
        el('span', { className: 'letter' }, LETTERS[dispIdx]),
        el('span', null, question.opts[origIdx])
      );
      optionsWrap.append(btn);
    });
    questionHost.append(optionsWrap);

    const navRow = el(
      'div',
      { className: 'between' },
      el(
        'button',
        {
          type: 'button',
          className: 'skip-toggle',
          'aria-pressed': isSkipped ? 'true' : 'false',
          onClick: () => {
            if (isSkipped) {
              mock.skippedIndex = null;
            } else {
              mock.skippedIndex = mock.current;
              curItem.chosen = null;
            }
            saveState();
            draw();
          },
        },
        'לדלג על שאלה זו'
      ),
      el(
        'div',
        { className: 'actions' },
        el(
          'button',
          {
            type: 'button',
            disabled: mock.current === 0,
            onClick: () => {
              if (mock.current > 0) {
                mock.current -= 1;
                saveState();
                draw();
              }
            },
          },
          'הקודם'
        ),
        el(
          'button',
          {
            type: 'button',
            disabled: mock.current === mock.items.length - 1,
            onClick: () => {
              if (mock.current < mock.items.length - 1) {
                mock.current += 1;
                saveState();
                draw();
              }
            },
          },
          'הבא'
        )
      )
    );
    questionHost.append(navRow);

    // Submit logic
    const total = mock.items.length;
    const answeredCount = mock.items.filter((it, i) => i !== mock.skippedIndex && it.chosen !== null).length;
    const readyToSubmit = answeredCount === total - 1 && mock.skippedIndex !== null;

    const submitActions = el('div', { className: 'actions' });
    const submitBtn = el(
      'button',
      {
        type: 'button',
        className: 'button primary',
        disabled: !readyToSubmit,
        onClick: () => submitMock(false),
      },
      'הגשת בוחן'
    );
    submitActions.append(submitBtn);

    if (answeredCount === total && mock.skippedIndex === null) {
      submitHost.append(el('p', { className: 'quiet' }, 'ענית על כל השאלות. יש לבחור שאלה אחת לדילוג לפני ההגשה'));
    } else if (!readyToSubmit) {
      const missing = total - 1 - answeredCount;
      if (missing > 0) {
        submitHost.append(el('p', { className: 'quiet' }, 'חסרות ', bdi(missing), ' שאלות למענה'));
      } else {
        submitHost.append(el('p', { className: 'quiet' }, 'יש לסמן שאלה אחת לדילוג או להגיש בכל זאת'));
      }
      submitActions.append(
        el(
          'button',
          {
            type: 'button',
            className: 'button',
            onClick: () => submitMock(true),
          },
          'להגיש בכל זאת'
        )
      );
    }

    submitHost.append(submitActions);
  }

  draw();
  renderScreen(root, focusMain);
  app.cleanup = () => window.clearInterval(timerId);
}

// --- Result & #review/<n> ---

function renderResultView(result, isNewMock, focusMain) {
  const root = el('div', { className: 'stack' });
  root.append(
    el('h1', null, 'תוצאות בוחן הדמה'),
    el('p', { className: 'score' }, bdi(`${result.score}/${result.total}`)),
    el(
      'p',
      { className: 'quiet' },
      bdi(formatDate(result.date)),
      ' · זמן: ',
      bdi(formatDuration(result.elapsedMs))
    )
  );

  // Table by unit
  const unitTable = el('table');
  unitTable.append(
    el('thead', null, el('tr', null, el('th', null, 'יחידה'), el('th', null, 'נכונות')))
  );
  const unitBody = el('tbody');
  for (const [uid, counts] of Object.entries(result.byUnit || {})) {
    const unit = app.unitById.get(uid);
    const label = unit ? unit.title : uid;
    unitBody.append(
      el('tr', null, el('td', null, label), el('td', null, bdi(`${counts.got}/${counts.asked}`)))
    );
  }
  unitTable.append(unitBody);
  root.append(el('section', null, el('h2', null, 'לפי יחידה'), el('div', { className: 'table-wrap' }, unitTable)));

  // Table by kind
  const kindTable = el('table');
  kindTable.append(
    el('thead', null, el('tr', null, el('th', null, 'סוג'), el('th', null, 'נכונות')))
  );
  const kindBody = el('tbody');
  const slidesC = (result.byKind && result.byKind.slides) || { got: 0, asked: 0 };
  const readingC = (result.byKind && result.byKind.reading) || { got: 0, asked: 0 };
  const classC = (result.byKind && result.byKind.class) || { got: 0, asked: 0 };
  kindBody.append(
    el('tr', null, el('td', null, 'מצגות'), el('td', null, bdi(`${slidesC.got}/${slidesC.asked}`))),
    el('tr', null, el('td', null, 'קריאה'), el('td', null, bdi(`${readingC.got}/${readingC.asked}`)))
  );
  if (classC.asked > 0) {
    kindBody.append(el('tr', null, el('td', null, 'דיון בכיתה'), el('td', null, bdi(`${classC.got}/${classC.asked}`))));
  }
  kindTable.append(kindBody);
  root.append(el('section', null, el('h2', null, 'לפי סוג חומר'), el('div', { className: 'table-wrap' }, kindTable)));

  // Wrong questions
  const wrongItems = (result.items || []).filter((it) => !it.skipped && it.chosen !== it.correctDisplayIdx);
  if (wrongItems.length > 0) {
    const wrongSec = el('section', { className: 'stack' }, el('h2', null, 'שאלות שגויות'));
    for (const it of wrongItems) {
      const entry = app.questionById.get(it.id);
      if (!entry) continue;
      const q = entry.question;
      const chosenText = it.chosen !== null ? q.opts[it.order[it.chosen]] : 'לא נענתה';
      const rightText = q.opts[q.a];

      const block = el('div', { className: 'review-item stack' });
      block.append(el('h3', null, q.q));
      block.append(el('p', null, 'התשובה שלך: ', chosenText));
      block.append(el('p', null, el('strong', null, 'התשובה הנכונה: '), rightText));
      if (q.why) block.append(el('p', null, q.why));
      if (q.src) block.append(el('p', { className: 'source' }, 'מקור: ', q.src));
      renderEnglishToggleable(block, q.why_en);
      wrongSec.append(block);
    }
    root.append(wrongSec);
  }

  const actions = el('section', { className: 'actions' });
  if (isNewMock) {
    actions.append(
      el(
        'button',
        {
          type: 'button',
          className: 'button primary',
          onClick: () => renderMock(true),
        },
        'בוחן דמה חדש'
      )
    );
  }
  actions.append(el('a', { href: '#home', className: 'button' }, 'חזרה להיום'));
  root.append(actions);

  renderScreen(root, focusMain);
}

function renderReview(index, focusMain) {
  if (!Number.isInteger(index) || index < 0 || index >= app.state.mocks.length) {
    const empty = el(
      'div',
      { className: 'stack' },
      el('p', null, 'הסקירה המבוקשת לא נמצאה'),
      el('a', { href: '#mock', className: 'button' }, 'בוחן דמה')
    );
    renderScreen(empty, focusMain);
    return;
  }
  renderResultView(app.state.mocks[index], false, focusMain);
}

// --- Boot ---

async function boot() {
  initChrome();
  updateDeadline();
  initLanguageSwitch();
  // Pasting the full link into a tab that already has the site open only changes the hash,
  // so the page does not load again by itself: take the key and reload.
  window.addEventListener('hashchange', () => {
    if (/[#&][kd]=/.test(window.location.hash)) {
      takeAccessKey();
      window.location.reload();
    }
  });
  const classId = takeClassId();
  await loadUnits();
  if (app.locked && app.units.length === 0 && (await unlockWithClass(classId))) await loadUnits();
  if (app.locked && app.units.length === 0) {
    renderLockScreen();
    return;
  }
  startRoutes();
}

function startRoutes() {
  renderCurrentRoute(false);
  window.addEventListener('hashchange', () => renderCurrentRoute(true));
}

// The hosted copy without a key: a password box. The password is typed once per browser.
function renderLockScreen() {
  const input = el('input', {
    id: 'password',
    type: 'password',
    autocomplete: 'current-password',
    autocapitalize: 'off',
    autocorrect: 'off',
    spellcheck: 'false',
    required: true,
  });
  const button = el('button', { type: 'submit', className: 'primary' }, 'כניסה');
  const status = el('p', { className: 'lock-status', role: 'alert' });
  const form = el(
    'form',
    {
      className: 'lock',
      onSubmit: async (event) => {
        event.preventDefault();
        button.disabled = true;
        status.textContent = '';
        const result = await unlockWithPassword(input.value);
        if (result === 'ok') {
          await loadUnits();
          if (!app.locked || app.units.length > 0) {
            startRoutes();
            return;
          }
        }
        button.disabled = false;
        status.textContent =
          result === 'failed' ? 'הבדיקה לא הצליחה. בדקו את החיבור ונסו שוב.' : 'הסיסמה לא נכונה. נסו שוב.';
        input.select();
      },
    },
    el('p', null, 'האתר נעול. הקלידו את הסיסמה שקיבלתם, פעם אחת במכשיר הזה.'),
    el('label', { for: 'password' }, 'סיסמה'),
    input,
    button,
    status
  );
  renderScreen(form, false);
}

boot();

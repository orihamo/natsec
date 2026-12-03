'use strict';

const STORAGE_KEY = 'natsec-quiz-v1';
const EXAM_YEAR = 2026;
const EXAM_MONTH = 11; // December (0-indexed)
const EXAM_DAY = 15;
const LETTERS = ['א', 'ב', 'ג', 'ד'];
const UNIT_IDS = ['u1', 'u2', 'u3', 'u4', 'u5', 'u6'];

const app = {
  units: [],
  unitById: new Map(),
  questionById: new Map(),
  skippedUnits: [],
  locked: false,
  state: loadState(),
  cleanup: null,
};

function defaultState() {
  return {
    english: false,
    progress: {},
    mocks: [],
    activeMock: null,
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
      progress: parsed.progress && typeof parsed.progress === 'object' ? parsed.progress : {},
      mocks: Array.isArray(parsed.mocks) ? parsed.mocks.slice(0, 10) : [],
      activeMock: parsed.activeMock && typeof parsed.activeMock === 'object' ? parsed.activeMock : null,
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
  saveState();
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
    const c = document.createElementNS(ns, 'circle');
    c.setAttribute('cx', '12');
    c.setAttribute('cy', '12');
    c.setAttribute('r', '9');
    svg.appendChild(c);
    addPath('M12 7v5l3 2');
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
// On the hosted site the unit files are AES-GCM ciphertext: {v, iv, ct}. The key arrives once
// in the link (#k=...), is kept in this browser and removed from the address bar.
// Local files are plain JSON and need no key.

const ACCESS_KEY_STORAGE = 'natsec-quiz-k';

function takeAccessKey() {
  const match = /[#&]k=([A-Za-z0-9_-]{43})(?:&|$)/.exec(window.location.hash);
  try {
    if (match) {
      window.localStorage.setItem(ACCESS_KEY_STORAGE, match[1]);
      window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#home`);
    }
    return window.localStorage.getItem(ACCESS_KEY_STORAGE);
  } catch {
    return match ? match[1] : null;
  }
}

function fromBase64(text) {
  const binary = window.atob(text.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
}

async function openUnit(box, accessKey) {
  if (!accessKey) throw new Error('locked');
  const key = await window.crypto.subtle.importKey('raw', fromBase64(accessKey), 'AES-GCM', false, ['decrypt']);
  const plain = await window.crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromBase64(box.iv) }, key, fromBase64(box.ct));
  return JSON.parse(new TextDecoder().decode(plain));
}

async function loadUnits() {
  const accessKey = takeAccessKey();
  app.locked = false;
  const params = new URLSearchParams(window.location.search);
  const isFixture = params.get('fixture') === '1';
  const ids = isFixture ? ['u1'] : UNIT_IDS;
  const base = isFixture ? 'dev/fixture' : 'content';

  const results = await Promise.all(
    ids.map(async (id) => {
      try {
        const res = await fetch(`${base}/${id}.json`, { cache: 'no-store' });
        if (!res.ok) return { id, unit: null };
        const raw = await res.json();
        let data = raw;
        if (raw && typeof raw.ct === 'string') {
          try {
            data = await openUnit(raw, accessKey);
          } catch {
            app.locked = true;
            return { id, unit: null };
          }
        }
        if (!isValidUnit(data)) return { id, unit: null };
        return { id, unit: data };
      } catch {
        return { id, unit: null };
      }
    })
  );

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

// --- Topbar ---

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
    if (parseRoute().name === 'home') renderCurrentRoute(false);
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

function renderScreen(node, focusMain = true) {
  if (app.cleanup) {
    app.cleanup();
    app.cleanup = null;
  }
  const main = document.getElementById('main');
  main.textContent = '';
  node.classList.add('screen');
  main.append(node);
  if (focusMain) {
    window.scrollTo(0, 0);
    main.focus({ preventScroll: true });
  }
}

function renderCurrentRoute(focusMain = true) {
  const route = parseRoute();
  if (route.name === 'learn' && route.arg) {
    renderLearn(route.arg, route.query.get('card'), focusMain);
  } else if (route.name === 'practice') {
    renderPractice(route.query.get('unit'), route.query.get('weak') === '1', focusMain);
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

function renderHome(focusMain) {
  const root = el('div');

  // Primary & secondary actions
  const actions = el(
    'section',
    { className: 'actions' },
    el('a', { href: '#practice', className: 'button primary' }, 'המשך תרגול'),
    el('a', { href: '#mock', className: 'button' }, 'בוחן דמה')
  );
  root.append(actions);

  // Progress line
  const { known, total } = countKnown();
  const progress = el(
    'p',
    { className: 'progress' },
    el('span', { className: 'number' }, bdi(known)),
    ' מתוך ',
    bdi(total),
    ' שאלות נענו נכון פעמיים ברצף'
  );
  root.append(progress);

  // Unit list
  const unitsSec = el('section', null, el('h2', null, 'יחידות הלימוד'));
  if (app.units.length === 0) {
    unitsSec.append(el('p', { className: 'quiet' }, 'לא נמצאו יחידות לימוד זמינות'));
  } else {
    for (const unit of app.units) {
      const stats = unitStats(unit);
      const row = el('div', { className: 'unit' });
      row.append(el('h3', null, unit.title));
      if (app.state.english && unit.title_en) {
        row.append(englishBlock(unit.title_en));
      }
      row.append(
        el(
          'p',
          { className: 'meta' },
          bdi(unit.cards.length),
          ' כרטיסיות · ',
          bdi(unit.questions.length),
          ' שאלות'
        )
      );

      // Mastery strip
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
        el('a', { href: `#learn/${unit.id}`, className: 'text-action' }, 'ללמוד'),
        el('a', { href: `#practice?unit=${unit.id}`, className: 'text-action' }, 'לתרגל')
      );
      if (stats.missed > 0) {
        unitActions.append(
          el('a', { href: `#practice?unit=${unit.id}&weak=1`, className: 'text-action' }, 'נקודות חלשות')
        );
      }
      row.append(unitActions);
      unitsSec.append(row);
    }

    // Legend once under list
    const legend = el(
      'div',
      { className: 'legend' },
      el('span', null, el('span', { className: 'cell' }), 'לא נראו'),
      el('span', null, el('span', { className: 'cell missed' }), 'שגויות'),
      el('span', null, el('span', { className: 'cell learning' }), 'בלמידה'),
      el('span', null, el('span', { className: 'cell known' }), 'ידועות')
    );
    unitsSec.append(legend);
  }

  if (app.skippedUnits.length > 0) {
    unitsSec.append(
      el('p', { className: 'quiet' }, 'יחידות שלא נטענו: ', bdi(app.skippedUnits.join(', ')))
    );
  }
  root.append(unitsSec);

  // Last mock quiz results
  if (app.state.mocks.length > 0) {
    const lastMock = app.state.mocks[0];
    const mockSec = el('section', { className: 'stack' }, el('h2', null, 'בוחן דמה אחרון'));
    const line = el(
      'div',
      { className: 'between' },
      el(
        'p',
        null,
        bdi(formatDate(lastMock.date)),
        ' · ציון ',
        el('strong', null, bdi(`${lastMock.score}/${lastMock.total}`))
      ),
      el('a', { href: '#review/0', className: 'text-action' }, 'סקירה')
    );
    mockSec.append(line);
    root.append(mockSec);
  }

  // Note: מה בבוחן
  const noteSec = el(
    'section',
    { className: 'note stack' },
    el('h2', null, 'מה בבוחן'),
    el(
      'p',
      null,
      bdi(16),
      ' שאלות אמריקאיות, ',
      bdi(10),
      ' על חומר שנלמד בכיתה ומופיע במצגות או בקריאה, ',
      bdi(2),
      ' על חומר הקריאה בלבד, ',
      bdi(4),
      ' על חומר שנדון בכיתה.'
    ),
    el('p', null, 'האתר מכסה מצגות, קריאת חובה ושאלות על דברי המרצה בהקלטות השיעורים (מתמלול אוטומטי של ההקלטות).')
  );
  root.append(noteSec);

  renderScreen(root, focusMain);
}

// --- #learn/<unit> ---

function renderLearn(unitId, cardId, focusMain) {
  const unit = app.unitById.get(unitId);
  if (!unit || unit.cards.length === 0) {
    const empty = el(
      'div',
      { className: 'stack' },
      el('p', null, 'היחידה לא נמצאה'),
      el('a', { href: '#home', className: 'button' }, 'חזרה לדף הבית')
    );
    renderScreen(empty, focusMain);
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
    el('a', { href: '#home', className: 'text-action' }, 'חזרה לדף הבית')
  );
  root.append(header);

  const cardHost = el('div');
  const navHost = el('div', { className: 'between' });
  const afterHost = el('div', { className: 'actions' });
  root.append(cardHost, navHost, afterHost);

  function drawCard() {
    const card = unit.cards[index];
    cardHost.textContent = '';
    navHost.textContent = '';
    afterHost.textContent = '';

    const sheet = el('article', { className: 'sheet stack' });
    sheet.append(el('h2', null, card.title));

    const ul = el('ul');
    for (const pt of card.points) {
      ul.append(el('li', null, pt));
    }
    sheet.append(ul);

    if (card.src) {
      sheet.append(el('p', { className: 'source' }, 'מקור: ', card.src));
    }
    renderEnglishToggleable(sheet, card.en);
    cardHost.append(sheet);

    const prevBtn = el(
      'button',
      {
        type: 'button',
        disabled: index === 0,
        onClick: () => {
          if (index > 0) {
            index -= 1;
            drawCard();
          }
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
          if (index < unit.cards.length - 1) {
            index += 1;
            drawCard();
          }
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
      index -= 1;
      drawCard();
    } else if (e.key === 'ArrowLeft' && index < unit.cards.length - 1) {
      e.preventDefault();
      index += 1;
      drawCard();
    }
  };

  drawCard();
  renderScreen(root, focusMain);
  window.addEventListener('keydown', onKeyDown);
  app.cleanup = () => window.removeEventListener('keydown', onKeyDown);
}

// --- #practice ---

function selectPracticeQuestions(unitId, weakOnly) {
  let pool = [];
  const sourceUnits = unitId ? (app.unitById.has(unitId) ? [app.unitById.get(unitId)] : []) : app.units;
  for (const unit of sourceUnits) {
    for (const q of unit.questions) {
      const p = getProgress(q.id);
      if (weakOnly && p.box !== 1) continue;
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

function renderPractice(unitId, weakOnly, focusMain) {
  const items = selectPracticeQuestions(unitId, weakOnly);
  if (items.length === 0) {
    const empty = el(
      'div',
      { className: 'stack' },
      el('p', null, weakOnly ? 'אין שאלות בתיבת השגיאות כרגע' : 'אין שאלות זמינות לתרגול'),
      el('a', { href: '#home', className: 'button' }, 'חזרה לדף הבית')
    );
    renderScreen(empty, focusMain);
    return;
  }

  const root = el('div', { className: 'stack' });
  let idx = 0;
  let rightCount = 0;
  let answered = false;
  const missed = [];
  let currentShuffle = null;
  let optionButtons = [];
  let nextBtnRef = null;

  function drawQuestion() {
    root.textContent = '';
    answered = false;
    optionButtons = [];
    nextBtnRef = null;

    if (idx >= items.length) {
      drawSummary();
      return;
    }

    const { unit, question } = items[idx];
    currentShuffle = shuffleOptionIndices(question.opts.length, question.a, Boolean(question.lock_last));

    const top = el(
      'div',
      { className: 'between' },
      el('span', { className: 'quiet' }, `${unit.title} · ${question.topic || ''}`),
      el('span', { className: 'quiet' }, 'שאלה ', bdi(idx + 1), ' מתוך ', bdi(items.length))
    );
    root.append(top);

    root.append(el('p', { className: 'question' }, question.q));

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
      if (question.src) fb.append(el('p', { className: 'source' }, 'מקור: ', question.src));
      renderEnglishToggleable(fb, question.why_en);
      if (question.card) {
        fb.append(
          el(
            'p',
            null,
            el(
              'a',
              { href: `#learn/${unit.id}?card=${question.card}`, className: 'text-action' },
              icon('book'),
              'לכרטיסייה המתאימה'
            )
          )
        );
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
        'הבא'
      );
      nextBtnRef = nextBtn;
      fb.append(el('div', { className: 'actions' }, nextBtn));
      feedbackHost.append(fb);
      nextBtn.focus({ preventScroll: true });
    }

    root.append(optionsWrap, feedbackHost);
  }

  function drawSummary() {
    root.textContent = '';
    root.append(
      el('h1', null, 'סיכום תרגול'),
      el('p', { className: 'score' }, bdi(`${rightCount} מתוך ${items.length}`))
    );

    if (missed.length > 0) {
      const missedSec = el('section', { className: 'stack' }, el('h2', null, 'שאלות שטעית בהן'));
      for (const m of missed) {
        const item = el('div', { className: 'review-item stack' });
        item.append(el('h3', null, m.question.q));
        item.append(el('p', null, 'התשובה שלך: ', m.chosenText));
        item.append(el('p', null, el('strong', null, 'התשובה הנכונה: '), m.correctText));
        if (m.question.why) item.append(el('p', null, m.question.why));
        if (m.question.src) item.append(el('p', { className: 'source' }, 'מקור: ', m.question.src));
        renderEnglishToggleable(item, m.question.why_en);
        missedSec.append(item);
      }
      root.append(missedSec);
    }

    const actions = el(
      'section',
      { className: 'actions' },
      el(
        'button',
        {
          type: 'button',
          className: 'button primary',
          onClick: () => renderPractice(unitId, weakOnly, true),
        },
        'סבב נוסף'
      ),
      el('a', { href: '#home', className: 'button' }, 'חזרה לדף הבית')
    );
    root.append(actions);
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

  drawQuestion();
  renderScreen(root, focusMain);
  window.addEventListener('keydown', onKeyDown);
  app.cleanup = () => window.removeEventListener('keydown', onKeyDown);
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
      ),
      el('a', { href: '#home', className: 'button' }, 'חזרה לדף הבית')
    )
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
  actions.append(el('a', { href: '#home', className: 'button' }, 'חזרה לדף הבית'));
  root.append(actions);

  renderScreen(root, focusMain);
}

function renderReview(index, focusMain) {
  if (!Number.isInteger(index) || index < 0 || index >= app.state.mocks.length) {
    const empty = el(
      'div',
      { className: 'stack' },
      el('p', null, 'הסקירה המבוקשת לא נמצאה'),
      el('a', { href: '#home', className: 'button' }, 'חזרה לדף הבית')
    );
    renderScreen(empty, focusMain);
    return;
  }
  renderResultView(app.state.mocks[index], false, focusMain);
}

// --- Boot ---

async function boot() {
  updateDeadline();
  initLanguageSwitch();
  // Pasting the full link into a tab that already has the site open only changes the hash,
  // so the page does not load again by itself: take the key and reload.
  window.addEventListener('hashchange', () => {
    if (/[#&]k=/.test(window.location.hash)) {
      takeAccessKey();
      window.location.reload();
    }
  });
  await loadUnits();
  if (app.locked && app.units.length === 0) {
    renderScreen(el('p', null, 'האתר נעול. פתחו פעם אחת את הקישור המלא שקיבלתם, במכשיר הזה.'), false);
    return;
  }
  renderCurrentRoute(false);
  window.addEventListener('hashchange', () => renderCurrentRoute(true));
}

boot();

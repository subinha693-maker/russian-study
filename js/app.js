import { store } from './store.js';
import { Pad } from './pad.js';
import { buildQueue, nextProgress, INTERVAL_LABEL, BOXES } from './leitner.js';
import { scopeWords, buildQuiz, orderWords, questionCount, shuffle, MASTERED_BOX } from './quiz.js';
import { graders, getGrader } from './grader.js';
import { ask, askText, notice, showExport, showImport, openModal } from './ui.js';
import { readSpreadsheet, rowsToWords } from './sheet.js';
import * as tts from './speech.js';
import { streakInfo, dateKey, addDays, parseKey } from './streak.js';

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pct = (a, b) => (b ? Math.round((a / b) * 100) : 0);
const today = () => { const d = new Date(); return new Date(d - d.getTimezoneOffset() * 6e4).toISOString().slice(0, 10); };

let pad, freePad;
let view = 'study';
let sess = null;      // 진행 중인 퀴즈 { queue, i, results, label, replay, revealed }
let peekTimer = null;

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast._t); toast._t = setTimeout(() => (t.hidden = true), 2200);
}

/* ---------------- 공통: 모드 스위치 / 탭 ---------------- */
function renderMode() {
  $$('.seg button').forEach(b => {
    const on = b.dataset.mode === store.settings.mode;
    b.classList.toggle('on', on); b.setAttribute('aria-checked', on);
  });
}
$$('.seg button').forEach(b => b.addEventListener('click', () => {
  if (store.settings.mode === b.dataset.mode) return;
  store.setSetting('mode', b.dataset.mode);
  renderMode();
  if (sess && !sess.revealed) showQuestion(); // 현재 문제를 새 방식으로 다시
  else if (view === 'study' && !sess) renderSetup();
}));

function go(v) {
  view = v; tts.stop();
  $$('.tabbar button').forEach(b => b.classList.toggle('on', b.dataset.view === v));
  $$('.view').forEach(el => (el.hidden = el.id !== 'view-' + v));
  if (v === 'study') { if (!sess) renderSetup(); }
  if (v === 'words') renderWords();
  if (v === 'stats') renderStats();
  if (v === 'settings') renderSettings();
  if (v === 'practice') renderPractice();
  $('main').scrollTop = 0;
}
$$('.tabbar button').forEach(b => b.addEventListener('click', () => go(b.dataset.view)));

/* ---------------- 학습: 퀴즈 출제 설정 ---------------- */
const SCOPES = [
  { v: 'all', t: '전체', d: '모든 회차의 단어' },
  { v: 'range', t: '회차 범위', d: '시작 회차 ~ 끝 회차' },
  { v: 'pick', t: '회차 골라서', d: '원하는 회차만 여러 개' },
  { v: 'words', t: '단어 직접 고르기', d: '단어를 하나씩 체크' },
];
const ORDERS = [
  { v: 'seq', t: '순서대로', d: '회차 순서, 등록 순서' },
  { v: 'random', t: '랜덤', d: '범위 전체를 섞어서' },
  { v: 'roundRandom', t: '회차별 랜덤', d: '회차 순서 유지, 안에서만 섞기' },
  { v: 'srs', t: '간격 반복', d: '복습할 단어·틀린 단어 우선' },
];
const COUNTS = ['all', 10, 20, 30, 'custom'];
let wordSearch = '';

const Q = () => store.settings.quiz;
function setQ(patch) { store.settings.quiz = { ...Q(), ...patch }; store.saveSettings(); }
const progFn = id => store.prog(id);
const quizPool = () => scopeWords(store.sessions, Q(), progFn);
const chosenWordSessions = () => store.sessions.filter(s => Q().wordSessions.includes(s.id));
// '단어 직접 고르기'에서 실제로 고른 단어 id (펼친 회차 안의 것만)
function pickedIds() {
  const sel = new Set(Q().wordIds);
  return chosenWordSessions().flatMap(s => s.words.filter(w => sel.has(w.id)).map(w => w.id));
}

function optBtn(key, o, cur) {
  const on = cur === o.v;
  return `<button type="button" class="opt ${on ? 'on' : ''}" data-${key}="${o.v}" role="radio" aria-checked="${on}"><b>${o.t}</b><small>${o.d}</small></button>`;
}

function wordBadge(id) {
  const p = store.prog(id);
  if (p.box >= MASTERED_BOX) return '<span class="badge good">외움</span>';
  if (p.wrong > 0) return `<span class="badge bad">틀림 ${p.wrong}</span>`;
  return '';
}

function scopeDetail(q) {
  const ss = store.sessions;
  if (q.scope === 'range') {
    const opts = sel => ss.map(s => `<option value="${esc(s.id)}" ${s.id === sel ? 'selected' : ''}>${esc(s.title)} (${s.words.length})</option>`).join('');
    const from = ss.some(s => s.id === q.rangeFrom) ? q.rangeFrom : ss[0]?.id;
    const to = ss.some(s => s.id === q.rangeTo) ? q.rangeTo : ss.at(-1)?.id;
    return `<div class="range-row">
      <label class="field">시작 회차<select id="q-from">${opts(from)}</select></label>
      <span class="tilde">~</span>
      <label class="field">끝 회차<select id="q-to">${opts(to)}</select></label>
    </div>`;
  }
  if (q.scope === 'pick') {
    return `<div class="checks">${ss.map(s => `
      <label class="check"><input type="checkbox" data-pick="${esc(s.id)}" ${q.picked.includes(s.id) ? 'checked' : ''}>
        <span class="grow">${esc(s.title)}${s.subtitle ? ` <small class="muted">${esc(s.subtitle)}</small>` : ''}</span><small class="muted">${s.words.length}개</small></label>`).join('')}</div>`;
  }
  if (q.scope === 'words') {
    const sel = new Set(q.wordIds);
    const groups = chosenWordSessions();
    return `
      <p class="muted small" style="margin:12px 0 6px">회차를 고르면 단어 목록이 펼쳐져요 (여러 개 가능)</p>
      <div class="chips" id="ws-sessions">${ss.map(s => `<button type="button" class="chip big ${q.wordSessions.includes(s.id) ? 'on' : ''}" data-ws="${esc(s.id)}">${esc(s.title)}<small>${s.words.length}</small></button>`).join('')}</div>
      ${groups.length ? `
        <div class="quick">
          <button type="button" class="btn" id="sel-wrong">틀린 적 있는 단어만 선택</button>
          <button type="button" class="btn" id="sel-nomaster">외운 단어 제외</button>
        </div>
        <input class="inp" id="w-search" type="search" placeholder="러시아어·뜻으로 찾기" value="${esc(wordSearch)}" autocomplete="off">
        <div class="sel-count"><b id="sel-n"></b><span class="muted small">외운 단어 = 4번 박스 이상</span></div>
        <div class="wlist" id="wl">${groups.map(s => `
          <div class="wgroup" data-g="${esc(s.id)}">
            <div class="wgroup-head">
              <b class="grow">${esc(s.title)} <small class="muted" data-gcount></small></b>
              <button type="button" class="btn sm" data-gall="${esc(s.id)}">전체 선택</button>
              <button type="button" class="btn sm" data-gnone="${esc(s.id)}">전체 해제</button>
            </div>
            ${s.words.map(w => `
              <label class="check wrow" data-text="${esc((stripStress(w.ru) + ' ' + w.ko).toLowerCase())}">
                <input type="checkbox" data-wid="${esc(w.id)}" ${sel.has(w.id) ? 'checked' : ''}>
                <span class="wtxt"><b class="ru">${esc(w.ru)}</b><small>${esc(w.ko)}</small></span>${wordBadge(w.id)}
              </label>`).join('')}
          </div>`).join('')}
        </div>` : ''}
      <div class="sets">
        <h3>내 단어 세트</h3>
        <button type="button" class="btn" id="set-save" style="width:100%">지금 고른 단어를 세트로 저장</button>
        ${store.sets.length ? `<ul class="list">${store.sets.map(set => `
          <li><div class="w"><b>${esc(set.name)}</b><div>${set.wordIds.length}개</div></div>
            <button type="button" class="btn sm" data-set-load="${esc(set.id)}">불러오기</button>
            <button type="button" class="iconbtn" data-set-rename="${esc(set.id)}" aria-label="이름 변경">✎</button>
            <button type="button" class="iconbtn" data-set-del="${esc(set.id)}" aria-label="삭제">🗑</button></li>`).join('')}</ul>`
          : '<p class="muted small" style="margin:8px 0 0">저장한 세트가 없어요. 단어를 고른 뒤 이름을 붙여 저장해 두면 다음에 바로 불러올 수 있어요.</p>'}
      </div>`;
  }
  return '';
}

function renderSetup() {
  $('#study-card').hidden = true; $('#study-summary').hidden = true;
  const el = $('#study-setup'); el.hidden = false;
  const mainScroll = $('main').scrollTop, wl = $('#wl'), listScroll = wl ? wl.scrollTop : 0;
  const q = Q(), s = store.settings;
  const modeText = s.mode === 'meaning' ? '한국어 뜻을 보고 러시아어로 씁니다.' : `러시아어를 ${s.showSeconds}초 보여준 뒤 가리면, 기억해서 씁니다.`;

  el.innerHTML = `
    ${streakBanner()}
    <div class="panel">
      <h2>${s.mode === 'meaning' ? '뜻 모드' : '글자 모드'} <small class="muted">· 맨 위 스위치로 바꿔요</small></h2>
      <p class="muted small" style="margin:0">${modeText}</p>
      ${s.mode === 'letters' ? `
        <label class="field" style="margin-top:10px">보여주는 시간: <b id="sec-v">${s.showSeconds}초</b>
          <input type="range" id="sec" min="1" max="5" step="0.5" value="${s.showSeconds}">
        </label>` : ''}
    </div>
    <div class="panel">
      <h2>출제 범위</h2>
      <div class="opts" role="radiogroup" aria-label="출제 범위">${SCOPES.map(o => optBtn('scope', o, q.scope)).join('')}</div>
      <div id="scope-detail">${scopeDetail(q)}</div>
      <label class="check toggle">
        <input type="checkbox" id="q-wrong" ${q.wrongOnly ? 'checked' : ''}>
        <span class="grow"><b>오답만</b><small class="muted"> 위 범위에서 틀린 적 있는 단어만 출제</small></span>
      </label>
    </div>
    <div class="panel">
      <h2>출제 순서</h2>
      <div class="opts" role="radiogroup" aria-label="출제 순서">${ORDERS.map(o => optBtn('order', o, q.order)).join('')}</div>
    </div>
    <div class="panel">
      <h2>문제 수</h2>
      <div class="chips">${COUNTS.map(c => `<button type="button" class="chip big ${q.count === c ? 'on' : ''}" data-count="${c}">${c === 'all' ? '전체' : c === 'custom' ? '직접 입력' : c + '개'}</button>`).join('')}</div>
      ${q.count === 'custom' ? `<label class="field" style="margin-top:10px">문제 수<input class="inp" id="q-custom" type="number" inputmode="numeric" min="1" max="999" value="${esc(q.customCount)}"></label>` : ''}
      <p class="muted small" style="margin:8px 0 0">범위 안 단어보다 많으면 있는 만큼만 나와요.</p>
    </div>
    <div class="start-bar" id="start-bar"></div>`;

  bindSetup();
  updateWordCounts();
  updateStartBar();
  if (wordSearch) filterWords();
  $('main').scrollTop = mainScroll;
  const nwl = $('#wl'); if (nwl) nwl.scrollTop = listScroll;
}

function bindSetup() {
  const el = $('#study-setup');
  const sec = $('#sec');
  if (sec) sec.addEventListener('input', () => { store.setSetting('showSeconds', +sec.value); $('#sec-v').textContent = sec.value + '초'; });

  $$('[data-scope]', el).forEach(b => b.addEventListener('click', () => {
    const v = b.dataset.scope;
    if (v === Q().scope) return;
    // '단어 직접 고르기'의 기본 순서는 랜덤
    setQ({ scope: v, ...(v === 'words' ? { order: 'random' } : {}) });
    renderSetup();
  }));
  $$('[data-order]', el).forEach(b => b.addEventListener('click', () => { setQ({ order: b.dataset.order }); renderSetup(); }));
  $$('[data-count]', el).forEach(b => b.addEventListener('click', () => {
    const c = b.dataset.count;
    setQ({ count: c === 'all' || c === 'custom' ? c : +c });
    renderSetup();
    if (c === 'custom') $('#q-custom').focus();
  }));
  const cc = $('#q-custom');
  if (cc) cc.addEventListener('input', () => { setQ({ customCount: Math.max(1, Math.floor(+cc.value || 1)) }); updateStartBar(); });
  $('#q-wrong').addEventListener('change', e => { setQ({ wrongOnly: e.target.checked }); updateStartBar(); });

  // 회차 범위
  const from = $('#q-from'), to = $('#q-to');
  if (from) {
    const save = () => { setQ({ rangeFrom: from.value, rangeTo: to.value }); updateStartBar(); };
    from.addEventListener('change', save); to.addEventListener('change', save);
    if (Q().rangeFrom !== from.value || Q().rangeTo !== to.value) setQ({ rangeFrom: from.value, rangeTo: to.value });
  }
  // 회차 골라서
  $$('[data-pick]', el).forEach(c => c.addEventListener('change', () => {
    setQ({ picked: $$('[data-pick]', el).filter(x => x.checked).map(x => x.dataset.pick) });
    updateStartBar();
  }));

  // 단어 직접 고르기
  $$('[data-ws]', el).forEach(b => b.addEventListener('click', () => {
    const id = b.dataset.ws, cur = Q().wordSessions;
    setQ({ wordSessions: cur.includes(id) ? cur.filter(x => x !== id) : [...cur, id] });
    renderSetup();
  }));
  $$('[data-wid]', el).forEach(c => c.addEventListener('change', () => setWordChecked([c.dataset.wid], c.checked)));
  $$('[data-gall],[data-gnone]', el).forEach(b => b.addEventListener('click', () => {
    const g = b.closest('.wgroup');
    const boxes = $$('.wrow:not([hidden]) [data-wid]', g); // 검색 중이면 보이는 단어만
    setWordChecked(boxes.map(x => x.dataset.wid), !!b.dataset.gall);
  }));
  const sw = $('#sel-wrong');
  if (sw) sw.addEventListener('click', () => {
    const inScope = chosenWordSessions().flatMap(s => s.words);
    const wrong = inScope.filter(w => store.prog(w.id).wrong > 0).map(w => w.id);
    setWordChecked(inScope.map(w => w.id), false);
    setWordChecked(wrong, true);
    toast(wrong.length ? `틀린 적 있는 단어 ${wrong.length}개를 골랐어요.` : '이 회차들에는 틀린 적 있는 단어가 없어요.');
  });
  const nm = $('#sel-nomaster');
  if (nm) nm.addEventListener('click', () => {
    const mastered = pickedIds().filter(id => store.prog(id).box >= MASTERED_BOX);
    setWordChecked(mastered, false);
    toast(mastered.length ? `외운 단어 ${mastered.length}개를 뺐어요.` : '고른 단어 중 외운 단어가 없어요.');
  });
  const search = $('#w-search');
  if (search) search.addEventListener('input', () => { wordSearch = search.value; filterWords(); });

  // 내 단어 세트
  const ss = $('#set-save');
  if (ss) ss.addEventListener('click', async () => {
    const ids = pickedIds();
    if (!ids.length) return toast('먼저 단어를 골라 주세요.');
    const name = await askText(`단어 ${ids.length}개를 세트로 저장해요. 이름을 정해 주세요.`, '', { placeholder: '예: 헷갈리는 동사' });
    if (!name) return;
    store.addSet(name, ids);
    toast(`'${name}' 세트를 저장했어요.`);
    renderSetup();
  });
  $$('[data-set-load]', el).forEach(b => b.addEventListener('click', () => {
    const set = store.sets.find(x => x.id === b.dataset.setLoad);
    const all = store.allWords();
    const exist = all.filter(w => set.wordIds.includes(w.id));
    setQ({ wordIds: exist.map(w => w.id), wordSessions: [...new Set(exist.map(w => w.sessionId))] });
    wordSearch = '';
    renderSetup();
    const missing = set.wordIds.length - exist.length;
    toast(`'${set.name}' ${exist.length}개를 불러왔어요.${missing ? ` (삭제된 단어 ${missing}개 제외)` : ''}`);
  }));
  $$('[data-set-rename]', el).forEach(b => b.addEventListener('click', async () => {
    const set = store.sets.find(x => x.id === b.dataset.setRename);
    const name = await askText('세트 이름 바꾸기', set.name);
    if (name) { store.renameSet(set.id, name); renderSetup(); }
  }));
  $$('[data-set-del]', el).forEach(b => b.addEventListener('click', async () => {
    const set = store.sets.find(x => x.id === b.dataset.setDel);
    if (await ask(`'${set.name}' 세트를 삭제할까요? (단어 자체는 지워지지 않아요)`, { ok: '삭제', danger: true })) { store.deleteSet(set.id); renderSetup(); }
  }));
}

function setWordChecked(ids, on) {
  const sel = new Set(Q().wordIds);
  ids.forEach(id => (on ? sel.add(id) : sel.delete(id)));
  setQ({ wordIds: [...sel] });
  ids.forEach(id => { const c = $(`[data-wid="${CSS.escape(id)}"]`); if (c) c.checked = on; });
  updateWordCounts();
  updateStartBar();
}

function updateWordCounts() {
  const n = $('#sel-n');
  if (!n) return;
  n.textContent = `${pickedIds().length}개 선택됨`;
  $$('.wgroup').forEach(g => {
    const all = $$('[data-wid]', g);
    $('[data-gcount]', g).textContent = `${all.filter(c => c.checked).length}/${all.length}`;
  });
}

function filterWords() {
  const qy = stripStress(wordSearch.trim()).toLowerCase();
  $$('.wgroup').forEach(g => {
    let shown = 0;
    $$('.wrow', g).forEach(r => { r.hidden = !!qy && !r.dataset.text.includes(qy); if (!r.hidden) shown++; });
    g.hidden = shown === 0;
  });
}

function emptyReason() {
  const q = Q();
  if (!store.allWords().length) return '단어가 없어요. 단어 탭에서 먼저 추가하세요.';
  if (q.scope === 'pick' && !q.picked.length) return '출제할 회차를 하나 이상 체크하세요.';
  if (q.scope === 'words' && !q.wordSessions.length) return '회차를 먼저 고르면 단어 목록이 나와요.';
  if (q.scope === 'words' && !pickedIds().length) return '출제할 단어를 하나 이상 체크하세요.';
  if (q.wrongOnly && scopeWords(store.sessions, { ...q, wrongOnly: false }, progFn).length)
    return '이 범위에는 틀린 적 있는 단어가 없어요. "오답만"을 끄면 출제할 수 있어요.';
  return '선택한 범위에 단어가 없어요.';
}

function updateStartBar() {
  const bar = $('#start-bar');
  if (!bar) return;
  const q = Q();
  const pool = quizPool();
  const n = Math.min(pool.length, questionCount(q));
  bar.innerHTML = pool.length
    ? `<div class="start-info"><b>${n}문제</b> <span class="muted small">· 범위 안 단어 ${pool.length}개 · ${ORDERS.find(o => o.v === q.order).t}</span></div>
       <button type="button" class="btn primary big" id="q-start">퀴즈 시작</button>`
    : `<div class="start-info warn">${esc(emptyReason())}</div>
       <button type="button" class="btn primary big" disabled>퀴즈 시작</button>`;
  const b = $('#q-start');
  if (b) b.addEventListener('click', startQuiz);
}

function startQuiz() {
  const build = () => buildQuiz(store.sessions, Q(), progFn);
  startSession(build(), '퀴즈', build);
}

/* ---------------- 학습: 문제 진행 ---------------- */
// queue: 출제 목록, replay: '같은 설정으로 다시'에 쓸 새 목록 만들기 함수
function startSession(queue, label, replay) {
  if (!queue.length) return toast('출제할 단어가 없어요.');
  const seen = new Set(); // 한 번 도는 동안 같은 단어 중복 없음
  queue = queue.filter(w => !seen.has(w.id) && seen.add(w.id));
  const base = queue.slice();
  sess = { queue: queue.map(w => ({ w })), i: 0, results: [], label, revealed: false, replay: replay || (() => shuffle(base)) };
  if (view !== 'study') go('study');
  $('#study-setup').hidden = true; $('#study-summary').hidden = true; $('#study-card').hidden = false;
  pad.resize();
  showQuestion();
}

function cur() { return sess.queue[sess.i]; }

/* ---------------- 발음 ---------------- */
const RU_MISSING = '이 기기에 러시아어 음성이 없어요. 안드로이드: 설정 → 텍스트 음성 변환 → Google 음성 엔진 → 음성 데이터 설치 → 러시아어. 아이패드: 설정 → 손쉬운 사용 → 읽기 및 말하기 → 음성 → 러시아어.';
let warnedVoice = false;
function sayBtn(text, label = '🔊', cls = 'say') {
  return `<button type="button" class="${cls}" data-say="${esc(text)}" aria-label="발음 듣기">${label}</button>`;
}
function say(text) {
  if (!tts.supported()) return toast('이 브라우저는 발음 기능을 지원하지 않아요.');
  if (tts.hasRussian() === false && !warnedVoice) { warnedVoice = true; toast(RU_MISSING); }
  tts.speak(text, { rate: store.settings.speakRate || 0.9 });
}
function autoSay(text) { if (store.settings.speakAuto && tts.supported()) say(text); }
document.addEventListener('click', e => {
  const b = e.target.closest('[data-say]');
  if (!b) return;
  e.preventDefault(); e.stopPropagation();
  say(b.dataset.say);
});

function showQuestion() {
  clearTimeout(peekTimer); tts.stop();
  const { w } = cur();
  const s = store.settings, p = store.prog(w.id);
  sess.revealed = false;
  $('#study-card').classList.remove('revealed');
  pad.setFit(false); pad.clear(); pad.cleared = null; pad.setEnabled(true);
  $('#pad-overlay').hidden = true;
  $('#actions-ask').hidden = false; $('#actions-grade').hidden = true;
  $('#tools').hidden = false;

  const total = sess.queue.length;
  $('#q-progress').style.width = pct(sess.i, total) + '%';
  const sname = store.session(w.sessionId)?.title || '';
  $('#q-count').textContent = `${sname} · ${sess.i + 1}/${total}`;
  $('#q-info').textContent = p.box ? `박스 ${p.box}` : '새 단어';

  const pr = $('#prompt');
  pr.classList.remove('answer');
  if (s.mode === 'meaning') {
    $('#btn-peek').hidden = true;
    pr.innerHTML = `
      <div class="label">뜻을 보고 러시아어로 쓰세요</div>
      <div class="q">${esc(w.ko)}</div>
      <div class="row center"><button type="button" class="link small" id="btn-hint">힌트 보기</button>${sayBtn(w.ru, '🔊 들어보기', 'link small')}</div>
      <div class="hint" id="hint" hidden>첫 글자: <b class="ru">${esc(stripStress(w.ru)[0])}</b> · ${stripStress(w.ru).replace(/[^\p{L}]/gu, '').length}글자${w.pron ? ` · 발음 ${esc(w.pron)}` : ''}</div>`;
    $('#btn-hint').addEventListener('click', e => { $('#hint').hidden = false; e.target.hidden = true; });
  } else {
    $('#btn-peek').hidden = false;
    peek();
  }
}

// 글자 모드: 단어를 N초 보여준 뒤 가리기
function peek() {
  const { w } = cur();
  const sec = store.settings.showSeconds;
  const pr = $('#prompt');
  clearTimeout(peekTimer);
  pad.setEnabled(false);
  $('#pad-overlay').hidden = false;
  $('#btn-peek').disabled = true;
  pr.innerHTML = `
    <div class="label">잘 보고 기억하세요</div>
    <div class="q ru">${esc(w.ru)} ${sayBtn(w.ru)}</div>
    <div class="timer"><i id="timer-i"></i></div>`;
  autoSay(w.ru);
  const bar = $('#timer-i');
  bar.animate([{ transform: 'scaleX(1)' }, { transform: 'scaleX(0)' }], { duration: sec * 1000, easing: 'linear', fill: 'forwards' });
  if (cur().peeks === undefined) cur().peeks = 0;
  peekTimer = setTimeout(() => {
    if (!sess || sess.revealed) return;
    cur().peeks++;
    pr.innerHTML = `
      <div class="label">기억해서 쓰세요</div>
      <div class="q hidden-word">${'•'.repeat(Math.min(12, Math.max(3, stripStress(w.ru).length)))}</div>
      <div class="sub small">${cur().peeks > 1 ? `다시 보기 ${cur().peeks - 1}회` : '&nbsp;'}</div>`;
    pad.setEnabled(true);
    $('#pad-overlay').hidden = true;
    $('#btn-peek').disabled = false;
  }, sec * 1000);
}

async function reveal() {
  if (!sess || sess.revealed) return;
  clearTimeout(peekTimer);
  sess.revealed = true;
  const { w } = cur();
  pad.setEnabled(false);
  $('#pad-overlay').hidden = true;
  $('#study-card').classList.add('revealed');
  $('#tools').hidden = true;
  $('#actions-ask').hidden = true; $('#actions-grade').hidden = false;
  const pr = $('#prompt');
  pr.classList.add('answer');
  pr.innerHTML = `
    <div class="label">정답</div>
    <div class="q ru">${esc(w.ru)} ${sayBtn(w.ru)}</div>
    <div class="sub">${esc(w.ko)}${w.pron ? ` · <span class="small">[${esc(w.pron)}]</span>` : ''}</div>
    ${w.ex ? `<div class="ex"><span class="ru">${esc(w.ex)}</span>${w.exKo ? `<div class="muted small">${esc(w.exKo)}</div>` : ''}</div>` : ''}
    <div class="ai" id="ai" hidden></div>`;
  autoSay(w.ru);
  pad.setFit(true); // 정답 칸 때문에 필기 영역이 줄어도 전체가 보이도록 축소·가운데 정렬
  requestAnimationFrame(() => pad.resize());

  // 자동 채점(나중에): 결과는 제안으로만 표시, 최종 판단은 사용자
  const g = getGrader(store.settings.grader);
  if (g.id !== 'manual' && !pad.isEmpty()) {
    const ai = $('#ai'); ai.hidden = false; ai.textContent = 'AI 채점 중…';
    try {
      const r = await g.grade({ image: pad.toDataURL(), word: w }, store.settings);
      if (r) ai.innerHTML = `AI 판단: <b>${r.correct ? '맞음' : '틀림'}</b>${r.read ? ` · 읽은 글자 "${esc(r.read)}"` : ''}`;
    } catch (e) { ai.textContent = 'AI 채점 실패: ' + e.message; }
  }
}

function grade(ok) {
  if (!sess || !sess.revealed) return;
  const { w } = cur();
  store.record(w.id, ok, store.settings.mode, nextProgress(store.prog(w.id), ok));
  checkIn();
  sess.results.push({ w, ok });
  sess.i++;
  if (sess.i >= sess.queue.length) return finish();
  showQuestion();
}

function finish() {
  clearTimeout(peekTimer); tts.stop();
  const r = sess.results;
  const right = r.filter(x => x.ok).length;
  const wrong = r.filter(x => !x.ok).map(x => x.w);
  const { label, replay } = sess;
  const total = sess.queue.length;
  sess = null;
  $('#study-card').hidden = true;
  const el = $('#study-summary'); el.hidden = false;
  el.innerHTML = `
    <div class="panel">
      <h2>${esc(label)} 결과</h2>
      <div class="summary-score">${pct(right, r.length)}%</div>
      <p class="muted" style="text-align:center;margin:0 0 12px">${r.length}문제 중 ${right}개 맞음${r.length < total ? ` · ${total - r.length}문제는 풀지 않음` : ''}</p>
      ${wrong.length ? `<h3>틀린 단어 ${wrong.length}개</h3><ul class="list">${wrong.map(w => `<li><div class="w"><b>${esc(w.ru)}</b><div>${esc(w.ko)}</div></div>${sayBtn(w.ru)}<span class="badge">${esc(store.session(w.sessionId)?.title || '')}</span></li>`).join('')}</ul>` : (r.length ? '<p style="text-align:center">모두 맞았어요! 🎉</p>' : '')}
      <div class="stack" style="margin-top:12px">
        ${wrong.length ? '<button type="button" class="btn primary big" id="again-wrong">틀린 단어만 다시 하기</button>' : ''}
        <button type="button" class="btn big ${wrong.length ? '' : 'primary'}" id="again-same">같은 설정으로 다시</button>
        <button type="button" class="btn big" id="back-setup">설정으로 돌아가기</button>
      </div>
    </div>`;
  $('#back-setup').addEventListener('click', renderSetup);
  $('#again-same').addEventListener('click', () => startSession(replay(), label, replay));
  const aw = $('#again-wrong');
  if (aw) aw.addEventListener('click', () => {
    const again = () => orderWords(wrong, Q().order === 'seq' ? 'seq' : 'random', progFn);
    startSession(again(), '틀린 단어 다시', again);
  });
}

$('#btn-undo').addEventListener('click', () => pad.undo());
$('#btn-clear').addEventListener('click', () => pad.clear());
$('#btn-peek').addEventListener('click', peek);
$('#btn-reveal').addEventListener('click', reveal);
$('#btn-right').addEventListener('click', () => grade(true));
$('#btn-wrong').addEventListener('click', () => grade(false));
$('#btn-quit').addEventListener('click', () => {
  if (sess.results.length) finish();
  else { clearTimeout(peekTimer); sess = null; renderSetup(); }
});

function stripStress(s) { return s.normalize('NFD').replace(/́/g, '').normalize('NFC'); }

/* ---------------- 엑셀·CSV로 단어 추가 ---------------- */
const normRu = s => stripStress(String(s)).toLowerCase().replace(/\s+/g, ' ').trim();

async function importSpreadsheet(file) {
  let book;
  try { book = await readSpreadsheet(file); }
  catch (e) { return notice(e.message || '파일을 읽지 못했어요.'); }
  const sheets = book.sheets.map(s => ({ name: s.name, ...rowsToWords(s.rows) })).filter(s => s.words.length);
  if (!sheets.length) return notice('파일에서 단어를 찾지 못했어요. 첫 번째 열에 러시아어, 두 번째 열에 뜻이 있어야 해요. (첫 줄은 "단어 / 뜻" 같은 제목이어도 돼요)');
  showSheetImport(file.name, sheets);
}

// 회차 열 값(3, "3회차", "Day 3", "동사")을 회차로: 숫자면 n번째 회차, 아니면 같은 이름의 회차, 없으면 새로 만듦
function roundSession(key, created) {
  const k = String(key).trim();
  const m = k.match(/^(?:day\s*)?(\d+)\s*(?:회차|일차|일|과|day)?$/i);
  if (m) {
    const n = +m[1];
    if (store.sessions[n - 1]) return store.sessions[n - 1];
    const title = `Day ${n}`;
    return store.sessions.find(s => s.title === title) || created(title);
  }
  return store.sessions.find(s => s.title === k) || created(k);
}

function showSheetImport(fileName, sheets) {
  const hasRound = sheets.some(s => s.hasRound);
  const multi = sheets.length > 1;
  const st = { sheet: multi ? 'all' : '0', target: hasRound ? 'round' : 'new', skipDup: true };
  const m = openModal('<div id="imp-body"></div>');
  m.querySelector('.sheet').classList.add('wide');

  const srcWords = () => (st.sheet === 'all' ? sheets.flatMap(s => s.words) : sheets[+st.sheet].words);
  const render = () => {
    const words = srcWords();
    const skipped = st.sheet === 'all' ? sheets.reduce((a, s) => a + s.skipped, 0) : sheets[+st.sheet].skipped;
    const ss = store.sessions;
    const opt = (v, t, d) => `<button type="button" class="opt ${st.target === v ? 'on' : ''}" data-tg="${v}"><b>${t}</b><small>${d}</small></button>`;
    m.querySelector('#imp-body').innerHTML = `
      <h2 style="margin:0 0 4px;font-size:17px">엑셀에서 단어 추가</h2>
      <p class="muted small" style="margin:0 0 10px">${esc(fileName)} · 단어 <b>${words.length}개</b>${skipped ? ` · 뜻이나 단어가 빈 줄 ${skipped}개는 건너뜀` : ''}</p>
      ${multi ? `<label class="field">시트<select id="imp-sheet">
          <option value="all" ${st.sheet === 'all' ? 'selected' : ''}>모든 시트 (${sheets.reduce((a, s) => a + s.words.length, 0)}개)</option>
          ${sheets.map((s, i) => `<option value="${i}" ${st.sheet === String(i) ? 'selected' : ''}>${esc(s.name)} (${s.words.length}개)</option>`).join('')}
        </select></label>` : ''}
      <h3 style="margin:12px 0 6px;font-size:14px">어디에 넣을까요?</h3>
      <div class="opts">
        ${hasRound ? opt('round', '회차 열 기준으로', '파일의 "회차" 열대로 나눠 넣기') : ''}
        ${multi ? opt('sheet', '시트마다 회차 하나씩', '시트 이름 = 회차 이름') : ''}
        ${opt('new', '새 회차로', '새 회차를 만들어 넣기')}
        ${ss.length ? opt('existing', '기존 회차에', '이미 있는 회차에 추가') : ''}
      </div>
      ${st.target === 'new' ? `<label class="field" style="margin-top:10px">새 회차 이름<input class="inp" id="imp-name" value="${esc(st.name ?? `Day ${ss.length + 1}`)}"></label>` : ''}
      ${st.target === 'existing' ? `<label class="field" style="margin-top:10px">회차<select id="imp-exist">${ss.map(s => `<option value="${esc(s.id)}" ${st.exist === s.id ? 'selected' : ''}>${esc(s.title)} (${s.words.length})</option>`).join('')}</select></label>` : ''}
      <label class="check toggle"><input type="checkbox" id="imp-dup" ${st.skipDup ? 'checked' : ''}><span class="grow"><b>이미 있는 단어는 건너뛰기</b><small class="muted"> 어느 회차에든 같은 러시아어가 있으면</small></span></label>
      <h3 style="margin:12px 0 6px;font-size:14px">미리보기</h3>
      <div class="imp-preview"><table class="tbl">
        <tr><th>러시아어</th><th>뜻</th>${hasRound ? '<th>회차</th>' : ''}</tr>
        ${words.slice(0, 6).map(w => `<tr><td class="ru">${esc(w.ru)}</td><td>${esc(w.ko)}</td>${hasRound ? `<td>${esc(w.round)}</td>` : ''}</tr>`).join('')}
      </table>${words.length > 6 ? `<p class="muted small" style="margin:6px 0 0">… 외 ${words.length - 6}개</p>` : ''}</div>
      <div class="actions two" style="margin-top:14px">
        <button type="button" class="btn" id="imp-cancel">취소</button>
        <button type="button" class="btn primary" id="imp-go">${words.length}개 추가</button>
      </div>`;
    const q = s => m.querySelector(s);
    q('#imp-cancel').onclick = () => m.remove();
    m.querySelectorAll('[data-tg]').forEach(b => (b.onclick = () => { st.target = b.dataset.tg; render(); }));
    if (q('#imp-sheet')) q('#imp-sheet').onchange = e => { st.sheet = e.target.value; render(); };
    if (q('#imp-name')) q('#imp-name').oninput = e => (st.name = e.target.value);
    if (q('#imp-exist')) { st.exist = q('#imp-exist').value; q('#imp-exist').onchange = e => (st.exist = e.target.value); }
    q('#imp-dup').onchange = e => (st.skipDup = e.target.checked);
    q('#imp-go').onclick = () => {
      if (st.target === 'new' && !(st.name ?? `Day ${ss.length + 1}`).trim()) return toast('회차 이름을 입력하세요.');
      const r = runSheetImport(sheets, st);
      m.remove();
      openSession = r.firstSession;
      renderWords();
      toast(r.added ? `단어 ${r.added}개를 추가했어요.${r.dup ? ` (이미 있는 ${r.dup}개 건너뜀)` : ''}${r.created ? ` 새 회차 ${r.created}개` : ''}` : `새로 추가할 단어가 없어요. ${r.dup}개 모두 이미 있어요.`);
    };
  };
  render();
}

function runSheetImport(sheets, st) {
  const words = st.sheet === 'all' ? sheets.flatMap(s => s.words.map(w => ({ ...w, sheet: s.name }))) : sheets[+st.sheet].words.map(w => ({ ...w, sheet: sheets[+st.sheet].name }));
  let created = 0;
  const made = [];
  const make = title => { const s = store.addSession({ title, date: today() }, false); made.push(s.id); return s; };
  // 단어마다 넣을 회차 정하기
  const groups = new Map();
  const put = (s, w) => { if (!groups.has(s.id)) groups.set(s.id, []); groups.get(s.id).push(w); };
  if (st.target === 'round') {
    // 숫자 회차는 작은 번호부터 만들어야 순서가 맞음
    const keys = [...new Set(words.map(w => w.round || '회차 없음'))]
      .sort((a, b) => (parseInt(a.replace(/\D/g, '')) || 1e9) - (parseInt(b.replace(/\D/g, '')) || 1e9));
    const map = new Map(keys.map(k => [k, roundSession(k, make)]));
    words.forEach(w => put(map.get(w.round || '회차 없음'), w));
  } else if (st.target === 'sheet') {
    const map = new Map();
    words.forEach(w => {
      if (!map.has(w.sheet)) map.set(w.sheet, store.sessions.find(s => s.title === w.sheet) || make(w.sheet));
      put(map.get(w.sheet), w);
    });
  } else if (st.target === 'existing') {
    words.forEach(w => put(store.session(st.exist), w));
  } else {
    const s = make((st.name ?? `Day ${store.sessions.length + 1}`).trim());
    words.forEach(w => put(s, w));
  }
  let added = 0, dup = 0;
  const have = new Set(store.allWords().map(w => normRu(w.ru))); // 어느 회차에든 이미 있는 단어
  for (const [sid, list] of groups) {
    const toAdd = [];
    for (const w of list) {
      const k = normRu(w.ru);
      if (st.skipDup && have.has(k)) { dup++; continue; }
      have.add(k); toAdd.push(w);
    }
    if (toAdd.length) store.addWords(sid, toAdd);
    added += toAdd.length;
  }
  // 새로 만들었는데 전부 중복이라 비어 버린 회차는 지움
  store.data.sessions = store.sessions.filter(s => !(made.includes(s.id) && !s.words.length));
  created = made.filter(id => store.session(id)).length;
  store.saveData();
  const first = [...groups.keys()].find(id => store.session(id));
  return { added, dup, created, firstSession: first };
}

/* ---------------- 단어 관리 ---------------- */
let openSession = null;

function renderWords() {
  const el = $('#view-words');
  const nextNo = store.sessions.length + 1;
  el.innerHTML = `
    <div class="panel">
      <h2>새 회차 추가</h2>
      <div class="row">
        <input class="inp grow" id="ns-title" placeholder="회차 이름" value="Day ${nextNo}">
        <input class="inp" id="ns-date" type="date" value="${today()}" style="width:auto">
      </div>
      <input class="inp" id="ns-sub" placeholder="주제 (선택)" style="margin-top:8px">
      <button type="button" class="btn primary" id="ns-add" style="margin-top:8px;width:100%">회차 만들기</button>
    </div>
    <div class="panel">
      <h2>엑셀·CSV 파일로 단어 추가</h2>
      <p class="muted small" style="margin:0 0 10px">A열 러시아어, B열 뜻, C열 예문, D열 예문 뜻, E열 발음 순서예요. 첫 줄에 "단어 / 뜻" 같은 제목이 있어도 되고, <b>"회차" 열</b>이 있으면 회차별로 나눠 넣을 수 있어요.</p>
      <label class="btn primary file-btn">📄 엑셀(.xlsx) 또는 CSV 파일 고르기<input type="file" id="w-sheet" accept=".xlsx,.csv,.tsv,.txt,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/csv" hidden></label>
    </div>
    ${store.sessions.map(s => sessionBlock(s)).join('') || '<p class="muted">회차가 없어요.</p>'}
    <div class="panel">
      <h2>JSON 파일</h2>
      <p class="muted small" style="margin-top:0">단어 데이터를 JSON으로 내보내거나 불러옵니다. (학습 기록까지 백업하려면 설정 탭)</p>
      <div class="row">
        <button type="button" class="btn" id="w-export">단어 JSON 내보내기</button>
        <button type="button" class="btn" id="w-import">JSON 불러오기</button>
      </div>
    </div>`;

  $('#ns-add').addEventListener('click', () => {
    const title = $('#ns-title').value.trim();
    if (!title) return toast('회차 이름을 입력하세요.');
    const s = store.addSession({ title, date: $('#ns-date').value, subtitle: $('#ns-sub').value.trim() });
    openSession = s.id;
    renderWords();
    toast('회차를 만들었어요. 단어를 추가하세요.');
  });
  $$('details.sess').forEach(d => d.addEventListener('toggle', () => { if (d.open) openSession = d.dataset.id; }));
  $$('[data-act]', el).forEach(b => b.addEventListener('click', onWordAction));
  $('#w-export').addEventListener('click', () => showExport(`russian-words-${today()}.json`, store.data));
  $('#w-sheet').addEventListener('change', e => { const f = e.target.files[0]; e.target.value = ''; if (f) importSpreadsheet(f); });
  $('#w-import').addEventListener('click', () => showImport(t => importText(t, renderWords)));
}

function sessionBlock(s) {
  const words = s.words;
  const stats = words.reduce((a, w) => { const p = store.prog(w.id); a.c += p.correct; a.t += p.correct + p.wrong; return a; }, { c: 0, t: 0 });
  return `
  <details class="sess" data-id="${esc(s.id)}" ${openSession === s.id ? 'open' : ''}>
    <summary>
      <div class="sess-title"><b>${esc(s.title)}</b><span>${[s.date, s.subtitle, words.length + '단어'].filter(Boolean).map(esc).join(' · ')}</span></div>
      ${stats.t ? `<span class="badge">${pct(stats.c, stats.t)}%</span>` : ''}
    </summary>
    <div class="body">
      <div class="row">
        <input class="inp grow" data-f="title" value="${esc(s.title)}" aria-label="회차 이름">
        <input class="inp" data-f="date" type="date" value="${esc(s.date)}" style="width:auto" aria-label="날짜">
      </div>
      <input class="inp" data-f="subtitle" value="${esc(s.subtitle || '')}" placeholder="주제 (선택)" style="margin-top:8px">
      <div class="row" style="margin-top:8px">
        <button type="button" class="btn sm" data-act="save-sess" data-s="${esc(s.id)}">회차 정보 저장</button>
        <button type="button" class="btn sm" data-act="study-sess" data-s="${esc(s.id)}" ${words.length ? '' : 'disabled'}>이 회차 연습</button>
        <button type="button" class="btn sm danger" data-act="del-sess" data-s="${esc(s.id)}">회차 삭제</button>
      </div>

      <h3>단어 추가</h3>
      <div class="stack">
        <input class="inp" data-n="ru" placeholder="러시아어 (필수)" lang="ru" autocapitalize="off" autocomplete="off" spellcheck="false">
        <input class="inp" data-n="ko" placeholder="한국어 뜻 (필수)">
        <input class="inp" data-n="ex" placeholder="예문 (선택)" lang="ru">
        <input class="inp" data-n="exKo" placeholder="예문 뜻 (선택)">
        <input class="inp" data-n="pron" placeholder="발음 (선택)">
        <button type="button" class="btn primary" data-act="add-word" data-s="${esc(s.id)}">단어 추가</button>
      </div>
      <details style="margin-top:10px">
        <summary class="muted small" style="cursor:pointer">여러 개 한 번에 붙여넣기</summary>
        <p class="muted small">한 줄에 한 단어: <code>러시아어 | 뜻 | 예문 | 예문 뜻 | 발음</code><br>엑셀에서 복사한 표(탭 구분)도 그대로 붙여넣을 수 있어요.</p>
        <textarea class="inp" data-n="bulk" placeholder="привет | 안녕&#10;спасибо | 감사합니다"></textarea>
        <button type="button" class="btn" data-act="bulk-add" data-s="${esc(s.id)}" style="margin-top:8px;width:100%">붙여넣은 단어 추가</button>
      </details>

      <h3>단어 목록 (${words.length})</h3>
      <ul class="list">
        ${words.map(w => {
          const p = store.prog(w.id);
          return `<li>
            <div class="w"><b>${esc(w.ru)}</b><div>${esc(w.ko)}${w.ex ? ` · <i>${esc(w.ex)}</i>` : ''}</div></div>
            ${sayBtn(w.ru)}<span class="badge">${p.box ? '박스 ' + p.box : '새'}</span>
            <button type="button" class="iconbtn" data-act="del-word" data-s="${esc(s.id)}" data-w="${esc(w.id)}" aria-label="삭제">🗑</button>
          </li>`;
        }).join('') || '<li class="muted">아직 단어가 없어요.</li>'}
      </ul>
    </div>
  </details>`;
}

async function onWordAction(e) {
  const b = e.currentTarget;
  const sid = b.dataset.s;
  const box = b.closest('details.sess');
  openSession = sid;
  switch (b.dataset.act) {
    case 'save-sess': {
      const v = f => $(`[data-f="${f}"]`, box).value.trim();
      if (!v('title')) return toast('회차 이름을 입력하세요.');
      store.updateSession(sid, { title: v('title'), date: v('date'), subtitle: v('subtitle') });
      toast('저장했어요.'); renderWords(); break;
    }
    case 'del-sess': {
      const s = store.session(sid);
      if (!(await ask(`'${s.title}' 회차와 단어 ${s.words.length}개, 학습 기록을 삭제할까요?`, { ok: '삭제', danger: true }))) return;
      store.deleteSession(sid); openSession = null; renderWords(); break;
    }
    case 'study-sess':
      startSession(buildQueue(store.session(sid).words.map(w => ({ ...w, sessionId: sid })), id => store.prog(id), { size: 0, onlyDue: false }), store.session(sid).title + ' 연습');
      break;
    case 'add-word': {
      const g = n => $(`[data-n="${n}"]`, box).value;
      if (!g('ru').trim() || !g('ko').trim()) return toast('러시아어와 뜻은 꼭 입력하세요.');
      store.addWord(sid, { ru: g('ru'), ko: g('ko'), ex: g('ex'), exKo: g('exKo'), pron: g('pron') });
      renderWords();
      toast('추가했어요.');
      const nb = $(`details.sess[data-id="${CSS.escape(sid)}"] [data-n="ru"]`);
      if (nb) nb.focus();
      break;
    }
    case 'bulk-add': {
      const lines = $('[data-n="bulk"]', box).value.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
      let n = 0;
      for (const l of lines) {
        const c = l.split(l.includes('\t') ? '\t' : '|').map(x => x.trim());
        if (c[0] && c[1]) { store.addWord(sid, { ru: c[0], ko: c[1], ex: c[2], exKo: c[3], pron: c[4] }); n++; }
      }
      renderWords(); toast(n ? `${n}개 추가했어요.` : '추가할 줄이 없어요. "러시아어 | 뜻" 형식으로 써 주세요.');
      break;
    }
    case 'del-word': {
      const w = store.word(b.dataset.w);
      if (!(await ask(`'${w.ru}' 단어를 삭제할까요?`, { ok: '삭제', danger: true }))) return;
      store.deleteWord(sid, b.dataset.w); renderWords(); break;
    }
  }
}

/* ---------------- 통계 ---------------- */
function renderStats() {
  const el = $('#view-stats');
  const all = store.allWords();
  const progs = all.map(w => ({ w, p: store.prog(w.id) }));
  const tot = progs.reduce((a, x) => { a.c += x.p.correct; a.t += x.p.correct + x.p.wrong; return a; }, { c: 0, t: 0 });
  const startOfDay = new Date(); startOfDay.setHours(0, 0, 0, 0);
  const todayLog = store.log.filter(l => l.t >= startOfDay.getTime());
  const boxes = Array.from({ length: BOXES + 1 }, (_, b) => progs.filter(x => x.p.box === b).length);
  const maxBox = Math.max(1, ...boxes);
  const wrongList = progs.filter(x => x.p.wrong > 0)
    .sort((a, b) => b.p.wrong - a.p.wrong || pct(a.p.correct, a.p.correct + a.p.wrong) - pct(b.p.correct, b.p.correct + b.p.wrong))
    .slice(0, 30);

  el.innerHTML = `
    ${calendarPanel()}
    <div class="panel">
      <h2>전체</h2>
      <div class="big-stats">
        <div><b>${pct(tot.c, tot.t)}%</b><span>정답률</span></div>
        <div><b>${progs.filter(x => x.p.box > 0).length}<small class="muted">/${all.length}</small></b><span>학습한 단어</span></div>
        <div><b>${todayLog.length}</b><span>오늘 푼 문제</span></div>
      </div>
      <h3>Leitner 박스</h3>
      <div class="boxes">
        ${boxes.map((n, b) => `<div class="col"><b>${n}</b><i style="height:${(n / maxBox) * 70}%;${b === 0 ? 'background:var(--line)' : ''}"></i>${b ? '박스 ' + b : '새 단어'}<span>${b ? INTERVAL_LABEL[b] : ''}</span></div>`).join('')}
      </div>
      <p class="muted small" style="margin-bottom:0">맞히면 다음 박스로, 틀리면 박스 1로 돌아가요. 박스 1은 매번, 박스 5는 8일마다 나옵니다.</p>
    </div>

    <div class="panel">
      <h2>회차별 정답률</h2>
      <table class="tbl">
        <tr><th>회차</th><th>정답률</th><th class="num">시도</th></tr>
        ${store.sessions.map(s => {
          const r = s.words.reduce((a, w) => { const p = store.prog(w.id); a.c += p.correct; a.t += p.correct + p.wrong; if (p.box) a.l++; return a; }, { c: 0, t: 0, l: 0 });
          return `<tr>
            <td><b>${esc(s.title)}</b><div class="muted small">${[s.date, `${r.l}/${s.words.length} 학습`].filter(Boolean).map(esc).join(' · ')}</div></td>
            <td style="width:40%">${r.t ? `<div class="row" style="flex-wrap:nowrap"><div class="meter grow"><i style="width:${pct(r.c, r.t)}%"></i></div><span class="small">${pct(r.c, r.t)}%</span></div>` : '<span class="muted small">기록 없음</span>'}</td>
            <td class="num">${r.t}</td>
          </tr>`;
        }).join('')}
      </table>
    </div>

    <div class="panel">
      <h2>자주 틀리는 단어</h2>
      ${wrongList.length ? `
        <ul class="list">${wrongList.map(({ w, p }) => `
          <li><div class="w"><b>${esc(w.ru)}</b><div>${esc(w.ko)} · ${esc(store.session(w.sessionId)?.title || '')}</div></div>
          <span class="badge bad">틀림 ${p.wrong}/${p.correct + p.wrong}</span></li>`).join('')}
        </ul>
        <button type="button" class="btn primary big" id="study-wrong" style="margin-top:12px">이 단어들만 연습</button>` : '<p class="muted">아직 틀린 단어가 없어요.</p>'}
    </div>`;
  $$('[data-cal]', el).forEach(b => b.addEventListener('click', () => { calOffset += +b.dataset.cal; renderStats(); }));
  const sw = $('#study-wrong');
  if (sw) sw.addEventListener('click', () => startSession(wrongList.map(x => x.w), '자주 틀리는 단어'));
}

/* ---------------- 설정 ---------------- */
function renderSettings() {
  const s = store.settings;
  const el = $('#view-settings');
  el.innerHTML = `
    <div class="panel stack">
      <h2>학습</h2>
      <label class="field">글자 모드 보여주는 시간: <b id="st-sec-v">${s.showSeconds}초</b>
        <input type="range" id="st-sec" min="1" max="5" step="0.5" value="${s.showSeconds}">
      </label>
    </div>
    <div class="panel stack">
      <h2>발음 🔊</h2>
      <label class="check toggle"><input type="checkbox" id="st-say-auto" ${s.speakAuto ? 'checked' : ''}><span>단어가 나오면 자동으로 발음 듣기<br><small class="muted">글자 모드는 단어를 보여줄 때, 뜻 모드는 정답을 볼 때</small></span></label>
      <div class="field">읽는 속도
        <div class="opts speed" style="margin-top:6px">
          ${[[0.6, '천천히'], [0.9, '보통'], [1.1, '빠르게']].map(([v, l]) => `<button type="button" class="opt ${s.speakRate === v ? 'on' : ''}" data-rate="${v}">${l}</button>`).join('')}
        </div>
      </div>
      <button type="button" class="btn" id="st-say-test">🔊 들어보기: Здравствуйте</button>
      <p class="muted small" style="margin:0" id="st-say-info"></p>
    </div>
    <div class="panel stack">
      <h2>채점 방식</h2>
      ${Object.values(graders).map(g => `
        <label class="row" style="gap:10px"><input type="radio" name="grader" value="${g.id}" ${s.grader === g.id ? 'checked' : ''} ${g.available ? '' : 'disabled'}> ${esc(g.label)}</label>`).join('')}
      <p class="muted small" style="margin:0">AI 자동 채점은 나중에 추가될 예정이에요. 켜지면 필기 이미지를 보내 판단을 제안하고, 최종 맞음/틀림은 직접 고릅니다.</p>
    </div>
    <div class="panel stack">
      <h2>백업</h2>
      <p class="muted small" style="margin:0">단어 + 학습 기록 + 설정을 한 파일로 저장/복원합니다. 브라우저 데이터를 지우면 기록이 사라지니 가끔 백업하세요.</p>
      <div class="row">
        <button type="button" class="btn" id="st-export">전체 백업 저장</button>
        <button type="button" class="btn" id="st-import">백업 불러오기</button>
      </div>
    </div>
    <div class="panel stack">
      <h2>초기화</h2>
      <div class="row">
        <button type="button" class="btn danger" id="st-reset-prog">학습 기록 지우기</button>
        <button type="button" class="btn danger" id="st-reset-words">기본 단어로 되돌리기</button>
      </div>
    </div>
    <p class="muted small" style="text-align:center">오프라인 지원 PWA · 데이터는 이 기기에만 저장됩니다</p>`;

  const sec = $('#st-sec');
  sec.addEventListener('input', () => { store.setSetting('showSeconds', +sec.value); $('#st-sec-v').textContent = sec.value + '초'; });
  $('#st-say-auto').addEventListener('change', e => store.setSetting('speakAuto', e.target.checked));
  $$('[data-rate]').forEach(b => b.addEventListener('click', () => {
    store.setSetting('speakRate', +b.dataset.rate);
    $$('[data-rate]').forEach(x => x.classList.toggle('on', x === b));
    say('Здравствуйте');
  }));
  $('#st-say-test').addEventListener('click', () => say('Здравствуйте'));
  const info = () => { const el = $('#st-say-info'); if (!el) return; const h = tts.hasRussian(); el.textContent = !tts.supported() ? '이 브라우저는 발음 기능을 지원하지 않아요.' : h === false ? RU_MISSING : '기기에 들어 있는 러시아어 음성으로 읽어요. 음성이 기기에 설치돼 있으면 인터넷 없이도 돼요.'; };
  info(); setTimeout(info, 800);
  $$('input[name=grader]').forEach(r => r.addEventListener('change', () => store.setSetting('grader', r.value)));
  $('#st-export').addEventListener('click', () => showExport(`russian-backup-${today()}.json`, store.exportAll()));
  $('#st-import').addEventListener('click', () => showImport(t => importText(t, renderSettings)));
  $('#st-reset-prog').addEventListener('click', async () => {
    if (await ask('모든 학습 기록(박스, 정답률)을 지울까요? 단어와 출석 기록은 남습니다.', { ok: '지우기', danger: true })) { store.resetProgress(); toast('학습 기록을 지웠어요.'); }
  });
  $('#st-reset-words').addEventListener('click', async () => {
    if (!(await ask('추가한 단어와 학습 기록이 모두 지워지고 기본 단어(Day 1~5)로 돌아갑니다. 계속할까요?', { ok: '되돌리기', danger: true }))) return;
    await store.resetWords(); store.setSetting('selected', []); toast('기본 단어로 되돌렸어요.');
  });
}

/* ---------------- 파일 ---------------- */
async function importText(text, after) {
  let obj;
  try { obj = JSON.parse(text); } catch { return notice('JSON 형식이 아니에요. 내보낸 내용을 그대로 붙여넣었는지 확인하세요.'); }
  const isFull = obj && obj.app === 'russian-dictation';
  if (!(await ask(isFull ? '백업으로 현재 단어와 학습 기록을 모두 바꿀까요?' : '불러온 단어로 현재 단어 목록을 바꿀까요? (같은 id의 학습 기록은 유지)', { ok: '바꾸기' }))) return;
  try {
    const kind = store.importAny(obj);
    renderMode();
    toast(kind === 'full' ? '백업을 복원했어요.' : '단어를 불러왔어요.');
    after();
  } catch (e) { notice('불러오기 실패: ' + e.message); }
}

/* ---------------- 출석 ---------------- */
const WD = ['일', '월', '화', '수', '목', '금', '토'];
let calOffset = 0; // 통계 달력: 0 = 이번 달

// 오늘 첫 학습이면 출석 처리 + 축하
function checkIn() {
  if (!store.markToday()) return;
  const { current } = streakInfo(store.days);
  toast(current > 1 ? `🔥 출석 완료! 연속 ${current}일째 학습 중` : '🔥 오늘 출석 완료!');
}

function streakBanner() {
  const st = streakInfo(store.days);
  const set = new Set(store.days);
  const now = new Date();
  const week = Array.from({ length: 7 }, (_, i) => addDays(now, i - 6));
  const msg = st.doneToday
    ? (st.current > 1 ? `연속 ${st.current}일째 학습!` : '오늘 출석 완료!')
    : (st.current ? `연속 ${st.current}일째 학습 중` : '오늘부터 연속 학습 시작!');
  const sub = st.doneToday
    ? `최장 기록 ${st.longest}일 · 총 ${st.total}일 출석`
    : (st.current ? `오늘 한 문제만 풀어도 ${st.current + 1}일째가 돼요` : '문제를 풀거나 연습장에 쓰면 출석돼요');
  return `
    <div class="panel streak ${st.doneToday ? 'done' : ''}">
      <div class="flame" aria-hidden="true">🔥</div>
      <div class="grow"><b>${msg}</b><div class="muted small">${sub}</div></div>
      <div class="week" aria-label="최근 7일 출석">
        ${week.map(d => `<div class="${set.has(dateKey(d)) ? 'on' : ''} ${dateKey(d) === dateKey(now) ? 'today' : ''}"><i></i><span>${WD[d.getDay()]}</span></div>`).join('')}
      </div>
    </div>`;
}

function calendarPanel() {
  const st = streakInfo(store.days);
  const set = new Set(store.days);
  const base = new Date(); base.setDate(1); base.setMonth(base.getMonth() + calOffset);
  const y = base.getFullYear(), m = base.getMonth();
  const first = new Date(y, m, 1).getDay(), last = new Date(y, m + 1, 0).getDate();
  const todayK = dateKey();
  let cells = '';
  for (let i = 0; i < first; i++) cells += '<span></span>';
  for (let d = 1; d <= last; d++) {
    const k = dateKey(new Date(y, m, d));
    cells += `<span class="${set.has(k) ? 'on' : ''} ${k === todayK ? 'today' : ''}">${d}</span>`;
  }
  const monthCount = store.days.filter(k => { const d = parseKey(k); return d.getFullYear() === y && d.getMonth() === m; }).length;
  return `
    <div class="panel">
      <h2>출석</h2>
      <div class="big-stats">
        <div><b>🔥 ${st.current}</b><span>연속 학습일</span></div>
        <div><b>${st.longest}</b><span>최장 연속</span></div>
        <div><b>${st.total}</b><span>총 출석일</span></div>
      </div>
      <div class="cal-head">
        <button type="button" class="iconbtn" data-cal="-1" aria-label="이전 달">‹</button>
        <b>${y}년 ${m + 1}월 <span class="muted small">· ${monthCount}일 출석</span></b>
        <button type="button" class="iconbtn" data-cal="1" aria-label="다음 달" ${calOffset >= 0 ? 'disabled' : ''}>›</button>
      </div>
      <div class="cal">${WD.map(w => `<em>${w}</em>`).join('')}${cells}</div>
    </div>`;
}

/* ---------------- 연습장 ---------------- */
const SIZES = [{ v: 0.6, t: '가늘게' }, { v: 1, t: '보통' }, { v: 1.6, t: '굵게' }];
let refHidden = false;

function initPractice() {
  const sz = SIZES.findIndex(x => x.v === store.settings.practiceSize);
  freePad.size = SIZES[sz < 0 ? 1 : sz].v;
  freePad.onChange = () => { if (!freePad.isEmpty()) checkIn(); };
  $('#fp-pen').addEventListener('click', () => setTool(false));
  $('#fp-eraser').addEventListener('click', () => setTool(true));
  $('#fp-size').addEventListener('click', () => {
    const i = (SIZES.findIndex(x => x.v === freePad.size) + 1) % SIZES.length;
    freePad.size = SIZES[i].v; store.setSetting('practiceSize', freePad.size);
    renderTools();
  });
  $('#fp-undo').addEventListener('click', () => freePad.undo());
  $('#fp-clear').addEventListener('click', () => { freePad.clear(); toast('지웠어요. "되돌리기"로 되살릴 수 있어요.'); });
  $('#fp-prev').addEventListener('click', () => setPracticeWord(store.settings.practiceIdx - 1));
  $('#fp-next').addEventListener('click', () => setPracticeWord(store.settings.practiceIdx + 1));
  $('#fp-hide').addEventListener('click', () => { refHidden = !refHidden; renderPractice(); });
  $('#fp-days').addEventListener('click', e => {
    const c = e.target.closest('[data-day]'); if (!c) return;
    store.setSetting('practiceDay', c.dataset.day);
    setPracticeWord(0, true);
  });
  $('#fp-words').addEventListener('click', e => {
    const c = e.target.closest('[data-i]'); if (c) setPracticeWord(+c.dataset.i);
  });
  renderTools();
}

function setTool(erase) { freePad.erasing = erase; renderTools(); }
function renderTools() {
  $('#fp-pen').classList.toggle('on', !freePad.erasing);
  $('#fp-eraser').classList.toggle('on', freePad.erasing);
  $('#fp-size').textContent = '굵기: ' + SIZES.find(x => x.v === freePad.size).t;
}

function practiceSession() {
  const id = store.settings.practiceDay;
  return id === '' ? null : (store.session(id) || store.sessions[0] || null);
}

// 단어를 바꾸면 캔버스를 비움 (실수로 바꿨으면 '되돌리기'로 복구)
function setPracticeWord(i, force) {
  const s = practiceSession();
  const n = s ? s.words.length : 0;
  const idx = n ? Math.max(0, Math.min(n - 1, i)) : 0;
  if (!force && idx === store.settings.practiceIdx) return;
  store.setSetting('practiceIdx', idx);
  freePad.clear();
  renderPractice(true);
}

function renderPractice(scrollToWord) {
  const s = practiceSession();
  const sel = s ? s.id : '';
  $('#fp-days').innerHTML =
    `<button type="button" class="chip ${sel ? '' : 'on'}" data-day="">자유 쓰기</button>` +
    store.sessions.map(x => `<button type="button" class="chip ${x.id === sel ? 'on' : ''}" data-day="${esc(x.id)}">${esc(x.title)}<small>${x.words.length}</small></button>`).join('');

  const words = s ? s.words : [];
  const idx = Math.min(store.settings.practiceIdx || 0, Math.max(0, words.length - 1));
  $('#fp-words').hidden = !s;
  $('#fp-ref').hidden = !s;
  if (s) {
    $('#fp-words').innerHTML = words.length
      ? words.map((w, i) => `<button type="button" class="chip ru ${i === idx ? 'on' : ''}" data-i="${i}">${esc(w.ru)}</button>`).join('')
      : '<span class="muted small">이 회차에 단어가 없어요.</span>';
    const w = words[idx];
    $('#fp-ref-ru').textContent = w ? w.ru : '—';
    $('#fp-say').dataset.say = w ? w.ru : '';
    $('#fp-ref-ru').classList.toggle('blur', refHidden);
    $('#fp-ref-ko').textContent = w ? `${w.ko}${w.pron ? ' · ' + w.pron : ''}` : '';
    $('#fp-count').textContent = words.length ? `${idx + 1} / ${words.length}` : '';
    $('#fp-prev').disabled = idx <= 0;
    $('#fp-next').disabled = idx >= words.length - 1;
    $('#fp-hide').textContent = refHidden ? '보이기' : '가리기';
    if (scrollToWord) { const on = $('#fp-words .on'); if (on) on.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' }); }
  }
  const dayOn = $('#fp-days .on'); if (dayOn && !scrollToWord) dayOn.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  requestAnimationFrame(() => freePad.resize());
}

/* ---------------- 시작 ---------------- */
(async function main() {
  await store.init();
  pad = new Pad($('#pad'));
  freePad = new Pad($('#pad-free'), { guides: false });
  initPractice();
  renderMode();
  go('study');
  // 안드로이드 앱(APK) 안에서는 파일이 이미 앱에 들어 있으므로 오프라인 캐시 불필요
  if ('serviceWorker' in navigator && location.protocol !== 'file:' && location.hostname !== 'appassets.androidplatform.net') {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
})();

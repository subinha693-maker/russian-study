// 퀴즈 출제: 범위 → (오답만 필터) → 순서 → 문제 수
// 화면과 무관한 순수 함수들이라 따로 테스트할 수 있습니다.
import { isDue, BOXES } from './leitner.js';

export const DEFAULT_QUIZ = {
  scope: 'all',          // 'all' | 'range' | 'pick' | 'words'
  rangeFrom: '',         // 회차 id
  rangeTo: '',
  picked: [],            // 'pick': 고른 회차 id들
  wordSessions: [],      // 'words': 펼친 회차 id들
  wordIds: [],           // 'words': 고른 단어 id들
  wrongOnly: false,      // 오답만
  order: 'random',       // 'seq' | 'random' | 'roundRandom' | 'srs'
  count: 20,             // 'all' | 10 | 20 | 30 | 'custom'
  customCount: 15,
};

export const MASTERED_BOX = 4; // 이 박스 이상이면 "외운 단어"

// Fisher–Yates 셔플 (원본은 그대로, 새 배열 반환)
export function shuffle(arr, rand = Math.random) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// sessions: [{id, words:[...]}] (회차 순서대로). 반환: 범위 안 단어 (회차 순서, 등록 순서, 중복 없음)
export function scopeWords(sessions, q, prog) {
  let chosen;
  switch (q.scope) {
    case 'range': {
      const ids = sessions.map(s => s.id);
      let a = ids.indexOf(q.rangeFrom), b = ids.indexOf(q.rangeTo);
      if (a < 0) a = 0;
      if (b < 0) b = sessions.length - 1;
      chosen = sessions.slice(Math.min(a, b), Math.max(a, b) + 1);
      break;
    }
    case 'pick': chosen = sessions.filter(s => q.picked.includes(s.id)); break;
    case 'words': chosen = sessions.filter(s => q.wordSessions.includes(s.id)); break;
    default: chosen = sessions;
  }
  const pickedWords = q.scope === 'words' ? new Set(q.wordIds) : null;
  const seen = new Set();
  const out = [];
  for (const s of chosen) {
    for (const w of s.words) {
      if (seen.has(w.id)) continue;
      if (pickedWords && !pickedWords.has(w.id)) continue;
      if (q.wrongOnly && !(prog(w.id).wrong > 0)) continue;
      seen.add(w.id);
      out.push({ ...w, sessionId: s.id });
    }
  }
  return out;
}

// 간격 반복 순서: 복습할 때가 된 단어 먼저, 그 안에서는 낮은 박스(자주 틀림)일수록 앞쪽 (가중 랜덤)
export function srsOrder(words, prog, rand = Math.random) {
  const now = Date.now();
  return words
    .map(w => {
      const p = prog(w.id);
      const weight = Math.pow(2, BOXES - (p.box || 1.5)) * (1 + Math.min(p.wrong, 5) * 0.15);
      return { w, due: isDue(p, now) ? 1 : 0, k: Math.pow(rand(), 1 / weight) };
    })
    .sort((a, b) => b.due - a.due || b.k - a.k)
    .map(x => x.w);
}

export function orderWords(words, order, prog, rand = Math.random) {
  switch (order) {
    case 'seq': return words.slice();
    case 'roundRandom': {
      const groups = new Map();
      for (const w of words) {
        if (!groups.has(w.sessionId)) groups.set(w.sessionId, []);
        groups.get(w.sessionId).push(w);
      }
      return [...groups.values()].flatMap(g => shuffle(g, rand)); // 회차 순서 유지, 회차 안에서만 섞기
    }
    case 'srs': return srsOrder(words, prog, rand);
    default: return shuffle(words, rand);
  }
}

export function questionCount(q) {
  if (q.count === 'all') return Infinity;
  if (q.count === 'custom') return Math.max(1, Math.floor(+q.customCount || 1));
  return +q.count || Infinity;
}

// 최종 출제 목록: 같은 단어 중복 없음, 범위보다 많이 요청하면 있는 만큼만
export function buildQuiz(sessions, q, prog, rand = Math.random) {
  const pool = scopeWords(sessions, q, prog);
  return orderWords(pool, q.order, prog, rand).slice(0, questionCount(q));
}

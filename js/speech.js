// 러시아어 발음 (TTS)
// - 브라우저/아이패드: Web Speech API (speechSynthesis) 의 러시아어(ru-RU) 음성
// - 안드로이드 앱(APK): WebView에는 speechSynthesis가 없어서 앱이 넣어 준 window.AndroidTTS(안드로이드 TTS 엔진)를 사용
const bridge = () => (typeof window !== 'undefined' && window.AndroidTTS) || null;
const synth = () => (typeof speechSynthesis !== 'undefined' ? speechSynthesis : null);

let voice = null;
function pickVoice() {
  const s = synth();
  if (!s) return null;
  const ru = s.getVoices().filter(v => /^ru(-|_|$)/i.test(v.lang));
  // 기기 내장(오프라인) + ru-RU 음성 우선, 그 다음 Google 음성
  voice = ru.find(v => /ru[-_]RU/i.test(v.lang) && v.localService) || ru.find(v => /ru[-_]RU/i.test(v.lang)) || ru[0] || null;
  return voice;
}
if (synth()) {
  pickVoice();
  synth().addEventListener?.('voiceschanged', pickVoice);
}

// 강세 부호(́)는 읽기 엔진이 이상하게 읽을 수 있어 뺍니다
export function clean(text) {
  return String(text || '').normalize('NFD').replace(/́/g, '').normalize('NFC').replace(/\s+/g, ' ').trim();
}

export function supported() { return !!(bridge() || synth()); }

// 러시아어 음성이 실제로 있는지 (모르면 null)
export function hasRussian() {
  const b = bridge();
  if (b) { try { const a = b.available(); return a === 1 ? true : a === -1 ? false : null; } catch { return null; } }
  if (!synth()) return false;
  if (!synth().getVoices().length) return null; // 아직 목록을 못 받음
  return !!(voice || pickVoice());
}

export function speak(text, { rate = 0.9 } = {}) {
  const t = clean(text);
  if (!t) return false;
  const b = bridge();
  if (b) { try { b.speak(t, rate); return true; } catch { return false; } }
  const s = synth();
  if (!s) return false;
  s.cancel();
  const u = new SpeechSynthesisUtterance(t);
  u.lang = 'ru-RU';
  if (voice || pickVoice()) u.voice = voice;
  u.rate = rate;
  s.speak(u);
  return true;
}

export function stop() {
  const b = bridge();
  if (b) { try { b.stop(); } catch { /* 무시 */ } return; }
  synth()?.cancel();
}

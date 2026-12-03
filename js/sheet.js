// 엑셀(.xlsx) / CSV 읽기 — 외부 라이브러리 없이 동작 (오프라인 가능)
// xlsx = zip 안의 XML 파일들. 브라우저 내장 DecompressionStream으로 압축을 풉니다.

export async function readSpreadsheet(file) {
  const name = file.name.toLowerCase();
  if (name.endsWith('.csv') || name.endsWith('.tsv') || name.endsWith('.txt')) {
    return { sheets: [{ name: file.name.replace(/\.[^.]+$/, ''), rows: parseCSV(await file.text()) }] };
  }
  if (name.endsWith('.xls')) throw new Error('옛날 엑셀 형식(.xls)은 읽을 수 없어요. 엑셀에서 "다른 이름으로 저장 → .xlsx"로 저장한 뒤 다시 골라 주세요.');
  if (name.endsWith('.numbers')) throw new Error('Numbers 파일은 읽을 수 없어요. Numbers에서 "내보내기 → Excel(.xlsx)" 또는 CSV로 저장해 주세요.');
  return readXlsx(await file.arrayBuffer());
}

/* ---------- xlsx ---------- */
async function readXlsx(buf) {
  const zip = unzip(buf);
  const wb = await zip.xml('xl/workbook.xml');
  if (!wb) throw new Error('엑셀(.xlsx) 파일이 아니거나 손상된 파일이에요.');
  const rels = await zip.xml('xl/_rels/workbook.xml.rels');
  const relMap = {};
  if (rels) for (const r of els(rels, 'Relationship')) relMap[r.getAttribute('Id')] = r.getAttribute('Target');

  const sstDoc = await zip.xml('xl/sharedStrings.xml');
  const shared = sstDoc
    ? els(sstDoc, 'si').map(si => els(si, 't').filter(t => t.parentNode.localName !== 'rPh').map(t => t.textContent).join(''))
    : [];

  const sheets = [];
  for (const s of els(wb, 'sheet')) {
    const rid = s.getAttribute('r:id') || s.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id');
    let target = relMap[rid];
    if (!target) continue;
    target = target.startsWith('/') ? target.slice(1) : 'xl/' + target.replace(/^\.\//, '');
    const doc = await zip.xml(target);
    if (doc) sheets.push({ name: s.getAttribute('name') || '시트', rows: sheetRows(doc, shared) });
  }
  return { sheets };
}

function sheetRows(doc, shared) {
  const rows = [];
  for (const row of els(doc, 'row')) {
    const cells = [];
    let next = 0;
    for (const c of els(row, 'c')) {
      const ref = c.getAttribute('r');
      const col = ref ? colIndex(ref) : next;
      next = col + 1;
      const t = c.getAttribute('t');
      const v = els(c, 'v')[0]?.textContent ?? '';
      let val;
      if (t === 's') val = shared[+v] ?? '';
      else if (t === 'inlineStr') val = els(c, 't').map(x => x.textContent).join('');
      else if (t === 'b') val = v === '1' ? 'TRUE' : 'FALSE';
      else val = v;
      cells[col] = String(val).trim();
    }
    for (let i = 0; i < cells.length; i++) if (cells[i] === undefined) cells[i] = '';
    rows.push(cells);
  }
  return rows;
}

function colIndex(ref) {
  let n = 0;
  for (const ch of ref) {
    const code = ch.toUpperCase().charCodeAt(0);
    if (code < 65 || code > 90) break;
    n = n * 26 + (code - 64);
  }
  return n - 1;
}

const els = (node, tag) => [...node.getElementsByTagNameNS('*', tag)];

function unzip(buf) {
  const dv = new DataView(buf), u8 = new Uint8Array(buf), dec = new TextDecoder();
  let eocd = -1;
  for (let i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 65557); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('엑셀(.xlsx) 파일이 아니거나 손상된 파일이에요.');
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const files = {};
  for (let k = 0; k < count && dv.getUint32(p, true) === 0x02014b50; k++) {
    const method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true);
    const nlen = dv.getUint16(p + 28, true), elen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true);
    const off = dv.getUint32(p + 42, true);
    files[dec.decode(u8.subarray(p + 46, p + 46 + nlen)).toLowerCase()] = { method, csize, off };
    p += 46 + nlen + elen + clen;
  }
  async function bytes(name) {
    const f = files[name.toLowerCase()];
    if (!f) return null;
    const start = f.off + 30 + dv.getUint16(f.off + 26, true) + dv.getUint16(f.off + 28, true);
    const data = u8.subarray(start, start + f.csize);
    if (f.method === 0) return data;
    if (f.method !== 8) throw new Error('지원하지 않는 압축 방식이에요.');
    if (typeof DecompressionStream === 'undefined') throw new Error('이 브라우저는 엑셀 파일을 열 수 없어요. 브라우저를 최신으로 업데이트하거나 CSV로 저장해 주세요.');
    const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }
  return {
    async xml(name) {
      const b = await bytes(name);
      return b ? new DOMParser().parseFromString(dec.decode(b), 'application/xml') : null;
    },
  };
}

/* ---------- CSV ---------- */
export function parseCSV(text) {
  text = text.replace(/^﻿/, '');
  const first = text.split(/\r?\n/, 1)[0];
  const delim = ['\t', ',', ';'].map(d => [d, first.split(d).length]).sort((a, b) => b[1] - a[1])[0][0];
  const rows = [];
  let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') q = false;
      else cell += ch;
    } else if (ch === '"' && cell === '') q = true;
    else if (ch === delim) { row.push(cell.trim()); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell.trim()); rows.push(row); row = []; cell = '';
    } else cell += ch;
  }
  if (cell || row.length) { row.push(cell.trim()); rows.push(row); }
  return rows;
}

/* ---------- 표 → 단어 ---------- */
// 첫 줄이 제목이면 제목으로 열을 찾고, 아니면 A=러시아어, B=뜻, C=예문, D=예문 뜻, E=발음
const HEAD = [
  ['round', /회차|일차|^day\b|^round$|^lesson|^unit/i],
  ['exKo', /예문\s*(뜻|해석|의미|번역)|example.*(meaning|translation|korean)/i],
  ['ex', /예문|example|sentence/i],
  ['pron', /발음|pron/i],
  ['ko', /^\s*(뜻|의미|한국어|한글)|meaning|korean|^ko$/i],
  ['ru', /단어|러시아|word|russian|^ru$/i],
];
const CYR = /[Ѐ-ӿ]/;

export function rowsToWords(rows) {
  const firstIdx = rows.findIndex(r => r.some(c => c));
  if (firstIdx < 0) return { words: [], skipped: 0, hasRound: false, header: false };
  const first = rows[firstIdx];
  const map = {};
  if (!first.some(c => CYR.test(c))) {
    first.forEach((c, i) => {
      if (!c) return;
      const hit = HEAD.find(([k, re]) => !(k in map) && re.test(c));
      if (hit) map[hit[0]] = i;
    });
  }
  const header = 'ru' in map || 'ko' in map;
  const col = header
    ? { ru: map.ru ?? 0, ko: map.ko ?? 1, ex: map.ex, exKo: map.exKo, pron: map.pron, round: map.round }
    : { ru: 0, ko: 1, ex: 2, exKo: 3, pron: 4 };
  const words = [];
  let skipped = 0;
  for (const r of rows.slice(header ? firstIdx + 1 : firstIdx)) {
    if (!r.some(c => c)) continue;
    const get = k => (col[k] === undefined ? '' : (r[col[k]] || '').trim());
    const w = { ru: get('ru'), ko: get('ko'), ex: get('ex'), exKo: get('exKo'), pron: get('pron'), round: get('round') };
    if (!w.ru || !w.ko) { skipped++; continue; }
    words.push(w);
  }
  return { words, skipped, hasRound: header && map.round !== undefined && words.some(w => w.round), header };
}

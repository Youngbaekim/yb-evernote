// 필기 노트(FIX) — A4 폭에 고정된 노트 위 어디에나 펜으로 겹쳐 쓰기 (v1.1.0)
// - 글은 위에서부터 그대로 입력(일반 편집기), 필기는 용지 전체를 덮는 투명 층에 기록
// - 용지 폭이 어느 기기에서나 같아 줄바꿈이 같으므로, 확대·축소해도 글과 필기가 같은 비율로 움직임
// - 필기 좌표의 기준점은 본문(.note-content) 왼쪽 위 → 인쇄할 때도 같은 자리에 겹침
// - 저장: 필기 블록과 같은 묶음(chunks) 방식, drawingId = sheet_{노트ID}
import { strokePath, strokeBounds, hitStroke, encodePoints, decodePoints, PEN_COLORS, HL_COLORS, PEN_SIZES, HL_SIZE } from './ink.js';
import { putChunk, subscribeChunks, newId } from './store.js';
import { DEVICE_ID } from './device.js';

const FLUSH_DELAY = 1500;
const MAX_CANVAS_PX = 16_000_000;
const A4_H = 1123; // 297mm (px)
export const sheetDrawingId = (noteId) => `sheet_${noteId}`;

const tool = { mode: 'text', kind: 'pen', color: PEN_COLORS[0], hlColor: HL_COLORS[0], size: 'normal', finger: false };
try { tool.finger = localStorage.getItem('yb-sheet-finger') === '1'; } catch { /* 무시 */ }

export function createSheetInk({ editorEl, wrapEl, isEditable = () => true, onInk = () => {}, onMode = () => {} }) {
  const base = document.createElement('canvas');
  const live = document.createElement('canvas');
  base.className = 'sheet-ink';
  live.className = 'sheet-ink live';
  let noteId = null;
  let strokes = new Map();
  let pending = new Map();
  let applied = new Set();
  let unsub = null;
  let seq = 0;
  let flushTimer = 0;
  let undoStack = [];
  let redoStack = [];
  let cur = null; // 쓰는 중인 획 / 지우개
  let pan = null; // 손가락 화면 이동
  let view = { top: 0, h: 0, ratio: 1, k: 1, cl: 0, ct: 0 };
  let raf = 0;

  const content = () => editorEl.querySelector('.note-content');

  function attach() {
    if (!base.isConnected) editorEl.append(base, live);
  }

  /* ───── 화면에 보이는 부분만 그리기 (긴 용지도 캔버스 한도를 넘지 않게) ───── */
  function measure() {
    const r = editorEl.getBoundingClientRect();
    const w = wrapEl.getBoundingClientRect();
    const k = r.width / (editorEl.offsetWidth || 1); // 실제 확대 비율 (화면 맞춤 × 노트 배율)
    const c = content();
    const top = Math.max(0, (w.top - r.top) / k);
    const bottom = Math.min(editorEl.offsetHeight, (w.bottom - r.top) / k);
    const h = Math.max(1, bottom - top);
    const W = editorEl.offsetWidth;
    const dpr = Math.min(window.devicePixelRatio || 1, Math.sqrt(MAX_CANVAS_PX / Math.max(1, W * k * h * k)));
    view = { top, h, k, ratio: k * dpr, cl: c?.offsetLeft || 0, ct: c?.offsetTop || 0, W };
    for (const cv of [base, live]) {
      cv.style.top = `${top}px`;
      cv.style.height = `${h}px`;
      cv.style.width = `${W}px`;
      const bw = Math.round(W * view.ratio), bh = Math.round(h * view.ratio);
      if (cv.width !== bw) cv.width = bw;
      if (cv.height !== bh) cv.height = bh;
    }
  }
  function ctxOf(cv) {
    const ctx = cv.getContext('2d');
    ctx.setTransform(view.ratio, 0, 0, view.ratio, view.cl * view.ratio, (view.ct - view.top) * view.ratio);
    return ctx;
  }
  function paint(ctx, s) {
    ctx.save();
    if (s.kind === 'highlighter') { ctx.globalAlpha = 0.45; ctx.globalCompositeOperation = 'multiply'; }
    ctx.fillStyle = s.color;
    ctx.fill(s.path);
    ctx.restore();
  }
  function redraw() {
    if (!noteId) return;
    measure();
    const ctx = ctxOf(base);
    ctx.clearRect(-view.cl - 10, view.top - view.ct - 10, view.W + 20, view.h + 20);
    const y0 = view.top - view.ct, y1 = y0 + view.h;
    const vis = [...strokes.values()].filter((s) => s.bounds.maxY >= y0 && s.bounds.minY <= y1);
    for (const s of vis) if (s.kind === 'highlighter') paint(ctx, s);
    for (const s of vis) if (s.kind !== 'highlighter') paint(ctx, s);
    growSheet();
  }
  const schedule = () => { if (!raf) raf = requestAnimationFrame(() => { raf = 0; redraw(); }); };

  /** 끝없이 이어지는 용지: 맨 아래 필기보다 넉넉히 길게 */
  function growSheet() {
    let maxY = 0;
    for (const s of strokes.values()) maxY = Math.max(maxY, s.bounds.maxY);
    const need = Math.max(A4_H, Math.ceil(maxY + view.ct + 500));
    const px = `${need}px`;
    if (editorEl.style.minHeight !== px) editorEl.style.minHeight = px;
  }

  /* ───── 불러오기·저장 (필기 블록과 같은 묶음 방식) ───── */
  function hydrate(rec) {
    const s = { id: rec.id, kind: rec.tool, tool: rec.tool, color: rec.color, size: rec.size, pressure: rec.pressure, points: decodePoints(rec.pts), pts: rec.pts };
    s.bounds = strokeBounds(s);
    s.path = strokePath(s);
    return s;
  }
  const toRecord = (s) => ({ id: s.id, tool: s.kind, color: s.color, size: s.size, pressure: s.pressure, pts: s.pts || encodePoints(s.points) });

  function load() {
    unsub?.();
    applied = new Set();
    strokes = new Map();
    const id = sheetDrawingId(noteId);
    unsub = subscribeChunks(id, (chunks) => {
      let changed = false;
      for (const ch of chunks) {
        if (applied.has(ch.id)) continue;
        applied.add(ch.id);
        for (const rec of ch.strokes || []) strokes.set(rec.id, hydrate(rec));
        for (const sid of ch.erased || []) strokes.delete(sid);
        if (ch.device === DEVICE_ID) seq = Math.max(seq, ch.seq || 0);
        changed = true;
      }
      if (changed) schedule();
    });
  }
  function commit(op, fromHistory = false) {
    for (const s of op.strokes) pending.set(s.id, op.type === 'add' ? { rec: toRecord(s) } : { erase: true });
    if (!fromHistory) { undoStack.push(op); redoStack = []; }
    clearTimeout(flushTimer);
    flushTimer = setTimeout(flush, FLUSH_DELAY);
  }
  async function flush() {
    clearTimeout(flushTimer);
    if (!pending.size || !noteId) return;
    const add = [], erased = [];
    for (const [sid, v] of pending) (v.rec ? add.push(v.rec) : erased.push(sid));
    pending = new Map();
    seq += 1;
    const drawingId = sheetDrawingId(noteId);
    const id = `${drawingId}_${DEVICE_ID}_${String(seq).padStart(5, '0')}_${Date.now().toString(36)}`;
    applied.add(id);
    putChunk({ id, drawingId, noteId, device: DEVICE_ID, seq, strokes: add, erased, createdAt: Date.now() });
    onInk();
  }
  function apply(op, reverse) {
    const adding = (op.type === 'add') !== reverse;
    for (const s of op.strokes) (adding ? strokes.set(s.id, s) : strokes.delete(s.id));
    commit({ type: adding ? 'add' : 'erase', strokes: op.strokes }, true);
    redraw();
  }

  /* ───── 입력: 펜 모드에서는 펜·마우스로 필기, 손가락은 화면 이동(설정 시 필기) ───── */
  function toSheet(e) {
    const r = editorEl.getBoundingClientRect();
    return [(e.clientX - r.left) / view.k - view.cl, (e.clientY - r.top) / view.k - view.ct];
  }
  const drawsWith = (e) => tool.mode === 'pen' && isEditable() && (e.pointerType === 'pen' || e.pointerType === 'mouse' || (e.pointerType === 'touch' && tool.finger));

  function onDown(e) {
    if (!noteId || tool.mode !== 'pen') return;
    if (e.target.closest?.('.sheet-bar, .note-created, .sheet-grip')) return;
    if (e.pointerType === 'touch' && !tool.finger) { // 손가락: 화면 이동
      if (!pan) pan = { id: e.pointerId, y: e.clientY, x: e.clientX };
      return;
    }
    if (!drawsWith(e) || cur) return;
    if (e.button > 0 && e.pointerType === 'mouse') return;
    e.preventDefault();
    e.stopPropagation();
    measure();
    try { editorEl.setPointerCapture(e.pointerId); } catch { /* 무시 */ }
    const [x, y] = toSheet(e);
    const penEraser = e.pointerType === 'pen' && ((e.buttons & 32) || (e.buttons & 2));
    if (tool.kind === 'eraser' || penEraser) { cur = { id: e.pointerId, eraser: true, removed: [] }; eraseAt(x, y); return; }
    const hl = tool.kind === 'highlighter';
    cur = { id: e.pointerId, t0: e.timeStamp, s: { id: newId('s'), kind: tool.kind, color: hl ? tool.hlColor : tool.color, size: hl ? HL_SIZE : PEN_SIZES[tool.size], pressure: e.pointerType === 'pen' ? 1 : 0, points: [[x, y, e.pointerType === 'pen' ? e.pressure : 0.5, 0]] } };
    drawLive();
  }
  function onMove(e) {
    if (pan && e.pointerId === pan.id) {
      wrapEl.scrollTop -= e.clientY - pan.y;
      wrapEl.scrollLeft -= e.clientX - pan.x;
      pan.y = e.clientY; pan.x = e.clientX;
      return;
    }
    if (!cur || e.pointerId !== cur.id) return;
    e.preventDefault();
    const evs = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
    for (const ev of evs.length ? evs : [e]) {
      const [x, y] = toSheet(ev);
      if (cur.eraser) eraseAt(x, y);
      else cur.s.points.push([x, y, ev.pointerType === 'pen' ? ev.pressure : 0.5, ev.timeStamp - cur.t0]);
    }
    if (!cur.eraser) drawLive();
  }
  function onUp(e) {
    if (pan && e.pointerId === pan.id) { pan = null; return; }
    if (!cur || e.pointerId !== cur.id) return;
    const c = cur;
    cur = null;
    live.getContext('2d').clearRect(0, 0, live.width, live.height);
    if (c.eraser) { if (c.removed.length) commit({ type: 'erase', strokes: c.removed }); return; }
    const s = c.s;
    s.bounds = strokeBounds(s);
    s.path = strokePath(s);
    strokes.set(s.id, s);
    paint(ctxOf(base), s);
    commit({ type: 'add', strokes: [s] });
    growSheet();
  }
  function drawLive() {
    const ctx = ctxOf(live);
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, live.width, live.height);
    ctx.restore();
    paint(ctx, { ...cur.s, path: strokePath(cur.s) });
  }
  function eraseAt(x, y) {
    let hit = false;
    for (const s of strokes.values()) {
      if (hitStroke(s, x, y, 8)) { strokes.delete(s.id); cur.removed.push(s); hit = true; }
    }
    if (hit) redraw();
  }

  editorEl.addEventListener('pointerdown', onDown, true);
  editorEl.addEventListener('pointermove', onMove, true);
  editorEl.addEventListener('pointerup', onUp, true);
  editorEl.addEventListener('pointercancel', onUp, true);
  wrapEl.addEventListener('scroll', schedule, { passive: true });
  window.addEventListener('resize', schedule);
  new ResizeObserver(schedule).observe(editorEl);

  function setMode(m) {
    tool.mode = m;
    editorEl.classList.toggle('pen-mode', m === 'pen' && !!noteId);
    if (m === 'pen') document.activeElement?.blur?.();
    onMode(m);
  }

  return {
    tool,
    /** 필기 노트 열기 / 닫기(null) */
    open(id) {
      flush();
      noteId = id || null;
      undoStack = []; redoStack = []; pending = new Map(); cur = null;
      editorEl.classList.toggle('fix', !!noteId);
      if (!noteId) { unsub?.(); unsub = null; strokes = new Map(); base.remove(); live.remove(); editorEl.style.minHeight = ''; setMode('text'); return; }
      attach();
      load();
      setMode('text');
      schedule();
    },
    get noteId() { return noteId; },
    setMode,
    setKind(k) { tool.kind = k; },
    setColor(c) { if (tool.kind === 'highlighter') tool.hlColor = c; else tool.color = c; },
    setSize(s) { tool.size = s; },
    setFinger(on) { tool.finger = !!on; try { localStorage.setItem('yb-sheet-finger', on ? '1' : '0'); } catch { /* 무시 */ } },
    undo() { const op = undoStack.pop(); if (op) { apply(op, true); redoStack.push(op); } },
    redo() { const op = redoStack.pop(); if (op) { apply(op, false); undoStack.push(op); } },
    flush,
    redraw: schedule,
    /** 인쇄용: 필기 전체를 한 장의 그림으로 (본문 왼쪽 위 기준) */
    snapshot() {
      if (!strokes.size) return null;
      let maxY = 0, maxX = 0;
      for (const s of strokes.values()) { maxY = Math.max(maxY, s.bounds.maxY); maxX = Math.max(maxX, s.bounds.maxX); }
      const c = content();
      const w = Math.max(c?.offsetWidth || 700, maxX);
      const h = Math.max(10, maxY + 10);
      const r = Math.min(2, Math.sqrt(MAX_CANVAS_PX / (w * h)));
      const cv = document.createElement('canvas');
      cv.width = Math.round(w * r); cv.height = Math.round(h * r);
      const ctx = cv.getContext('2d');
      ctx.setTransform(r, 0, 0, r, 0, 0);
      for (const s of strokes.values()) if (s.kind === 'highlighter') paint(ctx, s);
      for (const s of strokes.values()) if (s.kind !== 'highlighter') paint(ctx, s);
      return { url: cv.toDataURL('image/png'), w, h };
    },
  };
}

// Shared drawing board. Loaded after app.js and uses its `room` and `$`.
//
// The board exists only in participants' browsers. Changes are broadcast as small
// operations that can arrive in any order or more than once with the same result.
// Newcomers get the current board from someone who is already in the room.
//   s: stroke points   t: text   d: delete one item   c: clear a page, or create it
// `g` is the page. `e` counts how often that page was cleared, so anything drawn
// before its latest clear is ignored.

const W = 1600, H = 1000;            // board coordinates, whatever the screen size
const MAX_POINTS = 4000;             // numbers per stroke (x and y); longer ones are split
const MAX_ITEMS = 5000;
const MAX_PAGES = 100;
const FIRST_PAGE = '0';              // sorts before every generated id
const MAX_TEXT = 500;
const TEXT_SCALE = 3, TEXT_MIN = 16; // text size from pen size
const FONT = 'system-ui, sans-serif';

const canvas = $('board'), ctx = canvas.getContext('2d'), editor = $('editor');
const items = new Map(), mine = [];
const deleted = new Map();                // item id -> page
const pages = new Map([[FIRST_PAGE, 0]]); // page id -> times cleared
let page = FIRST_PAGE;                    // the page this user is looking at
let synced = false, waiting = [], gotSnapshot = null, syncRun = 0;
let outbox = [];
let stroke = null, drag = null, editing = null, pointer = null;
let redrawQueued = false;

const newId = () => Date.now().toString(36).padStart(9, '0') + '-' + crypto.getRandomValues(new Uint32Array(2)).join('-');
const clamp = (n, max) => Math.min(max, Math.max(0, Math.round(n)));
const option = (name) => document.querySelector(`input[name=${name}]:checked`).value;
const fontSize = (w) => TEXT_MIN + w * TEXT_SCALE;

// ---- State ----

const isInt = (n, max) => Number.isSafeInteger(n) && n >= 0 && n <= max;
function valid(op) {
  if (!op || !isInt(op.e, Number.MAX_SAFE_INTEGER) || typeof op.g !== 'string' || !op.g || op.g.length > 60) return false;
  if (op.k === 'c') return true;
  if (typeof op.id !== 'string' || op.id.length > 60) return false;
  if (op.k === 'd') return true;
  if (!/^#[0-9a-f]{6}$/.test(op.c) || !isInt(op.w, 60)) return false;
  if (op.k === 's') {
    return isInt(op.at, MAX_POINTS) && op.at % 2 === 0 && Array.isArray(op.p) && op.p.length % 2 === 0
      && op.at + op.p.length <= MAX_POINTS && op.p.every((n, i) => isInt(n, i % 2 ? H : W));
  }
  return op.k === 't' && typeof op.s === 'string' && op.s.length <= MAX_TEXT
    && isInt(op.x, W) && isInt(op.y, H) && isInt(op.v, Number.MAX_SAFE_INTEGER) && typeof op.a === 'string';
}

function apply(op) {
  if (!valid(op)) return;
  const cleared = pages.get(op.g);
  if (cleared === undefined) {
    if (pages.size >= MAX_PAGES) return;
    pages.set(op.g, op.e);
    renderPages();
  } else if (op.e < cleared) return;
  else if (op.e > cleared) {
    pages.set(op.g, op.e);
    for (const [id, item] of items) if (item.g === op.g) items.delete(id);
    for (const [id, g] of deleted) if (g === op.g) deleted.delete(id);
    if (page === op.g) stroke = drag = null;
    redraw();
  }
  if (op.k === 'c' || deleted.has(op.id)) return;
  if (op.k === 'd') {
    deleted.set(op.id, op.g);
    if (items.delete(op.id)) redraw();
    return;
  }
  const old = items.get(op.id);
  if (old ? old.g !== op.g : items.size >= MAX_ITEMS) return;
  if (op.k === 's') {
    if (old && old.k !== 's') return;
    const item = old || { k: 's', g: op.g, id: op.id, c: op.c, w: op.w, p: [] };
    op.p.forEach((n, i) => { item.p[op.at + i] = n; });
    items.set(op.id, item);
    if (op.g === page) drawStroke(item, op.at - 2, op.at + op.p.length + 2);
  } else {
    // When two people edit the same text, everyone settles on the same version.
    if (old && (old.k !== 't' || old.v > op.v || (old.v === op.v && old.a >= op.a))) return;
    items.set(op.id, { k: 't', g: op.g, id: op.id, c: op.c, w: op.w, x: op.x, y: op.y, s: op.s, v: op.v, a: op.a });
    redraw();
  }
}

function snapshot() {
  const ops = [...pages].map(([g, e]) => ({ k: 'c', g, e }));
  for (const [id, g] of deleted) ops.push({ k: 'd', id, g, e: pages.get(g) });
  for (const item of items.values()) {
    const e = pages.get(item.g);
    if (item.k === 't') ops.push({ ...item, e });
    else if (!item.p.includes(undefined)) ops.push({ ...item, e, at: 0 });
  }
  return ops;
}

// ---- Network ----

// Everything is sealed with the room's key, so the server cannot read or forge it.
async function send(topic, value, to) {
  const data = await seal(boardKey, topic, value);
  await room.localParticipant.publishData(data, { reliable: true, topic, destinationIdentities: to && [to] });
}

function broadcast(op) {
  send('board', op).catch(() => outbox.push(op)); // sent again after reconnecting
}

function change(op) {
  op.g ??= page;
  op.e = pages.get(op.g);
  apply(op);
  broadcast(op);
}

const sendSnapshot = (to) => seal(boardKey, 'board-snapshot', snapshot())
  .then((data) => room.localParticipant.sendText(toBase64Url(data), { topic: 'board-snapshot', destinationIdentities: [to] }))
  .catch((err) => console.warn('Could not send the board', err));

function finishSync() {
  synced = true;
  $('boardStatus').textContent = '';
  waiting.splice(0).forEach(sendSnapshot);
}

// People who joined before me, in random order so no single person serves everyone.
// Newcomers never wait for each other, because everyone sorts joins the same way.
function peersToAsk() {
  const rank = (p) => [String(p.joinedAt?.getTime() ?? 0).padStart(15, '0'), p.identity].join();
  const me = rank(room.localParticipant);
  return [...room.remoteParticipants.values()]
    .filter((p) => synced || rank(p) < me)
    .map((p) => p.identity)
    .sort(() => Math.random() - 0.5)
    .slice(0, 5);
}

async function sync() {
  const run = ++syncRun;
  const me = room.localParticipant;
  for (let round = 0; round < 4; round++) {
    const peers = peersToAsk();
    if (!peers.length) break;
    if (!synced) $('boardStatus').textContent = 'Loading the board…';
    for (const identity of peers) {
      const received = new Promise((resolve) => { gotSnapshot = resolve; });
      // Says who is asking: the other side may not have heard of a new participant yet.
      const asked = send('board-request', me.identity, identity);
      const ok = await Promise.race([
        asked.then(() => received, () => false),
        new Promise((resolve) => setTimeout(resolve, 3000, false)),
      ]);
      if (run !== syncRun || room.state !== 'connected') return;
      if (ok) return finishSync();
    }
  }
  finishSync();
}

room.registerTextStreamHandler('board-snapshot', async (reader) => {
  try {
    const ops = await unseal(boardKey, 'board-snapshot', fromBase64Url(await reader.readAll()));
    if (!Array.isArray(ops)) return;
    ops.forEach(apply);
    redraw();
    gotSnapshot?.(true);
  } catch (err) {
    console.warn('Ignored a board snapshot that could not be opened', err);
  }
});

room
  .on(RoomEvent.DataReceived, async (data, _participant, _kind, topic) => {
    if (topic !== 'board' && topic !== 'board-request') return;
    let message;
    try { message = await unseal(boardKey, topic, data); } catch { return; } // forged or damaged
    if (topic === 'board') apply(message);
    // A short wait lets changes already on their way arrive first.
    else if (synced) setTimeout(sendSnapshot, 300, message);
    else waiting.push(message);
  })
  .on(RoomEvent.Connected, sync)
  .on(RoomEvent.Reconnected, () => {
    outbox.splice(0).forEach((op) => { if (op.e === pages.get(op.g)) broadcast(op); });
    sync();
  })
  .on(RoomEvent.Disconnected, () => { synced = false; waiting = []; });

// ---- Drawing ----

function drawStroke(item, from = 0, to = item.p.length) {
  const p = item.p;
  ctx.strokeStyle = ctx.fillStyle = item.c;
  ctx.lineWidth = item.w;
  ctx.lineCap = ctx.lineJoin = 'round';
  if (p.length === 2) {
    ctx.beginPath(); ctx.arc(p[0], p[1], item.w / 2, 0, Math.PI * 2); ctx.fill();
    return;
  }
  ctx.beginPath();
  for (let i = Math.max(0, from); i + 3 < Math.min(to, p.length); i += 2) {
    if (p[i] === undefined || p[i + 2] === undefined) continue;
    ctx.moveTo(p[i], p[i + 1]);
    ctx.lineTo(p[i + 2], p[i + 3]);
  }
  ctx.stroke();
}

function drawText(item) {
  const size = fontSize(item.w);
  ctx.font = `${size}px ${FONT}`;
  ctx.textBaseline = 'top';
  ctx.fillStyle = item.c;
  item.s.split('\n').forEach((line, i) => ctx.fillText(line, item.x, item.y + i * size * 1.25));
}

const pageItems = () => [...items.values()].filter((item) => item.g === page);

function redraw() {
  if (redrawQueued) return;
  redrawQueued = true;
  requestAnimationFrame(() => {
    redrawQueued = false;
    ctx.clearRect(0, 0, W, H);
    // Ids start with a timestamp, so everyone stacks items in the same order.
    for (const item of pageItems().sort((a, b) => (a.id < b.id ? -1 : 1))) {
      if (item.id === editing?.id) continue;
      if (item.k === 's') drawStroke(item);
      else drawText(drag?.moved && drag.id === item.id ? { ...item, x: drag.x, y: drag.y } : item);
    }
  });
}

new ResizeObserver(() => {
  const width = Math.round(canvas.clientWidth * devicePixelRatio);
  if (!width) return;
  canvas.width = width;
  canvas.height = Math.round(width * H / W);
  ctx.setTransform(width / W, 0, 0, width / W, 0, 0);
  if (editing) placeEditor();
  redraw();
}).observe(canvas);

// ---- Finding items under the pointer ----

function touches(item, x, y, margin) {
  if (item.k === 't') {
    const size = fontSize(item.w), lines = item.s.split('\n');
    ctx.font = `${size}px ${FONT}`;
    const width = Math.max(...lines.map((line) => ctx.measureText(line).width));
    return x >= item.x - margin && x <= item.x + width + margin
      && y >= item.y - margin && y <= item.y + lines.length * size * 1.25 + margin;
  }
  const p = item.p, reach = item.w / 2 + margin;
  for (let i = 0; i < p.length; i += 2) {
    const j = Math.min(i + 2, p.length - 2);
    const dx = p[j] - p[i], dy = p[j + 1] - p[i + 1];
    const t = Math.min(1, Math.max(0, ((x - p[i]) * dx + (y - p[i + 1]) * dy) / (dx * dx + dy * dy || 1)));
    if (Math.hypot(x - p[i] - t * dx, y - p[i + 1] - t * dy) <= reach) return true;
  }
  return false;
}

function eraseAt([x, y]) {
  for (const item of pageItems()) if (touches(item, x, y, 8)) change({ k: 'd', id: item.id });
}

// ---- Pen ----

function position(e) {
  const box = canvas.getBoundingClientRect();
  return [clamp((e.clientX - box.left) / box.width * W, W), clamp((e.clientY - box.top) / box.height * H, H)];
}

function startStroke(point) {
  stroke = { id: newId(), c: option('color'), w: Number(option('size')), at: 0, p: point };
  mine.push(stroke.id);
  flushStroke();
}

// Points are sent in small batches rather than one message per mouse movement.
function flushStroke() {
  if (!stroke?.p.length) return;
  const { id, c, w, at, p } = stroke;
  stroke.at += p.length;
  stroke.p = [];
  change({ k: 's', id, c, w, at, p });
}
setInterval(flushStroke, 60);

// ---- Text ----

function placeEditor() {
  const scale = canvas.clientWidth / W, size = fontSize(editing.w) * scale;
  Object.assign(editor.style, {
    left: `${editing.x * scale}px`, top: `${editing.y * scale}px`, color: editing.c,
    font: `${size}px/1.25 ${FONT}`, maxWidth: `${(W - editing.x) * scale}px`,
  });
}

function openEditor(item) {
  editing = item;
  editor.value = item.s;
  editor.hidden = false;
  placeEditor();
  editor.focus();
  redraw();
}

function closeEditor(save) {
  if (!editing) return;
  const item = editing, text = editor.value.trimEnd();
  editing = null;
  editor.hidden = true;
  redraw();
  if (!save || text === item.s) return;
  if (!text) return change({ k: 'd', id: item.id, g: item.g });
  // If someone erased it meanwhile, keep what was typed as a new item.
  saveText({ ...item, id: deleted.has(item.id) ? newId() : item.id, s: text });
}

function saveText({ id, g, c, w, x, y, s }) {
  if (!items.has(id)) mine.push(id);
  change({ k: 't', id, g, c, w, x, y, s, v: (items.get(id)?.v ?? 0) + 1, a: room.localParticipant.identity });
}

editor.addEventListener('blur', () => closeEditor(true));
editor.addEventListener('keydown', (e) => {
  if (e.isComposing) return;
  if (e.key === 'Escape') closeEditor(false);
  else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) closeEditor(true);
});

// ---- Pointer and buttons ----

canvas.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || pointer !== null || room.state !== 'connected') return;
  closeEditor(true);
  // Leave toolbar buttons, so Space talks instead of pressing them again.
  if (document.activeElement !== talk) document.activeElement?.blur();
  pointer = e.pointerId;
  canvas.setPointerCapture(pointer);
  const point = position(e), [x, y] = point, tool = option('tool');
  if (tool === 'pen') startStroke(point);
  else if (tool === 'eraser') { drag = { erase: true }; eraseAt(point); }
  else {
    const hit = pageItems().reverse().find((item) => item.k === 't' && touches(item, x, y, 6));
    drag = { id: hit?.id, startX: x, startY: y, x: hit?.x, y: hit?.y, moved: false };
  }
});
// Keeps keyboard focus where it is, and stops the click from closing a new text box.
canvas.addEventListener('mousedown', (e) => e.preventDefault());

canvas.addEventListener('pointermove', (e) => {
  if (e.pointerId !== pointer) return;
  const point = position(e), [x, y] = point;
  if (stroke) {
    if (stroke.at + stroke.p.length + 2 > MAX_POINTS) {
      const last = stroke.p.slice(-2);
      flushStroke();
      startStroke(last.length ? last : point);
    }
    stroke.p.push(x, y);
  } else if (drag?.erase) eraseAt(point);
  else if (drag?.id) {
    const item = items.get(drag.id);
    if (!item) return;
    if (Math.hypot(x - drag.startX, y - drag.startY) > 8) drag.moved = true;
    drag.x = clamp(item.x + x - drag.startX, W);
    drag.y = clamp(item.y + y - drag.startY, H);
    redraw();
  }
});

function endPointer(e) {
  if (e.pointerId !== pointer) return;
  pointer = null;
  flushStroke();
  stroke = null;
  const d = drag;
  drag = null;
  if (!d || d.erase || e.type !== 'pointerup') return redraw();
  const item = items.get(d.id);
  if (item && d.moved) saveText({ ...item, x: d.x, y: d.y });
  else if (item) openEditor({ ...item });
  else if (!d.id) {
    openEditor({ id: newId(), g: page, c: option('color'), w: Number(option('size')), x: d.startX, y: d.startY, s: '' });
  }
}
for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) canvas.addEventListener(type, endPointer);

// Undo removes the last thing this user added to the page they are looking at.
$('undo').addEventListener('click', () => {
  const i = mine.findLastIndex((id) => items.get(id)?.g === page);
  if (i >= 0) change({ k: 'd', id: mine.splice(i, 1)[0] });
});
$('clear').addEventListener('click', () => {
  if (!pageItems().length || !confirm('Clear this page for everyone?')) return;
  const op = { k: 'c', g: page, e: pages.get(page) + 1 };
  apply(op);
  broadcast(op);
});

// ---- Pages ----

const pageOrder = () => [...pages.keys()].sort();

function renderPages() {
  const order = pageOrder(), index = order.indexOf(page);
  $('pageLabel').textContent = `Page ${index + 1} of ${order.length}`;
  $('prevPage').disabled = index === 0;
  $('nextPage').disabled = index === order.length - 1;
  $('addPage').disabled = order.length >= MAX_PAGES;
}

function showPage(id) {
  if (!id || pointer !== null) return;
  closeEditor(true);
  page = id;
  renderPages();
  redraw();
}

$('prevPage').addEventListener('click', () => showPage(pageOrder()[pageOrder().indexOf(page) - 1]));
$('nextPage').addEventListener('click', () => showPage(pageOrder()[pageOrder().indexOf(page) + 1]));
$('addPage').addEventListener('click', () => {
  if (room.state !== 'connected' || pointer !== null) return;
  const op = { k: 'c', g: newId(), e: 0 };
  apply(op);
  broadcast(op);
  showPage(op.g);
});
renderPages();

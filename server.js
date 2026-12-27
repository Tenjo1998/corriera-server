// Server per Ultima Corriera: stanze multiplayer (relay) e classifica condivisa.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const FILE = path.join(__dirname, 'leaderboard.json');

// ---------- Classifica ----------
let board = [];
try { board = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (e) {}
let dirty = false;
setInterval(() => { if (dirty) { dirty = false; fs.writeFile(FILE, JSON.stringify(board), () => {}); } }, 5000);

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'content-type',
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS'
};

function top(arr, key) {
  const m = new Map();
  for (const e of arr) { const v = e[key]; if (!m.has(e.name) || v > m.get(e.name)) m.set(e.name, v); }
  return [...m].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([name, v]) => ({ name, v }));
}
function boards() {
  const sp = board.filter(e => e.mode === 'sp');
  const w = new Map();
  for (const e of board) if (e.mode === 'mp' && e.win) w.set(e.name, (w.get(e.name) || 0) + 1);
  return {
    round: top(sp, 'round'),
    kills: top(sp, 'kills'),
    time: top(sp, 'time'),
    wins: [...w].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([name, v]) => ({ name, v })),
    coop: top(board.filter(e => e.mode === 'co'), 'round')
  };
}

const server = http.createServer((req, res) => {
  if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
  if (req.url === '/health') { res.writeHead(200, cors); return res.end('ok'); }
  if (req.url === '/leaderboard' && req.method === 'GET') {
    res.writeHead(200, { ...cors, 'content-type': 'application/json' });
    return res.end(JSON.stringify(boards()));
  }
  if (req.url === '/score' && req.method === 'POST') {
    let b = '';
    req.on('data', c => { b += c; if (b.length > 2000) req.destroy(); });
    req.on('end', () => {
      try {
        const e = JSON.parse(b);
        const name = String(e.name || '').trim().slice(0, 12);
        const n = k => Math.max(0, Math.min(100000, Math.floor(+e[k] || 0)));
        if (!name || !['sp', 'mp', 'co'].includes(e.mode)) throw new Error('bad');
        board.push({ name, mode: e.mode, round: n('round'), kills: n('kills'), time: n('time'), win: !!e.win, at: Date.now() });
        if (board.length > 5000) board = board.slice(-5000);
        dirty = true;
        res.writeHead(200, cors); res.end('ok');
      } catch (err) { res.writeHead(400, cors); res.end('bad'); }
    });
    return;
  }
  res.writeHead(200, { 'content-type': 'text/plain' });
  res.end('Ultima Corriera server');
});

// ---------- Stanze (relay) ----------
const wss = new WebSocketServer({ server, maxPayload: 64 * 1024 });
const rooms = new Map();
const nm = n => String(n || '').trim().slice(0, 12) || 'Giocatore';
const send = (ws, o) => { if (ws && ws.readyState === 1) ws.send(typeof o === 'string' ? o : JSON.stringify(o)); };
const names = r => r.players.map(p => (p ? p.name : null));
function newCode() {
  const L = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  let c;
  do { c = Array.from({ length: 4 }, () => L[Math.random() * L.length | 0]).join(''); } while (rooms.has(c));
  return c;
}
function lobby(r, re) {
  r.players.forEach((p, i) => { if (p) { p.slot = i; send(p, { t: 'lobby', players: names(r), you: i, re: re ? 1 : 0 }); } });
}

wss.on('connection', ws => {
  ws.alive = true;
  ws.on('pong', () => { ws.alive = true; });

  ws.on('message', raw => {
    const str = raw.toString();
    // Percorso veloce: stato/eventi dall'host verso un ospite, inoltrati senza rielaborarli
    const fast = /^\{"t":"(st|ev)","to":(\d)/.exec(str.slice(0, 30));
    if (fast) {
      const rm = ws.room;
      if (!rm || ws !== rm.host) return;
      const p = rm.players[+fast[2]];
      if (p && p !== ws) send(p, str);
      return;
    }
    let m;
    try { m = JSON.parse(str); } catch (e) { return; }
    const r = ws.room;

    if (m.t === 'create') {
      if (r) return;
      if (rooms.size >= 50) return send(ws, { t: 'err', e: 'Server pieno, riprova più tardi' });
      const room = { code: newCode(), host: ws, players: [ws], started: false };
      ws.room = room; ws.slot = 0; ws.name = nm(m.name);
      rooms.set(room.code, room);
      send(ws, { t: 'created', code: room.code, you: 0, players: names(room) });

    } else if (m.t === 'join') {
      if (r) return;
      const room = rooms.get(String(m.code || '').toUpperCase().trim());
      if (!room) return send(ws, { t: 'err', e: 'Stanza non trovata' });
      if (room.started) return send(ws, { t: 'err', e: 'Partita già iniziata' });
      if (room.players.length >= 4) return send(ws, { t: 'err', e: 'Stanza piena' });
      ws.room = room; ws.name = nm(m.name);
      room.players.push(ws);
      lobby(room);

    } else if (m.t === 'start') {
      if (!r || r.host !== ws || r.started) return;
      r.started = true;
      r.players.forEach((p, i) => send(p, { t: 'start', players: names(r), you: i }));

    } else if (m.t === 'rematch') {
      // l'host riapre la stanza: tutti tornano nella lobby
      if (!r || r.host !== ws || !r.started) return;
      r.started = false;
      r.players = r.players.filter(Boolean);
      lobby(r, true);

    } else if (m.t === 'in') {
      // ospite -> host
      if (!r || ws === r.host) return;
      send(r.host, { t: 'in', from: ws.slot, d: m.d });

    } else if (m.t === 'st' || m.t === 'ev') {
      // host -> ospiti (tutti, oppure uno solo con "to")
      if (!r || ws !== r.host) return;
      const out = JSON.stringify(m);
      r.players.forEach((p, i) => {
        if (p && p !== ws && (m.to === undefined || m.to === i)) send(p, out);
      });
    }
  });

  ws.on('close', () => {
    const r = ws.room;
    if (!r) return;
    if (r.host === ws) {
      r.players.forEach(p => { if (p && p !== ws) { send(p, { t: 'closed' }); p.room = null; } });
      rooms.delete(r.code);
    } else if (!r.started) {
      r.players = r.players.filter(p => p !== ws);
      lobby(r);
    } else {
      const i = r.players.indexOf(ws);
      if (i >= 0) r.players[i] = null;
      send(r.host, { t: 'left', id: i });
    }
  });
});

setInterval(() => {
  wss.clients.forEach(ws => {
    if (!ws.alive) return ws.terminate();
    ws.alive = false; ws.ping();
  });
}, 30000);

server.listen(PORT, () => console.log('Ultima Corriera server attivo sulla porta ' + PORT));

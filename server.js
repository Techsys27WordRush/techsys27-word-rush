const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT) || 3002;
const HOST = '0.0.0.0';
const ROOT_DIR = __dirname;
const QUIZZES_FILE = path.join(ROOT_DIR, '.quiz-data.json');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon'
};

// In-memory live game sessions (keyed by 6-digit PIN) and SSE subscribers
const games = new Map();
const gameSubscribers = new Map(); // pin -> Set<ServerResponse>

function loadQuizzesFromDisk() {
  try {
    if (fs.existsSync(QUIZZES_FILE)) {
      const raw = fs.readFileSync(QUIZZES_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    }
  } catch (err) {
    console.warn('Could not read quizzes file:', err.message);
  }
  return [];
}

function saveQuizzesToDisk(list) {
  try {
    fs.writeFileSync(QUIZZES_FILE, JSON.stringify(list, null, 2), 'utf8');
  } catch (err) {
    console.warn('Could not write quizzes file:', err.message);
  }
}

let quizzes = loadQuizzesFromDisk();

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', chunk => {
      data += chunk;
      if (data.length > 5 * 1024 * 1024) {
        reject(new Error('Request body too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch (err) {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function broadcastGame(pin) {
  const game = games.get(pin);
  if (!game) return;
  const subs = gameSubscribers.get(pin);
  if (!subs || subs.size === 0) return;

  const payload = `data: ${JSON.stringify(game)}\n\n`;
  for (const res of subs) {
    try {
      res.write(payload);
    } catch (err) {
      subs.delete(res);
    }
  }
}

function serveStaticFile(reqPath, res) {
  const cleanPath = reqPath === '/' ? '/index.html' : reqPath;
  const resolved = path.resolve(ROOT_DIR, '.' + cleanPath);

  if (!resolved.startsWith(ROOT_DIR)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }

  fs.readFile(resolved, (err, content) => {
    if (err) {
      res.writeHead(404);
      return res.end('Not found');
    }
    const ext = path.extname(resolved).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache'
    });
    res.end(content);
  });
}

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = decodeURIComponent(urlObj.pathname);

  // Health check
  if (req.method === 'GET' && pathname === '/api/health') {
    return sendJson(res, 200, { ok: true, mode: 'lan', sse: true });
  }

  // Quizzes API
  if (pathname === '/api/quizzes') {
    if (req.method === 'GET') {
      const sorted = [...quizzes].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      return sendJson(res, 200, sorted);
    }
    if (req.method === 'POST') {
      try {
        const quiz = await readJsonBody(req);
        if (!quiz.id) {
          quiz.id = 'quiz_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
        }
        quiz.updatedAt = quiz.updatedAt || Date.now();
        const idx = quizzes.findIndex(q => q.id === quiz.id);
        if (idx >= 0) {
          quizzes[idx] = quiz;
        } else {
          quizzes.unshift(quiz);
        }
        saveQuizzesToDisk(quizzes);
        return sendJson(res, 200, quiz);
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
    }
  }

  if (req.method === 'DELETE' && pathname.startsWith('/api/quizzes/')) {
    const quizId = pathname.slice('/api/quizzes/'.length);
    quizzes = quizzes.filter(q => q.id !== quizId);
    saveQuizzesToDisk(quizzes);
    return sendJson(res, 200, { ok: true });
  }

  // Create Game Session
  if (req.method === 'POST' && pathname === '/api/games') {
    try {
      const gameData = await readJsonBody(req);
      const pin = String(gameData.pin || '').trim();
      if (!pin) {
        return sendJson(res, 400, { error: 'Game PIN is required' });
      }
      const record = {
        ...gameData,
        pin,
        players: gameData.players || {},
        answers: gameData.answers || {},
        updatedAt: Date.now()
      };
      games.set(pin, record);
      broadcastGame(pin);
      return sendJson(res, 200, { pin, game: record });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }

  // Game-specific routes: /api/games/:pin...
  if (pathname.startsWith('/api/games/')) {
    const rest = pathname.slice('/api/games/'.length).split('/');
    const pin = String(rest[0] || '').trim();
    const action = rest[1] || '';

    // SSE real-time stream
    if (req.method === 'GET' && action === 'stream') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no'
      });

      if (!gameSubscribers.has(pin)) {
        gameSubscribers.set(pin, new Set());
      }
      const subs = gameSubscribers.get(pin);
      subs.add(res);

      const currentGame = games.get(pin);
      if (currentGame) {
        res.write(`data: ${JSON.stringify(currentGame)}\n\n`);
      }

      const heartbeat = setInterval(() => {
        try {
          res.write(': ping\n\n');
        } catch (err) {
          clearInterval(heartbeat);
        }
      }, 15000);

      req.on('close', () => {
        clearInterval(heartbeat);
        subs.delete(res);
      });
      return;
    }

    // Get game state
    if (req.method === 'GET' && !action) {
      const game = games.get(pin);
      if (!game) {
        return sendJson(res, 404, { error: 'Game session not found. Please verify the PIN.' });
      }
      return sendJson(res, 200, game);
    }

    // Update game state
    if (req.method === 'PATCH' && !action) {
      try {
        const partial = await readJsonBody(req);
        const existing = games.get(pin);
        if (!existing) {
          return sendJson(res, 404, { error: 'Game session not found. Please verify the PIN.' });
        }
        const updated = {
          ...existing,
          ...partial,
          updatedAt: Math.max(Date.now(), Number(existing.updatedAt || 0) + 1)
        };
        games.set(pin, updated);
        broadcastGame(pin);
        return sendJson(res, 200, updated);
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
    }

    // Join player to game
    if (req.method === 'POST' && action === 'join') {
      try {
        const { playerId, nickname, avatar } = await readJsonBody(req);
        const game = games.get(pin);
        if (!game) {
          return sendJson(res, 404, { error: 'Game session not found. Please verify the PIN.' });
        }
        if (!game.players) game.players = {};

        const isExisting = Boolean(game.players[playerId]);
        const playersCount = Object.keys(game.players).length;
        if (!isExisting && playersCount >= 100) {
          return sendJson(res, 400, { error: 'Lobby is full! Maximum 100 players allowed.' });
        }

        const existingPlayer = game.players[playerId];
        const playerRecord = existingPlayer
          ? {
              ...existingPlayer,
              name: nickname || existingPlayer.name,
              avatar: avatar || existingPlayer.avatar
            }
          : {
              id: playerId,
              name: nickname,
              avatar: avatar || '🦁',
              score: 0,
              streak: 0,
              lastAnswer: null,
              lastScore: 0,
              joinedAt: Date.now()
            };

        game.players[playerId] = playerRecord;
        game.updatedAt = Math.max(Date.now(), Number(game.updatedAt || 0) + 1);
        broadcastGame(pin);
        return sendJson(res, 200, { player: playerRecord, game });
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
    }

    // Submit player answer
    if (req.method === 'POST' && action === 'answer') {
      try {
        const { playerId, answerData } = await readJsonBody(req);
        const game = games.get(pin);
        if (!game) {
          return sendJson(res, 404, { error: 'Game session not found.' });
        }
        if (!game.answers) game.answers = {};
        const qIdx = String(answerData.questionIndex);
        if (!game.answers[qIdx]) game.answers[qIdx] = {};

        // Prevent duplicate scoring if player somehow submits twice for same question
        if (game.answers[qIdx][playerId]) {
          return sendJson(res, 200, { ok: true, game });
        }

        game.answers[qIdx][playerId] = answerData;

        if (!game.players) game.players = {};
        if (!game.players[playerId]) {
          game.players[playerId] = {
            id: playerId,
            name: answerData.playerName || 'Player',
            score: 0,
            streak: 0
          };
        }

        const currentScore = Number(game.players[playerId].score || 0);
        const addedPoints = Number(answerData.pointsAwarded || 0);
        game.players[playerId].score = currentScore + addedPoints;
        game.players[playerId].lastAnswer = answerData;
        game.players[playerId].lastScore = addedPoints;
        game.players[playerId].lastCorrect = !!answerData.isCorrect;
        game.players[playerId].streak = answerData.isCorrect
          ? (Number(game.players[playerId].streak || 0) + 1)
          : 0;

        game.updatedAt = Math.max(Date.now(), Number(game.updatedAt || 0) + 1);
        broadcastGame(pin);
        return sendJson(res, 200, { ok: true, game });
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
    }
  }

  // Static files fallback
  if (req.method === 'GET') {
    return serveStaticFile(pathname, res);
  }

  res.writeHead(404);
  res.end('Not found');
});

server.listen(PORT, HOST, () => {
  console.log(`Quiz LAN server listening on http://${HOST}:${PORT}`);
});

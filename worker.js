import { DurableObject } from "cloudflare:workers";

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store"
    }
  });
}

export class QuizHub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS quizzes (
        id TEXT PRIMARY KEY,
        data TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS games (
        pin TEXT PRIMARY KEY,
        data TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
  }

  async fetch(request) {
    const url = new URL(request.url);
    const pathname = decodeURIComponent(url.pathname);

    if (request.method === "GET" && pathname === "/api/health") {
      return jsonResponse({ ok: true, mode: "cloudflare", sse: false });
    }

    // --- QUIZZES API ---
    if (pathname === "/api/quizzes") {
      if (request.method === "GET") {
        const rows = this.ctx.storage.sql
          .exec("SELECT data FROM quizzes ORDER BY updated_at DESC")
          .toArray();
        const list = [];
        for (const row of rows) {
          try {
            list.push(JSON.parse(row.data));
          } catch (e) {}
        }
        return jsonResponse(list);
      }

      if (request.method === "POST") {
        try {
          const quiz = await request.json();
          if (!quiz.id) {
            quiz.id = "quiz_" + Date.now() + "_" + Math.random().toString(36).slice(2, 7);
          }
          quiz.updatedAt = Number(quiz.updatedAt) || Date.now();
          this.ctx.storage.sql.exec(
            "INSERT OR REPLACE INTO quizzes (id, data, updated_at) VALUES (?, ?, ?)",
            quiz.id,
            JSON.stringify(quiz),
            quiz.updatedAt
          );
          return jsonResponse(quiz);
        } catch (err) {
          return jsonResponse({ error: err.message || "Invalid JSON" }, 400);
        }
      }
    }

    if (request.method === "DELETE" && pathname.startsWith("/api/quizzes/")) {
      const quizId = pathname.slice("/api/quizzes/".length);
      this.ctx.storage.sql.exec("DELETE FROM quizzes WHERE id = ?", quizId);
      return jsonResponse({ ok: true });
    }

    // --- GAMES API ---
    if (request.method === "POST" && pathname === "/api/games") {
      try {
        const gameData = await request.json();
        const pin = String(gameData.pin || "").trim();
        if (!pin) {
          return jsonResponse({ error: "Game PIN is required" }, 400);
        }

        // Clean up stale game sessions older than 24 hours
        const cutoff = Date.now() - 24 * 60 * 60 * 1000;
        this.ctx.storage.sql.exec("DELETE FROM games WHERE updated_at < ?", cutoff);

        const now = Date.now();
        const record = {
          ...gameData,
          pin,
          players: gameData.players || {},
          answers: gameData.answers || {},
          updatedAt: now
        };
        this.ctx.storage.sql.exec(
          "INSERT OR REPLACE INTO games (pin, data, updated_at) VALUES (?, ?, ?)",
          pin,
          JSON.stringify(record),
          now
        );
        return jsonResponse({ pin, game: record });
      } catch (err) {
        return jsonResponse({ error: err.message || "Invalid JSON" }, 400);
      }
    }

    if (pathname.startsWith("/api/games/")) {
      const rest = pathname.slice("/api/games/".length).split("/");
      const pin = String(rest[0] || "").trim();
      const action = rest[1] || "";

      const getGame = () => {
        const row = this.ctx.storage.sql
          .exec("SELECT data FROM games WHERE pin = ?", pin)
          .toArray()[0];
        if (!row) return null;
        return JSON.parse(row.data);
      };

      const saveGame = (gameObj) => {
        const prev = Number(gameObj.updatedAt || 0);
        const now = Math.max(Date.now(), prev + 1);
        gameObj.updatedAt = now;
        this.ctx.storage.sql.exec(
          "INSERT OR REPLACE INTO games (pin, data, updated_at) VALUES (?, ?, ?)",
          pin,
          JSON.stringify(gameObj),
          now
        );
      };

      if (request.method === "GET" && !action) {
        const game = getGame();
        if (!game) {
          return jsonResponse({ error: "Game session not found. Please verify the PIN." }, 404);
        }
        return jsonResponse(game);
      }

      if (request.method === "PATCH" && !action) {
        try {
          const partial = await request.json();
          const existing = getGame();
          if (!existing) {
            return jsonResponse({ error: "Game session not found. Please verify the PIN." }, 404);
          }
          const updated = { ...existing, ...partial };
          saveGame(updated);
          return jsonResponse(updated);
        } catch (err) {
          return jsonResponse({ error: err.message || "Invalid JSON" }, 400);
        }
      }

      if (request.method === "POST" && action === "join") {
        try {
          const { playerId, nickname, avatar } = await request.json();
          const game = getGame();
          if (!game) {
            return jsonResponse({ error: "Game session not found. Please verify the PIN." }, 404);
          }
          if (!game.players) game.players = {};

          const isExisting = Boolean(game.players[playerId]);
          const playersCount = Object.keys(game.players).length;
          if (!isExisting && playersCount >= 100) {
            return jsonResponse({ error: "Lobby is full! Maximum 100 players allowed." }, 400);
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
                avatar: avatar || "🦁",
                score: 0,
                streak: 0,
                lastAnswer: null,
                lastScore: 0,
                joinedAt: Date.now()
              };

          game.players[playerId] = playerRecord;
          saveGame(game);
          return jsonResponse({ player: playerRecord, game });
        } catch (err) {
          return jsonResponse({ error: err.message || "Invalid JSON" }, 400);
        }
      }

      if (request.method === "POST" && action === "answer") {
        try {
          const { playerId, answerData } = await request.json();
          const game = getGame();
          if (!game) {
            return jsonResponse({ error: "Game session not found." }, 404);
          }
          if (!game.answers) game.answers = {};
          const qIdx = String(answerData.questionIndex);
          if (!game.answers[qIdx]) game.answers[qIdx] = {};

          if (game.answers[qIdx][playerId]) {
            return jsonResponse({ ok: true, game });
          }

          game.answers[qIdx][playerId] = answerData;

          if (!game.players) game.players = {};
          if (!game.players[playerId]) {
            game.players[playerId] = {
              id: playerId,
              name: answerData.playerName || "Player",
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
            ? Number(game.players[playerId].streak || 0) + 1
            : 0;

          saveGame(game);
          return jsonResponse({ ok: true, game });
        } catch (err) {
          return jsonResponse({ error: err.message || "Invalid JSON" }, 400);
        }
      }
    }

    return jsonResponse({ error: "Not found" }, 404);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname.startsWith("/api/")) {
      const id = env.QUIZ_HUB.idFromName("global-hub");
      const stub = env.QUIZ_HUB.get(id);
      return stub.fetch(request);
    }

    return env.ASSETS.fetch(request);
  }
};

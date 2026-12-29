// Firebase Configuration for BibleQuest
const firebaseConfig = {
  apiKey: "AIzaSyDNLRqNCVjtcnseB8KPwYal-JyXbGo8Rdw",
  authDomain: "kahoot-website.firebaseapp.com",
  projectId: "kahoot-website",
  storageBucket: "kahoot-website.firebasestorage.app",
  messagingSenderId: "953560918882",
  appId: "1:953560918882:web:20e3a5823115c27eb91a3b",
  measurementId: "G-MPNFR7DXED"
};

// Global Firebase handles
let app = null;
let db = null;
let rtdb = null;
let auth = null;
let isFirebaseOnline = false;

// Initialize Firebase SDK
try {
  if (typeof firebase !== 'undefined') {
    app = firebase.initializeApp(firebaseConfig);
    
    // Initialize Firestore
    try {
      db = firebase.firestore();
      try {
        db.enablePersistence({ synchronizeTabs: true }).catch(() => {});
      } catch (e) {}
    } catch (fsErr) {
      console.warn("Firestore init notice:", fsErr);
    }

    // Initialize Realtime Database as alternative
    try {
      rtdb = firebase.database();
    } catch (rtdbErr) {
      console.warn("RTDB init notice:", rtdbErr);
    }

    // Initialize Auth
    try {
      auth = firebase.auth();
    } catch (authErr) {
      console.warn("Auth init notice:", authErr);
    }

    isFirebaseOnline = true;
    console.log("🔥 Firebase initialized for BibleQuest:", firebaseConfig.projectId);
  }
} catch (e) {
  console.error("Firebase init error:", e);
}

// Universal database helper with LAN Server sync, Firestore, and LocalStorage/BroadcastChannel fallback
class QuizNetwork {
  constructor() {
    this.useFirestore = !!db;
    this.broadcastChannel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('biblequest_channel') : null;
    this.lanAvailable = null;
    this.lanCheckPromise = null;
    this.serverCapabilities = { sse: true };
  }

  async detectLanServer() {
    if (this.lanAvailable !== null) return this.lanAvailable;
    if (this.lanCheckPromise) return this.lanCheckPromise;

    this.lanCheckPromise = (async () => {
      if (typeof window === 'undefined' || !window.location.protocol.startsWith('http')) {
        this.lanAvailable = false;
        return false;
      }
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 5000);
        const res = await fetch('/api/health', { cache: 'no-store', signal: controller.signal });
        clearTimeout(timer);
        if (res.ok) {
          const data = await res.json();
          this.lanAvailable = Boolean(data && data.ok);
          this.serverCapabilities = { sse: data.sse !== false, mode: data.mode || 'lan' };
          return this.lanAvailable;
        }
      } catch (e) {}
      this.lanAvailable = false;
      return false;
    })();

    return this.lanCheckPromise;
  }

  async apiJson(url, options = {}) {
    const res = await fetch(url, {
      cache: 'no-store',
      ...options,
      headers: {
        'Content-Type': 'application/json',
        ...(options.headers || {})
      }
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || `Server error (${res.status})`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  // Check connection status
  async checkDatabaseStatus() {
    const hasLan = await this.detectLanServer();
    if (!db) {
      return hasLan ? { ok: true, mode: 'lan' } : { ok: false, error: "Firestore SDK not loaded" };
    }
    try {
      await db.collection('_health_check').doc('ping').set({ ping: Date.now() }, { merge: true });
      return { ok: true };
    } catch (err) {
      if (hasLan) {
        return { ok: true, mode: 'lan' };
      }
      return { 
        ok: false, 
        error: err.message, 
        code: err.code,
        needConsoleSetup: err.code === 'permission-denied' || err.code === 'not-found' || err.message.includes('NOT_FOUND')
      };
    }
  }

  // --- QUIZ MANAGEMENT ---
  async saveQuiz(quiz) {
    quiz.updatedAt = Date.now();
    if (!quiz.id) {
      quiz.id = 'quiz_' + Date.now() + '_' + Math.random().toString(36).substr(2, 5);
    }
    
    // Always save locally as backup
    const localQuizzes = this.getLocalQuizzes();
    const existingIndex = localQuizzes.findIndex(q => q.id === quiz.id);
    if (existingIndex >= 0) {
      localQuizzes[existingIndex] = quiz;
    } else {
      localQuizzes.unshift(quiz);
    }
    localStorage.setItem('biblequest_quizzes', JSON.stringify(localQuizzes));

    // Save to LAN server if active
    if (await this.detectLanServer()) {
      try {
        await this.apiJson('/api/quizzes', {
          method: 'POST',
          body: JSON.stringify(quiz)
        });
      } catch (err) {
        console.warn("LAN saveQuiz warning:", err.message);
      }
    }

    // Save to Firestore if available
    if (db) {
      try {
        await db.collection('quizzes').doc(quiz.id).set(quiz);
      } catch (err) {
        console.warn("Could not save to Firestore, saved to local cache:", err.message);
      }
    }
    return quiz;
  }

  async getQuizzes() {
    let list = [];
    const hasLan = await this.detectLanServer();

    if (hasLan) {
      try {
        list = await this.apiJson('/api/quizzes');
      } catch (err) {
        console.warn("LAN getQuizzes fallback:", err.message);
      }
    }

    if (list.length === 0 && db) {
      try {
        const snap = await db.collection('quizzes').orderBy('updatedAt', 'desc').get();
        snap.forEach(doc => list.push({ ...doc.data(), id: doc.id }));
      } catch (err) {
        console.warn("Firestore getQuizzes fallback to local:", err.message);
      }
    }

    const localList = this.getLocalQuizzes();
    if (list.length === 0) {
      list = localList;
      if (hasLan && localList.length > 0) {
        for (const lq of localList) {
          this.apiJson('/api/quizzes', { method: 'POST', body: JSON.stringify(lq) }).catch(() => {});
        }
      }
    } else if (hasLan && localList.length > 0) {
      // Merge any local-only quizzes onto the shared LAN server
      const serverIds = new Set(list.map(q => q.id));
      for (const lq of localList) {
        if (!serverIds.has(lq.id)) {
          list.push(lq);
          this.apiJson('/api/quizzes', { method: 'POST', body: JSON.stringify(lq) }).catch(() => {});
        }
      }
    }
    
    if (list.length === 0) {
      const defaultQuizzes = this.getDefaultSampleQuizzes();
      for (const dq of defaultQuizzes) {
        await this.saveQuiz(dq);
      }
      return defaultQuizzes;
    }

    localStorage.setItem('biblequest_quizzes', JSON.stringify(list));
    return list;
  }

  getLocalQuizzes() {
    try {
      const data = localStorage.getItem('biblequest_quizzes');
      const parsed = data ? JSON.parse(data) : [];
      return Array.isArray(parsed) ? parsed.filter(q => q && q.id !== 'quiz_bible_heritage_1') : [];
    } catch (e) {
      return [];
    }
  }

  async deleteQuiz(quizId) {
    const list = this.getLocalQuizzes().filter(q => q.id !== quizId);
    localStorage.setItem('biblequest_quizzes', JSON.stringify(list));
    if (await this.detectLanServer()) {
      try {
        await this.apiJson('/api/quizzes/' + encodeURIComponent(quizId), { method: 'DELETE' });
      } catch (e) {
        console.warn("LAN delete failed:", e);
      }
    }
    if (db) {
      try {
        await db.collection('quizzes').doc(quizId).delete();
      } catch (e) {
        console.warn("Firestore delete failed:", e);
      }
    }
  }

  // --- GAME SESSION MANAGEMENT ---
  async createGame(gameData) {
    const pin = String(gameData.pin || '').trim();
    
    localStorage.setItem('game_' + pin, JSON.stringify(gameData));
    
    if (this.broadcastChannel) {
      this.broadcastChannel.postMessage({ type: 'GAME_UPDATE', pin, data: gameData });
    }

    if (await this.detectLanServer()) {
      try {
        const res = await this.apiJson('/api/games', {
          method: 'POST',
          body: JSON.stringify(gameData)
        });
        if (res && res.game) {
          localStorage.setItem('game_' + pin, JSON.stringify(res.game));
        }
      } catch (err) {
        console.warn("LAN game creation warning:", err.message);
      }
    }

    if (db) {
      try {
        await db.collection('games').doc(pin).set(gameData);
      } catch (err) {
        console.warn("Firebase game creation warning:", err.message);
      }
    }
    return pin;
  }

  async updateGame(pin, partialData) {
    pin = String(pin || '').trim();
    const current = this.getLocalGame(pin) || {};
    const updated = { ...current, ...partialData, updatedAt: Date.now() };
    localStorage.setItem('game_' + pin, JSON.stringify(updated));

    if (this.broadcastChannel) {
      this.broadcastChannel.postMessage({ type: 'GAME_UPDATE', pin, data: updated });
    }

    if (await this.detectLanServer()) {
      try {
        const serverUpdated = await this.apiJson('/api/games/' + encodeURIComponent(pin), {
          method: 'PATCH',
          body: JSON.stringify(partialData)
        });
        localStorage.setItem('game_' + pin, JSON.stringify(serverUpdated));
      } catch (err) {
        console.warn("LAN updateGame warning:", err.message);
      }
    }

    if (db) {
      try {
        await db.collection('games').doc(pin).update(partialData);
      } catch (err) {
        console.warn("Firestore updateGame error:", err.message);
      }
    }
  }

  getLocalGame(pin) {
    try {
      const d = localStorage.getItem('game_' + pin);
      return d ? JSON.parse(d) : null;
    } catch (e) {
      return null;
    }
  }

  // Real-time listener for Game State
  listenToGame(pin, callback) {
    pin = String(pin || '').trim();
    let unsubscribeFirestore = null;
    let eventSource = null;
    let pollInterval = null;
    let isClosed = false;
    let lastUpdatedAt = 0;

    const deliver = (data) => {
      if (isClosed || !data) return;
      const ts = Number(data.updatedAt || 0);
      if (ts && ts <= lastUpdatedAt) return;
      if (ts) lastUpdatedAt = ts;
      localStorage.setItem('game_' + pin, JSON.stringify(data));
      callback(data);
    };

    // Connect to server sync (LAN SSE or Cloudflare Worker polling)
    this.detectLanServer().then(hasLan => {
      if (isClosed || !hasLan) return;

      let isFetching = false;
      const fetchLatest = async () => {
        if (isClosed || isFetching) return;
        isFetching = true;
        try {
          const res = await fetch('/api/games/' + encodeURIComponent(pin), { cache: 'no-store' });
          if (res.ok) {
            const gameData = await res.json();
            deliver(gameData);
          } else if (res.status === 404) {
            localStorage.removeItem('game_' + pin);
            callback(null);
          }
        } catch (e) {
        } finally {
          isFetching = false;
        }
      };

      fetchLatest();

      const supportsSse = this.serverCapabilities && this.serverCapabilities.sse !== false;
      if (supportsSse && typeof EventSource !== 'undefined') {
        eventSource = new EventSource('/api/games/' + encodeURIComponent(pin) + '/stream');
        eventSource.onmessage = (ev) => {
          try {
            const gameData = JSON.parse(ev.data);
            deliver(gameData);
          } catch (e) {}
        };
      }

      const pollMs = supportsSse ? 1500 : 900;
      pollInterval = setInterval(() => {
        if (!eventSource || eventSource.readyState !== EventSource.OPEN) {
          fetchLatest();
        }
      }, pollMs);
    });

    if (db) {
      try {
        unsubscribeFirestore = db.collection('games').doc(pin).onSnapshot(
          (doc) => {
            if (doc.exists) {
              deliver(doc.data());
            } else {
              const local = this.getLocalGame(pin);
              if (local) deliver(local);
            }
          },
          (err) => {
            console.warn("Firestore listenToGame fallback to local:", err.message);
          }
        );
      } catch (e) {
        console.warn("Firestore subscription error:", e);
      }
    }

    const localListener = (e) => {
      if (e.key === 'game_' + pin && e.newValue) {
        try {
          deliver(JSON.parse(e.newValue));
        } catch (err) {}
      }
    };
    window.addEventListener('storage', localListener);

    let bcListener = null;
    if (this.broadcastChannel) {
      bcListener = (ev) => {
        if (ev.data && ev.data.pin === pin && ev.data.data) {
          deliver(ev.data.data);
        }
      };
      this.broadcastChannel.addEventListener('message', bcListener);
    }

    const initialLocal = this.getLocalGame(pin);
    if (initialLocal) {
      deliver(initialLocal);
    }

    return () => {
      isClosed = true;
      if (eventSource) eventSource.close();
      if (pollInterval) clearInterval(pollInterval);
      if (unsubscribeFirestore) unsubscribeFirestore();
      window.removeEventListener('storage', localListener);
      if (this.broadcastChannel && bcListener) {
        this.broadcastChannel.removeEventListener('message', bcListener);
      }
    };
  }

  // Join player to game (Max 100 players allowed)
  async joinGame(pin, playerId, nickname, avatar = null) {
    pin = String(pin || '').trim().replace(/\s+/g, '');

    if (await this.detectLanServer()) {
      const data = await this.apiJson('/api/games/' + encodeURIComponent(pin) + '/join', {
        method: 'POST',
        body: JSON.stringify({ playerId, nickname, avatar })
      });
      if (data && data.game) {
        localStorage.setItem('game_' + pin, JSON.stringify(data.game));
      }
      if (db && data && data.player) {
        try {
          const updatePayload = {};
          updatePayload[`players.${playerId}`] = data.player;
          await db.collection('games').doc(pin).update(updatePayload);
        } catch (err) {}
      }
      return data.player;
    }

    let game = this.getLocalGame(pin);

    // If Firestore is available, fetch latest game state first to verify player limit
    if (db) {
      try {
        const doc = await db.collection('games').doc(pin).get();
        if (doc.exists) {
          game = doc.data();
        }
      } catch (e) {}
    }

    if (!game) {
      throw new Error("Game session not found. Please verify the PIN.");
    }

    const playersCount = game.players ? Object.keys(game.players).length : 0;
    if (playersCount >= 100) {
      throw new Error("Lobby is full! Maximum 100 players allowed.");
    }

    const cuteAvatars = ['🦁', '🦊', '🐼', '🐨', '🐯', '🐰', '🦄', '🦅', '🦉', '🐬', '🐸', '🐵', '🐶', '🐱', '🐻', '🐧', '🐙', '🦋', '🦚', '🐑', '🕊️', '🐴', '🐢', '🦔'];
    const assignedAvatar = avatar || cuteAvatars[Math.floor(Math.random() * cuteAvatars.length)];

    const playerRecord = {
      id: playerId,
      name: nickname,
      avatar: assignedAvatar,
      score: 0,
      streak: 0,
      lastAnswer: null,
      lastScore: 0,
      joinedAt: Date.now()
    };

    if (!game.players) game.players = {};
    game.players[playerId] = playerRecord;
    localStorage.setItem('game_' + pin, JSON.stringify(game));

    if (this.broadcastChannel) {
      this.broadcastChannel.postMessage({ type: 'GAME_UPDATE', pin, data: game });
    }

    if (db) {
      try {
        const updatePayload = {};
        updatePayload[`players.${playerId}`] = playerRecord;
        await db.collection('games').doc(pin).update(updatePayload);
      } catch (err) {
        console.warn("Firestore joinGame update:", err.message);
      }
    }
    return playerRecord;
  }

  // Submit answer and guarantee points are accumulated
  async submitAnswer(pin, playerId, answerData) {
    pin = String(pin || '').trim();

    if (await this.detectLanServer()) {
      try {
        const res = await this.apiJson('/api/games/' + encodeURIComponent(pin) + '/answer', {
          method: 'POST',
          body: JSON.stringify({ playerId, answerData })
        });
        if (res && res.game) {
          localStorage.setItem('game_' + pin, JSON.stringify(res.game));
        }
        return;
      } catch (err) {
        console.warn("LAN submitAnswer warning:", err.message);
      }
    }

    let game = this.getLocalGame(pin) || {};
    if (!game.answers) game.answers = {};
    if (!game.answers[answerData.questionIndex]) game.answers[answerData.questionIndex] = {};
    game.answers[answerData.questionIndex][playerId] = answerData;

    if (!game.players) game.players = {};
    if (!game.players[playerId]) {
      game.players[playerId] = { id: playerId, name: answerData.playerName || 'Player', score: 0, streak: 0 };
    }

    const currentScore = Number(game.players[playerId].score || 0);
    const addedPoints = Number(answerData.pointsAwarded || 0);
    const newTotalScore = currentScore + addedPoints;

    game.players[playerId].score = newTotalScore;
    game.players[playerId].lastAnswer = answerData;
    game.players[playerId].lastScore = addedPoints;
    game.players[playerId].lastCorrect = !!answerData.isCorrect;
    
    if (answerData.isCorrect) {
      game.players[playerId].streak = (game.players[playerId].streak || 0) + 1;
    } else {
      game.players[playerId].streak = 0;
    }

    localStorage.setItem('game_' + pin, JSON.stringify(game));
    if (this.broadcastChannel) {
      this.broadcastChannel.postMessage({ type: 'GAME_UPDATE', pin, data: game });
    }

    if (db) {
      try {
        const updatePayload = {};
        updatePayload[`answers.${answerData.questionIndex}.${playerId}`] = answerData;
        
        // Firestore atomic update
        if (typeof firebase !== 'undefined' && firebase.firestore && firebase.firestore.FieldValue) {
          updatePayload[`players.${playerId}.score`] = firebase.firestore.FieldValue.increment(addedPoints);
        } else {
          updatePayload[`players.${playerId}.score`] = newTotalScore;
        }
        
        updatePayload[`players.${playerId}.lastScore`] = addedPoints;
        updatePayload[`players.${playerId}.lastCorrect`] = !!answerData.isCorrect;
        updatePayload[`players.${playerId}.lastAnswer`] = answerData;
        if (answerData.isCorrect) {
          updatePayload[`players.${playerId}.streak`] = game.players[playerId].streak;
        } else {
          updatePayload[`players.${playerId}.streak`] = 0;
        }
        await db.collection('games').doc(pin).update(updatePayload);
      } catch (err) {
        console.warn("Firestore submitAnswer:", err.message);
      }
    }
  }

  // Default Sample Quizzes (with both Multiple Choice and True/False questions)
  getDefaultSampleQuizzes() {
    return [
      {
        id: "quiz_college_general_1",
        title: "College Tech & General Quiz",
        type: "mixed",
        description: "Sample college competition quiz with multiple-choice and True/False questions",
        updatedAt: Date.now(),
        questions: [
          {
            type: "quiz", // 4 choices
            text: "What does CPU stand for in computer architecture?",
            timeLimit: 20,
            points: 1000,
            options: [
              "Central Processing Unit",
              "Core Program Utility",
              "Central Power Unit",
              "Computer Personal Unit"
            ],
            correctIndex: 0
          },
          {
            type: "truefalse", // 2 choices
            text: "HTTP status code 200 indicates a successful web request.",
            timeLimit: 15,
            points: 1000,
            options: [
              "True",
              "False"
            ],
            correctIndex: 0
          },
          {
            type: "quiz",
            text: "Which data structure works on the LIFO (Last In, First Out) principle?",
            timeLimit: 20,
            points: 1000,
            options: [
              "Queue",
              "Stack",
              "Linked List",
              "Binary Tree"
            ],
            correctIndex: 1
          },
          {
            type: "truefalse",
            text: "HTML is primarily a backend database management system.",
            timeLimit: 15,
            points: 1000,
            options: [
              "True",
              "False"
            ],
            correctIndex: 1
          },
          {
            type: "quiz",
            text: "Which planet in our solar system is known as the Red Planet?",
            timeLimit: 20,
            points: 1000,
            options: [
              "Venus",
              "Jupiter",
              "Mars",
              "Saturn"
            ],
            correctIndex: 2
          }
        ]
      }
    ];
  }
}

// Global instance
window.quizNetwork = new QuizNetwork();

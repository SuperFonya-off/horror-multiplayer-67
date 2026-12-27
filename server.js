const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' }
});

const PORT = process.env.PORT || 3000;

// Отдаём index.html из той же папки, где лежит server.js
app.use(express.static(__dirname));

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

// Комнаты мультиплеера: roomCode -> { players, world, createdAt }
const rooms = new Map();

function sanitizeRoomCode(code) {
  if (typeof code !== 'string') return 'LES1';
  const cleaned = code.toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 12);
  return cleaned || 'LES1';
}

function sanitizeName(name) {
  if (typeof name !== 'string') return 'Виктор';
  const trimmed = name.trim().slice(0, 18);
  return trimmed || 'Виктор';
}

function sanitizeRole(role) {
  if (role === 'blind' || role === 'deaf' || role === 'survivor') return role;
  return 'survivor';
}

function getOrCreateRoom(roomCode) {
  if (!rooms.has(roomCode)) {
    rooms.set(roomCode, {
      players: {},
      world: {
        questStep: 0,
        basementOpen: false,
        cutsceneId: null,
        houseBurning: false,
        ilyaAlive: true
      },
      createdAt: Date.now()
    });
  }
  return rooms.get(roomCode);
}

io.on('connection', (socket) => {
  let currentRoom = null;

  socket.on('joinRoom', (data = {}) => {
    const roomCode = sanitizeRoomCode(data.room);
    const name = sanitizeName(data.name);
    const role = sanitizeRole(data.role);

    if (currentRoom && rooms.has(currentRoom)) {
      const oldRoom = rooms.get(currentRoom);
      delete oldRoom.players[socket.id];
      socket.leave(currentRoom);
      io.to(currentRoom).emit('playerLeft', { id: socket.id });
    }

    currentRoom = roomCode;
    const room = getOrCreateRoom(roomCode);
    socket.join(roomCode);

    room.players[socket.id] = {
      id: socket.id,
      name,
      role,
      x: 0,
      y: 1.7,
      z: 16,
      rotY: 0,
      hp: 100,
      maxHp: 100,
      sanity: 100,
      flashlight: false,
      moving: false,
      noise: 0,
      dead: false,
      updatedAt: Date.now()
    };

    // Отправляем новичку текущее состояние комнаты
    socket.emit('roomJoined', {
      id: socket.id,
      room: roomCode,
      world: room.world,
      players: room.players
    });

    // Сообщаем остальным игрокам
    socket.to(roomCode).emit('playerJoined', room.players[socket.id]);
  });

  // Обновление позиции, поворота, фонарика, шума и рассудка
  socket.on('playerState', (state = {}) => {
    if (!currentRoom || !rooms.has(currentRoom)) return;
    const room = rooms.get(currentRoom);
    const p = room.players[socket.id];
    if (!p) return;

    if (typeof state.x === 'number') p.x = state.x;
    if (typeof state.y === 'number') p.y = state.y;
    if (typeof state.z === 'number') p.z = state.z;
    if (typeof state.rotY === 'number') p.rotY = state.rotY;
    if (typeof state.sanity === 'number') p.sanity = Math.max(0, Math.min(100, state.sanity));
    if (typeof state.hp === 'number') p.hp = Math.max(0, Math.min(p.maxHp, state.hp));
    if (typeof state.noise === 'number') p.noise = Math.max(0, Math.min(1, state.noise));
    p.flashlight = Boolean(state.flashlight);
    p.moving = Boolean(state.moving);
    p.dead = Boolean(state.dead);
    p.updatedAt = Date.now();
  });

  // Синхронизация прогресса сюжета и состояния дома (подвал, пожар, Илья)
  socket.on('worldUpdate', (patch = {}) => {
    if (!currentRoom || !rooms.has(currentRoom)) return;
    const room = rooms.get(currentRoom);

    if (typeof patch.questStep === 'number' && patch.questStep > room.world.questStep) {
      room.world.questStep = patch.questStep;
    }
    if (patch.basementOpen === true) {
      room.world.basementOpen = true;
    }
    if (patch.houseBurning === true) {
      room.world.houseBurning = true;
    }
    if (patch.ilyaAlive === false) {
      room.world.ilyaAlive = false;
    }

    io.to(currentRoom).emit('worldState', room.world);
  });

  // Запуск кат-сцены для всех в комнате (или только отправителю)
  socket.on('triggerCutscene', (data = {}) => {
    if (!currentRoom || !rooms.has(currentRoom)) return;
    const cutsceneId = typeof data.id === 'string' ? data.id.slice(0, 40) : null;
    if (!cutsceneId) return;
    io.to(currentRoom).emit('cutscene', { id: cutsceneId });
  });

  // Атака монстра по игроку
  socket.on('attack', (data = {}) => {
    if (!currentRoom || !rooms.has(currentRoom)) return;
    const room = rooms.get(currentRoom);
    const attacker = room.players[socket.id];
    if (!attacker || (attacker.role !== 'blind' && attacker.role !== 'deaf')) return;

    const targetId = data.targetId;
    const target = room.players[targetId];
    if (!target || target.role !== 'survivor' || target.dead) return;

    const dist = Math.hypot(attacker.x - target.x, attacker.z - target.z);
    if (dist <= 4.2) {
      const damage = attacker.role === 'blind' ? 28 : 22;
      target.hp = Math.max(0, target.hp - damage);
      if (target.hp === 0) target.dead = true;

      io.to(currentRoom).emit('hit', {
        attackerId: socket.id,
        targetId,
        damage,
        hp: target.hp,
        dead: target.dead
      });
    }
  });

  // Эхо-импульс Слепого (LiDAR) — видят другие игроки в комнате
  socket.on('lidarPulse', () => {
    if (!currentRoom || !rooms.has(currentRoom)) return;
    const room = rooms.get(currentRoom);
    const p = room.players[socket.id];
    if (!p) return;
    socket.to(currentRoom).emit('lidarPulse', {
      id: socket.id,
      x: p.x,
      y: p.y,
      z: p.z
    });
  });

  // Быстрый сброс комнаты для новой игры
  socket.on('resetWorld', () => {
    if (!currentRoom || !rooms.has(currentRoom)) return;
    const room = rooms.get(currentRoom);
    room.world = {
      questStep: 0,
      basementOpen: false,
      cutsceneId: null,
      houseBurning: false,
      ilyaAlive: true
    };
    io.to(currentRoom).emit('worldState', room.world);
  });

  socket.on('disconnect', () => {
    if (!currentRoom || !rooms.has(currentRoom)) return;
    const room = rooms.get(currentRoom);
    delete room.players[socket.id];
    io.to(currentRoom).emit('playerLeft', { id: socket.id });

    // Удаляем пустые комнаты
    if (Object.keys(room.players).length === 0) {
      rooms.delete(currentRoom);
    }
  });
});

// Рассылка снимка позиций 20 раз в секунду
setInterval(() => {
  for (const [roomCode, room] of rooms.entries()) {
    io.to(roomCode).emit('snapshot', {
      players: room.players,
      world: room.world
    });
  }
}, 50);

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Сервер хоррора запущен на порту ${PORT}`);
});
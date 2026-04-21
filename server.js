const express = require('express');
const path = require('path');
const fs = require('fs');
const initSqlJs = require('sql.js');

const app = express();
const PORT = process.env.PORT || 3000;

const DB_PATH = process.env.DB_PATH || './serials.db';

let db;
let saveLock = false;

// Save database to disk
function saveDb() {
  if (saveLock) return;
  saveLock = true;
  try {
    const data = db.export();
    fs.writeFileSync(DB_PATH, Buffer.from(data));
  } finally {
    saveLock = false;
  }
}

// Initialize sql.js and load or create the database
async function initDb() {
  const SQL = await initSqlJs();

  if (fs.existsSync(DB_PATH)) {
    const fileBuffer = fs.readFileSync(DB_PATH);
    db = new SQL.Database(fileBuffer);
  } else {
    db = new SQL.Database();
  }

  // Create tables
  db.run(`
    CREATE TABLE IF NOT EXISTS serial_counters (
      year    INTEGER NOT NULL,
      week    INTEGER NOT NULL,
      line    TEXT    NOT NULL,
      counter INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (year, week, line)
    );
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS serial_log (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      serial      TEXT    NOT NULL UNIQUE,
      year        INTEGER NOT NULL,
      week        INTEGER NOT NULL,
      line        TEXT    NOT NULL,
      counter     INTEGER NOT NULL,
      created_at  TEXT    NOT NULL DEFAULT (datetime('now'))
    );
  `);

  saveDb();
  console.log('✅ Base de datos inicializada');
}

// Helper: get current YY and WW
function getCurrentYearWeek() {
  const now = new Date();
  const year = now.getFullYear();
  const yy = String(year).slice(-2);

  const startOfYear = new Date(year, 0, 1);
  const dayOfYear = Math.floor((now - startOfYear) / 86400000) + 1;
  const weekDay = startOfYear.getDay() || 7;
  const ww = String(Math.ceil((dayOfYear + weekDay - 1) / 7)).padStart(2, '0');

  return { yy, ww, year: parseInt(yy), week: parseInt(ww) };
}

// Mutex simple para evitar colisiones concurrentes
let mutex = Promise.resolve();

function generateSerial(line) {
  // Encadenar cada solicitud para que se ejecuten de forma secuencial
  mutex = mutex.then(() => {
    return new Promise((resolve, reject) => {
      try {
        const { yy, ww, year, week } = getCurrentYearWeek();

        // Upsert counter
        db.run(`
          INSERT INTO serial_counters (year, week, line, counter)
          VALUES (?, ?, ?, 1)
          ON CONFLICT(year, week, line) DO UPDATE SET counter = counter + 1
        `, [year, week, line]);

        // Read counter
        const result = db.exec(`
          SELECT counter FROM serial_counters WHERE year = ? AND week = ? AND line = ?
        `, [year, week, line]);

        const counter = result[0].values[0][0];
        const nnnnnn = String(counter).padStart(6, '0');
        const serial = `${yy}${ww}${line}${nnnnnn}`;

        // Log serial
        db.run(`
          INSERT INTO serial_log (serial, year, week, line, counter)
          VALUES (?, ?, ?, ?, ?)
        `, [serial, year, week, line, counter]);

        saveDb();
        resolve({ serial, yy, ww, ll: line, counter });
      } catch (err) {
        reject(err);
      }
    });
  });

  return mutex;
}

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// API: Generate serial
app.post('/api/serial', async (req, res) => {
  const { line } = req.body;
  const validLines = ['01', '02', '03', '04', '05'];

  if (!line || !validLines.includes(line)) {
    return res.status(400).json({ error: 'Línea inválida. Use: 01, 02, 03, 04 o 05' });
  }

  try {
    const result = await generateSerial(line);
    res.json({ success: true, ...result });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error generando número de serie' });
  }
});

// API: Get recent serials
app.get('/api/serials', (req, res) => {
  const { line, limit = 50 } = req.query;

  let query = `SELECT * FROM serial_log`;
  const params = [];

  if (line) {
    query += ` WHERE line = ?`;
    params.push(line);
  }

  query += ` ORDER BY id DESC LIMIT ?`;
  params.push(parseInt(limit));

  try {
    const result = db.exec(query, params);
    if (!result.length) return res.json([]);

    const { columns, values } = result[0];
    const rows = values.map(row =>
      Object.fromEntries(columns.map((col, i) => [col, row[i]]))
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error consultando historial' });
  }
});

// API: Get stats
app.get('/api/stats', (req, res) => {
  const { yy, ww } = getCurrentYearWeek();

  try {
    const countersResult = db.exec(`
      SELECT * FROM serial_counters WHERE year = ? AND week = ? ORDER BY line
    `, [parseInt(yy), parseInt(ww)]);

    const counters = countersResult.length
      ? countersResult[0].values.map(row =>
          Object.fromEntries(countersResult[0].columns.map((col, i) => [col, row[i]]))
        )
      : [];

    const totalResult = db.exec(`SELECT COUNT(*) as total FROM serial_log`);
    const total = totalResult[0].values[0][0];

    res.json({ currentYear: yy, currentWeek: ww, counters, totalGenerated: total });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error consultando estadísticas' });
  }
});

// Start server
initDb().then(() => {
  app.listen(PORT, () => {
    console.log(`✅ Servidor corriendo en http://localhost:${PORT}`);
  });
}).catch(err => {
  console.error('❌ Error iniciando la base de datos:', err);
  process.exit(1);
});

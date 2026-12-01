import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

function localDate(offsetDays = 0) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date())
  const dateParts = Object.fromEntries(parts.map(({ type, value }) => [type, value]))
  const date = new Date(Date.UTC(
    Number(dateParts.year),
    Number(dateParts.month) - 1,
    Number(dateParts.day) + offsetDays,
  ))
  return date.toISOString().slice(0, 10)
}

export function createDatabase(databasePath = process.env.DATABASE_PATH || './data/neeruturn.sqlite') {
  const resolvedPath = databasePath === ':memory:' ? databasePath : resolve(databasePath)
  if (resolvedPath !== ':memory:') {
    mkdirSync(dirname(resolvedPath), { recursive: true })
  }

  const db = new DatabaseSync(resolvedPath)
  db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;')
  db.exec(`
    CREATE TABLE IF NOT EXISTS farmers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      village TEXT NOT NULL,
      crop TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS bookings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      farmer_id TEXT NOT NULL REFERENCES farmers(id),
      booking_date TEXT NOT NULL,
      start_time TEXT NOT NULL,
      duration REAL NOT NULL CHECK (duration > 0),
      resource_id TEXT NOT NULL DEFAULT 'canal-a',
      status TEXT NOT NULL CHECK (status IN ('confirmed', 'cancelled')),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS bookings_schedule_idx
      ON bookings (booking_date, resource_id, status, start_time);
    CREATE INDEX IF NOT EXISTS bookings_farmer_idx
      ON bookings (farmer_id, status, booking_date, start_time);
    CREATE TABLE IF NOT EXISTS exchange_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      booking_id INTEGER NOT NULL REFERENCES bookings(id),
      target_booking_id INTEGER NOT NULL REFERENCES bookings(id),
      requester_id TEXT NOT NULL REFERENCES farmers(id),
      target_farmer_id TEXT NOT NULL REFERENCES farmers(id),
      status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      CHECK (booking_id != target_booking_id)
    );
    CREATE INDEX IF NOT EXISTS exchange_target_idx
      ON exchange_requests (target_farmer_id, status);
    CREATE TABLE IF NOT EXISTS activity (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      farmer_id TEXT NOT NULL REFERENCES farmers(id),
      type TEXT NOT NULL,
      message TEXT NOT NULL,
      booking_id INTEGER REFERENCES bookings(id),
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `)

  const farmerCount = db.prepare('SELECT COUNT(*) AS count FROM farmers').get().count
  if (farmerCount === 0) {
    const insertFarmer = db.prepare(
      'INSERT INTO farmers (id, name, village, crop) VALUES (?, ?, ?, ?)',
    )
    const farmers = [
      ['farmer-rakesh', 'Rakesh Kumar', 'Rampur', 'Wheat · Field 5'],
      ['farmer-ramesh', 'Ramesh Devi', 'Rampur', 'Wheat · Field 2'],
      ['farmer-meena', 'Meena Devi', 'Rampur', 'Mustard · Field 1'],
      ['farmer-suresh', 'Suresh Kumar', 'Rampur', 'Wheat · Field 3'],
      ['farmer-anita', 'Anita Patel', 'Rampur', 'Vegetables · Field 4'],
    ]
    const seedBooking = db.prepare(`
      INSERT INTO bookings (farmer_id, booking_date, start_time, duration, status)
      VALUES (?, ?, ?, ?, 'confirmed')
    `)
    const seedActivity = db.prepare(`
      INSERT INTO activity (farmer_id, type, message, booking_id)
      VALUES (?, ?, ?, ?)
    `)

    db.exec('BEGIN IMMEDIATE')
    try {
      for (const farmer of farmers) insertFarmer.run(...farmer)

      const sampleDate = localDate(1)
      const bookings = [
        ['farmer-ramesh', '04:00', 2, 'booked a water turn'],
        ['farmer-rakesh', '06:00', 1, 'booked a water turn'],
        ['farmer-meena', '09:00', 2, 'confirmed a water turn'],
        ['farmer-suresh', '12:00', 2, 'booked a water turn'],
        ['farmer-anita', '16:00', 2, 'booked a water turn'],
      ]
      for (const [farmerId, startTime, duration, message] of bookings) {
        const result = seedBooking.run(farmerId, sampleDate, startTime, duration)
        seedActivity.run(farmerId, 'booking_created', message, Number(result.lastInsertRowid))
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      db.close()
      throw error
    }
  }

  return db
}

export { localDate }

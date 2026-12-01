import express from 'express'
import { localDate } from './database.js'

const TIME_PATTERN = /^(?:[01]\d|2[0-3]):(?:00|30)$/
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/
const MAX_BOOKING_DAYS = 90

class ApiError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

function isValidDate(value) {
  if (!DATE_PATTERN.test(value)) return false
  const parsed = new Date(`${value}T00:00:00.000Z`)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}

function validateBookingDate(value) {
  if (typeof value !== 'string' || !isValidDate(value)) {
    throw new ApiError(400, 'Date must be a valid YYYY-MM-DD date.')
  }
  const today = localDate()
  const daysAhead = (Date.parse(`${value}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86400000
  if (daysAhead < 0 || daysAhead > MAX_BOOKING_DAYS) {
    throw new ApiError(400, `Bookings must be between today and ${MAX_BOOKING_DAYS} days ahead.`)
  }
}

function validateTime(value) {
  if (typeof value !== 'string' || !TIME_PATTERN.test(value)) {
    throw new ApiError(400, 'Time must use 24-hour HH:MM format in 30-minute increments.')
  }
}

function validateDuration(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0.5 || value > 12 || value * 2 % 1 !== 0) {
    throw new ApiError(400, 'Duration must be between 0.5 and 12 hours in half-hour increments.')
  }
}

function minutesSinceMidnight(time) {
  const [hours, minutes] = time.split(':').map(Number)
  return hours * 60 + minutes
}

function formatTime(minutes) {
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`
}

function currentLocalTime() {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(new Date())
}

function isFutureSlot(date, time) {
  const today = localDate()
  return date > today || (date === today && time >= currentLocalTime())
}

function withEndTime(booking) {
  const endTime = formatTime(minutesSinceMidnight(booking.start_time) + booking.duration * 60)
  return { ...booking, end_time: endTime }
}

function getConflicts(db, date, startTime, duration, excludedIds = []) {
  const requestedStart = minutesSinceMidnight(startTime)
  const requestedEnd = requestedStart + duration * 60
  const bookings = db.prepare(`
    SELECT id, start_time, duration FROM bookings
    WHERE booking_date = ? AND resource_id = 'canal-a' AND status = 'confirmed'
  `).all(date)

  return bookings.filter((booking) => {
    if (excludedIds.includes(booking.id)) return false
    const existingStart = minutesSinceMidnight(booking.start_time)
    const existingEnd = existingStart + booking.duration * 60
    return requestedStart < existingEnd && existingStart < requestedEnd
  })
}

function inTransaction(db, callback) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = callback()
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

function validateId(value, label) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^[1-9]\d*$/.test(value))) {
    throw new ApiError(400, `${label} must be a positive integer.`)
  }
  const id = typeof value === 'number' ? value : Number(value)
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new ApiError(400, `${label} must be a positive integer.`)
  }
  return id
}

function actorMiddleware(db) {
  return (req, res, next) => {
    const farmerId = req.get('x-farmer-id')
    if (!farmerId) {
      return next(new ApiError(401, 'Select a demonstration farmer to continue.'))
    }

    const farmer = db.prepare('SELECT id, name, village, crop FROM farmers WHERE id = ?').get(farmerId)
    if (!farmer) {
      return next(new ApiError(401, 'The selected farmer account was not found.'))
    }
    req.farmer = farmer
    return next()
  }
}

function createBooking(db, farmerId, bookingDate, startTime, duration) {
  const conflicts = getConflicts(db, bookingDate, startTime, duration)
  if (conflicts.length) {
    throw new ApiError(409, 'That irrigation slot is no longer available.')
  }

  const result = db.prepare(`
    INSERT INTO bookings (farmer_id, booking_date, start_time, duration, status)
    VALUES (?, ?, ?, ?, 'confirmed')
  `).run(farmerId, bookingDate, startTime, duration)
  const bookingId = Number(result.lastInsertRowid)
  db.prepare(`
    INSERT INTO activity (farmer_id, type, message, booking_id)
    VALUES (?, 'booking_created', 'booked a water turn', ?)
  `).run(farmerId, bookingId)

  return db.prepare(`
    SELECT b.*, f.name AS farmer_name, f.crop AS farmer_crop
    FROM bookings b JOIN farmers f ON f.id = b.farmer_id
    WHERE b.id = ?
  `).get(bookingId)
}

export function createApp(db) {
  const app = express()
  const requireFarmer = actorMiddleware(db)
  const allowedOrigins = new Set(
    (process.env.CORS_ORIGIN || '').split(',').map((origin) => origin.trim()).filter(Boolean),
  )
  app.disable('x-powered-by')
  app.use((req, res, next) => {
    const origin = req.get('Origin')
    if (origin) {
      res.vary('Origin')
      if (allowedOrigins.has(origin)) {
        res.set('Access-Control-Allow-Origin', origin)
        res.set('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS')
        res.set('Access-Control-Allow-Headers', 'Content-Type, X-Farmer-Id')
      }
    }
    if (req.method === 'OPTIONS') {
      if (origin && !allowedOrigins.has(origin)) {
        return res.status(403).json({ error: 'Origin is not allowed.' })
      }
      return res.sendStatus(204)
    }
    return next()
  })
  app.use(express.json({ limit: '16kb', strict: true }))
  app.use((req, res, next) => {
    if (req.body === undefined) req.body = {}
    next()
  })

  app.get('/api/health', (req, res) => {
    try {
      db.prepare('SELECT 1').get()
      res.json({ status: 'ok', service: 'NeeruTurn Backend' })
    } catch {
      res.status(503).json({ error: 'Database is unavailable.' })
    }
  })

  app.get('/api/farmers', (req, res) => {
    const farmers = db.prepare('SELECT id, name, village, crop FROM farmers ORDER BY name').all()
    res.json({ farmers })
  })

  app.get('/api/schedule', (req, res) => {
    const date = req.query.date || localDate(1)
    validateBookingDate(date)
    const bookings = db.prepare(`
      SELECT b.id, b.farmer_id, f.name AS farmer_name, f.crop AS farmer_crop,
             b.booking_date, b.start_time, b.duration, b.status
      FROM bookings b JOIN farmers f ON f.id = b.farmer_id
      WHERE b.booking_date = ? AND b.status = 'confirmed'
      ORDER BY b.start_time
    `).all(date).map(withEndTime)
    res.json({ date, bookings })
  })

  app.get('/api/slots/available', (req, res) => {
    const date = req.query.date
    const duration = Number(req.query.duration)
    const period = req.query.period || 'morning'
    validateBookingDate(date)
    validateDuration(duration)
    if (!['morning', 'afternoon', 'evening', 'any'].includes(period)) {
      throw new ApiError(400, 'Period must be morning, afternoon, evening, or any.')
    }

    const ranges = {
      morning: [4 * 60, 12 * 60],
      afternoon: [12 * 60, 17 * 60],
      evening: [17 * 60, 22 * 60],
      any: [4 * 60, 22 * 60],
    }
    const [rangeStart, rangeEnd] = ranges[period]
    const slots = []
    for (let start = rangeStart; start + duration * 60 <= rangeEnd; start += 30) {
      const startTime = formatTime(start)
      if (isFutureSlot(date, startTime) && !getConflicts(db, date, startTime, duration).length) {
        slots.push({ date, startTime, endTime: formatTime(start + duration * 60), duration })
      }
    }
    res.json({ date, duration, period, slots })
  })

  app.get('/api/bookings/next', requireFarmer, (req, res) => {
    const booking = db.prepare(`
      SELECT b.*, f.name AS farmer_name, f.crop AS farmer_crop
      FROM bookings b JOIN farmers f ON f.id = b.farmer_id
      WHERE b.farmer_id = ? AND b.status = 'confirmed'
        AND (b.booking_date > ? OR (b.booking_date = ? AND b.start_time >= ?))
      ORDER BY b.booking_date, b.start_time LIMIT 1
    `).get(req.farmer.id, localDate(), localDate(), currentLocalTime())
    res.json({ booking: booking ? withEndTime(booking) : null })
  })

  app.get('/api/bookings', requireFarmer, (req, res) => {
    const bookings = db.prepare(`
      SELECT b.*, f.name AS farmer_name, f.crop AS farmer_crop
      FROM bookings b JOIN farmers f ON f.id = b.farmer_id
      WHERE b.farmer_id = ?
      ORDER BY b.booking_date DESC, b.start_time DESC LIMIT 50
    `).all(req.farmer.id).map(withEndTime)
    res.json({ bookings })
  })

  app.get('/api/bookings/:id', requireFarmer, (req, res) => {
    const id = validateId(req.params.id, 'Booking ID')
    const booking = db.prepare(`
      SELECT b.*, f.name AS farmer_name, f.crop AS farmer_crop
      FROM bookings b JOIN farmers f ON f.id = b.farmer_id
      WHERE b.id = ? AND b.farmer_id = ?
    `).get(id, req.farmer.id)
    if (!booking) throw new ApiError(404, 'Booking not found for this farmer.')
    res.json({ booking: withEndTime(booking) })
  })

  app.post('/api/bookings', requireFarmer, (req, res) => {
    const { date, startTime, duration } = req.body
    validateBookingDate(date)
    validateTime(startTime)
    validateDuration(duration)
    if (minutesSinceMidnight(startTime) < 4 * 60
      || minutesSinceMidnight(startTime) + duration * 60 > 22 * 60) {
      throw new ApiError(400, 'Water turns must fit within the shared resource hours (04:00–22:00).')
    }
    if (!isFutureSlot(date, startTime)) {
      throw new ApiError(400, 'A water turn must start in the future.')
    }
    const booking = inTransaction(db, () => createBooking(
      db, req.farmer.id, date, startTime, duration,
    ))
    res.status(201).json({ booking: withEndTime(booking), message: 'Water turn successfully booked.' })
  })

  app.delete('/api/bookings/:id', requireFarmer, (req, res) => {
    const id = validateId(req.params.id, 'Booking ID')
    const booking = inTransaction(db, () => {
      const existing = db.prepare(`
        SELECT * FROM bookings WHERE id = ? AND farmer_id = ?
      `).get(id, req.farmer.id)
      if (!existing) throw new ApiError(404, 'Booking not found for this farmer.')
      if (existing.status !== 'confirmed') throw new ApiError(409, 'This booking is already cancelled.')
      if (!isFutureSlot(existing.booking_date, existing.start_time)) {
        throw new ApiError(409, 'A water turn that has already started cannot be cancelled.')
      }

      db.prepare(`
        UPDATE bookings SET status = 'cancelled', updated_at = datetime('now') WHERE id = ?
      `).run(id)
      db.prepare(`
        INSERT INTO activity (farmer_id, type, message, booking_id)
        VALUES (?, 'booking_cancelled', 'cancelled a water turn', ?)
      `).run(req.farmer.id, id)
      return { ...existing, status: 'cancelled' }
    })
    res.json({ booking: withEndTime(booking), message: 'Water turn cancelled.' })
  })

  app.get('/api/exchanges', requireFarmer, (req, res) => {
    const exchanges = db.prepare(`
      SELECT e.*, requested.name AS requester_name, target.name AS target_farmer_name,
             own.booking_date AS requester_date, own.start_time AS requester_start_time,
             other.booking_date AS target_date, other.start_time AS target_start_time
      FROM exchange_requests e
      JOIN farmers requested ON requested.id = e.requester_id
      JOIN farmers target ON target.id = e.target_farmer_id
      JOIN bookings own ON own.id = e.booking_id
      JOIN bookings other ON other.id = e.target_booking_id
      WHERE e.requester_id = ? OR e.target_farmer_id = ?
      ORDER BY e.created_at DESC LIMIT 30
    `).all(req.farmer.id, req.farmer.id)
    res.json({ exchanges })
  })

  app.post('/api/exchanges', requireFarmer, (req, res) => {
    const bookingId = validateId(req.body.bookingId, 'Booking ID')
    const targetBookingId = validateId(req.body.targetBookingId, 'Target booking ID')
    const exchange = inTransaction(db, () => {
      const own = db.prepare(`
        SELECT * FROM bookings WHERE id = ? AND farmer_id = ? AND status = 'confirmed'
      `).get(bookingId, req.farmer.id)
      if (!own) throw new ApiError(404, 'Your confirmed booking was not found.')
      if (!isFutureSlot(own.booking_date, own.start_time)) {
        throw new ApiError(409, 'Only an upcoming water turn can be exchanged.')
      }
      const target = db.prepare(`
        SELECT * FROM bookings WHERE id = ? AND status = 'confirmed'
      `).get(targetBookingId)
      if (!target) throw new ApiError(404, 'The other confirmed booking was not found.')
      if (!isFutureSlot(target.booking_date, target.start_time)) {
        throw new ApiError(409, 'The other water turn is no longer upcoming.')
      }
      if (target.farmer_id === req.farmer.id) {
        throw new ApiError(400, 'An exchange must be with another farmer.')
      }
      const existing = db.prepare(`
        SELECT id FROM exchange_requests
        WHERE booking_id = ? AND target_booking_id = ? AND status = 'pending'
      `).get(bookingId, targetBookingId)
      if (existing) throw new ApiError(409, 'An exchange request for these bookings is already pending.')

      const result = db.prepare(`
        INSERT INTO exchange_requests
          (booking_id, target_booking_id, requester_id, target_farmer_id, status)
        VALUES (?, ?, ?, ?, 'pending')
      `).run(bookingId, targetBookingId, req.farmer.id, target.farmer_id)
      db.prepare(`
        INSERT INTO activity (farmer_id, type, message, booking_id)
        VALUES (?, 'exchange_requested', 'requested a water turn exchange', ?)
      `).run(req.farmer.id, bookingId)
      return db.prepare('SELECT * FROM exchange_requests WHERE id = ?').get(Number(result.lastInsertRowid))
    })
    res.status(201).json({ exchange, message: 'Exchange request sent for the other farmer to approve.' })
  })

  app.patch('/api/exchanges/:id', requireFarmer, (req, res) => {
    const id = validateId(req.params.id, 'Exchange ID')
    const decision = req.body.decision
    if (!['approve', 'reject'].includes(decision)) {
      throw new ApiError(400, 'Decision must be approve or reject.')
    }

    const exchange = inTransaction(db, () => {
      const request = db.prepare(`
        SELECT * FROM exchange_requests WHERE id = ? AND target_farmer_id = ?
      `).get(id, req.farmer.id)
      if (!request) throw new ApiError(404, 'Exchange request not found for this farmer.')
      if (request.status !== 'pending') throw new ApiError(409, 'This exchange request has already been resolved.')
      if (decision === 'reject') {
        db.prepare(`
          UPDATE exchange_requests SET status = 'rejected', updated_at = datetime('now') WHERE id = ?
        `).run(id)
      } else {
        const [own, target] = [
          db.prepare('SELECT * FROM bookings WHERE id = ? AND status = ?').get(request.booking_id, 'confirmed'),
          db.prepare('SELECT * FROM bookings WHERE id = ? AND status = ?').get(request.target_booking_id, 'confirmed'),
        ]
        if (!own || !target) throw new ApiError(409, 'Both bookings must still be confirmed.')
        if (!isFutureSlot(own.booking_date, own.start_time)
          || !isFutureSlot(target.booking_date, target.start_time)) {
          throw new ApiError(409, 'Both exchanged water turns must still be upcoming.')
        }
        const conflicts = [
          ...getConflicts(db, own.booking_date, target.start_time, own.duration, [own.id, target.id]),
          ...getConflicts(db, target.booking_date, own.start_time, target.duration, [own.id, target.id]),
        ]
        if (conflicts.length) throw new ApiError(409, 'The exchanged times now conflict with another booking.')

        db.prepare(`
          UPDATE bookings SET booking_date = ?, start_time = ?, updated_at = datetime('now') WHERE id = ?
        `).run(own.booking_date, target.start_time, own.id)
        db.prepare(`
          UPDATE bookings SET booking_date = ?, start_time = ?, updated_at = datetime('now') WHERE id = ?
        `).run(target.booking_date, own.start_time, target.id)
        db.prepare(`
          UPDATE exchange_requests SET status = 'approved', updated_at = datetime('now') WHERE id = ?
        `).run(id)
        db.prepare(`
          INSERT INTO activity (farmer_id, type, message, booking_id)
          VALUES (?, 'exchange_approved', 'approved a water turn exchange', ?)
        `).run(req.farmer.id, target.id)
      }
      return db.prepare('SELECT * FROM exchange_requests WHERE id = ?').get(id)
    })
    res.json({ exchange, message: `Exchange request ${exchange.status}.` })
  })

  app.get('/api/activity', requireFarmer, (req, res) => {
    const items = db.prepare(`
      SELECT a.id, a.type, a.message, a.created_at, f.name AS farmer_name, a.booking_id
      FROM activity a JOIN farmers f ON f.id = a.farmer_id
      ORDER BY a.created_at DESC, a.id DESC LIMIT 20
    `).all()
    res.json({ activity: items })
  })

  app.use((req, res, next) => next(new ApiError(404, 'API endpoint not found.')))

  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error)
    if (error instanceof SyntaxError && 'body' in error) {
      return res.status(400).json({ error: 'Request body must contain valid JSON.' })
    }
    if (error instanceof ApiError) {
      return res.status(error.status).json({ error: error.message })
    }
    console.error('Unhandled API error:', error.message)
    return res.status(500).json({ error: 'The request could not be completed. Please try again.' })
  })

  return app
}

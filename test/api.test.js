import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'
import { createApp } from '../src/app.js'
import { createDatabase, localDate } from '../src/database.js'

const servers = []
const temporaryDirectories = []

async function startApi(databasePath = ':memory:') {
  const db = createDatabase(databasePath)
  const server = createApp(db).listen(0, '127.0.0.1')
  await new Promise((resolve, reject) => {
    server.once('listening', resolve)
    server.once('error', reject)
  })
  servers.push({ server, db })
  return `http://127.0.0.1:${server.address().port}`
}

async function api(url, path, options = {}, farmerId = 'farmer-rakesh') {
  const response = await fetch(`${url}${path}`, {
    ...options,
    headers: {
      ...(options.body ? { 'content-type': 'application/json' } : {}),
      ...(farmerId ? { 'x-farmer-id': farmerId } : {}),
      ...options.headers,
    },
  })
  return { response, body: await response.json() }
}

function jsonBody(value) {
  return { method: 'POST', body: JSON.stringify(value) }
}

test('reports a healthy API and service name', async () => {
  const url = await startApi()
  const health = await api(url, '/api/health', {}, null)

  assert.equal(health.response.status, 200)
  assert.deepEqual(health.body, { status: 'ok', service: 'NeeruTurn Backend' })
})

afterEach(async () => {
  await Promise.all(servers.splice(0).map(({ server, db }) => new Promise((resolve) => {
    server.close(() => {
      db.close()
      resolve()
    })
  })))
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('serves seeded farmers, next turn, and shared schedule', async () => {
  const url = await startApi()
  const farmers = await api(url, '/api/farmers', {}, null)
  assert.equal(farmers.response.status, 200)
  assert.equal(farmers.body.farmers.length, 5)

  const next = await api(url, '/api/bookings/next')
  assert.equal(next.body.booking.farmer_id, 'farmer-rakesh')
  assert.equal(next.body.booking.status, 'confirmed')

  const schedule = await api(url, `/api/schedule?date=${localDate(1)}`, {}, null)
  assert.equal(schedule.body.bookings.length, 5)

  const slots = await api(
    url,
    `/api/slots/available?date=${localDate(1)}&duration=2&period=morning`,
    {},
    null,
  )
  assert.ok(slots.body.slots.some((slot) => slot.startTime === '07:00' && slot.endTime === '09:00'))
})

test('creates bookings, rejects overlaps, and enforces booking ownership', async () => {
  const url = await startApi()
  const date = localDate(1)
  const created = await api(url, '/api/bookings', jsonBody({
    date, startTime: '07:00', duration: 2,
  }))
  assert.equal(created.response.status, 201)
  assert.equal(created.body.booking.end_time, '09:00')
  assert.match(created.body.message, /successfully booked/i)

  const conflict = await api(url, '/api/bookings', jsonBody({
    date, startTime: '08:30', duration: 1,
  }))
  assert.equal(conflict.response.status, 409)

  const otherFarmer = await api(
    url,
    `/api/bookings/${created.body.booking.id}`,
    { method: 'DELETE' },
    'farmer-meena',
  )
  assert.equal(otherFarmer.response.status, 404)

  const cancelled = await api(
    url,
    `/api/bookings/${created.body.booking.id}`,
    { method: 'DELETE' },
  )
  assert.equal(cancelled.response.status, 200)
  assert.equal(cancelled.body.booking.status, 'cancelled')
})

test('allows only one concurrent booking for an overlapping resource slot', async () => {
  const url = await startApi()
  const request = () => api(url, '/api/bookings', jsonBody({
    date: localDate(5), startTime: '08:00', duration: 2,
  }))
  const results = await Promise.all([request(), request()])
  assert.deepEqual(results.map(({ response }) => response.status).sort(), [201, 409])
})

test('persists bookings after reopening the SQLite database', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'neeruturn-test-'))
  temporaryDirectories.push(directory)
  const databasePath = join(directory, 'persistent.sqlite')
  const url = await startApi(databasePath)
  const created = await api(url, '/api/bookings', jsonBody({
    date: localDate(2), startTime: '07:00', duration: 1,
  }))
  assert.equal(created.response.status, 201)
  const bookingId = created.body.booking.id

  const current = servers.pop()
  await new Promise((resolve) => current.server.close(resolve))
  current.db.close()

  const reopenedUrl = await startApi(databasePath)
  const persisted = await api(reopenedUrl, `/api/bookings/${bookingId}`)
  assert.equal(persisted.response.status, 200)
  assert.equal(persisted.body.booking.id, bookingId)
})

test('validates dates, time increments, duration, and farmer identity', async () => {
  const url = await startApi()
  const invalidDate = await api(url, '/api/bookings', jsonBody({
    date: '2026-02-31', startTime: '07:00', duration: 1,
  }))
  assert.equal(invalidDate.response.status, 400)

  const invalidTime = await api(url, '/api/bookings', jsonBody({
    date: localDate(2), startTime: '07:15', duration: 1,
  }))
  assert.equal(invalidTime.response.status, 400)

  const invalidWindow = await api(url, '/api/bookings', jsonBody({
    date: localDate(2), startTime: '21:30', duration: 1,
  }))
  assert.equal(invalidWindow.response.status, 400)

  const missingFields = await api(url, '/api/bookings', { method: 'POST' })
  assert.equal(missingFields.response.status, 400)

  const noFarmer = await api(url, '/api/bookings/next', {}, null)
  assert.equal(noFarmer.response.status, 401)

  const invalidId = await api(url, '/api/bookings/1e3')
  assert.equal(invalidId.response.status, 400)
})

test('allows configured frontend CORS origins and rejects unconfigured preflights', async () => {
  const previousOrigin = process.env.CORS_ORIGIN
  process.env.CORS_ORIGIN = 'https://app.example, https://preview.example'
  try {
    const url = await startApi()
    const allowed = await fetch(`${url}/api/farmers`, {
      headers: { origin: 'https://app.example' },
    })
    assert.equal(allowed.status, 200)
    assert.equal(allowed.headers.get('access-control-allow-origin'), 'https://app.example')
    assert.match(allowed.headers.get('vary'), /Origin/)

    const preflight = await fetch(`${url}/api/bookings`, {
      method: 'OPTIONS',
      headers: {
        origin: 'https://preview.example',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type,x-farmer-id',
      },
    })
    assert.equal(preflight.status, 204)
    assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://preview.example')
    assert.match(preflight.headers.get('access-control-allow-headers'), /X-Farmer-Id/i)

    const rejected = await fetch(`${url}/api/bookings`, {
      method: 'OPTIONS',
      headers: {
        origin: 'https://unlisted.example',
        'access-control-request-method': 'POST',
      },
    })
    assert.equal(rejected.status, 403)
    assert.equal(rejected.headers.get('access-control-allow-origin'), null)
  } finally {
    if (previousOrigin === undefined) delete process.env.CORS_ORIGIN
    else process.env.CORS_ORIGIN = previousOrigin
  }
})

test('creates and approves an exchange only by the target farmer', async () => {
  const url = await startApi()
  const ownBooking = await api(url, '/api/bookings', jsonBody({
    date: localDate(2), startTime: '07:00', duration: 1,
  }))
  const targetBooking = await api(url, '/api/bookings', jsonBody({
    date: localDate(2), startTime: '10:00', duration: 1,
  }), 'farmer-meena')
  const exchange = await api(url, '/api/exchanges', jsonBody({
    bookingId: ownBooking.body.booking.id,
    targetBookingId: targetBooking.body.booking.id,
  }))
  assert.equal(exchange.response.status, 201)

  const wrongApprover = await api(
    url,
    `/api/exchanges/${exchange.body.exchange.id}`,
    { ...jsonBody({ decision: 'approve' }), method: 'PATCH' },
  )
  assert.equal(wrongApprover.response.status, 404)

  const approved = await api(
    url,
    `/api/exchanges/${exchange.body.exchange.id}`,
    { ...jsonBody({ decision: 'approve' }), method: 'PATCH' },
    'farmer-meena',
  )
  assert.equal(approved.response.status, 200)
  assert.equal(approved.body.exchange.status, 'approved')
})

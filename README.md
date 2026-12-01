# NeeruTurn Backend

The backend is a Node.js + Express API with SQLite persistence. It provides demo farmers, irrigation availability and schedules, confirmed bookings, cancellations, exchanges, and recent activity.

## Requirements and local setup

Use Node.js 22.5 or later in the Node 22 LTS line; the application uses the built-in `node:sqlite` module. From this repository directory:

```powershell
npm ci
npm test
npm start
```

The server listens on `http://localhost:3001` by default and binds to `0.0.0.0`. It honors the hosting platform's `PORT` variable. The default database path is `./data/neeruturn.sqlite`; set `DATABASE_PATH` to change it. `.env.example` lists supported variables but is a template and is not automatically loaded by Node.

For PowerShell, environment variables can be set for a local process with:

```powershell
$env:PORT = '3001'
$env:DATABASE_PATH = '.\data\neeruturn.sqlite'
$env:CORS_ORIGIN = 'http://localhost:5173'
npm start
```

Check the service and database with `http://localhost:3001/api/health`.

## Deploy to Render

Create a Render **Web Service** from this repository and configure:

- Root Directory: `.`
- Runtime: Node
- Build Command: `npm ci`
- Start Command: `npm start`
- Health Check Path: `/api/health`

Render supplies `PORT`; do not hard-code it in Render's environment settings. Add a persistent disk mounted at `/var/data` and set `DATABASE_PATH=/var/data/neeruturn.sqlite`. SQLite files on the default ephemeral filesystem do not survive instance replacement or redeploys. Render persistent disks require an eligible paid service; if using a free service without a disk, data is ephemeral and SQLite is not suitable for durable bookings. This SQLite setup is for a single service instance; do not scale it horizontally across instances.

Set `CORS_ORIGIN` to the exact deployed frontend origin, such as `https://your-app.vercel.app` (no path or trailing slash). Multiple exact origins may be comma-separated. The API permits the required methods and `Content-Type` / `X-Farmer-Id` headers for configured origins; unconfigured browser origins are not allowed. Update this value whenever the frontend's production domain changes.

## Docker

The backend Dockerfile is included. From this repository directory:

```powershell
docker build -t neeruturn-backend .
docker run --rm -p 3001:3001 -e DATABASE_PATH=/app/data/neeruturn.sqlite -v neeruturn-data:/app/data neeruturn-backend
```

The named Docker volume retains SQLite data after the container stops. In the original project workspace, the root `docker-compose.yml` runs the frontend and backend together.

## API and tests

Personal endpoints use the selected demonstration farmer in the `x-farmer-id` header. Routes include:

- `GET /api/health`, `GET /api/farmers`, `GET /api/schedule`
- `GET /api/slots/available`
- `GET /api/bookings`, `GET /api/bookings/next`, `GET /api/bookings/:id`
- `POST /api/bookings`, `DELETE /api/bookings/:id`
- `GET /api/exchanges`, `POST /api/exchanges`, `PATCH /api/exchanges/:id`
- `GET /api/activity`

Run the API, validation, overlap, exchange, and SQLite persistence tests with:

```powershell
npm test
```

## Security and storage limits

The demo farmer header is not authentication and can be forged. Do not treat these endpoints as production authorization. Use a persistent disk for deployment and keep a single service instance with SQLite. The app does not measure water flow or control irrigation equipment.

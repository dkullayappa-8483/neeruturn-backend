import { createApp } from './app.js'
import { createDatabase } from './database.js'

const db = createDatabase()
const app = createApp(db)
const port = Number(process.env.PORT || 3001)

const server = app.listen(port, '0.0.0.0', () => {
  console.log(`NeeruTurn API listening on port ${port}`)
})

function shutdown() {
  server.close(() => {
    db.close()
    process.exit(0)
  })
}

process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)

'use strict'

const path = require('path')
require('dotenv').config({ path: path.resolve(__dirname, '..', '.env'), quiet: true })

const root = path.resolve(__dirname, '..')

function resolveDir(value, fallback) {
	const v = value && value.trim() ? value.trim() : fallback
	return path.isAbsolute(v) ? v : path.resolve(root, v)
}

function int(value, fallback) {
	const n = parseInt(value, 10)
	return Number.isFinite(n) ? n : fallback
}

// Empty DASHBOARD_PASSWORD = no login screen (dashboard open to anyone who can reach HOST:PORT).
const password = (process.env.DASHBOARD_PASSWORD || '').trim()

const config = {
	root,
	host: process.env.HOST || '127.0.0.1',
	port: int(process.env.PORT, 3000),
	allowedHosts: (process.env.ALLOWED_HOSTS || '').split(',').map((s) => s.trim()).filter(Boolean),
	allowNoAuth: String(process.env.ALLOW_NO_AUTH || '').toLowerCase() === 'true',
	fetchLatestWaVersion: String(process.env.WA_FETCH_LATEST_VERSION || 'true').toLowerCase() !== 'false',
	dashboardUser: process.env.DASHBOARD_USER || 'admin',
	dashboardPassword: password,
	authEnabled: password.length > 0,
	dataDir: resolveDir(process.env.DATA_DIR, './data'),
	authDir: resolveDir(process.env.AUTH_DIR, './data/auth'),
	logLevel: process.env.LOG_LEVEL || 'info',
	baileysLogLevel: process.env.BAILEYS_LOG_LEVEL || 'warn',
	logFile: process.env.LOG_FILE || '',
	browserName: process.env.WA_BROWSER_NAME || 'WATracker'
}

config.dbFile = path.join(config.dataDir, 'forwarder.db')

module.exports = config

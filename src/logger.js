'use strict'

const fs = require('fs')
const path = require('path')
const pino = require('pino')
const config = require('./config')

// Redact anything that could carry session secrets if it ever ends up in a log object.
const redact = {
	paths: ['creds', '*.creds', 'keys', '*.keys', 'authState', '*.authState', 'password', '*.password', 'authorization', '*.authorization'],
	censor: '[redacted]'
}

function buildLogger() {
	const streams = [{ level: 'trace', stream: process.stdout }]
	if (config.logFile) {
		const file = path.isAbsolute(config.logFile) ? config.logFile : path.resolve(config.root, config.logFile)
		fs.mkdirSync(path.dirname(file), { recursive: true })
		streams.push({ level: 'trace', stream: pino.destination({ dest: file, mkdir: true, sync: false }) })
	}
	return pino({ level: config.logLevel, redact, base: undefined, timestamp: pino.stdTimeFunctions.isoTime }, pino.multistream(streams))
}

const logger = buildLogger()

/** Separate, quieter logger handed to Baileys (it is very verbose at info level). */
const baileysLogger = pino({ level: config.baileysLogLevel, redact, base: undefined, timestamp: pino.stdTimeFunctions.isoTime }).child({ module: 'baileys' })

function setLogLevel(level) {
	if (pino.levels.values[level] === undefined) throw new Error(`Invalid log level: ${level}`)
	logger.level = level
}

module.exports = { logger, baileysLogger, setLogLevel }

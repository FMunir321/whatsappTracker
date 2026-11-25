'use strict'

const config = require('./config')
const { logger, baileysLogger } = require('./logger')
const { createApp } = require('./app')

process.on('unhandledRejection', (reason) => {
	logger.error({ err: reason instanceof Error ? reason.message : String(reason) }, 'unhandled promise rejection')
})
process.on('uncaughtException', (err) => {
	logger.error({ err: err.message, stack: err.stack }, 'uncaught exception')
})

async function main() {
	const instance = createApp({ config, logger, baileysLogger })

	const server = instance.app.listen(config.port, config.host, () => {
		const shownHost = config.host === '0.0.0.0' ? 'localhost' : config.host
		logger.info(`Dashboard: http://${shownHost}:${config.port}  (${config.dashboardPassword ? `login user: ${config.dashboardUser}` : 'no login'})`)
		const local = ['127.0.0.1', 'localhost', '::1'].includes(config.host)
		if (!config.dashboardPassword && !local) {
			logger.warn(`Dashboard has NO login and listens on ${config.host} — anyone who can reach this port can control it. Set DASHBOARD_PASSWORD in .env or use HOST=127.0.0.1.`)
		}
	})
	server.on('error', (err) => {
		logger.fatal({ err: err.message }, 'HTTP server failed to start')
		process.exit(1)
	})

	await instance.start()

	let shuttingDown = false
	const shutdown = async (signal) => {
		if (shuttingDown) return
		shuttingDown = true
		logger.info({ signal }, 'shutting down')
		const force = setTimeout(() => process.exit(1), 10_000)
		force.unref()
		server.close()
		try {
			await instance.shutdown()
		} catch (err) {
			logger.error({ err: err.message }, 'error during shutdown')
		}
		process.exit(0)
	}
	process.on('SIGINT', () => shutdown('SIGINT'))
	process.on('SIGTERM', () => shutdown('SIGTERM'))
}

main().catch((err) => {
	logger.fatal({ err: err.message, stack: err.stack }, 'failed to start')
	process.exit(1)
})

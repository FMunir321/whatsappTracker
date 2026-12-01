'use strict'

const path = require('path')
const express = require('express')
const { Database } = require('./db/database')
const { WhatsAppService } = require('./whatsapp/connection')
const { GroupService } = require('./whatsapp/groups')
const { Forwarder } = require('./services/forwarder')
const { MessageProcessor } = require('./services/processor')
const { ActivityLog } = require('./services/activity')
const { selectionIds } = require('./services/admins')
const { EventHub } = require('./api/events')
const { createApiRouter } = require('./api/routes')
const { basicAuth, requireAjaxHeader, securityHeaders, hostGuard, noStore } = require('./api/security')
const { setLogLevel } = require('./logger')

/**
 * Builds the whole application (services + HTTP app) without starting anything,
 * so it can be started by index.js or exercised by tests.
 */
function createApp({ config, logger, baileysLogger, dbFile }) {
	const db = new Database(dbFile || config.dbFile)
	if (db.migrations.length) logger.info({ added: db.migrations }, 'database migrated')

	let settingsCache = db.getSettings()
	const settingsStore = {
		get: () => settingsCache,
		save: (patch) => (settingsCache = db.saveSettings(patch))
	}
	try {
		setLogLevel(settingsCache.logLevel || config.logLevel)
	} catch {
		/* keep env level */
	}

	const activity = new ActivityLog(db, logger)
	let groups
	const wa = new WhatsAppService({
		authDir: config.authDir,
		fetchLatestVersion: config.fetchLatestWaVersion !== false,
		browserName: config.browserName,
		logger,
		baileysLogger,
		getSettings: settingsStore.get,
		getGroupMetadata: (jid) => groups?.getMetadata(jid)
	})
	groups = new GroupService(wa, db, logger)
	const forwarder = new Forwarder(wa, logger.child({ module: 'forwarder' }), {
		onBeforeSend: (messageId, destJid) => db.markOwnSent(messageId, destJid)
	})
	const processor = new MessageProcessor({ wa, db, groups, forwarder, activity, getSettings: settingsStore.get, logger })

	// ---------- live updates to the dashboard ----------
	const events = new EventHub()
	events.onConnect = (send) => send('state', wa.getState())
	wa.on('state', (state) => events.broadcast('state', state))
	activity.on('entry', (entry) => events.broadcast('log', entry))
	groups.on('changed', () => events.broadcast('groups', null))

	// Selected admins who lose admin rights stop being forwarded (they must be admin AND selected).
	// Newly promoted admins are never auto-selected. Both are surfaced in the activity log.
	groups.on('admins.changed', ({ jid, demoted, promoted }) => {
		for (const rule of db.getRulesForSource(jid)) {
			if (rule.adminFilter === 'all') continue
			if (rule.adminFilter === 'selected') {
				const lost = rule.selectedAdmins.filter((s) => demoted.some((ids) => ids.some((i) => selectionIds(s).includes(i))))
				if (lost.length) {
					activity.add({
						event: 'system',
						level: 'warn',
						ruleId: rule.id,
						sourceJid: jid,
						sourceName: groups.getName(jid),
						detail: `Rule #${rule.id}: ${lost.map((s) => s.name || s.id.split('@')[0]).join(', ')} is no longer an admin — their messages will not be forwarded`
					})
				}
				if (promoted.length) {
					activity.add({
						event: 'system',
						ruleId: rule.id,
						sourceJid: jid,
						sourceName: groups.getName(jid),
						detail: `Rule #${rule.id}: ${promoted.length} new admin(s) in this group — not selected automatically; edit the rule to include them`
					})
				}
			}
		}
		events.broadcast('rules', null)
	})

	// Connection milestones in the activity log.
	let lastStatus = null
	wa.on('state', (s) => {
		if (s.status === lastStatus) return
		lastStatus = s.status
		const map = {
			open: ['info', `Connected to WhatsApp${s.me?.name ? ` as ${s.me.name}` : ''}`],
			qr: ['info', 'Waiting for QR code scan'],
			reconnecting: ['warn', `Connection lost${s.lastDisconnect?.reason ? ` (${s.lastDisconnect.reason})` : ''} — reconnecting`],
			logged_out: ['warn', 'WhatsApp session logged out'],
			replaced: ['error', 'Session opened elsewhere (connection replaced) — reconnect manually from Settings'],
			error: ['error', `Connection error${s.lastDisconnect?.reason ? `: ${s.lastDisconnect.reason}` : ''}`]
		}
		if (map[s.status]) activity.system(map[s.status][1], map[s.status][0])
	})

	// ---------- HTTP ----------
	const startedAt = Date.now()
	const ctx = { wa, db, groups, processor, activity, settingsStore, events, logger, startedAt, config }
	const app = express()
	app.disable('x-powered-by')
	if (process.env.TRUST_PROXY) app.set('trust proxy', process.env.TRUST_PROXY)
	// First line of defence: reject DNS-rebinding / cross-site requests before anything (even auth) runs.
	app.use(hostGuard({ host: config.host, allowedHosts: config.allowedHosts }))
	app.use(securityHeaders)
	app.get('/healthz', (req, res) => res.json({ ok: true, whatsapp: wa.getState().status }))
	if (config.dashboardPassword) {
		app.use(basicAuth({ user: config.dashboardUser, password: config.dashboardPassword, logger }))
	}
	app.use(requireAjaxHeader)
	app.use('/api', noStore, createApiRouter({ app: ctx }))
	app.use(express.static(path.join(config.root, 'public'), { index: 'index.html', maxAge: 0 }))

	// ---------- housekeeping ----------
	const prune = () => {
		try {
			const removed = db.prune(settingsStore.get())
			if (removed.logs || removed.processed) logger.info(removed, 'pruned old records')
		} catch (err) {
			logger.error({ err: err.message }, 'pruning failed')
		}
	}
	let pruneTimer = null

	return {
		app,
		ctx,
		start() {
			prune()
			pruneTimer = setInterval(prune, 6 * 3600 * 1000)
			pruneTimer.unref()
			activity.system('Application started')
			return wa.start()
		},
		async shutdown() {
			clearInterval(pruneTimer)
			events.close()
			groups.close()
			await wa.stop()
			db.close()
		}
	}
}

module.exports = { createApp }

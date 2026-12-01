'use strict'

const express = require('express')
const { validateRule, ValidationError } = require('../services/rules')
const { staleSelections } = require('../services/admins')
const { DEFAULT_SETTINGS } = require('../db/database')
const { setLogLevel } = require('../logger')

const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace']
const LOG_EVENTS = ['message_detected', 'forward_attempt', 'forwarded', 'failed', 'filtered', 'duplicate', 'unsupported', 'skipped', 'system']

/** Wraps async handlers so rejected promises become proper error responses. */
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next)

function intInRange(value, min, max, name) {
	const n = Number(value)
	if (!Number.isInteger(n) || n < min || n > max) throw new ValidationError(`${name} must be a whole number between ${min} and ${max}`)
	return n
}

function validateSettings(input) {
	const out = {}
	if ('maxMessageAgeMinutes' in input) out.maxMessageAgeMinutes = intInRange(input.maxMessageAgeMinutes, 0, 10080, 'Max message age')
	if ('forwardDelayMs' in input) out.forwardDelayMs = intInRange(input.forwardDelayMs, 0, 60000, 'Delay between sends')
	if ('logRetentionDays' in input) out.logRetentionDays = intInRange(input.logRetentionDays, 1, 365, 'Log retention')
	if ('dedupeRetentionDays' in input) out.dedupeRetentionDays = intInRange(input.dedupeRetentionDays, 1, 365, 'Duplicate-protection retention')
	if ('logLevel' in input) {
		if (!LOG_LEVELS.includes(input.logLevel)) throw new ValidationError(`Log level must be one of ${LOG_LEVELS.join(', ')}`)
		out.logLevel = input.logLevel
	}
	if ('markOnlineOnConnect' in input) out.markOnlineOnConnect = !!input.markOnlineOnConnect
	if ('autoReconnect' in input) out.autoReconnect = !!input.autoReconnect
	return out
}

const selectionLabel = (s) => s.name || (s.id || '').split('@')[0].replace(/^(\d+)$/, '+$1')

function createApiRouter({ app: ctx }) {
	const { wa, db, groups, processor, activity, settingsStore, events, startedAt, config } = ctx
	const r = express.Router()
	r.use(express.json({ limit: '200kb' }))

	// ---------- status & live events ----------
	r.get('/status', (req, res) => {
		const rules = db.listRules()
		const enabled = rules.filter((x) => x.enabled)
		const since = Date.now() - 24 * 3600 * 1000
		const processed = db.processedStats(since)
		const ev = db.eventStats(since)
		const host = config?.host || '127.0.0.1'
		res.json({
			connection: wa.getState(),
			processor: processor.stats(),
			groups: { count: db.listGroups().length, lastRefresh: groups.lastRefresh },
			rules: { total: rules.length, enabled: enabled.length, adminFiltered: enabled.filter((x) => x.adminFilter !== 'all').length },
			overview: {
				sourceGroups: new Set(enabled.map((x) => x.sourceJid)).size,
				destGroups: new Set(enabled.map((x) => x.destJid)).size
			},
			last24h: {
				forwarded: processed.success,
				failed: processed.failed,
				pending: processed.pending,
				skipped: ev.skipped,
				detected: ev.byEvent.message_detected || 0,
				// kept for backwards compatibility with v1 clients
				success: processed.success
			},
			security: {
				authEnabled: !!config?.dashboardPassword,
				host,
				localOnly: ['127.0.0.1', 'localhost', '::1'].includes(host)
			},
			startedAt
		})
	})

	r.get('/events', (req, res) => events.handle(req, res))

	// ---------- groups ----------
	r.get('/groups', (req, res) => {
		const search = String(req.query.search || '').trim().toLowerCase()
		const all = db.listGroups()
		const parents = new Map(all.filter((g) => g.isCommunity).map((g) => [g.jid, g.subject]))
		const rules = db.listRules()
		let list = all
		if (search) list = list.filter((g) => g.subject.toLowerCase().includes(search) || g.jid.includes(search))
		res.json(
			list.map((g) => ({
				...g,
				communityName: g.linkedParent ? parents.get(g.linkedParent) || null : null,
				usedAsSource: rules.filter((x) => x.sourceJid === g.jid).length,
				usedAsDest: rules.filter((x) => x.destJid === g.jid).length
			}))
		)
	})

	r.post(
		'/groups/refresh',
		wrap(async (req, res) => {
			if (!wa.isOpen()) return res.status(409).json({ error: 'WhatsApp is not connected' })
			const list = await groups.refresh()
			res.json({ count: list.length })
		})
	)

	/**
	 * Administrators of a group. ?refresh=1 forces fresh metadata from WhatsApp.
	 * Also reports, per rule using this group as source, selected admins who are no longer admins.
	 */
	const adminsHandler = (forceDefault) =>
		wrap(async (req, res) => {
			const jid = req.params.jid
			const group = db.getGroup(jid)
			if (!group) return res.status(404).json({ error: 'Group not found — refresh your group list' })
			const force = forceDefault || req.query.refresh === '1'
			const base = { jid, subject: group.subject, isCommunity: group.isCommunity }

			let result
			const cached = groups.getCachedAdmins(jid)
			if (!force && cached) {
				result = { admins: cached, fetchedAt: groups.fetchedAt.get(jid) || null }
			} else if (!wa.isOpen()) {
				if (cached) result = { admins: cached, fetchedAt: groups.fetchedAt.get(jid) || null, stale: true }
				else return res.json({ ...base, available: false, error: 'WhatsApp is not connected — connect to load administrators', admins: [], rules: [] })
			} else {
				try {
					result = await groups.getAdmins(jid, { force: true })
				} catch (err) {
					if (cached) result = { admins: cached, fetchedAt: groups.fetchedAt.get(jid) || null, stale: true }
					else return res.json({ ...base, available: false, error: `Could not load administrators: ${err.message}`, admins: [], rules: [] })
				}
			}

			const ruleReports = db
				.getRulesForSource(jid)
				.filter((rule) => rule.adminFilter === 'selected')
				.map((rule) => ({ ruleId: rule.id, name: rule.name, stale: staleSelections(rule, result.admins).map((s) => ({ id: s.id, name: selectionLabel(s) })) }))

			if (force) {
				for (const rep of ruleReports.filter((x) => x.stale.length)) {
					activity.add({
						event: 'system',
						level: 'warn',
						ruleId: rep.ruleId,
						sourceJid: jid,
						sourceName: group.subject,
						detail: `Rule #${rep.ruleId}: selected admin(s) no longer admins: ${rep.stale.map((s) => s.name).join(', ')} — their messages are not forwarded`
					})
				}
			}
			res.json({ ...base, available: true, stale: !!result.stale, fetchedAt: result.fetchedAt, admins: result.admins, rules: ruleReports })
		})

	r.get('/groups/:jid/admins', adminsHandler(false))
	r.post('/groups/:jid/admins/refresh', adminsHandler(true))

	// ---------- rules ----------
	const lookupGroup = (jid) => db.getGroup(jid)

	r.get('/rules', (req, res) => {
		const known = new Set(db.listGroups().map((g) => g.jid))
		res.json(
			db.listRules().map((rule) => {
				const admins = rule.adminFilter === 'selected' ? groups.getCachedAdmins(rule.sourceJid) : null
				return {
					...rule,
					sourceMissing: !known.has(rule.sourceJid),
					destMissing: !known.has(rule.destJid),
					staleAdmins: staleSelections(rule, admins).map((s) => ({ id: s.id, name: selectionLabel(s) }))
				}
			})
		)
	})

	r.get('/rules/:id', (req, res) => {
		const rule = db.getRule(Number(req.params.id))
		if (!rule) return res.status(404).json({ error: 'Rule not found' })
		res.json(rule)
	})

	r.post('/rules', (req, res) => {
		const rule = db.createRule(validateRule(req.body, lookupGroup))
		activity.system(`Rule #${rule.id} created: "${rule.sourceName}" → "${rule.destName}"`)
		events.broadcast('rules', null)
		res.status(201).json(rule)
	})

	r.put('/rules/:id', (req, res) => {
		const id = Number(req.params.id)
		if (!db.getRule(id)) return res.status(404).json({ error: 'Rule not found' })
		const rule = db.updateRule(id, validateRule(req.body, lookupGroup))
		activity.system(`Rule #${id} updated`)
		events.broadcast('rules', null)
		res.json(rule)
	})

	r.patch('/rules/:id/enabled', (req, res) => {
		const id = Number(req.params.id)
		const rule = db.setRuleEnabled(id, !!req.body?.enabled)
		if (!rule) return res.status(404).json({ error: 'Rule not found' })
		activity.system(`Rule #${id} ${rule.enabled ? 'enabled' : 'disabled'}`)
		events.broadcast('rules', null)
		res.json(rule)
	})

	r.delete('/rules/:id', (req, res) => {
		const id = Number(req.params.id)
		if (!db.deleteRule(id)) return res.status(404).json({ error: 'Rule not found' })
		activity.system(`Rule #${id} deleted`)
		events.broadcast('rules', null)
		res.status(204).end()
	})

	// ---------- logs ----------
	r.get('/logs', (req, res) => {
		const evList = String(req.query.events || '')
			.split(',')
			.map((s) => s.trim())
			.filter((s) => LOG_EVENTS.includes(s))
		res.json(
			db.listLogs({
				limit: Number(req.query.limit) || 200,
				beforeId: Number(req.query.beforeId) || undefined,
				level: req.query.level || undefined,
				event: req.query.event || undefined,
				events: evList,
				ruleId: Number(req.query.ruleId) || undefined,
				search: req.query.search ? String(req.query.search).slice(0, 100) : undefined
			})
		)
	})

	r.delete('/logs', (req, res) => {
		db.clearLogs()
		activity.system('Activity log cleared')
		res.status(204).end()
	})

	// ---------- settings ----------
	r.get('/settings', (req, res) => res.json({ settings: settingsStore.get(), defaults: DEFAULT_SETTINGS }))

	r.put('/settings', (req, res) => {
		const patch = validateSettings(req.body || {})
		const saved = settingsStore.save(patch)
		if (patch.logLevel) setLogLevel(patch.logLevel)
		activity.system('Settings updated')
		res.json({ settings: saved })
	})

	// ---------- connection / forwarding controls ----------
	r.post(
		'/connection/reconnect',
		wrap(async (req, res) => {
			activity.system('Manual reconnect requested')
			await wa.reconnect()
			res.json(wa.getState())
		})
	)

	r.post(
		'/connection/disconnect',
		wrap(async (req, res) => {
			activity.system('Disconnected from dashboard (session kept)')
			await wa.stop()
			res.json(wa.getState())
		})
	)

	r.post(
		'/connection/logout',
		wrap(async (req, res) => {
			activity.system('Logout requested — session removed, new QR code will be generated', 'warn')
			await wa.logout()
			res.json(wa.getState())
		})
	)

	r.post('/forwarding/pause', (req, res) => {
		processor.setPaused(!!req.body?.paused)
		events.broadcast('status', null)
		res.json(processor.stats())
	})

	r.use((req, res) => res.status(404).json({ error: 'Not found' }))

	// eslint-disable-next-line no-unused-vars
	r.use((err, req, res, next) => {
		const status = err.status || err.statusCode || (err.code === 'WA_NOT_CONNECTED' ? 409 : 500)
		if (status >= 500) ctx.logger.error({ err: err.message, path: req.path }, 'API error')
		// Internals stay in the server log; clients only get a generic message for 5xx.
		res.status(status).json({ error: status >= 500 ? 'Internal error (see server log)' : err.message })
	})

	return r
}

module.exports = { createApiRouter, validateSettings }

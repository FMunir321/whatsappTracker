'use strict'

const { isJidGroup } = require('@innovatorssoft/baileys')
const { describeMessage, messageTimestampMs } = require('../whatsapp/messageUtils')
const { evaluateRuleFilters } = require('./filters')
const { senderIds, checkAdminFilter } = require('./admins')

const MAX_ATTEMPTS = 3
const WAIT_FOR_CONNECTION_MS = 5 * 60 * 1000
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function isRetryable(err) {
	if (err?.code === 'WA_NOT_CONNECTED') return true
	const status = err?.output?.statusCode
	if (status && status >= 400 && status < 500 && status !== 408 && status !== 429) return false
	if (/not supported|has no content|could not determine/i.test(err?.message || '')) return false
	return true
}

/**
 * Listens to incoming messages, matches them against forwarding rules, applies the admin filter, content
 * filters and duplicate protection, then sends them through a single serial queue (keeps order, rate-limits).
 *
 * Pipeline per message:  intake (ordered) -> rule match -> admin filter -> content filters -> claim -> send queue
 */
class MessageProcessor {
	constructor({ wa, db, groups, forwarder, activity, getSettings, logger }) {
		this.wa = wa
		this.db = db
		this.groups = groups
		this.forwarder = forwarder
		this.activity = activity
		this.getSettings = getSettings
		this.logger = logger.child({ module: 'processor' })
		/** Ordered intake chain (admin checks may need an async metadata fetch). */
		this.intake = Promise.resolve()
		/** Serial send queue. */
		this.tail = Promise.resolve()
		this.queued = 0
		this.paused = false

		wa.on('messages', (event) => this.handleUpsert(event))
	}

	stats() {
		return { queued: this.queued, paused: this.paused }
	}

	setPaused(paused) {
		this.paused = !!paused
		this.activity.system(paused ? 'Forwarding paused' : 'Forwarding resumed')
	}

	/** Resolves once every message received so far has been processed and sent (used by tests). */
	async idle() {
		let intake, tail
		do {
			intake = this.intake
			tail = this.tail
			await intake
			await tail
		} while (intake !== this.intake || tail !== this.tail)
	}

	handleUpsert({ messages, type }) {
		for (const msg of messages || []) {
			this._rememberSenderName(msg)
			this.intake = this.intake
				.then(() => this.processMessage(msg, type))
				.catch((err) => {
					// One bad message must never take the app down.
					this.logger.error({ err: err.message, id: msg?.key?.id }, 'failed to process incoming message')
				})
		}
	}

	/** Builds the name directory used by the admin picker (push names are what WhatsApp shows anyway). */
	_rememberSenderName(msg) {
		try {
			const key = msg?.key
			if (!key || key.fromMe || !msg.pushName || !isJidGroup(key.remoteJid)) return
			for (const jid of senderIds(msg)) this.groups.recordName?.(jid, msg.pushName)
		} catch {
			/* names are best-effort */
		}
	}

	async processMessage(msg, upsertType) {
		const jid = msg?.key?.remoteJid
		const id = msg?.key?.id
		if (!jid || !id || !isJidGroup(jid)) return

		const rules = this.db.getActiveRulesForSource(jid)
		if (!rules.length) return

		// A message this app sent itself (prevents A -> B -> A loops and re-forwarding chains).
		if (this.db.isOwnSent(id)) return

		const info = describeMessage(msg)
		// A message we could not decrypt arrives as an empty "ciphertext" placeholder. Dropping it silently made lost
		// messages invisible, so record it: this is what a broken encryption session with a sender/group looks like.
		if (info.kind === 'empty' && (msg.messageStubType === 2 || msg.messageStubType === 'CIPHERTEXT')) {
			this.activity.add({
				sourceJid: jid,
				sourceName: this.groups.getName(jid),
				messageId: id,
				messageType: 'undecryptable',
				level: 'warn',
				event: 'failed',
				detail: `Could not decrypt this message (${String(msg.messageStubParameters?.[0] || 'unknown reason').slice(0, 120)}) — not forwarded`
			})
			return
		}
		if (info.kind === 'ignored' || info.kind === 'empty') return

		const settings = this.getSettings()
		const sourceName = this.groups.getName(jid)
		const fromMe = !!msg.key.fromMe
		// Sender name is only logged when a rule actually works with senders (admin filter or sender header).
		const senderRelevant = rules.some((r) => (r.adminFilter && r.adminFilter !== 'all') || r.senderInfo !== 'none')
		const senderName = senderRelevant ? (fromMe ? 'You' : (msg.pushName || '').trim().slice(0, 100) || null) : null
		const base = { sourceJid: jid, sourceName, messageId: id, messageType: info.label, senderName }

		const maxAgeMs = (settings.maxMessageAgeMinutes || 0) * 60_000
		const ageMs = Date.now() - messageTimestampMs(msg)
		if (maxAgeMs > 0 && ageMs > maxAgeMs) {
			// Always record it: a message delivered late (WhatsApp held it back) must not vanish without a trace.
			this.activity.add({
				...base,
				event: 'skipped',
				detail: `Message is ${Math.round(ageMs / 60_000)} min old (limit ${settings.maxMessageAgeMinutes} min, delivered as "${upsertType || 'unknown'}") — not forwarded`
			})
			return
		}

		this.activity.add({ ...base, event: 'message_detected', detail: `New ${info.label} message${fromMe ? ' (sent by you)' : ''}` })

		if (this.paused) {
			this.activity.add({ ...base, event: 'skipped', detail: 'Forwarding is paused' })
			return
		}
		if (info.viewOnce) {
			this.activity.add({ ...base, level: 'warn', event: 'unsupported', detail: 'View-once messages are not forwarded (privacy)' })
			return
		}
		if (info.kind === 'unsupported') {
			this.activity.add({ ...base, level: 'warn', event: 'unsupported', detail: `Unsupported message type "${info.type}" — not forwarded` })
			return
		}

		// Admin list is loaded lazily, once per message, only if some rule needs it.
		let adminState
		const loadAdmins = async () => {
			if (adminState) return adminState
			try {
				const { admins } = await this.groups.getAdmins(jid)
				adminState = { admins }
			} catch (err) {
				this.logger.warn({ jid, err: err.message }, 'could not load group admins')
				adminState = { admins: null }
			}
			return adminState
		}
		const sender = senderIds(msg, this.wa.getState?.().me)

		for (const rule of rules) {
			const ruleBase = { ...base, ruleId: rule.id, destJid: rule.destJid, destName: this.groups.getName(rule.destJid) || rule.destName }
			try {
				// 1) Admin filter — before content filters and any media work.
				if (rule.adminFilter && rule.adminFilter !== 'all') {
					const { admins } = await loadAdmins()
					const verdict = checkAdminFilter(rule, sender, admins)
					if (!verdict.pass) {
						this.activity.add({ ...ruleBase, event: 'filtered', detail: `Filtered: ${verdict.reason}` })
						continue
					}
				}
				// 2) Content filters.
				const verdict = evaluateRuleFilters(rule, info, { fromMe })
				if (!verdict.pass) {
					this.activity.add({ ...ruleBase, event: 'filtered', detail: `Filtered: ${verdict.reason}` })
					continue
				}
				// 3) Atomic claim: (source message -> destination) is processed at most once, across rules, reconnects and restarts.
				if (!this.db.claimMessage(jid, id, rule.destJid, rule.id)) {
					this.activity.add({ ...ruleBase, event: 'duplicate', detail: 'Already processed for this destination — skipped' })
					continue
				}
				this.enqueue({ rule, msg, info, sourceName, ruleBase })
			} catch (err) {
				this.activity.add({ ...ruleBase, level: 'error', event: 'failed', detail: `Processing error: ${err.message}` })
			}
		}
	}

	enqueue(job) {
		this.queued++
		this.tail = this.tail
			.then(() => this.runJob(job))
			.catch((err) => this.logger.error({ err: err.message }, 'queue job crashed'))
			.finally(() => {
				this.queued--
			})
	}

	async runJob({ rule, msg, info, sourceName, ruleBase }) {
		const { sourceJid, messageId, destJid } = ruleBase
		let lastErr
		for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
			try {
				await this.wa.waitForOpen(WAIT_FOR_CONNECTION_MS)
				this.activity.add({ ...ruleBase, event: 'forward_attempt', detail: `Forwarding (${rule.mode}) — attempt ${attempt}/${MAX_ATTEMPTS}` })
				const sentIds = await this.forwarder.forward(rule, msg, info, sourceName)
				this.db.finishMessage(sourceJid, messageId, destJid, 'success', null, sentIds.join(','))
				this.activity.add({ ...ruleBase, event: 'forwarded', detail: `Forwarded ${info.label} to "${ruleBase.destName}"` })
				lastErr = null
				break
			} catch (err) {
				lastErr = err
				this.logger.warn({ err: err.message, attempt, ruleId: rule.id }, 'forward attempt failed')
				if (attempt < MAX_ATTEMPTS && isRetryable(err)) {
					await sleep(3000 * attempt)
					continue
				}
				break
			}
		}
		if (lastErr) {
			try {
				this.db.finishMessage(sourceJid, messageId, destJid, 'failed', String(lastErr.message).slice(0, 500))
			} catch (dbErr) {
				this.logger.error({ err: dbErr.message }, 'failed to record failure')
			}
			this.activity.add({ ...ruleBase, level: 'error', event: 'failed', detail: `Failed: ${lastErr.message}` })
		}
		const delay = this.getSettings().forwardDelayMs || 0
		if (delay > 0) await sleep(delay)
	}
}

module.exports = { MessageProcessor, isRetryable }

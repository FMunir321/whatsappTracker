'use strict'

const { EventEmitter } = require('events')
const { extractAdmins, participantIds, isAdminRole } = require('../services/admins')

const METADATA_FETCH_TIMEOUT_MS = 15_000

function summarize(meta) {
	const participants = Array.isArray(meta.participants) ? meta.participants : null
	return {
		jid: meta.id,
		subject: meta.subject || '',
		isCommunity: !!meta.isCommunity,
		isCommunityAnnounce: !!meta.isCommunityAnnounce,
		linkedParent: meta.linkedParent || null,
		size: meta.size ?? (participants ? participants.length : null),
		adminCount: participants ? participants.filter((p) => isAdminRole(p?.admin)).length : null,
		announce: !!meta.announce
	}
}

function withTimeout(promise, ms, what) {
	let timer
	return Promise.race([
		promise,
		new Promise((_, reject) => {
			timer = setTimeout(() => reject(new Error(`${what} timed out`)), ms)
		})
	]).finally(() => clearTimeout(timer))
}

/**
 * Discovers the groups (and community sub-groups) the account participates in, keeps full metadata
 * (participants + admin roles) in memory for Baileys' `cachedGroupMetadata` and for admin filtering,
 * and a lightweight summary in SQLite for the dashboard.
 *
 * Events: 'changed' (group list changed), 'admins.changed' ({ jid, demoted: string[][], promoted: string[][] })
 */
class GroupService extends EventEmitter {
	constructor(wa, db, logger) {
		super()
		this.wa = wa
		this.db = db
		this.logger = logger.child({ module: 'groups' })
		/** @type {Map<string, any>} full GroupMetadata by jid */
		this.meta = new Map()
		/** @type {Map<string, number>} when metadata for a jid was last fetched/updated */
		this.fetchedAt = new Map()
		this.inflight = new Map()
		this.lastRefresh = null
		this.refreshing = null
		this.pendingFetch = new Map()
		this.knownNames = new Map()

		wa.on('open', () => this.refresh().catch(() => {}))
		wa.on('groups.upsert', (groups) => this._onUpsert(groups))
		wa.on('groups.update', (updates) => this._onUpdate(updates))
		wa.on('group-participants.update', (ev) => this._onParticipants(ev))
		wa.on('contacts', (contacts) => this._onContacts(contacts))
	}

	/** Returns cached full metadata (used by Baileys when sending to a group). */
	getMetadata(jid) {
		return this.meta.get(jid)
	}

	getName(jid) {
		return this.meta.get(jid)?.subject || this.db.getGroup(jid)?.subject || jid
	}

	list() {
		return this.db.listGroups()
	}

	_setMeta(jid, meta) {
		this.meta.set(jid, meta)
		this.fetchedAt.set(jid, Date.now())
	}

	// ---------- names ----------
	/** Remembers a participant's display name (push name / contact name). Writes only on change. */
	recordName(jid, name) {
		const n = typeof name === 'string' ? name.trim().slice(0, 100) : ''
		if (!jid || !n || this.knownNames.get(jid) === n) return
		this.knownNames.set(jid, n)
		try {
			this.db.saveParticipantName(jid, n)
		} catch (err) {
			this.logger.debug({ err: err.message }, 'failed to save participant name')
		}
	}

	lookupName(jid) {
		if (this.knownNames.has(jid)) return this.knownNames.get(jid)
		const n = this.db.getParticipantName(jid)
		if (n) this.knownNames.set(jid, n)
		return n
	}

	_onContacts(contacts) {
		for (const c of contacts || []) {
			const name = c?.name || c?.notify || c?.verifiedName
			if (!name) continue
			for (const id of participantIds(c)) this.recordName(id, name)
		}
	}

	// ---------- admins ----------
	/** Admins from cached metadata, or null when no metadata is cached. */
	getCachedAdmins(jid) {
		const meta = this.meta.get(jid)
		return meta ? extractAdmins(meta, (id) => this.lookupName(id)) : null
	}

	/**
	 * Admins of a group. Uses the cache, fetching fresh metadata when missing (or when `force`).
	 * @returns {Promise<{ admins: Array, fetchedAt: number }>}  throws when metadata cannot be obtained
	 */
	async getAdmins(jid, { force = false } = {}) {
		if (!force && this.meta.has(jid)) return { admins: this.getCachedAdmins(jid), fetchedAt: this.fetchedAt.get(jid) || null }
		await this.fetchGroup(jid)
		return { admins: this.getCachedAdmins(jid), fetchedAt: this.fetchedAt.get(jid) || null }
	}

	/** Fetches one group's metadata from WhatsApp (deduplicated), updates caches, emits admin changes. */
	async fetchGroup(jid) {
		if (this.inflight.has(jid)) return this.inflight.get(jid)
		const p = (async () => {
			const before = this.getCachedAdmins(jid)
			const meta = await withTimeout(this.wa.groupMetadata(jid), METADATA_FETCH_TIMEOUT_MS, 'group metadata request')
			this._setMeta(jid, meta)
			this.db.upsertGroup(summarize(meta))
			if (before) this._emitAdminDiff(jid, before, this.getCachedAdmins(jid))
			return meta
		})().finally(() => this.inflight.delete(jid))
		this.inflight.set(jid, p)
		return p
	}

	_emitAdminDiff(jid, before, after) {
		const has = (list, a) => list.some((x) => x.ids.some((i) => a.ids.includes(i)))
		const demoted = before.filter((a) => !has(after, a)).map((a) => a.ids)
		const promoted = after.filter((a) => !has(before, a)).map((a) => a.ids)
		if (demoted.length || promoted.length) this.emit('admins.changed', { jid, demoted, promoted })
	}

	// ---------- discovery ----------
	/** Re-fetches every participating group from WhatsApp. */
	async refresh() {
		if (this.refreshing) return this.refreshing
		this.refreshing = (async () => {
			try {
				const all = await this.wa.fetchAllGroups()
				const metas = Object.values(all || {})
				const previous = new Map([...this.meta.keys()].map((jid) => [jid, this.getCachedAdmins(jid)]))
				this.meta.clear()
				for (const m of metas) this._setMeta(m.id, m)
				this.db.replaceGroups(metas.map(summarize))
				for (const [jid, before] of previous) {
					const after = this.getCachedAdmins(jid)
					if (before && after) this._emitAdminDiff(jid, before, after)
				}
				this.lastRefresh = Date.now()
				this.logger.info({ count: metas.length }, 'group list refreshed')
				this.emit('changed')
				return this.list()
			} catch (err) {
				this.logger.error({ err: err.message }, 'failed to fetch groups')
				throw err
			} finally {
				this.refreshing = null
			}
		})()
		return this.refreshing
	}

	_onUpsert(groups) {
		for (const g of groups || []) {
			if (!g?.id) continue
			this._setMeta(g.id, g)
			this.db.upsertGroup(summarize(g))
		}
		this.emit('changed')
	}

	_onUpdate(updates) {
		let changed = false
		for (const u of updates || []) {
			if (!u?.id) continue
			const current = this.meta.get(u.id)
			if (current) {
				const merged = { ...current, ...u }
				this.meta.set(u.id, merged)
				this.db.upsertGroup(summarize(merged))
				changed = true
			} else {
				this._scheduleFetch(u.id)
			}
		}
		if (changed) this.emit('changed')
	}

	/**
	 * Applies promote/demote/remove/add immediately to the cached participant list (so admin filtering
	 * reacts at once), then schedules a full metadata refresh to confirm.
	 */
	_onParticipants(ev) {
		const jid = ev?.id
		if (!jid) return
		const meta = this.meta.get(jid)
		if (meta && Array.isArray(meta.participants) && Array.isArray(ev.participants)) {
			const before = this.getCachedAdmins(jid)
			let participants = meta.participants.slice()
			for (const p of ev.participants) {
				const ids = participantIds(p)
				if (!ids.length) continue
				const idx = participants.findIndex((x) => participantIds(x).some((i) => ids.includes(i)))
				if (ev.action === 'promote' || ev.action === 'demote') {
					const role = ev.action === 'promote' ? (typeof p === 'object' && p.admin === 'superadmin' ? 'superadmin' : 'admin') : null
					if (idx >= 0) participants[idx] = { ...participants[idx], admin: role }
					else if (role) participants.push({ ...(typeof p === 'object' ? p : { id: p }), admin: role })
				} else if (ev.action === 'remove') {
					if (idx >= 0) participants.splice(idx, 1)
				} else if (ev.action === 'add') {
					if (idx < 0) participants.push({ ...(typeof p === 'object' ? p : { id: p }), admin: null })
				}
			}
			const updated = { ...meta, participants, size: participants.length }
			this._setMeta(jid, updated)
			this.db.upsertGroup(summarize(updated))
			this._emitAdminDiff(jid, before, this.getCachedAdmins(jid))
			this.emit('changed')
		}
		this._scheduleFetch(jid)
	}

	/** Debounced single-group metadata refresh (participants changed, unknown group updated, ...). */
	_scheduleFetch(jid) {
		if (!jid) return
		clearTimeout(this.pendingFetch.get(jid))
		const timer = setTimeout(async () => {
			this.pendingFetch.delete(jid)
			if (!this.wa.isOpen()) return
			try {
				await this.fetchGroup(jid)
			} catch (err) {
				// Usually means we left / were removed from the group.
				const status = err?.output?.statusCode
				if (status === 403 || status === 404 || /not-authorized|item-not-found|forbidden/i.test(err.message)) {
					this.meta.delete(jid)
					this.fetchedAt.delete(jid)
					this.db.removeGroup(jid)
					this.logger.info({ jid }, 'no longer a member of group, removed from list')
				} else {
					this.logger.warn({ jid, err: err.message }, 'failed to refresh group metadata')
				}
			}
			this.emit('changed')
		}, 2000)
		timer.unref?.()
		this.pendingFetch.set(jid, timer)
	}

	close() {
		for (const t of this.pendingFetch.values()) clearTimeout(t)
		this.pendingFetch.clear()
	}
}

module.exports = { GroupService, summarize }

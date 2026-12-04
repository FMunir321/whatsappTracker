'use strict'

const fs = require('fs')
const path = require('path')
const { EventEmitter } = require('events')
const QRCode = require('qrcode')
// Must run before the library is loaded (see patchBaileys.js for why).
require('./patchBaileys').patchBaileys(require('../logger').logger)
const {
	default: makeWASocket,
	useMultiFileAuthState,
	makeCacheableSignalKeyStore,
	fetchLatestBaileysVersion,
	DisconnectReason,
	Browsers,
	downloadMediaMessage,
	generateMessageID,
	isJidBroadcast,
	isJidNewsletter,
	isJidStatusBroadcast
} = require('@innovatorssoft/baileys')

const MAX_BACKOFF_MS = 60_000
/** If the open connection receives no frame at all for this long it is considered dead and is re-created. */
const SILENCE_LIMIT_MS = 10 * 60_000
/** WhatsApp should finish its offline sync (send the "offline" marker) within this time after connecting. */
const OFFLINE_SYNC_WARN_MS = 45_000
/** Offline queue paging: batch size (same as the library's first request), stall retry, and an upper bound. */
const OFFLINE_BATCH_SIZE = 100
const OFFLINE_STALL_MS = 15_000
const OFFLINE_MAX_BATCHES = 200
const SENT_CACHE_LIMIT = 1000

/**
 * Status values:
 *  idle | connecting | qr | open | reconnecting | logged_out | replaced | stopped | error
 */
class WhatsAppService extends EventEmitter {
	/**
	 * @param {{ authDir: string, browserName: string, logger: import('pino').Logger, baileysLogger: import('pino').Logger,
	 *           getSettings: () => object, getGroupMetadata: (jid: string) => any }} opts
	 */
	constructor(opts) {
		super()
		this.opts = opts
		this.logger = opts.logger.child({ module: 'whatsapp' })
		this.sock = null
		this.state = {
			status: 'idle',
			qr: null,
			qrUpdatedAt: null,
			me: null,
			connectedAt: null,
			lastDisconnect: null,
			reconnectAttempts: 0,
			nextReconnectAt: null
		}
		this.reconnectTimer = null
		this.stopping = false
		/** Recently sent messages, so Baileys can answer retry requests (getMessage). */
		this.sentCache = new Map()
	}

	getState() {
		return { ...this.state, hasSession: this.hasSession() }
	}

	/** True when a saved (linked) session exists on disk. Never exposes its contents. */
	hasSession() {
		try {
			return fs.existsSync(path.join(this.opts.authDir, 'creds.json'))
		} catch {
			return false
		}
	}

	isOpen() {
		return this.state.status === 'open' && !!this.sock
	}

	_setState(patch) {
		Object.assign(this.state, patch)
		this.emit('state', this.getState())
	}

	async start() {
		if (this.sock) return
		this.stopping = false
		clearTimeout(this.reconnectTimer)
		this.reconnectTimer = null
		this._setState({ status: this.state.reconnectAttempts ? 'reconnecting' : 'connecting', nextReconnectAt: null })

		try {
			// Session secrets: owner-only on POSIX (Windows ignores the mode; its per-user profile ACLs apply).
			fs.mkdirSync(this.opts.authDir, { recursive: true, mode: 0o700 })
			const { state, saveCreds } = await useMultiFileAuthState(this.opts.authDir)

			// The only third-party request this app makes besides WhatsApp itself: an anonymous GET of a
			// version number from the library author's GitHub. Disable with WA_FETCH_LATEST_VERSION=false.
			let version
			if (this.opts.fetchLatestVersion !== false) {
				try {
					const latest = await fetchLatestBaileysVersion()
					const v = latest.version
					if (Array.isArray(v) && v.length === 3 && v.every((n) => Number.isInteger(n) && n >= 0 && n < 1e10)) {
						version = v
						this.logger.debug({ version: v.join('.') }, 'using WhatsApp Web version')
					} else {
						this.logger.warn('ignoring malformed WA Web version, using library default')
					}
				} catch (err) {
					this.logger.warn({ err: err.message }, 'could not fetch latest WA Web version, using library default')
				}
			}

			const settings = this.opts.getSettings()
			const sock = makeWASocket({
				...(version ? { version } : {}),
				auth: {
					creds: state.creds,
					keys: makeCacheableSignalKeyStore(state.keys, this.opts.baileysLogger)
				},
				logger: this.opts.baileysLogger,
				browser: Browsers.windows(this.opts.browserName),
				printQRInTerminal: false,
				markOnlineOnConnect: !!settings.markOnlineOnConnect,
				syncFullHistory: false,
				generateHighQualityLinkPreview: false,
				// Never touch statuses, channels or broadcast lists. (The library used to NACK these, which made WhatsApp
				// drop the connection every ~50 min — fixed by patchBaileys.js, which makes it acknowledge them normally.)
				shouldIgnoreJid: (jid) => !!(isJidBroadcast?.(jid) || isJidStatusBroadcast?.(jid) || isJidNewsletter?.(jid)),
				keepAliveIntervalMs: 25_000,
				cachedGroupMetadata: async (jid) => this.opts.getGroupMetadata(jid),
				getMessage: async (key) => this.sentCache.get(key.id)
			})
			this.sock = sock

			// Liveness: any frame from WhatsApp counts as traffic. A socket that says "open" but hears nothing is a
			// zombie (no close event ever fires), so the watchdog tears it down and reconnects.
			this.lastFrameAt = Date.now()
			this.offlineSyncDone = false
			sock.ws.on('frame', () => {
				if (sock === this.sock) this.lastFrameAt = Date.now()
			})
			sock.ev.on('connection.update', (u) => {
				if (sock === this.sock && u.receivedPendingNotifications) this.offlineSyncDone = true
			})
			// Diagnostics: what WhatsApp says about the offline queue, and what actually arrives.
			this.traffic = { notify: 0, append: 0, other: 0, since: Date.now() }
			sock.ws.on('CB:ib,,offline_preview', (n) => {
				if (sock !== this.sock) return
				this.logger.info({ counts: n?.content?.[0]?.attrs }, 'WhatsApp offline queue preview')
				// The library itself requests the first batch of OFFLINE_BATCH_SIZE right now.
				this._offlinePump = { active: true, received: 0, requested: OFFLINE_BATCH_SIZE, lastItemAt: Date.now(), lastRequestAt: Date.now(), batches: 1 }
			})
			sock.ws.on('CB:ib,,offline', (n) => {
				if (sock !== this.sock) return
				if (this._offlinePump) this._offlinePump.active = false
				this.logger.info({ count: n?.content?.[0]?.attrs?.count, batches: this._offlinePump?.batches }, 'WhatsApp offline sync complete')
			})
			// Offline queue paging. WhatsApp delivers queued items (messages, receipts, statuses) only in batches the client
			// asks for. The library asks for ONE batch of 100 and never for the next, so when more than 100 items are
			// waiting, the sync never finishes and every new group message is queued behind it — the logs show exactly
			// that: queue of 99 -> sync completes; queue of 189 -> never completes, 0 messages received for hours while
			// the queued group messages grow (4, 10, 38, 105). Ask for the next batch whenever the previous one has arrived.
			this._offlinePump = null
			sock.ws.on('frame', (node) => this._onOfflineFrame(sock, node))
			this._startWatchdog(sock)

			sock.ev.on('creds.update', async () => {
				try {
					await saveCreds()
				} catch (err) {
					this.logger.error({ err: err.message }, 'failed to save session credentials')
				}
			})
			sock.ev.on('connection.update', (update) => this._onConnectionUpdate(sock, update))
			sock.ev.on('messages.upsert', (event) => {
				if (sock !== this.sock) return
				const k = event?.type === 'notify' || event?.type === 'append' ? event.type : 'other'
				this.traffic[k] += event?.messages?.length || 0
				this.emit('messages', event)
			})
			sock.ev.on('groups.upsert', (groups) => sock === this.sock && this.emit('groups.upsert', groups))
			sock.ev.on('groups.update', (updates) => sock === this.sock && this.emit('groups.update', updates))
			sock.ev.on('group-participants.update', (ev) => sock === this.sock && this.emit('group-participants.update', ev))
			sock.ev.on('contacts.upsert', (c) => sock === this.sock && this.emit('contacts', c))
			sock.ev.on('contacts.update', (c) => sock === this.sock && this.emit('contacts', c))
		} catch (err) {
			this.logger.error({ err: err.message }, 'failed to start WhatsApp socket')
			this.sock = null
			this._setState({ status: 'error', lastDisconnect: { at: Date.now(), code: null, reason: err.message } })
			this._scheduleReconnect()
		}
	}

	/** Counts queued (offline) stanzas and asks for the next batch once the requested one has fully arrived. */
	_onOfflineFrame(sock, node) {
		const pump = this._offlinePump
		if (sock !== this.sock || !pump?.active || !node?.attrs?.offline || node.tag === 'ib') return
		pump.received++
		pump.lastItemAt = Date.now()
		if (pump.received >= pump.requested) this._requestOfflineBatch(sock, 'previous batch received')
	}

	/** Asks WhatsApp for the next batch of the offline queue (see the offline paging comment in start()). */
	_requestOfflineBatch(sock, reason) {
		const pump = this._offlinePump
		if (!pump?.active || sock !== this.sock) return
		if (pump.batches >= OFFLINE_MAX_BATCHES) {
			pump.active = false
			this.logger.warn({ batches: pump.batches }, 'offline queue still not finished after many batches — giving up paging')
			return
		}
		pump.requested = pump.received + OFFLINE_BATCH_SIZE
		pump.lastRequestAt = Date.now()
		pump.batches++
		this.logger.info({ received: pump.received, batch: pump.batches, reason }, 'requesting next batch of the WhatsApp offline queue')
		Promise.resolve()
			.then(() => sock.sendNode({ tag: 'ib', attrs: {}, content: [{ tag: 'offline_batch', attrs: { count: String(OFFLINE_BATCH_SIZE) } }] }))
			.catch((err) => this.logger.warn({ err: err.message }, 'could not request the next offline batch'))
	}

	_startWatchdog(sock) {
		clearInterval(this.watchdog)
		let warnedSync = false
		this.watchdog = setInterval(() => {
			if (sock !== this.sock) return clearInterval(this.watchdog)
			// Safety net for offline paging: if the queue went quiet without the "offline" marker (e.g. the server sent
			// fewer items than asked for), ask again.
			const pump = this._offlinePump
			if (pump?.active && Date.now() - pump.lastItemAt > OFFLINE_STALL_MS && Date.now() - pump.lastRequestAt > OFFLINE_STALL_MS) {
				this._requestOfflineBatch(sock, 'queue stalled')
			}
			if (this.state.status !== 'open') return
			const openFor = Date.now() - (this.state.connectedAt || Date.now())
			if (!this.offlineSyncDone && openFor > OFFLINE_SYNC_WARN_MS && !warnedSync) {
				warnedSync = true
				this.logger.warn({ openForSec: Math.round(openFor / 1000) }, 'WhatsApp has not finished the offline sync — new messages may be delayed')
			}
			if (Date.now() - this.traffic.since >= 30 * 60_000) {
				// Half-hourly heartbeat: proves the connection is alive and whether any messages are arriving at all.
				this.logger.info(
					{ messagesNotify: this.traffic.notify, messagesAppend: this.traffic.append, silentSec: Math.round((Date.now() - this.lastFrameAt) / 1000), offlineSyncDone: this.offlineSyncDone },
					'WhatsApp heartbeat (messages received in the last 30 min, all chats)'
				)
				this.traffic = { notify: 0, append: 0, other: 0, since: Date.now() }
			}
			const silent = Date.now() - this.lastFrameAt
			if (silent > SILENCE_LIMIT_MS) {
				this.logger.warn({ silentSec: Math.round(silent / 1000) }, 'no data from WhatsApp for too long — recreating the connection')
				try {
					sock.end(new Error('watchdog: connection silent'))
				} catch {
					/* ignore */
				}
			}
		}, 30_000)
		this.watchdog.unref?.()
	}

	async _onConnectionUpdate(sock, update) {
		if (sock !== this.sock) return // event from an old socket
		const { connection, lastDisconnect, qr } = update

		if (qr) {
			try {
				const dataUrl = await QRCode.toDataURL(qr, { margin: 1, width: 320 })
				this._setState({ status: 'qr', qr: dataUrl, qrUpdatedAt: Date.now() })
				this.logger.info('QR code ready — open the dashboard and scan it with WhatsApp (Linked devices)')
			} catch (err) {
				this.logger.error({ err: err.message }, 'failed to render QR code')
			}
		}

		if (connection === 'open') {
			const me = sock.user ? { id: sock.user.id, lid: sock.user.lid || null, name: sock.user.name || sock.user.verifiedName || '' } : null
			this._setState({ status: 'open', qr: null, me, connectedAt: Date.now(), reconnectAttempts: 0, nextReconnectAt: null })
			this.logger.info({ me: me?.name || undefined }, 'WhatsApp connection open')
			this.emit('open')
		}

		if (connection === 'close') {
			const code = lastDisconnect?.error?.output?.statusCode ?? null
			const reason = lastDisconnect?.error?.message || 'connection closed'
			this.sock = null
			clearInterval(this.watchdog)
			this._setState({ qr: null, lastDisconnect: { at: Date.now(), code, reason } })
			this.emit('close', { code, reason })

			if (this.stopping) {
				this._setState({ status: 'stopped' })
				return
			}

			if (code === DisconnectReason.loggedOut) {
				this.logger.warn('WhatsApp session was logged out — clearing session, a new QR code will be generated')
				this._clearAuth()
				this._setState({ status: 'logged_out', me: null, reconnectAttempts: 0 })
				setTimeout(() => this.start(), 1000)
				return
			}
			if (code === DisconnectReason.connectionReplaced) {
				this.logger.error('Connection replaced: this session was opened somewhere else (another instance running?). Not reconnecting automatically.')
				this._setState({ status: 'replaced' })
				return
			}
			if (code === DisconnectReason.forbidden) {
				this.logger.error('WhatsApp refused the connection (403). Not reconnecting automatically.')
				this._setState({ status: 'error' })
				return
			}
			if (code === DisconnectReason.restartRequired) {
				// Normal right after scanning the QR code.
				this.logger.info('restart required by WhatsApp, reconnecting now')
				this.start()
				return
			}

			this.logger.warn({ code, reason }, 'WhatsApp connection closed')
			this._scheduleReconnect()
		}
	}

	_scheduleReconnect() {
		if (this.stopping) return
		const settings = this.opts.getSettings()
		if (!settings.autoReconnect) {
			this._setState({ status: 'stopped' })
			this.logger.warn('auto-reconnect disabled — use the dashboard to reconnect')
			return
		}
		const attempt = this.state.reconnectAttempts + 1
		const delay = Math.min(MAX_BACKOFF_MS, 2000 * 2 ** (attempt - 1))
		this._setState({ status: 'reconnecting', reconnectAttempts: attempt, nextReconnectAt: Date.now() + delay })
		this.logger.info({ attempt, delayMs: delay }, 'reconnecting to WhatsApp')
		clearTimeout(this.reconnectTimer)
		this.reconnectTimer = setTimeout(() => this.start(), delay)
	}

	/** Closes the socket without logging out (session is kept). */
	async stop() {
		this.stopping = true
		clearTimeout(this.reconnectTimer)
		clearInterval(this.watchdog)
		this.reconnectTimer = null
		const sock = this.sock
		this.sock = null
		if (sock) {
			try {
				sock.end(undefined)
			} catch {
				/* ignore */
			}
		}
		this._setState({ status: 'stopped', qr: null, nextReconnectAt: null })
	}

	/** Manual reconnect from the dashboard. */
	async reconnect() {
		await this.stop()
		this.state.reconnectAttempts = 0
		await this.start()
	}

	/** Logs out from WhatsApp (removes the linked device) and deletes the local session. */
	async logout() {
		this.stopping = true
		clearTimeout(this.reconnectTimer)
		const sock = this.sock
		this.sock = null
		if (sock) {
			try {
				await sock.logout()
			} catch (err) {
				this.logger.warn({ err: err.message }, 'logout request failed, clearing local session anyway')
				try {
					sock.end(undefined)
				} catch {
					/* ignore */
				}
			}
		}
		this._clearAuth()
		this._setState({ status: 'logged_out', me: null, qr: null, reconnectAttempts: 0 })
		this.stopping = false
		await this.start()
	}

	_clearAuth() {
		try {
			fs.rmSync(this.opts.authDir, { recursive: true, force: true })
		} catch (err) {
			this.logger.error({ err: err.message }, 'failed to delete session folder')
		}
	}

	_requireSocket() {
		if (!this.isOpen()) {
			const err = new Error('WhatsApp is not connected')
			err.code = 'WA_NOT_CONNECTED'
			throw err
		}
		return this.sock
	}

	/** Resolves when connected, rejects after `timeoutMs`. */
	waitForOpen(timeoutMs) {
		if (this.isOpen()) return Promise.resolve()
		return new Promise((resolve, reject) => {
			const onOpen = () => {
				clearTimeout(timer)
				resolve()
			}
			const timer = setTimeout(() => {
				this.off('open', onOpen)
				reject(Object.assign(new Error('timed out waiting for WhatsApp connection'), { code: 'WA_NOT_CONNECTED' }))
			}, timeoutMs)
			this.once('open', onOpen)
		})
	}

	/** Pre-generates a message ID so callers can register it before the message is sent. */
	newMessageId() {
		return generateMessageID(this.sock?.user?.id)
	}

	async sendMessage(jid, content, options) {
		const sock = this._requireSocket()
		const sent = await sock.sendMessage(jid, content, options)
		if (sent?.key?.id && sent.message) {
			this.sentCache.set(sent.key.id, sent.message)
			if (this.sentCache.size > SENT_CACHE_LIMIT) this.sentCache.delete(this.sentCache.keys().next().value)
		}
		return sent
	}

	async downloadMedia(msg) {
		const sock = this._requireSocket()
		return downloadMediaMessage(msg, 'buffer', {}, { logger: this.opts.baileysLogger, reuploadRequest: sock.updateMediaMessage })
	}

	async fetchAllGroups() {
		return this._requireSocket().groupFetchAllParticipating()
	}

	async groupMetadata(jid) {
		return this._requireSocket().groupMetadata(jid)
	}
}

module.exports = { WhatsAppService }

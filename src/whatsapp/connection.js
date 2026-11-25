'use strict'

const fs = require('fs')
const path = require('path')
const { EventEmitter } = require('events')
const QRCode = require('qrcode')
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
			fs.mkdirSync(this.opts.authDir, { recursive: true })
			const { state, saveCreds } = await useMultiFileAuthState(this.opts.authDir)

			let version
			try {
				const latest = await fetchLatestBaileysVersion()
				version = latest.version
				this.logger.debug({ version: version.join('.') }, 'using WhatsApp Web version')
			} catch (err) {
				this.logger.warn({ err: err.message }, 'could not fetch latest WA Web version, using library default')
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
				// Never touch statuses, channels or broadcast lists.
				shouldIgnoreJid: (jid) => !!(isJidBroadcast?.(jid) || isJidStatusBroadcast?.(jid) || isJidNewsletter?.(jid)),
				cachedGroupMetadata: async (jid) => this.opts.getGroupMetadata(jid),
				getMessage: async (key) => this.sentCache.get(key.id)
			})
			this.sock = sock

			sock.ev.on('creds.update', async () => {
				try {
					await saveCreds()
				} catch (err) {
					this.logger.error({ err: err.message }, 'failed to save session credentials')
				}
			})
			sock.ev.on('connection.update', (update) => this._onConnectionUpdate(sock, update))
			sock.ev.on('messages.upsert', (event) => {
				if (sock === this.sock) this.emit('messages', event)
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

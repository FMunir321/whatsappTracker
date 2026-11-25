'use strict'

const { EventEmitter } = require('events')
const pino = require('pino')

const silentLogger = pino({ level: 'silent' })

let counter = 0
function makeMsg(message, over = {}) {
	counter++
	const { key, ...rest } = over
	return {
		pushName: 'Alice',
		messageTimestamp: Math.floor(Date.now() / 1000),
		message,
		...rest,
		key: { remoteJid: '111@g.us', id: 'SRC' + counter, fromMe: false, participant: '555@s.whatsapp.net', ...(key || {}) }
	}
}

/** Fake WhatsAppService: records sends, can be told to fail. */
class FakeWA extends EventEmitter {
	constructor() {
		super()
		this.sent = []
		this.open = true
		this.failWith = null
		this.ids = 0
		this.media = Buffer.from('fake-media-bytes')
		/** group metadata served by groupMetadata()/fetchAllGroups() */
		this.groupMetas = {}
		this.metadataCalls = 0
		this.metadataError = null
		this.me = { id: '999:1@s.whatsapp.net', lid: '99999@lid', name: 'Me' }
	}
	getState() {
		return { status: this.open ? 'open' : 'stopped', me: this.me }
	}
	async groupMetadata(jid) {
		this.metadataCalls++
		if (this.metadataError) throw this.metadataError
		const m = this.groupMetas[jid]
		if (!m) throw Object.assign(new Error('item-not-found'), { output: { statusCode: 404 } })
		return JSON.parse(JSON.stringify(m))
	}
	async fetchAllGroups() {
		return JSON.parse(JSON.stringify(this.groupMetas))
	}
	isOpen() {
		return this.open
	}
	async waitForOpen() {
		if (!this.open) throw Object.assign(new Error('not connected'), { code: 'WA_NOT_CONNECTED' })
	}
	newMessageId() {
		return 'OUT' + ++this.ids
	}
	async sendMessage(jid, content, options) {
		if (this.failWith) throw this.failWith
		this.sent.push({ jid, content, options })
		return { key: { id: options?.messageId, remoteJid: jid, fromMe: true }, message: {} }
	}
	async downloadMedia() {
		return this.media
	}
}

module.exports = { silentLogger, makeMsg, FakeWA }

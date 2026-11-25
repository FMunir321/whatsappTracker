'use strict'

const { proto, normalizeMessageContent, getContentType, jidDecode, isPnUser } = require('@innovatorssoft/baileys')

const POLL_TYPES = new Set(['pollCreationMessage', 'pollCreationMessageV2', 'pollCreationMessageV3'])
const CAPTION_TYPES = new Set(['imageMessage', 'videoMessage', 'ptvMessage', 'documentMessage'])

/**
 * Forwarding modes:
 *  - 'copy'     : send as a brand-new message (no "Forwarded" label). Media is re-used by reference
 *                 (same encrypted file on WhatsApp's CDN, exactly like WhatsApp's own forward), captions
 *                 can carry the optional header.
 *  - 'forward'  : send with WhatsApp forwarding metadata (shows "Forwarded"). Content is untouched;
 *                 the optional header is sent as a separate text message right before it.
 *  - 'reupload' : download the media and upload it again as a new, independent file. Slower, uses
 *                 bandwidth, but the copy does not depend on the original upload.
 */
const MODES = ['copy', 'forward', 'reupload']

function isPn(jid) {
	return typeof jid === 'string' && (typeof isPnUser === 'function' ? !!isPnUser(jid) : jid.endsWith('@s.whatsapp.net'))
}

/** Builds the optional header ("source group" / "sender") according to the rule's privacy settings. */
function buildHeader(rule, msg, sourceName) {
	const lines = []
	if (rule.includeSourceName && sourceName) lines.push(`📢 *${sourceName}*`)
	if (rule.senderInfo === 'name' || rule.senderInfo === 'name_number') {
		let who = (msg.pushName || '').trim() || 'Unknown sender'
		if (rule.senderInfo === 'name_number') {
			// Only shown when WhatsApp actually shares the phone number (LID-only senders stay private).
			const pnJid = [msg.key.participantAlt, msg.key.participant, msg.key.participantPn].find(isPn)
			const user = pnJid ? jidDecode(pnJid)?.user : null
			if (user) who += ` (+${user})`
		}
		lines.push(`👤 ${who}`)
	}
	return lines.join('\n')
}

/**
 * Deep-copies the message content (like WhatsApp's forward does) and returns a clean proto.Message
 * plus its content type. Quotes/mentions (contextInfo) are dropped because they refer to the source chat.
 */
function cloneContent(msg) {
	const normalized = normalizeMessageContent(msg.message)
	if (!normalized) throw new Error('message has no content')
	const content = proto.Message.decode(proto.Message.encode(normalized).finish())
	const type = getContentType(content)
	if (!type) throw new Error('could not determine message type')

	// messageContextInfo carries per-message secrets; only polls need it (to keep votes decryptable).
	if (!POLL_TYPES.has(type)) delete content.messageContextInfo
	delete content.senderKeyDistributionMessage

	let key = type
	if (key === 'conversation') {
		content.extendedTextMessage = proto.Message.ExtendedTextMessage.create({ text: content.conversation })
		delete content.conversation
		key = 'extendedTextMessage'
	}
	return { content, type: key }
}

/** Sets the "Forwarded" metadata, or removes source-chat context (quotes, mentions) for a clean copy. */
function setContextInfo(content, type, forwarded, previousScore = 0) {
	let target = content[type]
	if (type === 'documentWithCaptionMessage') target = target?.message?.documentMessage
	if (!target || typeof target !== 'object') return
	if (forwarded) target.contextInfo = { forwardingScore: previousScore + 1, isForwarded: true }
	else delete target.contextInfo
}

function joinHeader(header, text) {
	if (!header) return text || ''
	return text ? `${header}\n\n${text}` : header
}

/** Tries to put the header inside the message itself. Returns true when it fit (text or caption). */
function applyHeaderInline(content, type, header) {
	if (!header) return true
	if (type === 'extendedTextMessage') {
		content.extendedTextMessage.text = joinHeader(header, content.extendedTextMessage.text)
		return true
	}
	if (CAPTION_TYPES.has(type)) {
		content[type].caption = joinHeader(header, content[type].caption)
		return true
	}
	if (type === 'documentWithCaptionMessage' && content.documentWithCaptionMessage.message?.documentMessage) {
		const doc = content.documentWithCaptionMessage.message.documentMessage
		doc.caption = joinHeader(header, doc.caption)
		return true
	}
	return false
}

class Forwarder {
	/**
	 * @param {import('../whatsapp/connection').WhatsAppService} wa
	 * @param {import('pino').Logger} logger
	 */
	constructor(wa, logger, { onBeforeSend } = {}) {
		this.wa = wa
		this.logger = logger
		/** Called with (messageId, destJid) before every send — used to register our own messages (loop protection). */
		this.onBeforeSend = onBeforeSend
	}

	/**
	 * Sends `msg` to `rule.destJid` according to the rule. Returns the IDs of all messages sent.
	 * Throws on failure (the caller records it).
	 */
	async forward(rule, msg, info, sourceName) {
		const header = buildHeader(rule, msg, sourceName)
		const dest = rule.destJid
		const sentIds = []
		const send = async (payload) => {
			const messageId = this.wa.newMessageId()
			if (this.onBeforeSend) this.onBeforeSend(messageId, dest)
			const sent = await this.wa.sendMessage(dest, payload, { messageId })
			sentIds.push(sent?.key?.id || messageId)
			return sent
		}

		if (rule.mode === 'forward') {
			const { content, type } = cloneContent(msg)
			const score = info.content?.[info.type]?.contextInfo?.forwardingScore || 0
			setContextInfo(content, type, true, score)
			if (header) await send({ text: header })
			await send({ ...content, raw: true })
			return sentIds
		}

		if (rule.mode === 'reupload' && info.kind === 'media') {
			const payload = await this.buildReuploadPayload(msg, info)
			let headerSentSeparately = false
			if (header) {
				if ('caption' in payload) payload.caption = joinHeader(header, payload.caption)
				else {
					await send({ text: header })
					headerSentSeparately = true
				}
			}
			this.logger.debug({ dest, type: info.type, headerSentSeparately }, 're-uploading media')
			await send(payload)
			return sentIds
		}

		// 'copy' (and 'reupload' for non-media content)
		const { content, type } = cloneContent(msg)
		setContextInfo(content, type, false)
		if (!applyHeaderInline(content, type, header)) await send({ text: header })
		await send({ ...content, raw: true })
		return sentIds
	}

	/** Downloads the media and returns a sendMessage() payload that uploads it again. */
	async buildReuploadPayload(msg, info) {
		let buffer
		try {
			buffer = await this.wa.downloadMedia(msg)
		} catch (err) {
			throw new Error(`media download failed: ${err.message}`)
		}
		if (!buffer || !buffer.length) throw new Error('media download failed: empty file')

		const content = info.content
		const type = info.type
		const m = type === 'documentWithCaptionMessage' ? content.documentWithCaptionMessage.message.documentMessage : content[type]
		const thumb = m.jpegThumbnail && m.jpegThumbnail.length ? Buffer.from(m.jpegThumbnail) : undefined
		const seconds = m.seconds || undefined

		switch (type) {
			case 'imageMessage':
				return { image: buffer, caption: m.caption || '', mimetype: m.mimetype || undefined, jpegThumbnail: thumb }
			case 'videoMessage':
				return { video: buffer, caption: m.caption || '', mimetype: m.mimetype || undefined, gifPlayback: !!m.gifPlayback, jpegThumbnail: thumb, seconds }
			case 'ptvMessage':
				return { video: buffer, ptv: true, mimetype: m.mimetype || undefined, jpegThumbnail: thumb, seconds }
			case 'audioMessage':
				return { audio: buffer, mimetype: m.mimetype || 'audio/ogg; codecs=opus', ptt: !!m.ptt, seconds, waveform: m.waveform && m.waveform.length ? Buffer.from(m.waveform) : undefined }
			case 'documentMessage':
			case 'documentWithCaptionMessage':
				return { document: buffer, mimetype: m.mimetype || 'application/octet-stream', fileName: m.fileName || 'file', caption: m.caption || '', jpegThumbnail: thumb }
			case 'stickerMessage':
				return { sticker: buffer, isAnimated: !!m.isAnimated }
			default:
				throw new Error(`re-upload not supported for ${type}`)
		}
	}
}

module.exports = { Forwarder, buildHeader, cloneContent, applyHeaderInline, MODES }

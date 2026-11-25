'use strict'

const { normalizeMessageContent, getContentType } = require('@innovatorssoft/baileys')

/**
 * Message categories used by filters and the forwarder.
 * 'text'  -> plain/extended text
 * 'media' -> image, video, audio, voice note, document, sticker
 * 'other' -> location, contact, poll, ... (forwardable but neither text nor media)
 */
const TYPE_INFO = {
	conversation: { kind: 'text', label: 'text' },
	extendedTextMessage: { kind: 'text', label: 'text' },
	imageMessage: { kind: 'media', label: 'image' },
	videoMessage: { kind: 'media', label: 'video' },
	ptvMessage: { kind: 'media', label: 'video note' },
	audioMessage: { kind: 'media', label: 'audio' },
	documentMessage: { kind: 'media', label: 'document' },
	documentWithCaptionMessage: { kind: 'media', label: 'document' },
	stickerMessage: { kind: 'media', label: 'sticker' },
	locationMessage: { kind: 'other', label: 'location' },
	liveLocationMessage: { kind: 'other', label: 'live location' },
	contactMessage: { kind: 'other', label: 'contact' },
	contactsArrayMessage: { kind: 'other', label: 'contacts' },
	pollCreationMessage: { kind: 'other', label: 'poll' },
	pollCreationMessageV2: { kind: 'other', label: 'poll' },
	pollCreationMessageV3: { kind: 'other', label: 'poll' },
	eventMessage: { kind: 'other', label: 'event' }
}

/** Protocol / housekeeping messages that should never be forwarded and are not worth a warning. */
const IGNORED_TYPES = new Set([
	'protocolMessage',
	'senderKeyDistributionMessage',
	'reactionMessage',
	'pollUpdateMessage',
	'encReactionMessage',
	'keepInChatMessage',
	'pinInChatMessage',
	'messageContextInfo',
	'editedMessage',
	'encEventResponseMessage',
	'eventResponseMessage',
	'callLogMesssage',
	'secretEncryptedMessage',
	'botInvokeMessage'
])

function isViewOnce(message) {
	if (!message) return false
	if (message.viewOnceMessage || message.viewOnceMessageV2 || message.viewOnceMessageV2Extension) return true
	const inner = normalizeMessageContent(message)
	if (!inner) return false
	const type = getContentType(inner)
	return !!(type && inner[type] && inner[type].viewOnce)
}

/**
 * Inspect a WAMessage and describe it.
 * @returns {{ type: string|null, kind: 'text'|'media'|'other'|'ignored'|'unsupported'|'empty', label: string, content: object|null, text: string, viewOnce: boolean }}
 */
function describeMessage(msg) {
	const raw = msg && msg.message
	if (!raw) return { type: null, kind: 'empty', label: 'empty', content: null, text: '', viewOnce: false }

	const content = normalizeMessageContent(raw)
	const type = content ? getContentType(content) : null
	const viewOnce = isViewOnce(raw)

	if (!type) return { type: null, kind: 'empty', label: 'empty', content, text: '', viewOnce }
	if (IGNORED_TYPES.has(type)) return { type, kind: 'ignored', label: type, content, text: '', viewOnce }

	const info = TYPE_INFO[type]
	if (!info) return { type, kind: 'unsupported', label: type, content, text: extractText(content, type), viewOnce }

	let label = info.label
	if (type === 'audioMessage' && content.audioMessage.ptt) label = 'voice note'
	if (type === 'videoMessage' && content.videoMessage.gifPlayback) label = 'gif'
	if (type === 'documentMessage' && /pdf/i.test(content.documentMessage.mimetype || '')) label = 'pdf'

	return { type, kind: info.kind, label, content, text: extractText(content, type), viewOnce }
}

/** Text or caption of a (normalized) message — used for keyword filters and copy mode. */
function extractText(content, type) {
	if (!content || !type) return ''
	const m = content[type]
	switch (type) {
		case 'conversation':
			return content.conversation || ''
		case 'extendedTextMessage':
			return m.text || ''
		case 'imageMessage':
		case 'videoMessage':
		case 'ptvMessage':
		case 'documentMessage':
			return m.caption || ''
		case 'documentWithCaptionMessage':
			return m.message?.documentMessage?.caption || ''
		case 'pollCreationMessage':
		case 'pollCreationMessageV2':
		case 'pollCreationMessageV3':
			return [m.name, ...(m.options || []).map((o) => o.optionName)].filter(Boolean).join('\n')
		case 'locationMessage':
		case 'liveLocationMessage':
			return [m.name, m.address, m.caption].filter(Boolean).join('\n')
		case 'contactMessage':
			return m.displayName || ''
		case 'eventMessage':
			return [m.name, m.description].filter(Boolean).join('\n')
		default:
			return (m && (m.text || m.caption)) || ''
	}
}

/** Converts a WA timestamp (number | Long | string) to epoch ms. */
function messageTimestampMs(msg) {
	const t = msg && msg.messageTimestamp
	if (t === undefined || t === null) return Date.now()
	const n = typeof t === 'object' && typeof t.toNumber === 'function' ? t.toNumber() : Number(t)
	return Number.isFinite(n) && n > 0 ? n * 1000 : Date.now()
}

module.exports = { describeMessage, extractText, messageTimestampMs, isViewOnce, TYPE_INFO, IGNORED_TYPES }

'use strict'

const crypto = require('crypto')

function safeEqual(a, b) {
	const ha = crypto.createHash('sha256').update(String(a)).digest()
	const hb = crypto.createHash('sha256').update(String(b)).digest()
	return crypto.timingSafeEqual(ha, hb)
}

/**
 * HTTP Basic authentication for the whole dashboard + API, with a simple per-IP lockout
 * after repeated failures.
 */
function basicAuth({ user, password, logger }) {
	const failures = new Map() // ip -> { count, first }
	const WINDOW_MS = 15 * 60 * 1000
	const MAX_FAILURES = 10

	return (req, res, next) => {
		const ip = req.ip || req.socket.remoteAddress || 'unknown'
		const now = Date.now()
		const f = failures.get(ip)
		if (f && now - f.first > WINDOW_MS) failures.delete(ip)
		const entry = failures.get(ip)
		if (entry && entry.count >= MAX_FAILURES) {
			res.set('Retry-After', String(Math.ceil((entry.first + WINDOW_MS - now) / 1000)))
			return res.status(429).send('Too many failed login attempts. Try again later.')
		}

		const header = req.headers.authorization || ''
		const [scheme, encoded] = header.split(' ')
		if (scheme === 'Basic' && encoded) {
			const decoded = Buffer.from(encoded, 'base64').toString('utf8')
			const idx = decoded.indexOf(':')
			const u = decoded.slice(0, idx)
			const p = decoded.slice(idx + 1)
			if (idx > -1 && safeEqual(u, user) & safeEqual(p, password)) {
				failures.delete(ip)
				return next()
			}
			const cur = failures.get(ip) || { count: 0, first: now }
			cur.count++
			failures.set(ip, cur)
			// Keep memory bounded if someone sprays requests from many addresses.
			if (failures.size > 1000) {
				for (const [k, v] of failures) if (now - v.first > WINDOW_MS) failures.delete(k)
				if (failures.size > 1000) failures.delete(failures.keys().next().value)
			}
			logger.warn({ ip, failures: cur.count }, 'dashboard login failed')
		}
		res.set('WWW-Authenticate', 'Basic realm="WhatsApp Forwarder", charset="UTF-8"')
		return res.status(401).send('Authentication required')
	}
}

/**
 * Browsers re-send Basic credentials automatically, so state-changing requests must carry a custom
 * header (which cross-site pages cannot add without a CORS preflight). Blocks CSRF.
 */
function requireAjaxHeader(req, res, next) {
	if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next()
	if (req.get('X-Requested-With') !== 'fetch') return res.status(403).json({ error: 'Missing X-Requested-With header' })
	next()
}

const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '::1']

/** Hostname part of a Host header or Origin value ("example.com:3000" -> "example.com", "[::1]:3000" -> "::1"). */
function hostnameOf(value) {
	const v = String(value || '').trim().toLowerCase()
	if (!v) return ''
	if (v.startsWith('[')) return v.slice(1, v.indexOf(']'))
	return v.split(':')[0]
}

/**
 * Blocks DNS-rebinding and cross-site access to a local dashboard. A malicious web page can make the
 * browser talk to 127.0.0.1:PORT using its own hostname; only requests whose Host header names this
 * machine (localhost, the configured HOST, or ALLOWED_HOSTS) are served. For state-changing requests and
 * the live-event stream a browser-supplied Origin must also match that list.
 */
function hostGuard({ host, allowedHosts = [] }) {
	const allowed = new Set([...LOOPBACK_HOSTS, ...(host && host !== '0.0.0.0' && host !== '::' ? [hostnameOf(host)] : []), ...allowedHosts.map(hostnameOf)].filter(Boolean))
	return (req, res, next) => {
		if (!allowed.has(hostnameOf(req.headers.host))) return res.status(403).type('text/plain').send('Forbidden: unrecognised Host header')
		const origin = req.headers.origin
		if (origin && origin !== 'null') {
			let originHost = ''
			try {
				originHost = new URL(origin).hostname.replace(/^\[|\]$/g, '').toLowerCase()
			} catch {
				/* invalid origin -> rejected below */
			}
			if (!allowed.has(originHost)) return res.status(403).type('text/plain').send('Forbidden: cross-origin request')
		} else if (origin === 'null') {
			return res.status(403).type('text/plain').send('Forbidden: cross-origin request')
		}
		next()
	}
}

/** Responses contain personal data (groups, activity, QR code): never let browsers or proxies keep copies. */
function noStore(req, res, next) {
	res.set({ 'Cache-Control': 'no-store', Pragma: 'no-cache' })
	next()
}

function securityHeaders(req, res, next) {
	res.set({
		'X-Content-Type-Options': 'nosniff',
		'X-Frame-Options': 'DENY',
		'Referrer-Policy': 'no-referrer',
		'Cross-Origin-Opener-Policy': 'same-origin',
		'Cross-Origin-Resource-Policy': 'same-origin',
		'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
		'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
	})
	next()
}

module.exports = { basicAuth, requireAjaxHeader, securityHeaders, hostGuard, noStore, safeEqual }

'use strict'

/** Minimal Server-Sent Events hub: pushes connection state, new log entries and change notices to dashboards. */
class EventHub {
	constructor() {
		this.clients = new Set()
		this.heartbeat = setInterval(() => {
			for (const res of this.clients) res.write(': ping\n\n')
		}, 25_000)
		this.heartbeat.unref()
	}

	handle(req, res) {
		res.set({
			'Content-Type': 'text/event-stream',
			'Cache-Control': 'no-cache, no-transform',
			Connection: 'keep-alive',
			'X-Accel-Buffering': 'no'
		})
		res.flushHeaders()
		res.write('retry: 3000\n\n')
		this.clients.add(res)
		if (this.onConnect) this.onConnect((event, data) => this._send(res, event, data))
		req.on('close', () => this.clients.delete(res))
	}

	_send(res, event, data) {
		res.write(`event: ${event}\ndata: ${JSON.stringify(data ?? null)}\n\n`)
	}

	broadcast(event, data) {
		for (const res of this.clients) this._send(res, event, data)
	}

	close() {
		clearInterval(this.heartbeat)
		for (const res of this.clients) res.end()
		this.clients.clear()
	}
}

module.exports = { EventHub }

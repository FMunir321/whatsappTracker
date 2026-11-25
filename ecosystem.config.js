// PM2 process file — run with:  pm2 start ecosystem.config.js
module.exports = {
	apps: [
		{
			name: 'wa-forwarder',
			script: 'src/index.js',
			node_args: '--disable-warning=ExperimentalWarning',
			cwd: __dirname,
			// Only ONE instance may ever run: two processes on the same WhatsApp session kick each other out.
			instances: 1,
			exec_mode: 'fork',
			autorestart: true,
			max_restarts: 20,
			restart_delay: 5000,
			max_memory_restart: '700M',
			kill_timeout: 12000,
			env: { NODE_ENV: 'production' }
		}
	]
}

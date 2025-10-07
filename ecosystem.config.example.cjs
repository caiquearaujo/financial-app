module.exports = {
	apps: [
		{
			args: 'run start',
			autorestart: true,
			env_production: {
				NODE_ENV: 'production',
			},
			exec_mode: 'cluster',
			instances: 0,
			max_memory_restart: '128M',
			name: 'financial-app',
			script: 'npm',
			watch: false,
		},
	],
};

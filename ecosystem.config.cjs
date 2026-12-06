// PM2 process file: keeps Gainboard running and restarts it after crashes or reboots.
//   pm2 start ecosystem.config.cjs && pm2 save && pm2 startup
module.exports = {
  apps: [{
    name: 'gainboard',
    script: 'server/server.js',
    cwd: __dirname,
    instances: 1,            // SQLite: keep this at 1
    max_memory_restart: '300M',
    env: { NODE_ENV: 'production' },
  }],
};

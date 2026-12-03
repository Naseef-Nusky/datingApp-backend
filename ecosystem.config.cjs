/**
 * Production PM2 — one app is enough.
 * Website reads the same .env and auto-starts a MOBILE_DB_* worker on MOBILE_PORT (default 5002).
 * CRM "mobile DB" uses /__crm_mobile → that worker.
 *
 *   cd /var/www/backend
 *   pm2 delete datingapp-backend datingapp-backend-mobile 2>/dev/null
 *   pm2 start ecosystem.config.cjs
 *   pm2 save
 *
 * Require in .env: MOBILE_DB_HOST, MOBILE_DB_*, MOBILE_PORT=5002
 */
module.exports = {
  apps: [
    {
      name: 'datingapp-backend',
      script: 'server.js',
      instances: 1,
      exec_mode: 'fork',
      env: {
        NODE_ENV: 'production',
      },
    },
  ],
};

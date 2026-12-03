/**
 * Production PM2: website (DB_*) + mobile (MOBILE_DB_*).
 *
 *   pm2 start ecosystem.config.cjs
 *   pm2 save
 *
 * Nginx only needs to point at the website port (default 5000).
 * CRM "mobile DB" uses https://api…/__crm_mobile → proxied to mobile worker.
 * RN "separate" mode proxies /api/mobile to the mobile worker.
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
    {
      name: 'datingapp-backend-mobile',
      script: 'server.js',
      instances: 1,
      exec_mode: 'fork',
      env: {
        NODE_ENV: 'production',
        MOBILE_DB_ENV: '1',
        // Bound on localhost only via website /__crm_mobile + /api/mobile proxy.
        // Override with MOBILE_PORT in .env if needed (server remaps PORT).
        MOBILE_PORT: '5002',
      },
    },
  ],
};

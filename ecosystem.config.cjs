/**
 * Production = local: website (DB_*) + mobile (MOBILE_DB_*) from the same datingApp-backend/.env
 *
 *   cd /var/www/backend
 *   pm2 delete datingapp-backend datingapp-backend-mobile 2>/dev/null
 *   pm2 start ecosystem.config.cjs
 *   pm2 save
 *   pm2 logs datingapp-backend
 *
 * Expect logs:
 *   [WEBSITE] 🚀 Server is running on 0.0.0.0:5000
 *   [MOBILE]  ✅ MOBILE PostgreSQL connected (MOBILE_DB_*)
 *   [MOBILE]  🚀 Server is running on 0.0.0.0:5002
 */
module.exports = {
  apps: [
    {
      name: 'datingapp-backend',
      script: 'scripts/startBoth.js',
      instances: 1,
      exec_mode: 'fork',
      env: {
        NODE_ENV: 'production',
        // startBoth already runs the mobile child; allow spawn as fallback if it dies
        AUTO_SPAWN_MOBILE: '1',
      },
    },
  ],
};

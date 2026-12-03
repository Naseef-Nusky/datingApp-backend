import { createProxyMiddleware } from 'http-proxy-middleware';
import { readMobileDbMode } from './mobileDbEnv.js';

function mobileTarget() {
  const port = process.env.MOBILE_PORT || '5002';
  return `http://127.0.0.1:${port}`;
}

/**
 * Website process only: route CRM + (optional) RN traffic to the mobile worker
 * that is always connected to MOBILE_DB_*. No public second port required.
 */
export function mountInternalMobileProxies(app) {
  if (process.env.MOBILE_DB_ENV === '1') return;

  const target = mobileTarget();

  // CRM → mobile DB (same public API host, path prefix only)
  app.use(
    '/__crm_mobile',
    createProxyMiddleware({
      target,
      changeOrigin: true,
      pathRewrite: { '^/__crm_mobile': '' },
      ws: true,
      on: {
        error(err, _req, res) {
          console.error('[proxy __crm_mobile]', err.message);
          if (res && !res.headersSent) {
            res.writeHead(502, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                message:
                  'Mobile DB API is not running on this server. Restart the website API so it can auto-start the mobile worker (needs MOBILE_DB_HOST + MOBILE_PORT in .env), or run: pm2 start ecosystem.config.cjs',
              })
            );
          }
        },
      },
    })
  );

  // RN /api/mobile → mobile DB only when mode is "separate"
  const mobileApiProxy = createProxyMiddleware({
    target,
    changeOrigin: true,
    ws: false,
    on: {
      error(err, _req, res) {
        console.error('[proxy /api/mobile → mobile DB]', err.message);
        if (res && !res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              message:
                'Mobile DB API is not running. Start datingapp-backend-mobile (MOBILE_DB_ENV=1).',
            })
          );
        }
      },
    },
  });

  app.use('/api/mobile', (req, res, next) => {
    if (readMobileDbMode() !== 'separate') return next();
    return mobileApiProxy(req, res, next);
  });

  console.log(
    `[proxy] CRM mobile DB via /__crm_mobile → ${target}; RN /api/mobile proxied when mode=separate`
  );
}

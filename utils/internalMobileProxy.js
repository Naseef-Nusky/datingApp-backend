import { createProxyMiddleware } from 'http-proxy-middleware';
import { readMobileDbMode } from './mobileDbEnv.js';
import { ensureMobileWorker, isMobileWorkerUp } from './ensureMobileWorker.js';

function mobileTarget() {
  const port = process.env.MOBILE_PORT || '5002';
  return `http://127.0.0.1:${port}`;
}

async function ensureThenProxy(proxy, req, res, next) {
  if (!(await isMobileWorkerUp())) {
    try {
      await ensureMobileWorker({ force: true });
    } catch (err) {
      console.error('[proxy] ensureMobileWorker failed:', err.message);
    }
  }
  if (!(await isMobileWorkerUp())) {
    if (!res.headersSent) {
      res.status(502).json({
        message:
          'Mobile DB worker failed to start. On the server check: MOBILE_DB_HOST, MOBILE_PORT=5002, ca-certificate.crt, and pm2 logs. Prefer: pm2 start ecosystem.config.cjs (runs startBoth like local).',
      });
    }
    return;
  }
  return proxy(req, res, next);
}

/**
 * Website process only: route CRM + (optional) RN traffic to the mobile worker
 * that is always connected to MOBILE_DB_*.
 */
export function mountInternalMobileProxies(app) {
  if (process.env.MOBILE_DB_ENV === '1') return;

  const target = mobileTarget();

  const crmProxy = createProxyMiddleware({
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
                'Mobile DB worker is not reachable. Restart with: pm2 start ecosystem.config.cjs (startBoth). Check MOBILE_DB_* in .env.',
            })
          );
        }
      },
    },
  });

  app.use('/__crm_mobile', (req, res, next) => {
    ensureThenProxy(crmProxy, req, res, next);
  });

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
              message: 'Mobile DB worker is not reachable for /api/mobile.',
            })
          );
        }
      },
    },
  });

  app.use('/api/mobile', (req, res, next) => {
    if (readMobileDbMode() !== 'separate') return next();
    return ensureThenProxy(mobileApiProxy, req, res, next);
  });

  app.get('/api/health/mobile-worker', async (_req, res) => {
    // Cold start: try to spawn before reporting down (CRM RN mode switch depends on this)
    if (!(await isMobileWorkerUp())) {
      try {
        await ensureMobileWorker({ force: true });
      } catch (err) {
        console.error('[proxy] wake on health failed:', err.message);
      }
    }
    const up = await isMobileWorkerUp();
    const port = process.env.MOBILE_PORT || '5002';
    res.status(up ? 200 : 503).json({
      mobileWorker: up ? 'up' : 'down',
      target: mobileTarget(),
      mode: readMobileDbMode(),
      mobilePort: port,
      hint: up
        ? undefined
        : 'Start with: pm2 start ecosystem.config.cjs (startBoth). Check MOBILE_DB_* and that nothing else binds MOBILE_PORT.',
    });
  });

  console.log(
    `[proxy] CRM mobile DB via /__crm_mobile → ${target}; RN /api/mobile proxied when mode=separate`
  );
}

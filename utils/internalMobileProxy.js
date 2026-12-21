import { createProxyMiddleware } from 'http-proxy-middleware';
import { readMobileDbMode } from './mobileDbEnv.js';
import { ensureMobileWorker, isMobileWorkerUp } from './ensureMobileWorker.js';

function mobilePort() {
  return String(process.env.MOBILE_PORT || '5002');
}

function websitePort() {
  return String(process.env.PORT || '5001');
}

function mobileTarget() {
  return `http://127.0.0.1:${mobilePort()}`;
}

/**
 * Express `app.use('/api/mobile', …)` strips the mount prefix before the proxy
 * sees the request (`/api/mobile/auth/…` → `/auth/…`). The mobile worker mounts
 * routes under `/api/mobile`, so restore the prefix when forwarding.
 */
function restoreMobileApiPath(pathname) {
  const path = String(pathname || '/');
  if (path.startsWith('/api/mobile')) return path;
  if (path === '/') return '/api/mobile/';
  return `/api/mobile${path.startsWith('/') ? path : `/${path}`}`;
}

function mobileWorkerMisconfiguredSamePort() {
  return mobilePort() === websitePort();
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
    if (mobileWorkerMisconfiguredSamePort()) {
      return res.status(502).json({
        message:
          'MOBILE_PORT must not equal the website PORT. Set MOBILE_PORT=5002 and run the mobile worker (startBoth / pm2 ecosystem).',
      });
    }
    ensureThenProxy(crmProxy, req, res, next);
  });

  const mobileApiProxy = createProxyMiddleware({
    target,
    changeOrigin: true,
    ws: false,
    // req.url is already stripped by Express mount; put /api/mobile back for the worker.
    pathRewrite: (path) => restoreMobileApiPath(path),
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
    // Same port as website would loop/proxy to itself and 404 as /auth/...
    if (mobileWorkerMisconfiguredSamePort()) {
      console.warn(
        `[proxy] MOBILE_PORT=${mobilePort()} equals website PORT=${websitePort()} — serving /api/mobile locally instead of proxying`
      );
      return next();
    }
    return ensureThenProxy(mobileApiProxy, req, res, next);
  });

  app.get('/api/health/mobile-worker', async (_req, res) => {
    // Cold start: try to spawn before reporting down (CRM RN mode switch depends on this)
    if (!(await isMobileWorkerUp()) && !mobileWorkerMisconfiguredSamePort()) {
      try {
        await ensureMobileWorker({ force: true });
      } catch (err) {
        console.error('[proxy] wake on health failed:', err.message);
      }
    }
    const samePort = mobileWorkerMisconfiguredSamePort();
    const up = samePort ? false : await isMobileWorkerUp();
    const port = mobilePort();
    res.status(up ? 200 : samePort ? 503 : 503).json({
      mobileWorker: up ? 'up' : 'down',
      target: mobileTarget(),
      mode: readMobileDbMode(),
      mobilePort: port,
      websitePort: websitePort(),
      samePortMisconfig: samePort,
      hint: samePort
        ? 'MOBILE_PORT equals website PORT. Set MOBILE_PORT=5002 and start the mobile worker with ecosystem.config.cjs / startBoth.'
        : up
          ? undefined
          : 'Start with: pm2 start ecosystem.config.cjs (startBoth). Check MOBILE_DB_* and that nothing else binds MOBILE_PORT.',
    });
  });

  console.log(
    `[proxy] CRM mobile DB via /__crm_mobile → ${target}; RN /api/mobile proxied when mode=separate`
  );
  if (mobileWorkerMisconfiguredSamePort()) {
    console.warn(
      `[proxy] WARNING: MOBILE_PORT=${mobilePort()} equals website PORT=${websitePort()}. Fix production .env to MOBILE_PORT=5002.`
    );
  }
}

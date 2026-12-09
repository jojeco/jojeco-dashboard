import https from 'https';

// Shared low-level network helper. tcpCheck is used by the failover routes
// (routes/resilience.js) AND by the still-inline host-services health probe in
// server.js, so it lives here as a single shared implementation. Extracted from
// server.js (Phase 4 route split); body byte-identical.

// Resolve true/false for whether a TCP connect to host:port succeeds within
// timeoutMs. Dynamically imports 'net' so this module has no top-level cost.
export async function tcpCheck(host, port, timeoutMs = 3000) {
  const net = await import('net');
  return new Promise(resolve => {
    const sock = new net.default.Socket();
    const done = (ok) => { sock.destroy(); resolve(ok); };
    sock.setTimeout(timeoutMs);
    sock.connect(port, host, () => done(true));
    sock.on('error', () => done(false));
    sock.on('timeout', () => done(false));
  });
}

// Check via HTTP HEAD (no auth, self-signed OK for LAN HTTPS)
export async function httpPing(url, timeoutMs = 4000) {
  const start = Date.now();
  try {
    const parsed = new URL(url);
    const isHttps = parsed.protocol === 'https:';
    let statusCode;
    if (isHttps) {
      statusCode = await new Promise((resolve, reject) => {
        const req = https.request({
          hostname: parsed.hostname,
          port: parseInt(parsed.port) || 443,
          path: parsed.pathname + (parsed.search || ''),
          method: 'HEAD',
          timeout: timeoutMs,
          rejectUnauthorized: false,
        }, res => { res.resume(); resolve(res.statusCode); });
        req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
        req.on('error', reject);
        req.end();
      });
    } else {
      const r = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(timeoutMs) });
      statusCode = r.status;
    }
    // Any HTTP response = service is reachable (401/403/405 all mean it's running)
    const online = statusCode < 500 || statusCode === 501;
    return { online, responseTime: Date.now() - start };
  } catch {
    return { online: false, responseTime: Date.now() - start };
  }
}

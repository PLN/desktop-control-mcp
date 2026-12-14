// Container health (§11.3): GET /healthz of the HTTP transport. In stdio mode there is no listener to
// ask, and the container is healthy while its process runs.
import http from 'node:http';
import https from 'node:https';

const port = process.env.DCM_HTTP_PORT;
if (!port) process.exit(0);
const tls = Boolean(process.env.DCM_HTTP_TLS_CERT_FILE);
const get = tls ? https.get : http.get;
// The certificate names the public host, not loopback: this check only asks the local process.
const req = get({ host: '127.0.0.1', port: Number(port), path: '/healthz', timeout: 4000, ...(tls ? { rejectUnauthorized: false } : {}) }, (res) => {
  let body = '';
  res.setEncoding('utf8');
  res.on('data', (c) => { body += c; });
  res.on('end', () => process.exit(res.statusCode === 200 && body === 'ok' ? 0 : 1));
});
req.on('timeout', () => { req.destroy(); process.exit(1); });
req.on('error', () => process.exit(1));

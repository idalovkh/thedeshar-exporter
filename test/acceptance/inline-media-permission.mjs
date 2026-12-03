import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { readFile, readdir } from 'node:fs/promises';
import { createServer } from 'node:https';
import path from 'node:path';
import { promisify } from 'node:util';

export const mediaUrl = 'https://media.example.org/exporter-test.wav';
export const mediaPattern = `${new URL(mediaUrl).origin}/*`;
// Tiny mono PCM WAV. Preserve the exact bytes in the archive.
export const mediaBytes = Buffer.from('524946462600000057415645666d74201000000001000100401f0000803e00000200100064617461020000000000', 'hex');

// Headless DevTools has no extension permission prompt automation. Only this
// optional fixture origin is simulated, after the production toolbar request.
export const mediaPermissionHook = `
{
  const origin = ${JSON.stringify(mediaPattern)};
  const contains = chrome.permissions.contains.bind(chrome.permissions);
  const state = globalThis.__inlineMediaPermission = {
    requested: [], granted: false, nativeContains: () => contains({ origins: [origin] }),
  };
  chrome.permissions.contains = async options => {
    if (!state.granted || !options.origins?.includes(origin)) return contains(options);
    const remaining = { ...options, origins: options.origins.filter(value => value !== origin) };
    return remaining.origins.length || remaining.permissions?.length ? contains(remaining) : true;
  };
  chrome.permissions.request = async options => {
    state.requested.push(options);
    if (options.origins?.length !== 1 || options.origins[0] !== origin || options.permissions?.length) {
      throw new Error('Unexpected optional permission request: ' + JSON.stringify(options));
    }
    state.granted = true;
    return true;
  };
}
`;

export async function startMediaServer(temporary) {
  const { hostname, pathname } = new URL(mediaUrl);
  const keyFile = path.join(temporary, 'media-key.pem');
  const certificateFile = path.join(temporary, 'media-certificate.pem');
  await promisify(execFile)(process.env.OPENSSL_PATH || 'openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-days', '1', '-subj', `/CN=${hostname}`, '-addext', `subjectAltName=DNS:${hostname}`, '-keyout', keyFile, '-out', certificateFile]);
  const [key, cert] = await Promise.all([readFile(keyFile), readFile(certificateFile)]);
  const spki = new X509Certificate(cert).publicKey.export({ type: 'spki', format: 'der' });
  const certificatePin = createHash('sha256').update(spki).digest('base64');
  const requests = [];
  const server = createServer({ key, cert }, (request, response) => {
    if (request.method !== 'GET' || request.url !== pathname) { response.writeHead(404).end(); return; }
    requests.push(mediaUrl);
    response.writeHead(200, { 'Content-Type': 'audio/wav', 'Access-Control-Allow-Origin': '*', 'Content-Length': mediaBytes.length });
    response.end(mediaBytes);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    requests,
    chromeArgs: [`--host-resolver-rules=MAP ${hostname} 127.0.0.1:${server.address().port}, MAP * ~NOTFOUND`,
      `--ignore-certificate-errors-spki-list=${certificatePin}`],
    close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }),
  };
}

export async function verifyMediaPermission({ output, click, clickable, until, job, worker, toolbar }) {
  assert.equal(await worker('globalThis.__inlineMediaPermission.nativeContains()'), false,
    'Fixture media origin must start ungranted in Chrome');
  await click('inline-exporter-zip');
  const pending = await until(async () => {
    const state = await job();
    if (state?.view.status !== 'permission') return false;
    if (await clickable('inline-exporter-zip')) return false;
    return state;
  }, 'The ZIP action did not wait for media permission');
  assert.equal(await clickable('inline-exporter-available-zip'), false, 'Exporter offered a partial archive without media');
  assert.ok(!(await readdir(output)).some(name => name.endsWith('.zip')), 'An archive was written before granting media access');
  assert.equal(await worker('globalThis.__inlineAcceptanceSaveOptions.length'), 0, 'Chrome was asked to save an archive before granting access');
  assert.deepEqual(await worker('globalThis.__inlineMediaPermission.requested'), []);
  await click('inline-exporter-report');
  await until(async () => {
    const current = await job();
    return current?.kind === 'report' && current.view.status === 'finished' && !current.releasePending;
  }, 'Chrome did not finish saving the report while media access was pending');
  await toolbar();
  await until(() => clickable('inline-exporter-zip'), 'Exporter did not offer ZIP after the exact media grant');
  const requested = await worker('globalThis.__inlineMediaPermission.requested');
  assert.deepEqual(requested.map(value => value.origins), [[mediaPattern]], 'Toolbar requested a different host or broader access');
  return { pending: pending.view, requested };
}

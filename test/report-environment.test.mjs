import test from 'node:test';
import assert from 'node:assert/strict';
import { reportEnvironment } from '../src/lib/report-environment.js';
import { createProblemReport, problemReportForDownload } from '../src/lib/problem-report.js';

test('Edge on Windows is distinguishable from Chrome without exporting its user agent', () => {
  const environment = reportEnvironment({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; private) Chrome/157.0.0.0 Safari/537.36 Edg/157.0.1.2' });
  assert.deepEqual(environment, { browserVersion: 'Edg/157.0.1.2', platform: 'Windows' });
  const report = problemReportForDownload(createProblemReport(environment));
  assert.equal(report.browserVersion, environment.browserVersion);
  assert.equal(report.platform, 'Windows');
  assert.doesNotMatch(JSON.stringify(report), /Mozilla|private|userAgent/);
});

test('environment handles reduced user agents and keeps unsupported platform strings private', () => {
  assert.deepEqual(reportEnvironment({ userAgentData: { platform: 'macOS', brands: [
    { brand: 'Chromium', version: '157' }, { brand: 'Microsoft Edge', version: '157' },
  ] } }), { browserVersion: 'Edg/157', platform: 'macOS' });
  assert.deepEqual(reportEnvironment({ userAgent: 'private', userAgentData: { platform: 'private' } }),
    { browserVersion: 'unknown', platform: 'unknown' });
  assert.doesNotMatch(JSON.stringify(createProblemReport({ platform: 'private' })), /private/);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { createRunJournal, journalReport } from '../src/lib/run-journal.js';
import { bindingBackground } from './exporter-binding-background-fixture.js';

test('a missing panel receiver leaves a connection report even when the panel cannot open', async () => {
  const app = bindingBackground();
  const tab = app.tabs.get(7);
  tab.documentId = 'book-document';
  tab.url += '?secret=private';
  app.chrome.webNavigation = { getFrame: async () => ({ url: tab.url, documentId: tab.documentId }) };
  app.chrome.tabs.sendMessage = async () => { throw Error('private error'); };
  await app.click(7);
  const journal = createRunJournal({ storage: app.chrome.storage.session });
  const [row] = await journal.list();
  assert.equal(row?.kind, 'connection');
  const report = journalReport(await journal.get(row.runId));
  assert.equal(report.status, 'failed');
  assert.equal(report.events.at(-1).reason, 'source_disconnected');
  assert.doesNotMatch(JSON.stringify(report), /private|secret/);
});

test('clicking the toolbar on an unrelated URL does not retain browsing history', async () => {
  const app = bindingBackground();
  app.tabs.get(7).url = 'https://private.example.org/personal';
  await app.click(7);
  assert.deepEqual(await createRunJournal({ storage: app.chrome.storage.session }).list(), []);
});

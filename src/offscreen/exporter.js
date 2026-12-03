import { createOffscreenArchiveJobs } from './archive.js';

const { runtime } = chrome;
const workerUrl = new URL('src/background.js', location.href).href;
const extensionId = location.hostname;
const jobs = createOffscreenArchiveJobs({ send: message => runtime.sendMessage(message) });

runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== extensionId || sender.tab || sender.url && sender.url !== workerUrl) return false;
  switch (message?.type) {
    case 'OFFSCREEN_EXPORT_START': reply(jobs.start(message)); return false;
    case 'OFFSCREEN_EXPORT_CANCEL': reply(jobs.cancel(message.jobId)); return false;
    case 'OFFSCREEN_EXPORT_HAS_JOB': reply({ ok: true, exists: jobs.hasJob(message.jobId) }); return false;
    case 'OFFSCREEN_REPORT_START': reply(jobs.report(message)); return false;
    case 'OFFSCREEN_EXPORT_RELEASE':
      void jobs.release(message.jobId).then(reply, () => reply({ ok: false }));
      return true;
    default: return false;
  }
});

import { createRunJournal, journalReport } from '../lib/run-journal.js';
import { hydrateSourceOrigins } from '../lib/source-origins.js';

const journal = createRunJournal({ storage: chrome.storage.local });
const attempts = document.querySelector('#attempts');
const report = document.querySelector('#report');
const details = document.querySelector('#details');
const notice = document.querySelector('#notice');
const refresh = document.querySelector('#refresh');
const statuses = { running: 'в работе', interrupted: 'прервано', cancelled: 'отменено',
  finished: 'завершено', failed: 'ошибка', error: 'ошибка', permission: 'нужен доступ' };
// Storage remains readable if the worker is busy. A responsive worker may also
// hold the last events in memory after a storage failure.
async function fromWorker(message, key, readDisk) {
  let timer;
  try {
    const reply = await Promise.race([
      chrome.runtime.sendMessage(message),
      new Promise(resolve => { timer = setTimeout(resolve, 900); }),
    ]);
    if (reply?.ok && reply[key] !== undefined) return reply[key];
  } catch {
    // The diagnostic view also works when the service worker cannot start.
  } finally {
    clearTimeout(timer);
  }
  return readDisk();
}

let revision = 0;
let filename = '';

async function readAttempt() {
  const reading = ++revision;
  details.hidden = true;
  report.value = '';
  try {
    const runId = attempts.value;
    const snapshot = await fromWorker({ type: 'DIAGNOSTIC_RUN_REPORT', runId }, 'report',
      async () => journalReport(await journal.get(runId)));
    if (reading !== revision) return;
    if (!snapshot) {
      notice.textContent = 'Запись недоступна. Обновите список попыток.';
      return;
    }
    report.value = JSON.stringify(snapshot, null, 2);
    filename = 'exporter-problem-report-' + runId + '.json';
    history.replaceState(null, '', '#' + runId);
    details.hidden = false;
    notice.textContent = '';
  } catch {
    if (reading === revision) notice.textContent = 'Не удалось прочитать отчёт.';
  }
}

async function load() {
  revision++;
  refresh.disabled = attempts.disabled = true;
  details.hidden = true;
  report.value = '';
  notice.textContent = 'Читаем сохранённые отчёты…';
  try {
    await hydrateSourceOrigins(chrome);
    const rows = await fromWorker({ type: 'DIAGNOSTIC_RUN_LIST' }, 'runs', () => journal.list());
    const requested = location.hash.slice(1);
    attempts.replaceChildren(...rows.map(row => {
      const time = new Date(row.startedAt).toLocaleString('ru-RU');
      const kind = { download: 'Скачивание ZIP', connection: 'Подключение' }[row.kind] || 'Сбор';
      const label = [time, row.book?.title, kind, statuses[row.status]].filter(Boolean).join(' · ');
      return new Option(label, row.runId);
    }));
    attempts.disabled = !rows.length;
    if (!rows.length) notice.textContent = 'Сохранённых попыток пока нет.';
    else if (requested && !rows.some(row => row.runId === requested)) {
      attempts.selectedIndex = -1;
      notice.textContent = 'Эта попытка недоступна. Выберите другую из списка.';
    } else {
      attempts.value = requested || rows[0].runId;
      await readAttempt();
    }
  } catch {
    notice.textContent = 'Не удалось прочитать список попыток.';
  } finally {
    refresh.disabled = false;
  }
}

attempts.addEventListener('change', readAttempt);
refresh.addEventListener('click', load);
document.querySelector('#copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(report.value);
    notice.textContent = 'JSON скопирован.';
  } catch {
    report.focus();
    report.select();
    notice.textContent = 'JSON выделен. Скопируйте его сочетанием клавиш.';
  }
});
document.querySelector('#download').addEventListener('click', () => {
  const link = document.createElement('a');
  const url = URL.createObjectURL(new Blob([report.value], { type: 'application/json' }));
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
});
void load();

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const sourcePath = new URL('../src/capture/inline-exporter.js', import.meta.url);
const flush = () => new Promise(resolve => setImmediate(resolve));
const workspace = 'workspace-a';
const initial = {
  workspaceId: workspace, title: 'AmEF Starter', status: 'ready', canStart: true,
  completedLessons: 0, totalLessons: 4,
};

function makeNode(tag, roots) {
  const listeners = new Map();
  const attrs = new Map();
  return {
    tag, children: [], attrs, textContent: '', hidden: false, disabled: false,
    get isConnected() { return Boolean(this.parent); },
    setAttribute(name, value) { attrs.set(name, value); },
    removeAttribute(name) { attrs.delete(name); },
    append(...nodes) {
      for (const node of nodes) { this.children.push(node); node.parent = this; }
    },
    remove() {
      this.parent?.children.splice(this.parent.children.indexOf(this), 1);
      this.parent = null;
    },
    attachShadow(options) {
      assert.deepEqual({ ...options }, { mode: 'closed' });
      const root = makeNode('shadow', roots);
      roots.set(this, root);
      return root;
    },
    addEventListener(type, callback) { listeners.set(type, callback); },
    focus() {},
    click(isTrusted = true) { return listeners.get('click')?.({ isTrusted }); },
  };
}

async function fixture({ visible = false, state = initial, confirm = true, senderFrame = 0, onRequest } = {}) {
  const roots = new Map();
  const requests = [];
  const confirmations = [];
  const runtimeListeners = [];
  const navigationListeners = new Map();
  const timers = new Map();
  const page = {
    location: new URL('https://progressme.ru/cabinet/teacher/materials/book/856948/content'),
    document: {
      documentElement: makeNode('html', roots),
      visibilityState: 'visible',
      createElement: tag => makeNode(tag, roots),
      createElementNS: (_namespace, tag) => makeNode(tag, roots),
      addEventListener() {},
    },
    CSSStyleSheet: class { replaceSync(text) { this.text = text; } },
    chrome: { runtime: {
      id: 'test-extension',
      onMessage: { addListener(callback) { runtimeListeners.push(callback); } },
      async sendMessage(message) {
        requests.push({ ...message });
        return onRequest?.(message) || { ok: true, visible, state };
      },
    } },
    setTimeout(callback) {
      const id = Symbol();
      timers.set(id, callback);
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    confirm(message) { confirmations.push(message); return confirm; },
    navigation: { addEventListener: (type, listener) => navigationListeners.set(type, listener) },
  };
  page.window = page;
  page.top = senderFrame === 0 ? page : {};
  vm.runInContext(await readFile(sourcePath, 'utf8'), vm.createContext(page));
  await flush();
  const nodesOf = node => node ? [node, ...node.children.flatMap(nodesOf)] : [];
  const root = () => roots.get(page.document.documentElement.children[0]);
  const nodes = () => nodesOf(root());
  return {
    page, requests, confirmations, root, nodes,
    get timerCount() { return timers.size; },
    button(label) { return nodes().find(node => node.tag === 'button' && node.textContent === label); },
    setState(next) { state = next; },
    intercept(fn) { onRequest = fn; },
    navigate(pathname) {
      page.location.pathname = pathname;
      navigationListeners.get('currententrychange')?.();
    },
    async toggle(id = 'test-extension') {
      if (id === 'test-extension') visible = true;
      let reply;
      for (const listener of runtimeListeners) listener({ type: 'INLINE_EXPORT_TOGGLE' }, { id }, response => { reply = { ...response }; });
      await flush();
      return reply;
    },
    async poll() {
      const pending = [...timers.values()];
      timers.clear();
      for (const timer of pending) timer();
      await flush();
    },
  };
}

test('an approved doc toggle opens a fixed shadow panel and can collapse or reopen it without touching the job', async () => {
  const ui = await fixture();
  assert.deepEqual(ui.requests.map(request => request.type), ['INLINE_EXPORT_READY']);
  assert.equal(ui.timerCount, 0);
  assert.equal(ui.root(), undefined);
  await ui.toggle('another-extension');
  assert.equal(ui.root(), undefined);
  assert.deepEqual(await ui.toggle(), { ok: true, visible: true });
  assert.match(ui.root().adoptedStyleSheets[0].text, /position:\s*fixed/);
  assert.equal(ui.page.document.documentElement.children.length, 1);
  assert.ok(ui.button('Собрать книгу'));

  await ui.button('Свернуть').click();
  assert.equal(ui.button('Свернуть').parent.parent.hidden, true);
  assert.equal(ui.button('Экспортёр').hidden, false);
  await ui.toggle();
  assert.equal(ui.button('Свернуть').parent.parent.hidden, false);
  assert.equal(ui.button('Экспортёр').hidden, true);
  assert.ok(ui.requests.every(request => ['INLINE_EXPORT_READY', 'INLINE_EXPORT_STATUS'].includes(request.type)));
});

test('a temporary startup failure can restore the panel and switch to normal polling', async () => {
  let attempts = 0;
  const ui = await fixture({ visible: true, onRequest({ type }) {
    if (type !== 'INLINE_EXPORT_READY') return;
    attempts++;
    if (attempts === 1) throw new Error('document is still loading');
    if (attempts === 2) return { ok: false };
  } });
  assert.equal(ui.root(), undefined);
  assert.equal(ui.timerCount, 1);
  await ui.poll();
  assert.equal(ui.root(), undefined);
  assert.equal(ui.timerCount, 1);
  await ui.poll();
  assert.equal(ui.button('Собрать книгу').hidden, false);

  await ui.poll();
  assert.deepEqual(ui.requests.map(({ type }) => type), [
    'INLINE_EXPORT_READY', 'INLINE_EXPORT_READY', 'INLINE_EXPORT_READY', 'INLINE_EXPORT_STATUS',
  ]);
});

test('startup retries end after persistent failure or the first successful hidden reply', async () => {
  const unavailable = await fixture({ onRequest: () => ({ ok: false }) });
  const ready = await fixture({ onRequest: () => ({ ok: false }) });
  ready.intercept(null);
  await ready.poll();
  assert.equal(ready.requests.length, 2);
  assert.equal(ready.timerCount, 0);
  assert.equal(ready.root(), undefined);

  for (let index = 0; index < 5; index++) await unavailable.poll();
  assert.deepEqual(unavailable.requests.map(({ type }) => type), Array(4).fill('INLINE_EXPORT_READY'));
  assert.equal(unavailable.timerCount, 0);
  assert.equal(unavailable.root(), undefined);
});

test('a new book document restores a visible progress panel from the worker and stops by workspace', async () => {
  const ui = await fixture({ visible: true, state: {
    ...initial, status: 'running', canStart: false, canStop: true, runId: 'current-run', completedLessons: 1, lesson: 'Урок 2', section: 'Задания',
  } });
  assert.ok(ui.nodes().some(node => node.textContent === 'Урок 2 · Задания'));
  const progress = ui.nodes().find(node => node.tag === 'progress');
  assert.equal(progress.value, 1);
  assert.equal(progress.max, 4);
  assert.equal(ui.button('Остановить сбор').hidden, false);
  await ui.button('Остановить сбор').click(false);
  assert.equal(ui.requests.length, 1);
  await ui.button('Остановить сбор').click();
  assert.deepEqual(ui.requests.find(request => request.type === 'INLINE_EXPORT_STOP'), {
    type: 'INLINE_EXPORT_STOP', workspaceId: workspace, runId: 'current-run',
  });
});

test('resuming avoids overwrite confirmation and restarting requires an approved click', async () => {
  const paused = { ...initial, status: 'paused', canResume: true, requiresConfirmation: true };
  const ui = await fixture({ visible: true, state: paused, confirm: false });
  await ui.button('Собрать заново').click();
  assert.equal(ui.confirmations.length, 1);
  assert.ok(ui.requests.every(request => request.type !== 'INLINE_EXPORT_START'));
  await ui.button('Продолжить сбор').click();
  assert.equal(ui.confirmations.length, 1);
  assert.deepEqual(ui.requests.find(request => request.type === 'INLINE_EXPORT_START'), {
    type: 'INLINE_EXPORT_START', workspaceId: workspace, mode: 'resume', confirmReset: false,
  });
  const approved = await fixture({ visible: true, state: paused });
  await approved.button('Собрать заново').click();
  assert.equal(approved.confirmations.length, 1);
  assert.equal(approved.requests.find(request => request.type === 'INLINE_EXPORT_START').confirmReset, true);
});

test('finished jobs can download the ZIP or report in the book tab', async () => {
  const ui = await fixture({ visible: true, state: {
    ...initial, status: 'finished', canStart: false, canExport: true, hasReport: true, completedLessons: 4,
  } });
  assert.equal(ui.button('Открыть в отдельной вкладке')?.id, undefined);
  for (const [label, purpose] of [
    ['Скачать ZIP', 'zip'], ['Скачать отчёт', 'report'],
  ]) {
    await ui.button(label).click();
    await flush();
    assert.deepEqual(ui.requests.filter(request => request.type === 'INLINE_EXPORT_OPEN').at(-1), {
      type: 'INLINE_EXPORT_OPEN', workspaceId: workspace, purpose,
    });
  }
  ui.setState({ ...initial, status: 'running', canStart: false, canExport: true, hasReport: true });
  await ui.poll();
  assert.equal(ui.button('Скачать ZIP').hidden, true);
  assert.equal(ui.button('Скачать отчёт').hidden, true);
  assert.equal(ui.button('Остановить сбор').hidden, true);
});

test('ZIP preparation and saving show progress, accept a trusted cancel, and can be retried', async () => {
  const collected = { ...initial, status: 'finished', canExport: true, hasReport: true, completedLessons: 4 };
  const ui = await fixture({ visible: true, state: collected });
  ui.setState({ ...collected, download: { status: 'preparing', detail: 'Добавляем материалы в ZIP' } });
  await ui.button('Скачать ZIP').click();
  await flush();
  const progress = ui.nodes().find(node => node.id === 'inline-exporter-download-progress');
  assert.equal(progress.hidden, false);
  assert.equal(progress.attrs.has('value'), false);
  assert.ok(ui.nodes().some(node => node.textContent === 'Добавляем материалы в ZIP'));
  assert.equal(ui.button('Скачать ZIP').hidden, true);
  assert.equal(ui.button('Скачать отчёт').hidden, true);
  assert.equal(ui.button('Собрать книгу').hidden, true);

  ui.setState({ ...collected, download: { status: 'saving', title: 'Сохраняем архив', value: 12, max: 48 } });
  await ui.poll();
  assert.equal(progress.value, 12);
  assert.equal(progress.max, 48);
  assert.ok(ui.nodes().some(node => node.textContent === 'Сохраняем архив'));
  await ui.button('Свернуть').click();
  assert.equal(ui.button('ZIP · 25%').hidden, false);
  await ui.button('ZIP · 25%').click();
  const cancel = ui.button('Отменить скачивание');
  assert.equal(cancel.hidden, false);
  await cancel.click(false);
  assert.equal(ui.requests.some(request => request.type === 'INLINE_EXPORT_CANCEL_DOWNLOAD'), false);

  ui.setState({ ...collected, download: { status: 'cancelled' } });
  await cancel.click();
  await flush();
  assert.deepEqual(ui.requests.at(-1), { type: 'INLINE_EXPORT_CANCEL_DOWNLOAD', workspaceId: workspace });
  assert.equal(progress.hidden, true);
  assert.equal(cancel.hidden, true);
  assert.equal(ui.button('Скачать ZIP').hidden, false);
  assert.ok(ui.nodes().some(node => node.textContent === 'Скачивание отменено'));

  for (const [status, caption, detail] of [
    ['finished', 'Архив скачан', 'Сохранено на компьютер'],
    ['error', 'Не удалось скачать архив', 'В папке загрузок закончилось место'],
  ]) {
    ui.setState({ ...collected, download: { status, detail } });
    await ui.poll();
    assert.ok(ui.nodes().some(node => node.textContent === caption));
    assert.ok(ui.nodes().some(node => node.textContent === detail));
    assert.equal(ui.button('Скачать ZIP').hidden, false);
  }
});

test('when file access is required the panel directs the user to Chrome and offers only the report', async () => {
  const ui = await fixture({ visible: true, state: {
    ...initial, status: 'finished', canExport: true, hasReport: true, completedLessons: 4,
    download: { status: 'permission' },
  } });
  assert.ok(ui.nodes().some(node => node.textContent === 'Нужен доступ к файлам'));
  assert.ok(ui.nodes().some(node => /значок экспортёра в панели Chrome/.test(node.textContent)));
  assert.equal(ui.button('Скачать ZIP').hidden, true);
  assert.equal(ui.button('Скачать отчёт').hidden, false);
  assert.ok(!ui.button('Скачать доступные файлы'));
  await ui.button('Скачать отчёт').click();
  await flush();
  assert.deepEqual(ui.requests.at(-1), {
    type: 'INLINE_EXPORT_OPEN', workspaceId: workspace, purpose: 'report',
  });
});

test('granting file access shows the confirmation and enables the full ZIP download', async () => {
  const collected = { ...initial, status: 'finished', canExport: true, completedLessons: 4 };
  const ui = await fixture({ visible: true, state: {
    ...collected, download: { status: 'permission' },
  } });
  ui.setState({ ...collected, download: { status: 'ready', detail: 'Доступ получен. Нажмите «Скачать ZIP».' } });
  await ui.poll();
  assert.ok(ui.nodes().some(node => node.textContent === 'Доступ получен'));
  assert.ok(ui.nodes().some(node => node.textContent.includes('Нажмите «Скачать ZIP»')));
  assert.ok(!ui.button('Скачать доступные файлы'));
  const zip = ui.button('Скачать ZIP');
  assert.equal(zip.hidden, false);
  assert.equal(zip.disabled, false);
  await zip.click();
  await flush();
  assert.deepEqual(ui.requests.at(-1), { type: 'INLINE_EXPORT_OPEN', workspaceId: workspace, purpose: 'zip' });
});

test('a nested frame cannot activate or poll an inline exporter', async () => {
  const ui = await fixture({ visible: true, senderFrame: 1 });
  await ui.toggle();
  assert.equal(ui.root(), undefined);
  assert.deepEqual(ui.requests, []);
});

test('a delayed response from the previous book cannot reactivate old controls after an in-page navigation', async () => {
  const ui = await fixture({ visible: true });
  let finishPreviousStatus;
  ui.intercept(message => {
    if (message.type === 'INLINE_EXPORT_STATUS') return new Promise(resolve => { finishPreviousStatus = resolve; });
  });
  const poll = ui.poll();
  await flush();
  ui.navigate('/cabinet/teacher/materials/book/856947/content');
  assert.equal(ui.button('Собрать книгу').hidden, true);
  finishPreviousStatus({ ok: true, visible: true, state: initial });
  await poll;
  await flush();
  assert.equal(ui.button('Собрать книгу').hidden, true);

  ui.intercept(() => ({ ok: true, visible: false }));
  await ui.poll();
  assert.equal(ui.root(), undefined);
});

test('a stalled collection or active ZIP can open diagnostics without stopping the job', async () => {
  for (const state of [{ ...initial, status: 'running' }, { ...initial, download: { status: 'saving' } }]) {
    const ui = await fixture({ visible: true, state: { ...state, hasDiagnostics: true } });
    const diagnostics = ui.button('Диагностика');
    assert.equal(diagnostics.hidden, false);
    await diagnostics.click();
    await flush();
    assert.deepEqual(ui.requests.at(-1), { type: 'INLINE_EXPORT_OPEN', workspaceId: workspace, purpose: 'diagnostics' });
  }
});

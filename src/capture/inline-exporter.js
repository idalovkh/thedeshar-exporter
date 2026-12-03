/* The inline controller runs in the top document's isolated world. */
(() => {
  'use strict';
  if (window.top !== window || globalThis.__materialExporterInline) return;
  globalThis.__materialExporterInline = true;

  const hostId = 'material-exporter-inline';
  const captions = Object.freeze({
    ready: 'Книга готова к сбору',
    starting: 'Начинаем сбор',
    running: 'Собираем книгу',
    paused: 'Сбор остановлен',
    finished: 'Книга собрана',
    error: 'Сбор остановлен',
    unavailable: 'Книга недоступна',
  });
  const downloadCaptions = Object.freeze({
    permission: 'Нужен доступ к файлам',
    ready: 'Доступ получен',
    preparing: 'Готовим ZIP',
    saving: 'Сохраняем ZIP',
    finished: 'Архив скачан',
    error: 'Не удалось скачать архив',
    cancelled: 'Скачивание отменено',
  });
  const connectionMessage = 'Не удалось подключиться к экспортёру. Обновите вкладку книги.';
  const readyRetryDelays = [150, 450, 1000];
  let panel = null;
  let state = null;
  let visible = false;
  let collapsed = false;
  let timer = null;
  let reading = false;
  let pending = false;
  let revision = 0;
  let connectionError = '';
  let commandError = '';
  let observedPath = location.pathname;
  let observedBookId = bookIdFor(observedPath);

  function bookIdFor(pathname) {
    return pathname.match(/^\/cabinet\/(?:school|teacher)\/materials\/book\/(\d+)\/content\/?$/)?.[1] ||
      pathname.match(/^\/lesson-editor\/book\/(\d+)\/lesson\/\d+(?:\/section(?:\/(?:\d+|for-homework))?)?\/?$/)?.[1];
  }

  function isBookPage() {
    return Boolean(bookIdFor(location.pathname));
  }

  function node(tag, className = '', label = '') {
    const element = document.createElement(tag);
    if (className) element.className = className;
    element.textContent = label;
    return element;
  }

  function setText(element, value) {
    if (element.textContent !== value) element.textContent = value;
  }

  function makeButton(id, label, action, primary = false) {
    const button = node('button', primary ? 'primary' : '', label);
    button.id = `inline-exporter-${id}`;
    button.type = 'button';
    button.addEventListener('click', event => {
      if (event.isTrusted && !button.disabled && !button.hidden) action();
    });
    return button;
  }

  function makeMark() {
    const namespace = 'http://www.w3.org/2000/svg';
    const mark = document.createElementNS(namespace, 'svg');
    mark.setAttribute('class', 'mark');
    mark.setAttribute('viewBox', '0 0 16 16');
    mark.setAttribute('aria-hidden', 'true');
    const book = document.createElementNS(namespace, 'path');
    book.setAttribute('d', 'M5.25 3H12a.75.75 0 0 1 .75.75v7.5H5.25a.75.75 0 0 0 0 1.5h7a.5.5 0 0 1 0 1h-7A2.25 2.25 0 0 1 3 11.5V5.25A2.25 2.25 0 0 1 5.25 3Z');
    book.setAttribute('fill', '#edf3ff');
    const arrow = document.createElementNS(namespace, 'path');
    arrow.setAttribute('d', 'M8 4.75v4.5m-1.75-1.75L8 9.25 9.75 7.5');
    arrow.setAttribute('fill', 'none');
    arrow.setAttribute('stroke', '#193f91');
    arrow.setAttribute('stroke-width', '1.25');
    arrow.setAttribute('stroke-linecap', 'round');
    arrow.setAttribute('stroke-linejoin', 'round');
    mark.append(book, arrow);
    return mark;
  }

  function mount() {
    if (!document.documentElement) return;
    if (panel?.host.isConnected) return;
    const host = node('div');
    host.id = hostId;
    const root = host.attachShadow({ mode: 'closed' });
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(`
      :host {
        all: initial !important;
        position: fixed !important;
        z-index: 2147483647 !important;
        top: 16px !important;
        right: 16px !important;
        color-scheme: dark;
      }
      [hidden] { display: none !important; }
      *, *::before, *::after { box-sizing: border-box; }
      section, button { font: 14px/1.45 system-ui, sans-serif; }
      section {
        width: min(352px, calc(100vw - 32px));
        max-height: calc(100vh - 32px);
        overflow: auto;
        padding: 16px 18px 18px;
        background: #101c30;
        color: #edf3ff;
        border: 1px solid #354c6e;
        border-radius: 16px;
        box-shadow: 0 12px 36px #02071485;
      }
      header { display: flex; align-items: center; gap: 9px; margin-bottom: 14px; }
      .mark { flex: none; width: 28px; height: 28px; border-radius: 8px; background: #2458cb; }
      h2 { flex: 1; min-width: 0; font-size: 16px; line-height: 1.3; margin: 0; overflow-wrap: anywhere; }
      p { margin: 8px 0 0; overflow-wrap: anywhere; }
      .status {
        width: fit-content;
        margin-top: 0;
        padding: 4px 9px;
        border-radius: 7px;
        color: #c9ddff;
        background: #1e3454;
        font-size: 12px;
        font-weight: 650;
      }
      .status[data-tone='success'] { background: #1a3b3a; color: #a9e9c8; }
      .status[data-tone='warning'] { background: #3c3026; color: #f5d59d; }
      .muted { color: #b0c2db; }
      .count { font-size: 12px; font-variant-numeric: tabular-nums; }
      .error { color: #ffb9af; }
      .buttons { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 14px; }
      button {
        min-height: 38px;
        padding: 7px 11px;
        border: 1px solid #405775;
        border-radius: 8px;
        background: #182840;
        color: #edf3ff;
        cursor: pointer;
        font-weight: 650;
      }
      button:hover:not(:disabled) { background: #223954; border-color: #82a8d8; }
      button:disabled { opacity: .65; cursor: default; }
      button:focus-visible { outline: 2px solid #b8d8ff; outline-offset: 2px; }
      .primary { color: #0b1a31; background: #79a8ff; border-color: #79a8ff; }
      .primary:hover:not(:disabled) { background: #9ebfff; border-color: #9ebfff; }
      .collapse { min-height: 32px; padding: 5px 7px; font-size: 12px; }
      .collapsed { box-shadow: 0 4px 18px #0006; font-variant-numeric: tabular-nums; }
      progress { display: block; width: 100%; height: 8px; margin-top: 10px; accent-color: #79a8ff; }
    `);
    root.adoptedStyleSheets = [sheet];

    const surface = node('section');
    surface.setAttribute('aria-label', 'Экспортёр книги');
    const header = node('header');
    const title = node('h2');
    title.tabIndex = -1;
    const collapse = makeButton('collapse', 'Свернуть', () => setCollapsed(true, true));
    collapse.className = 'collapse';
    const expand = makeButton('expand', 'Экспортёр', () => setCollapsed(false, true));
    expand.className = 'collapsed';
    header.append(makeMark(), title, collapse);

    const status = node('p', 'status');
    status.setAttribute('role', 'status');
    const position = node('p', 'muted');
    position.id = 'inline-exporter-location';
    const detail = node('p', 'muted');
    const count = node('p', 'muted count');
    const progress = node('progress');
    progress.id = 'inline-exporter-progress';
    progress.setAttribute('aria-label', 'Прогресс сбора уроков');
    const downloadProgress = node('progress');
    downloadProgress.id = 'inline-exporter-download-progress';
    downloadProgress.setAttribute('aria-label', 'Прогресс скачивания архива');
    const error = node('p', 'error');
    error.setAttribute('role', 'alert');

    const controls = node('div', 'buttons');
    const start = makeButton('start', 'Собрать книгу', () => startCollection('new'), true);
    const resume = makeButton('resume', 'Продолжить сбор', () => startCollection('resume'), true);
    const stop = makeButton('stop', 'Остановить сбор', () => void sendCommand('INLINE_EXPORT_STOP', { runId: state?.runId }));
    const zip = makeButton('zip', 'Скачать ZIP', () => void open('zip'), true);
    const cancelDownload = makeButton('cancel-download', 'Отменить скачивание', () => void sendCommand('INLINE_EXPORT_CANCEL_DOWNLOAD'));
    const report = makeButton('report', 'Скачать отчёт', () => void open('report'));
    const omissions = makeButton('omissions', 'Скачать список пропусков (.txt)', () => void open('omissions'));
    const diagnostics = makeButton('diagnostics', 'Диагностика', () => void open('diagnostics'));
    controls.append(zip, resume, start, stop, cancelDownload, omissions, report, diagnostics);
    surface.append(header, status, position, detail, count, progress, downloadProgress, error, controls);
    root.append(surface, expand);
    panel = { host, surface, title, status, position, detail, count, progress, downloadProgress, error, expand, controls,
      start, resume, stop, zip, cancelDownload, omissions, report, diagnostics };
    document.documentElement.append(host);
  }

  function setCollapsed(next, focus = false) {
    collapsed = next;
    render();
    if (focus && panel) (next ? panel.expand : panel.title).focus({ preventScroll: true });
  }

  function setControl(button, available) {
    button.hidden = !available;
    button.disabled = pending || Boolean(connectionError);
  }

  function isCollecting() {
    return state?.status === 'running' || state?.status === 'starting';
  }

  function isDownloading() {
    return state?.download?.status === 'preparing' || state?.download?.status === 'saving';
  }

  function setProgress(progress, value, max) {
    if (!Number.isFinite(value) || !Number.isFinite(max) || max <= 0) {
      progress.removeAttribute('value');
      return false;
    }
    progress.max = max;
    progress.value = Math.max(0, Math.min(max, value));
    return true;
  }

  function render() {
    if (!visible || !isBookPage()) {
      panel?.host.remove();
      panel = null;
      return;
    }
    mount();
    if (!panel) return;
    panel.surface.hidden = collapsed;
    panel.expand.hidden = !collapsed;
    const active = isCollecting();
    const download = !active && Object.hasOwn(downloadCaptions, state?.download?.status) ? state.download : null;
    const isPermission = download?.status === 'permission';
    const downloading = !active && isDownloading();
    const idle = !active && !downloading;
    const collectionCaption = state && Object.hasOwn(captions, state.status) ? captions[state.status] : captions.unavailable;
    const status = download ? (download.title || downloadCaptions[download.status]) : state ? collectionCaption : 'Подключаем экспортёр';
    const statusKey = download?.status || state?.status;
    const warning = ['permission', 'paused', 'error', 'cancelled', 'unavailable'].includes(statusKey);
    const success = statusKey === 'finished' || download?.status === 'ready';
    setText(panel.title, state?.title || 'Экспортёр книги');
    setText(panel.status, status);
    panel.status.setAttribute('data-tone', warning ? 'warning' : success ? 'success' : 'normal');
    setText(panel.position, [state?.lesson, state?.section].filter(Boolean).join(' · '));
    panel.position.hidden = Boolean(download) || !panel.position.textContent;
    const permissionHint = 'Нажмите значок экспортёра в панели Chrome, чтобы разрешить доступ к файлам.';
    setText(panel.detail, download ? (download.detail || (isPermission ? permissionHint : '')) : state?.detail || '');
    panel.detail.hidden = !panel.detail.textContent;
    setText(panel.error, connectionError || commandError);
    panel.error.hidden = !panel.error.textContent;
    const total = state?.totalLessons;
    const completed = Number.isSafeInteger(state?.completedLessons) ? state.completedLessons : 0;
    const counted = !download && setProgress(panel.progress, completed, Number.isSafeInteger(total) ? total : 0);
    const archiveCounted = downloading && setProgress(panel.downloadProgress, download.value, download.max);
    const percentage = archiveCounted ? `${Math.floor(panel.downloadProgress.value / panel.downloadProgress.max * 100)}%` : '';
    panel.progress.hidden = Boolean(download) || (!active && !counted);
    panel.downloadProgress.hidden = !downloading;
    panel.count.hidden = !counted && !archiveCounted;
    setText(panel.count, counted ? `Уроки: ${panel.progress.value} из ${total}` : percentage);
    const progressSummary = panel.count.textContent ? `. ${panel.count.textContent}` : '';
    panel.expand.setAttribute('aria-label', `Раскрыть экспортёр. ${status}${progressSummary}`);
    let collapsedLabel = 'Экспортёр';
    if (counted && active) collapsedLabel = `Экспортёр · ${panel.progress.value}/${total}`;
    if (downloading) collapsedLabel = percentage ? `ZIP · ${percentage}` : status;
    setText(panel.expand, collapsedLabel);

    setText(panel.start, state?.requiresConfirmation ? 'Собрать заново' : 'Собрать книгу');
    panel.start.className = state?.canExport ? '' : 'primary';
    setControl(panel.start, idle && !isPermission && state?.canStart);
    setControl(panel.resume, idle && !isPermission && state?.canResume);
    setControl(panel.stop, active && state?.canStop);
    setControl(panel.zip, idle && !isPermission && state?.canExport);
    setControl(panel.cancelDownload, downloading);
    setControl(panel.omissions, idle && state?.hasOmissions);
    setControl(panel.report, idle && state?.hasReport);
    setControl(panel.diagnostics, state?.hasDiagnostics && (active || downloading || !state?.hasReport));
    panel.controls.hidden = [panel.start, panel.resume, panel.stop, panel.zip, panel.cancelDownload, panel.omissions, panel.report, panel.diagnostics]
      .every(button => button.hidden);
  }

  function schedule() {
    clearTimeout(timer);
    if (visible && isBookPage() && document.visibilityState !== 'hidden') {
      timer = setTimeout(() => void refresh(), isCollecting() || isDownloading() ? 900 : 3000);
    }
  }

  function apply(response) {
    if (typeof response.visible === 'boolean') visible = response.visible;
    if (response.state) {
      if (state?.workspaceId !== response.state.workspaceId) commandError = '';
      state = response.state;
    }
    connectionError = '';
  }

  async function refresh(type = 'INLINE_EXPORT_STATUS', attempt = 0) {
    if (reading || pending || !isBookPage()) return;
    reading = true;
    const current = revision;
    let accepted = false;
    try {
      const response = await chrome.runtime.sendMessage({ type });
      if (current !== revision) return;
      accepted = Boolean(response?.ok);
      if (accepted) apply(response);
      else if (visible) connectionError = response?.error || connectionMessage;
    } catch {
      if (visible && current === revision) connectionError = connectionMessage;
    } finally {
      reading = false;
      render();
      schedule();
      const delay = readyRetryDelays[attempt];
      if (type === 'INLINE_EXPORT_READY' && !accepted && current === revision && !visible && isBookPage() && delay) {
        timer = setTimeout(() => void refresh(type, attempt + 1), delay);
      }
    }
  }

  function startCollection(mode) {
    const confirmReset = mode === 'new' && Boolean(state?.requiresConfirmation);
    if (confirmReset && !window.confirm('Собрать книгу заново? Текущая копия в расширении будет заменена. Исходная книга не изменится.')) return;
    void sendCommand('INLINE_EXPORT_START', { mode, confirmReset });
  }

  function open(purpose) {
    return sendCommand('INLINE_EXPORT_OPEN', { purpose });
  }

  async function sendCommand(type, payload = {}) {
    if (pending || !visible || !state?.workspaceId) return;
    const bookId = bookIdFor(location.pathname);
    pending = true;
    revision++;
    clearTimeout(timer);
    commandError = '';
    render();
    try {
      const response = await chrome.runtime.sendMessage({ type, workspaceId: state.workspaceId, ...payload });
      if (bookId !== bookIdFor(location.pathname)) return;
      if (response?.ok) apply(response);
      else commandError = response?.error || 'Не удалось выполнить действие.';
    } catch {
      if (bookId === bookIdFor(location.pathname)) connectionError = connectionMessage;
    } finally {
      pending = false;
      render();
      schedule();
    }
  }

  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (message?.type !== 'INLINE_EXPORT_TOGGLE' || sender?.id !== chrome.runtime.id || !isBookPage()) return false;
    revision++;
    visible = true;
    setCollapsed(false, true);
    void refresh();
    respond({ ok: true, visible: true });
    return false;
  });
  document.addEventListener('DOMContentLoaded', render, { once: true });
  document.addEventListener('visibilitychange', () => {
    if (visible && document.visibilityState !== 'hidden') void refresh();
  });
  window.navigation?.addEventListener('currententrychange', () => {
    if (location.pathname === observedPath) return;
    observedPath = location.pathname;
    const bookId = bookIdFor(observedPath);
    if (bookId !== observedBookId) {
      state = null;
      commandError = '';
      observedBookId = bookId;
    }
    if (!visible) return;
    revision++;
    render();
    schedule();
    void refresh();
  });
  if (isBookPage()) void refresh('INLINE_EXPORT_READY');
})();

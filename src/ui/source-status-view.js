import { navigationStopMessage } from '../lib/source-navigation-errors.js';
import { navigationBlockMessage } from '../lib/navigation-block-reasons.js';

const FAILURE_MESSAGES = Object.freeze({
  resume_structure_changed: 'Структура книги изменилась. Сохранённые материалы оставлены. Выберите «Собрать заново», чтобы получить текущую книгу.',
  resume_unavailable: 'Не удалось подтвердить сохранённые разделы этой книги. Выберите «Собрать заново».',
  source_network_error: 'Не удалось загрузить страницу из-за ошибки соединения.',
  source_security_error: 'Браузер или платформа ограничили доступ к странице.',
  source_interrupted: 'Загрузка страницы была прервана.',
  source_left_page: 'В исходной вкладке открылась другая страница. Проверьте доступ к книге.',
  source_changed: 'Исходная страница изменилась во время сбора.',
  source_closed: 'Вкладка с книгой была закрыта.',
  source_unavailable: 'Страница книги недоступна.',
  source_disconnected: 'Не удалось получить ответ от страницы книги.',
  source_timeout: 'Страница книги не ответила вовремя.',
  source_update_required: 'Начните новый сбор книги после обновления расширения и вкладки источника.',
  exporter_binding_mismatch: 'Окно экспортёра потеряло привязку к книге. Откройте книгу и снова нажмите значок exporter.',
  transition_timeout: 'Не удалось дождаться загрузки страницы за 3 минуты.',
  retry_exhausted: 'Не удалось загрузить страницу после трёх попыток.',
  author_data_missing: 'Не удалось получить исходные задания раздела.',
  author_data_incomplete: 'Платформа передала неполный список заданий раздела.',
  section_loading_timeout: 'Платформа не завершила загрузку заданий раздела.',
  section_render_timeout: 'Платформа не показала задания раздела.',
  document_load_timeout: 'Не удалось дождаться загрузки страницы.',
  navigation_timeout: 'Не удалось дождаться открытия нужной страницы.',
  navigation_blocked: 'Экспортёр не смог начать обход уроков и разделов.',
});

export function collectionLoadingDetail(event) {
  if (!event) return '';
  if (event.status === 'retrying') {
    if (event.recovery === 'request') return 'Повторяем загрузку заданий.';
    if (event.recovery === 'reload') return 'Перезагружаем страницу.';
    if (event.recovery === 'replace') return '';
  }
  if (['started', 'waiting', 'retrying'].includes(event.status) &&
    Number.isInteger(event.attempt) && event.attempt >= 2 && event.attempt <= 3) {
    return `Повторная загрузка раздела. Попытка ${event.attempt} из 3.`;
  }
  if (event.status === 'waiting' && event.elapsedMs >= 60000) return 'Страница загружается дольше обычного.';
  return '';
}

function contextTitle(value) {
  return typeof value === 'string' ? value.replace(/(?:https?|wss?):\/\/\S+/gi, '').replace(/[\p{Cc}\p{Cf}]/gu, '')
    .replace(/\s+/g, ' ').trim().slice(0, 500) : '';
}

export function collectionFailureNotice(report) {
  const failure = report?.diagnostics?.failure;
  const lesson = contextTitle(failure?.lessonTitle), section = contextTitle(failure?.sectionTitle);
  const context = [lesson && `Урок «${lesson}»`, section && `раздел «${section}»`].filter(Boolean).join(', ');
  const navigationReason = ['source_left_page', 'source_changed', 'source_unavailable', 'source_update_required', 'document_load_timeout', 'navigation_timeout'].includes(failure?.reason)
    ? navigationStopMessage(failure.navigation) : '';
  const blocker = failure?.reason === 'navigation_blocked' ? navigationBlockMessage(failure.blockedReasonCode) : '';
  const reason = blocker || navigationReason || (Object.hasOwn(FAILURE_MESSAGES, failure?.reason) ? FAILURE_MESSAGES[failure.reason] : 'Не удалось завершить сбор всей книги.');
  return `${context ? `${context}: ` : ''}${reason} Проверьте страницу книги и повторите сбор. Если ошибка повторяется, скачайте отчёт о проблеме и пришлите нам.`;
}

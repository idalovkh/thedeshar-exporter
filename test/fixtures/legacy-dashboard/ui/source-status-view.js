import { navigationStopMessage } from '../../../../src/lib/source-navigation-errors.js';
import { collectionLoadingDetail as inlineLoadingDetail } from '../../../../src/ui/source-status-view.js';

export { collectionFailureNotice } from '../../../../src/ui/source-status-view.js';

export function sourceConnectionView({ sourceStatus, sourceKey, expectedKey, closed, disconnected } = {}) {
  const state = closed ? 'closed' : sourceStatus?.state;
  if (state === 'closed') return { title: 'Связь с книгой потеряна', label: 'Нет связи', mode: 'error',
    description: 'Вкладка с книгой была закрыта. Откройте книгу повторно и нажмите значок exporter.' };
  if (state === 'loading') return { title: 'Книга загружается', label: 'Загрузка', mode: 'collecting',
    description: 'Дождитесь загрузки страницы книги. При медленном соединении это может занять больше времени.' };
  if (sourceKey && expectedKey && sourceKey !== expectedKey) return { title: 'Откройте выбранную книгу', label: 'Другая книга', mode: 'warning',
    description: 'В исходной вкладке открыта другая книга. Для продолжения верните содержание выбранной книги.' };
  if (state === 'network_error') return { title: 'Не удалось загрузить страницу книги', label: 'Ошибка загрузки', mode: 'error',
    description: 'Проверьте соединение и доступность книги, затем повторите сбор. Подробности сохранены в отчёте о проблеме.' };
  if (state === 'security_error') return { title: 'Нет доступа к странице книги', label: 'Доступ ограничен', mode: 'error',
    description: 'Проверьте вход на учебную платформу и сообщение браузера во вкладке книги, затем повторите сбор.' };
  if (state === 'unavailable' && sourceStatus?.navigation?.cause === 'legacy_transition') return {
    title: 'Начните сбор книги заново', label: 'Сбор не завершён', mode: 'warning',
    description: navigationStopMessage(sourceStatus.navigation) };
  if (state === 'source_changed' || state === 'interrupted') return { title: 'Сбор книги остановлен', label: 'Сбор не завершён', mode: 'warning',
    description: navigationStopMessage(sourceStatus?.navigation) || 'Исходная страница изменилась или её загрузка была прервана. Верните содержание выбранной книги и повторите сбор.' };
  if (disconnected) return { title: 'Связь с книгой потеряна', label: 'Нет связи', mode: 'error',
    description: 'Книга не отвечает. Обновите вкладку с книгой и снова нажмите значок exporter.' };
  if (state === 'unavailable' || expectedKey && !sourceKey) return { title: 'Страница книги недоступна', label: 'Нет связи', mode: 'error',
    description: 'Проверьте загрузку и доступ к выбранной книге в исходной вкладке, затем повторите сбор.' };
  return null;
}

export function collectionLoadingDetail(event) {
  return event?.status === 'retrying' && event.recovery === 'replace' ? 'Продолжаем в новой вкладке.' : inlineLoadingDetail(event);
}

export function sourceSetupMessage(code) {
  const messages = {
    source_unsupported: 'На этом сайте не удалось распознать поддерживаемую учебную платформу. Откройте содержание книги и нажмите значок exporter.',
    permission_denied: 'Для подключения книги разрешите exporter доступ к сайту учебной платформы, затем снова нажмите его значок.',
    source_unavailable: 'Не удалось подключиться к странице книги. Дождитесь её загрузки и снова нажмите значок exporter.',
  };
  return Object.hasOwn(messages, code) ? messages[code] : '';
}

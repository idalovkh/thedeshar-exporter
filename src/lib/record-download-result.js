/** Called only after the selected ZIP has been committed and verified. */
export function recordDownloadResult(state, { revision, loaded, missing, originalImages, omissionsSlot }, now = new Date().toISOString()) {
  if (!Number.isSafeInteger(revision) || revision !== (state.exportRevision || 0)) {
    throw Object.assign(new Error('Собранная книга изменилась. Обновите её состояние перед скачиванием.'), { code: 'export_changed' });
  }
  if (![loaded, missing].every(value => Number.isSafeInteger(value) && value >= 0)) throw new Error('Недопустимый результат скачивания.');
  if (originalImages !== undefined && (!Number.isSafeInteger(originalImages) || originalImages < 0 || originalImages > loaded))
    throw new Error('Недопустимое число изображений без сжатия.');
  const downloadResult = { loaded, missing, handedOffAt: now, savedAt: now };
  if (originalImages) downloadResult.originalImages = originalImages;
  if (missing && [1, 2].includes(omissionsSlot)) {
    downloadResult.omissionsSlot = omissionsSlot;
    downloadResult.omissionsRevision = revision + 1;
  }
  return { ...state, updatedAt: now, downloadResult };
}

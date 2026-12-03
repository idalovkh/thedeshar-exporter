import { diagnosticPageUrl } from './navigation-diagnostics.js';
import { redactSensitive } from './security.js';

export function omissionsReportText(files, total, isSourceOrigin) {
  const lines = [`Пропущено ${files.length} из ${total} файлов.`];
  for (const [index, file] of files.entries()) {
    const name = redactSensitive(file.name || file.id).replace(/[\r\n]+/g, ' ');
    const reason = redactSensitive(file.error || 'Не удалось получить файл.').replace(/[\r\n]+/g, ' ');
    lines.push('', `${index + 1}. ${name}`, reason);
    const page = diagnosticPageUrl(file.sourcePage, isSourceOrigin);
    if (page) lines.push(page);
  }
  return lines.join('\r\n') + '\r\n';
}

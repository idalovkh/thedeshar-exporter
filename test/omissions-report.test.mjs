import assert from 'node:assert/strict';
import test from 'node:test';
import { omissionsReportText } from '../src/lib/omissions-report.js';

test('TXT contains every final omission including the last and excludes URL credentials', () => {
  const page = 'https://school.example/lesson-editor/book/1/lesson/2/section/3';
  const files = Array.from({ length: 1000 }, (_, id) => ({ name: `audio-${id}.mp3`, sourcePage: page + '?token=hidden',
    error: 'Файл недоступен.' }));
  const text = omissionsReportText(files, 1002, origin => origin === 'https://school.example');
  assert.match(text, /Пропущено 1000 из 1002 файлов/);
  assert.equal(text.split('Файл недоступен.').length - 1, files.length);
  assert.equal(text.split(page).length - 1, files.length);
  assert.ok(text.includes('1000. audio-999.mp3'));
  assert.ok(!text.includes('hidden'));
});

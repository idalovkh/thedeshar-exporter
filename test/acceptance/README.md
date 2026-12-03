# Браузерные проверки экспортёра

## Продолжение, переходы и дисковый кэш

Следующие сценарии запускают отдельные временные профили Chrome. Сетевые
обращения к источнику и CDN заменены синтетическими данными; обычный профиль
пользователя и сохранённые книги не затрагиваются. Каталог результата должен
быть новым и находиться вне рабочего дерева.

```sh
node test/acceptance/resume-storage-chrome.mjs /private/tmp/exporter-storage-check
```

Этот сценарий полностью закрывает и заново запускает Chrome с тем же тестовым
профилем: данные, даты и ID книги должны сохраниться, а разрешения управления
и привязки к вкладкам — исчезнуть до нового подключения. Он также выполняет
восемь проверок перехода на постоянную область настоящего IndexedDB.

Сценарии `collection-navigation-chrome.mjs`, `stall-recovery-chrome.mjs` и
`exporter-binding-chrome.mjs` проверяют прежнюю версию с отдельной страницей.
Распакуйте установочный ZIP этой версии в каталог с `exporter.html` и передайте
этот каталог вторым аргументом. Для актуальной сборки используйте [проверку
встроенной панели](#сбор-во-встроенной-панели).

```sh
legacy_exporter=$(mktemp -d /private/tmp/exporter-1.1.0.XXXXXX)
unzip -q dist/exporter-1.1.0.zip -d "$legacy_exporter"
node test/acceptance/collection-navigation-chrome.mjs /private/tmp/exporter-resume-check "$legacy_exporter" resume-confirmed
node test/acceptance/collection-navigation-chrome.mjs /private/tmp/exporter-resume-lesson-check "$legacy_exporter" resume-from-lesson
node test/acceptance/collection-navigation-chrome.mjs /private/tmp/exporter-direct-check "$legacy_exporter" confirmed-lessons
node test/acceptance/collection-navigation-chrome.mjs /private/tmp/exporter-fallback-check "$legacy_exporter" confirmed-lessons-fallback
```

`resume-confirmed` останавливает настоящий сбор после первого подтверждённого
раздела, затем нажимает «Продолжить сбор». Источник присылает изменённый первый
раздел: его прежние ответы и дата должны остаться, а следующий раздел —
сохраниться впервые. Сценарии переходов сравнивают два урока с однозначными ID
и без них, включая заключительную проверку оглавления.

`resume-from-lesson` оставляет исходную вкладку на незавершённом втором разделе
после остановки. Кнопка «Продолжить сбор» должна быть видна и доступна без
ручного возврата к содержанию. После нажатия коллектор сам открывает сохранённое
содержание и заканчивает сбор; уже подтверждённые ответы и даты остаются прежними.

Дисковый кэш и память проверяются на macOS сравнением двух установочных ZIP:

```sh
npm run package
node test/acceptance/cache-memory-chrome.mjs /private/tmp/exporter-cache-memory dist/exporter-0.3.44.zip dist/exporter-0.3.45.zip
```

В отчёте отдельно указаны первый экспорт, повторный экспорт и удвоение общего
объёма медиа с 64 до 128 МиБ. Проверяются не более шести загрузок, отсутствие
чтения файла целиком, порции до 1 МиБ, ETag/304, потеря и повреждение кэша,
отказ HTTP, LRU и нехватка квоты. Память — выборочный суммарный RSS процессов
изолированного Chrome; общие страницы могут учитываться несколько раз. Эти
потоковые PDF-подобные данные не проверяют пик нативного декодера изображений.
Кэш добавляет дисковые чтения и записи: на локальном источнике без задержки
сети он может работать медленнее. По этому стенду нельзя обещать ускорение
реального CDN или полного переноса книги.

Для ручной проверки на источнике используйте одну неизменённую контрольную
книгу. Остановите сбор после нескольких разделов, полностью закройте Chrome,
откройте ту же книгу и продолжите сбор. Скачайте архив дважды и проверьте
неизменность заданий и медиа. Ранее сохранённые разделы остаются с исходными
датами; полное обновление выполняет «Собрать заново».

Прямые внутренние запросы пока не включены. До включения необходимо отдельно
подтвердить реальный протокол чтения и сравнить все задания, правильные ответы,
настройки, домашнюю работу и медиа с обычным обходом. Синтетические RPC-фикстуры
такого подтверждения не дают. Не публикуйте тела запросов с авторизацией,
cookies, токенами или подписанными ссылками.

## Проверка сжатия на реальном архиве в Chrome

Требуются Node.js 20+, Python 3.8+ и установленный Chrome с поддержкой
`Extensions.loadUnpacked` в Chrome DevTools Protocol. Стенд устанавливает
обе сборки во временный профиль Chrome. Сетевые обращения к исходной платформе
не нужны: браузер получает из приложенного архива оригинальные записи сбора и
потоки медиа через локальный сервер. Код интерфейса, упаковщик, загрузчик медиа,
манифест, политика CSP и кодировщик взяты из сравниваемых сборок. Адаптер
подменяет ответы учебной платформы, сообщения о захвате и выдачу разрешений.

Из каталога экспортёра:

```sh
CHROME_HEADFUL=1 node test/acceptance/paired-chrome.mjs \
  '/path/to/original-book.zip' dist/exporter-0.3.25.zip \
  dist/exporter-0.3.26.zip /private/tmp/exporter-webp-acceptance
```

На Windows задайте `$env:CHROME_HEADFUL='1'` в PowerShell и используйте
абсолютный путь к новому каталогу вне рабочего дерева для результата.
Запуск этого стенда на Windows в текущей проверке не подтверждён. Если Chrome
или Python установлены в нестандартном месте, задайте `CHROME_PATH` и
`PYTHON_PATH`. На macOS можно запустить команду через `caffeinate -i`.

В каждом из трёх прогонов пары используется свежий профиль; порядок сборок
чередуется. По умолчанию сервер не ограничивает скорость потоков. Чтобы
использовать одинаковый сетевой предел для обеих сборок, задайте
`REPLAY_MIB_PER_SECOND` (суммарная скорость локального сервера). Передача `-`
вместо ZIP новой сборки выполняет один диагностический прогон указанной первой
сборки. `REPLAY_REPEATS=3` повторяет диагностический прогон трижды. Оригинал книги не меняется.

В `report.json` указаны время от нажатия кнопки до готового Blob ZIP, размер,
версия Chrome, SHA-256 и выборочный пик суммарного RSS процессов Chrome
(выборка раз в 750 мс; разделяемые страницы могут учитываться несколько раз).
Сохранение готового Blob в файл проверяется отдельно и не входит в замер
готовности. Первые успешно полученные `baseline.zip` и `candidate.zip` остаются
в каталоге результата для проверки в одноразовых БД и S3. Не публикуйте их:
они содержат книгу. Временные профили и копии входных данных удаляются.

Стенд не проверяет реальный сбор, разрешения сайта или скорость внешнего CDN.
Воспроизведение в macOS не считается проверкой Windows. При сбое сравнения
сохраните текст ошибки и диагностические файлы; не засчитывайте успешный
прогон одной сборки как полную пару. Тестовый флаг
`CHROME_BLOB_FILE_TRANSPORT_BYTES` применяется только для диагностики
Blob storage; такие результаты не проходят приёмку обычного Chrome.

Для независимой проверки пикселей нужен Pillow 11 с WebP. Сравнение использует
RGBA, включая цвета полностью прозрачных пикселей, и SHA-256 остальных медиа:

```sh
python3 test/acceptance/verify-book-archive.py /absolute/original.zip /absolute/candidate.zip
```

Проверка результата импорта в одноразовых PostgreSQL и S3:

```sh
python3 test/acceptance/verify-import.py /absolute/baseline.zip /absolute/candidate.zip /private/tmp/unique-output
```

`--preflight-only` сверяет входные архивы без запуска импортов. Если прежняя
сборка не создала ZIP в Chrome и используется приложенный архив, зафиксируйте
это через `--baseline-origin original-user-archive`.

## Full HD

Для сравнения 0.3.26 и 0.3.27 задайте `REPLAY_FULL_HD=1` и `CHROME_HEADFUL=1`.
Стенд записывает изменение веса ZIP и проверяет прибавку к медиане времени до
60 секунд. Размеры растровых файлов проверяются отдельно.

```sh
node test/acceptance/fullhd-chrome.mjs dist/exporter-0.3.27.zip
python3 test/acceptance/verify-book-archive.py /absolute/baseline.zip /absolute/candidate.zip --full-hd
python3 test/acceptance/verify-import.py /absolute/baseline.zip /absolute/candidate.zip /private/tmp/unique-output --full-hd
```

Для проверки анимаций нужен Pillow 11 с поддержкой AVIF и WebP. Chrome
проверяет кадры, длительность, повторы, прозрачность и ориентацию.

## Проверка переиспользования загрузок

Для сравнения 0.3.28 и 0.3.29 задайте `REPLAY_REUSE=1` и `CHROME_HEADFUL=1`.
Стенд проверяет стабильность результатов в каждой из трёх пар, сокращение
числа запросов и переданных байтов и совпадение размера готового ZIP. Для
сохранённых архивов первой пары он сверяет манифест, порядок и содержимое
записей ZIP. Изменение времени создания архива допускается.

```sh
python3 test/acceptance/verify-book-archive.py /absolute/baseline.zip /absolute/candidate.zip --same-media
```

## Обязательный WebP

Для сравнения 0.3.29 и 0.3.30 задайте `REPLAY_STRICT_WEBP=1` и `CHROME_HEADFUL=1`.
Стенд проверяет одинаковые входные загрузки, отсутствие ошибок и прибавку к
медиане времени до 60 секунд. Вес ZIP и пиковая память записываются в отчёт.

```sh
REPLAY_STRICT_WEBP=1 node test/acceptance/fullhd-chrome.mjs dist/exporter-0.3.30.zip
python3 test/acceptance/verify-book-archive.py /absolute/baseline.zip /absolute/candidate.zip --strict-webp --source /absolute/original-book.zip
python3 test/acceptance/verify-import.py /absolute/baseline.zip /absolute/candidate.zip /private/tmp/unique-output --strict-webp --source /absolute/original-book.zip
```

Верификатор проверяет сигнатуры изображений, размеры, кадры, манифест и
дедупликацию. Браузерные фикстуры дополнительно сверяют пиксели и анимацию.

## Общие файлы в ZIP

Для сравнения 0.3.27 и 0.3.28 задайте `REPLAY_DEDUP=1` и `CHROME_HEADFUL=1`.
Передайте исходную книгу стенду `paired-chrome.mjs`. Он запишет размер ZIP,
время подготовки и пиковый RSS процессов Chrome для каждой пары.

```sh
python3 test/acceptance/verify-book-archive.py /absolute/baseline.zip /absolute/candidate.zip --dedup
python3 test/acceptance/verify-import.py /absolute/baseline.zip /absolute/candidate.zip /private/tmp/unique-output --dedup
```

Проверка сверяет содержимое и метаданные каждой ссылки, порядок манифеста и
уникальность записей ZIP. После импорта сравниваются структура книги и объекты
в тестовых PostgreSQL и MinIO.

## Начальная перезагрузка и восстановление навигации

`collection-navigation-chrome.mjs` устанавливает переданную прежнюю сборку в
отдельный временный профиль Chrome.
Ответы поддерживаемого сайта полностью подменяются фикстурой одной книги,
одного урока и раздела с подтверждённым пустым списком заданий.

Запускайте каждый сценарий с каталогом `$legacy_exporter`, подготовленным выше.

```sh
node test/acceptance/collection-navigation-chrome.mjs /private/tmp/exporter-navigation-race "$legacy_exporter" race
node test/acceptance/collection-navigation-chrome.mjs /private/tmp/exporter-navigation-slow "$legacy_exporter" slow
node test/acceptance/collection-navigation-chrome.mjs /private/tmp/exporter-navigation-network "$legacy_exporter" network
node test/acceptance/collection-navigation-chrome.mjs /private/tmp/exporter-navigation-manual "$legacy_exporter" manual
node test/acceptance/stall-recovery-chrome.mjs /private/tmp/exporter-stall-legacy "$legacy_exporter"
```

В сценарии `race` CDP приостанавливает настоящий обработчик перед собственной
навигацией и вызывает `history.replaceState` старого документа. Само событие
history и последующая перезагрузка создаются Chrome; события менеджера не
подменяются. Сценарий `slow` держит ответ начальной перезагрузки 65 секунд и
проверяет, что после 60 секунд активная загрузка остаётся на первой попытке.
Сценарий `network` прерывает загрузку документа и проверяет автоматическое
восстановление. Сценарий `manual` перезагружает уже подтверждённую страницу,
проверяет остановку, запрет ZIP и скачивание отчёта с реальными document ID.
`stall-recovery-chrome.mjs` проверяет зависание документа и восстановление
сбора в новой вкладке с сохранением контрольных точек и общего срока ожидания.

Результат содержит версию Chrome, SHA-256 проверенных исходников и диагностические
JSON. Проверка не включает выдачу разрешений и запись ZIP с медиа. Для отдельного
браузерного профиля исходники копируются во временный каталог, пользовательские
профили и сохранённые книги не изменяются.

## Двухэтапное открытие урока

Фикстура `lesson-entry-fixture.mjs` повторяет последовательность из отчёта:
`/lesson/18601240/section` → через 305 мс `/section/91646226` в том же документе.
Стенд обходит одну книгу с двумя уроками по три раздела,
возвращается в содержание и сохраняет все шесть подтверждённых разделов.
Фоновое замедление таймеров Chrome отключено только в изолированном стенде,
чтобы браузер не растягивал заданный промежуток до секунды.

```sh
node test/acceptance/collection-navigation-chrome.mjs /private/tmp/exporter-lesson-after "$legacy_exporter" lesson-after
node test/acceptance/collection-navigation-chrome.mjs /private/tmp/exporter-lesson-before "$legacy_exporter" lesson-before
node test/acceptance/collection-navigation-chrome.mjs /private/tmp/exporter-lesson-crossing "$legacy_exporter" lesson-crossing
node test/acceptance/collection-navigation-chrome.mjs /private/tmp/exporter-lesson-crossing-mismatch "$legacy_exporter" lesson-crossing-mismatch
node test/acceptance/collection-navigation-chrome.mjs /private/tmp/exporter-lesson-manual "$legacy_exporter" lesson-manual
```

`lesson-after` получает первый исходный ответ после появления конкретного адреса
и должен завершиться без повторов. `lesson-before` получает ответ только на
промежуточном адресе: его недостаточно для сохранения раздела. После штатного
ожидания допустима одна повторная загрузка каждого первого раздела; новая
страница сама запрашивает свежий ответ. Стенд проверяет подтверждение авторских
данных именно на адресе каждой сохранённой секции и общий счётчик попыток.
`lesson-crossing` начинает чтение двух ответов на промежуточном адресе и
завершает чтение после перехода к конкретному разделу. Ответ с подтверждённым
ID раздела сохраняется один раз, служебный ответ не учитывается как потеря,
а сбор продолжается без повторов.
`lesson-crossing-mismatch` проверяет отказ при несовпадении ID раздела.
Следующий корректный ответ подтверждает раздел, а потеря первого ответа
останавливает сбор и блокирует выгрузку ZIP.
`lesson-manual` после выбора первого раздела переключает источник на другой
раздел и проверяет остановку, запрет ZIP и скачиваемый диагностический отчёт.

Отдельная проверка нативного Navigation API:

```sh
node test/acceptance/collection-navigation-chrome.mjs /private/tmp/exporter-native-navigation "$legacy_exporter" api-probe
```

Она устанавливает обработчик `currententrychange` в изолированном мире расширения,
вызывает `history.pushState` и `replaceState` из MAIN и проверяет, что доверенное
браузерное событие уже обработано до возврата history-вызова. Отчёт содержит
порядок событий, исходные и текущие адреса, включая переход обратно к книге.

## Привязка окна экспортёра

`exporter-binding-chrome.mjs` проверяет исходные background и UI в отдельном
профиле Chrome без разрешения `tabs`, с синтетической книгой вместо запросов
к платформе. Запускайте его в Chrome 148 и актуальном Chrome:

```sh
node test/acceptance/exporter-binding-chrome.mjs /private/tmp/exporter-binding-current "$legacy_exporter"
CHROME_PATH='/absolute/path/to/chrome-148' node test/acceptance/exporter-binding-chrome.mjs /private/tmp/exporter-binding-148 "$legacy_exporter"
```

Каждый запуск требует нового выходного каталога.
Стенд проверяет переход со старого адреса окна, начало сбора при скрытом `tab.url`,
фокусировку владельца через инициализацию второго окна, отмену ожидающей проверки,
отказ старому документу, новый сбор, восстановление после перезапуска worker
и скачиваемый JSON после нарушения привязки. Для управления гонками один вызов
`runtime.getContexts` задерживается на границе браузерного API; исходники
расширения не подменяются. Нативное нажатие значка на панели и медиа-ZIP
в эту проверку не входят. Отчёт содержит версию браузера и SHA-256 проверенных
исходников. Профили пользователя и его материалы не используются.

## Сбор во встроенной панели

Стенд запускает изолированный Chrome с синтетическими книгами. Сравнивает
ширину страницы до и после открытия панели и проверяет сбор в одной вкладке
с перезагрузкой документа. После остановки сбора или перезапуска фонового
процесса проверяет продолжение с контрольной точки. Кнопки панели скачивают
ZIP книги и JSON-отчёт другой книги из той же вкладки. DevTools блокирует
первое скачивание, чтобы проверить сброс прогресса и возможность повтора.
После повтора Chrome сохраняет файлы в выходной каталог без системного диалога.
Стенд проверяет CRC файлов ZIP через Python, содержание двух разделов и закрытие
фонового документа. Отчёт записывает имена, которые расширение передаёт Chrome
для диалога сохранения. Имя файла на диске при запуске через DevTools может
отличаться. После скачивания тест открывает параметры расширения и читает журнал попыток
из отдельной вкладки. Он проверяет причину прерывания, сохранённый номер события
и привязку навигационной команды к запуску. Снимки панели и отчёт прогона остаются в каталоге.

```sh
node test/acceptance/inline-exporter-chrome.mjs /private/tmp/exporter-inline-stop . stop
node test/acceptance/inline-exporter-chrome.mjs /private/tmp/exporter-inline-restart . restart-worker
```

Последний аргумент задаёт локаль веб-контента Chrome и язык HTML книги
раздельно. Стенд сверяет `navigator.language`, локаль `Intl`, заголовок
`Accept-Language` и атрибут `lang`. В английской книге карточка урока содержит
кнопку `Open lesson` без ID и ссылки. Вариант `en-unit` проверяет подписи
`Open a unit` и `Exercises for homework` на кнопках без ссылки. В обоих языках
стенд проверяет раздел домашней работы и его исходное задание в скачанном ZIP.

```sh
node test/acceptance/inline-exporter-chrome.mjs /private/tmp/exporter-en-chrome-en-book . stop en-US/en
node test/acceptance/inline-exporter-chrome.mjs /private/tmp/exporter-en-chrome-en-unit . stop en-US/en-unit
node test/acceptance/inline-exporter-chrome.mjs /private/tmp/exporter-ru-chrome-en-book . stop ru-RU/en
node test/acceptance/inline-exporter-chrome.mjs /private/tmp/exporter-en-chrome-ru-book . stop en-US/ru
```

Стенд задаёт локаль страницы через DevTools. Язык меню Chrome, системный диалог
сохранения и встроенный автоперевод страницы не участвуют в этой проверке.

Вариант `media-permission` использует книгу с WAV на отдельном HTTPS-домене.
Первое нажатие «Скачать ZIP» ожидает доступ к этому домену. Стенд проверяет
отсутствие частичного ZIP, подтверждает запрос только для домена WAV и сверяет
его байты в скачанном архиве. Подтверждение доступа имитируется через
`chrome.permissions` во временной копии расширения. Chrome скачивает WAV с
локального HTTPS-сервера. Стенд использует `openssl` для выпуска тестового
сертификата и доверяет ему только в изолированном профиле.

```sh
node test/acceptance/inline-exporter-chrome.mjs /private/tmp/exporter-inline-media . stop media-permission
```

import assert from 'node:assert/strict';

/** A real collector cancellation/resume, with an edited already-saved source answer. */
export function resumeCollectionFixture(name, { pageLanguage, unitLabels = false, mediaUrl, missingImage = false } = {}) {
  if (name !== 'resume-confirmed') return null;
  const fixtureOrigin = 'https://progressme.ru';
  const fixtureBook = `${fixtureOrigin}/cabinet/school/materials/book/71/content`;
  const section = id => `${fixtureOrigin}/lesson-editor/book/71/lesson/8/section/${id}`;
  const homework = pageLanguage ? section('for-homework') : '';
  const lessonLabel = unitLabels ? 'Open a unit' : pageLanguage === 'en' ? 'Open lesson' : 'Открыть урок';
  const homeworkLabel = pageLanguage === 'en' ? 'For homework' : 'Для домашней работы';
  const homeworkControl = unitLabels ? '<button type="button" class="lesson-viewer-section-right_additional">Exercises for homework</button>'
    : homework ? `<a class="lesson-viewer-section-right_additional" href="${new URL(homework).pathname}">${homeworkLabel}</a>` : '';
  const cardIdentity = pageLanguage === 'en' ? '' : ' data-lesson-id="8"';
  const expectedSections = [
    { id: 9, url: section(9), kind: 'section', answer: 'saved-original-answer' },
    { id: 10, url: section(10), kind: 'section', answer: 'new-section-answer' },
  ];
  if (homework) expectedSections.push({ id: 11, url: homework, kind: 'homework', answer: 'authored-homework-answer' });
  const answer = capture => JSON.parse(capture.data.Value.Items[0].JsonData).correctAnswers[0];
  return {
    fixtureOrigin, fixtureBook, fixtureSection: section(9), expectedSections,
    scenario: { name, resumeCollection: true, resumePhase: 'first', lessonNavigation: 'document' },
    deferJSON(pathname, scenario) { return pathname === '/lessons/qa/author/10' && scenario.resumePhase === 'first'; },
    fixtureHTML() {
      return `<!doctype html>${pageLanguage ? `<html lang="${pageLanguage}">` : ''}<meta charset="utf-8"><title>Resume collection fixture</title><main id="fixture"></main><script>
function render(){
 const route=location.pathname.match(/\\/section\\/(9|10|for-homework)\\/?$/)?.[1];
 const section=route==='for-homework' ? 11 : route ? Number(route) : null;
 document.querySelector('#fixture').innerHTML=section
  ? '<input class="lesson-viewer-header_input" value="Resume lesson"><div class="sections-list">'+[9,10].map(id=>'<div class="sections-list_item '+(section===id?'current':'')+'" data-section-id="'+id+'">Section '+id+'</div>').join('')+'</div><main class="lesson-viewer-layout_main"><div class="vue_exercises_wrapper_loader">Loading</div></main>'
    + ${JSON.stringify(homeworkControl)}
  : '<h1>Resume fixture</h1><ul><li class="unit_li"${cardIdentity}><div class="info"><p>Resume lesson</p></div><button class="open_lesson-desc">${lessonLabel}</button></li></ul>';
 if(!section) document.querySelector('button').onclick=()=>location.assign(${JSON.stringify(section(9))});
 else for(const button of document.querySelectorAll('.sections-list_item')) button.onclick=()=>{
  history.pushState({},'', '/lesson-editor/book/71/lesson/8/section/'+button.dataset.sectionId);render();
 };
 if(section&&${unitLabels}) document.querySelector('.lesson-viewer-section-right_additional').onclick=()=>location.assign(${JSON.stringify(homework)});
 setTimeout(async()=>{
  try {
   if(section&&${Boolean(homework)}) await fetch('/lessons/qa/metadata/8').then(response=>response.json());
   await fetch(section?'/lessons/qa/author/'+section:'/books/qa/groups').then(response=>response.json());
   if(section&&location.pathname.endsWith('/section/'+route)) document.querySelector('.lesson-viewer-layout_main').innerHTML='<div class="exercises-list"><div data-exercise-id="'+(100+section)+'">Source exercise '+section+'</div></div>';
  } catch {}
 },150);
}
render();
</script>`;
    },
    fixtureJSON(pathname, scenario) {
      if (pathname === '/books/qa/groups') return { Class: 'CourseWsController', Method: 'GetBookCourses', IsSuccess: true,
        ProjectName: 'Books', Value: [{ Id: 1, Name: 'Group', CountLesson: 1 }] };
      if (homework && pathname === '/lessons/qa/metadata/8') return { Class: 'LessonWsController', Method: 'GetLessonWithId', IsSuccess: true,
        Value: { Id: 8, Book: { Id: 71 }, Sections: [{ Id: 9 }, { Id: 10 }], HomeworkSection: { Id: 11 } } };
      const id = Number(pathname.match(/^\/lessons\/qa\/author\/(\d+)$/)?.[1]);
      const expected = expectedSections.find(section => section.id === id);
      if (!expected) return null;
      const edited = id === 9 && scenario.resumePhase === 'resuming';
      if (edited) scenario.editedAuthorResponses = (scenario.editedAuthorResponses || 0) + 1;
      return { Class: 'GetExerciseWsController', Method: 'LoadExercises', IsSuccess: true, ProjectName: 'Exercises',
        Value: { SectionId: id, Count: 1, Items: [{ Id: 100 + id, Type: 3, Name: 'Authored exercise',
          ...(mediaUrl && id === 9 ? { Audios: [{ Url: mediaUrl }] } : {}),
          ...(missingImage && id === 10 ? { Type: 28, Text: { Text: '<p>Retained lesson text</p>' } } : {}),
          ...(missingImage && id === 9 ? { Images: [{ Url: new URL('missing-photo.jpg', mediaUrl).href }] } : {}),
          JsonData: JSON.stringify({ correctAnswers: [edited ? 'edited-answer-after-stop' : expected.answer] }) }] } };
    },
    validateFinished(result, scenario) {
      const before = scenario.beforeResume;
      assert.ok(before, 'The interrupted collector checkpoint must be recorded');
      assert.equal(before.collection.resume.confirmed.length, 1);
      assert.equal(before.collection.resume.confirmed[0].url, section(9));
      const previous = before.snapshots.find(snapshot => snapshot.url === section(9));
      const retained = result.snapshots.find(snapshot => snapshot.url === section(9));
      assert.ok(previous && retained);
      assert.equal(retained.capturedAt, previous.capturedAt, 'The saved section must not be recaptured');
      assert.equal(result.snapshots.find(snapshot => snapshot.url === fixtureBook).capturedAt,
        before.snapshots.find(snapshot => snapshot.url === fixtureBook).capturedAt, 'Resume must not clear and rebuild the dataset');
      const savedCaptures = result.captures.filter(capture => capture.pageUrl === section(9) && capture.data?.Value?.SectionId === 9);
      assert.equal(savedCaptures.length, 1);
      assert.equal(answer(savedCaptures[0]), 'saved-original-answer');
      assert.ok(scenario.editedAuthorResponses > 0, 'The source must actually return its edited answer during access revalidation');
      assert.ok(!JSON.stringify(result.captures).includes('edited-answer-after-stop'), 'Fresh readiness data must not replace saved authored definitions');
      assert.equal(answer(result.captures.find(capture => capture.data?.Value?.SectionId === 10)), 'new-section-answer');
      assert.equal(result.collection.resume.confirmed.length, expectedSections.length);
      assert.equal(result.collection.items.filter(item => ['section', 'homework'].includes(item.kind)).length, expectedSections.length);
      assert.ok(result.collection.items.every(item => item.status === 'visited'));
      assert.ok(Date.parse(result.snapshots.find(snapshot => snapshot.url === section(10)).capturedAt) > Date.parse(previous.capturedAt));
    },
  };
}

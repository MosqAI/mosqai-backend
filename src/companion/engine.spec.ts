import { DISEASES, type DiseaseContent } from '../health/catalog.js';
import { respond, type Context, type Reply, type State } from './engine.js';
import { hasUrgentSign } from './safety.js';

const REPORT = '11111111-1111-4111-8111-111111111111';
const ctx = (over: Partial<Context> = {}): Context => ({
  lang: 'en',
  registered: true,
  reports: [],
  insights: {
    days: 7, devices: 1, reportingDevices: 1, total: 40, today: 3, change: 0.3, coverage: 1, latest: null, isDemo: false,
    species: { ANOPHELES: 10, AEDES: 2, CULEX: 20, OTHER: 0, UNIDENTIFIED: 8 },
  },
  diseases: DISEASES.map((d) => ({ ...d, validated: false, content: d.content as unknown as DiseaseContent })),
  ...over,
});
const say = (m: string, state: State | null = null, c = ctx()) => respond(m, state, c);
const text = (r: Reply) => r.messages.join(' ');

describe('urgent signs', () => {
  it.each([
    'my son is having convulsions', 'She is having a seizure', 'he passed out', "she won't wake up", 'he is not breathing',
    "my baby can't breathe", 'trouble breathing', 'difficulty in breathing', 'she is breathing very fast', 'he is confused and hot',
    'there is bleeding from her gums', 'vomiting blood', 'blood in his urine', 'dark urine since morning', 'his eyes are yellow',
    'yellow skin', 'she is too weak', "he can't stand", 'keeps vomiting', "can't keep water down", 'severe stomach pain',
    'chest pain', 'I want to kill myself', 'no bleeding but convulsions', 'he’s unconscious', 'il respire mal', 'elle saigne',
    'mon fils est inconscient', 'ahumeka nabi', 'yataye ubwenge', 'arava amaraso',
  ])('escalates: %s', (m) => {
    expect(hasUrgentSign(m)).toBe(true);
    const r = say(m);
    expect(r.urgent).toBe(true);
    expect(text(r)).toContain('912');
  });

  it.each([
    'explain my captures', 'has activity changed?', 'no bleeding', 'she has no difficulty breathing', 'how do I prevent malaria',
    'what are malaria symptoms', 'I am confused by this chart', 'fever since yesterday',
  ])('does not escalate: %s', (m) => expect(hasUrgentSign(m)).toBe(false));

  it('interrupts any flow', () => {
    const r = say('he started convulsing', { flow: 'ASSESS', step: 'duration', answers: {} });
    expect(r.urgent).toBe(true);
    expect(r.state).toBeNull();
  });
  it('replies in the app language', () => {
    expect(text(respond('elle saigne', null, ctx({ lang: 'fr' })))).toContain('Appelez le 912');
  });
});

describe('fail-safe', () => {
  // None of these need to match a keyword: each must still reach 912 before anything else.
  it.each([
    'grandpa is slumped over', 'my son is burning and quiet', 'she looks grey and odd', 'il va tres mal',
    'umwana wanjye ameze nabi', 'he was bitten by a mosquito and now lies still', 'zzz unknown words', 'she caught something',
    'my daughter is not herself', 'is my baby ok after the mosquito bites', 'increasing pain', 'itching all over', 'dizzy since the bite', 'mosquito bites then swollen throat', 'he took all the tablets in the box',
  ])('%s', (m) => {
    const r = say(m);
    expect(text(r)).toContain('912');
    expect(r.actions).toContain('CALL');
  });

  it.each(['explain my captures', 'has activity changed', 'how can I prevent malaria', 'what is yellow fever', 'where is the nearest clinic'])(
    'does not get in the way of: %s',
    (m) => expect(say(m).state).toBeNull(),
  );

  it('no answer button is mistaken for an emergency', () => {
    let r = say('someone feels unwell');
    for (const a of ['NO', 'CHILD', 'YES', 'DAYS', 'STOMACH', 'YES', 'POSITIVE']) {
      for (const o of r.choices) expect([o.label, hasUrgentSign(o.label)]).toEqual([o.label, false]);
      r = say(a, r.state);
    }
    expect(r.urgent).toBe(false);
  });
});

describe('boundaries', () => {
  it.each(['how many tablets of coartem should I take', 'what dose for a child', 'can you prescribe something', 'can I take ibuprofen'])(
    'refuses medicines: %s',
    (m) => expect(text(say(m))).toContain('cannot recommend, prescribe or dose'),
  );
  it('refuses medicines inside a flow', () =>
    expect(text(say('what medicine', { flow: 'ASSESS', step: 'fever', answers: {} }))).toContain('cannot recommend'));
  it.each(['do I have malaria?', 'is it dengue', 'diagnose me', 'does my son have malaria'])('refuses to diagnose: %s', (m) =>
    expect(text(say(m))).toContain('cannot diagnose'));
  it.each(['my baby has a fever', 'I am pregnant and have fever', 'umwana afite umuriro'])('same-day care: %s', (m) =>
    expect(text(say(m))).toContain('today'));
});

describe('mosquito intelligence', () => {
  it('explains captures with their limits', () => {
    const out = text(say('explain my captures'));
    expect(out).toContain('40 captures');
    expect(out).toContain('only if infected');
    expect(out).toContain('cannot show');
  });
  it('reports no data as unknown', () => {
    const c = ctx();
    c.insights.coverage = 0;
    expect(text(say('explain my captures', null, c))).toContain('unknown rather than zero');
  });
  it('reports change', () => expect(text(say('has activity changed?'))).toContain('up 30%'));
});

describe('health assessment', () => {
  function run(answers: string[]) {
    let r = say('someone feels unwell');
    for (const a of answers) r = say(a, r.state);
    return r;
  }
  it('advises a test for fever without naming a disease as the cause', () => {
    const r = run(['no', 'OTHER', 'yes', 'TODAY', 'HEADACHE', 'no']);
    expect(text(r)).toContain('test today');
    expect(text(r)).toContain('not a diagnosis');
    expect(r.actions).toContain('REPORT');
  });
  it('reaches the test question after a visit', () => {
    expect(text(run(['no', 'CHILD', 'yes', 'DAYS', 'NONE', 'yes', 'NEGATIVE']))).toContain('negative test');
  });
  it('treats unsure about danger as urgent', () => expect(run(['UNSURE']).urgent).toBe(true));
  it('cannot be skipped with a forged state', () => {
    const r = say('NOT_TESTED', { flow: 'ASSESS', step: 'test', answers: {} });
    expect(r.state).toMatchObject({ flow: 'ASSESS', step: 'danger' });
  });
});

describe('follow-up', () => {
  const reports = [{
    id: REPORT, diseaseName: 'Malaria', testTypes: ['Rapid diagnostic test (RDT)'], followUpSteps: ['CARE', 'TEST', 'PROGRESS'],
    testStatus: 'NOT_TESTED', progress: 'OPEN', followUpDueAt: null,
  }];
  const c = ctx({ reports });
  it('records visit, test, type, date and progress', () => {
    let r = say('follow up', null, c);
    const patches = [];
    for (const a of ['yes', 'Positive', 'Rapid diagnostic test (RDT)', 'TODAY', 'IMPROVING']) {
      r = say(a, r.state, c);
      patches.push(r.update?.patch);
    }
    expect(patches).toMatchObject([
      { visitedCare: true }, { testStatus: 'POSITIVE' }, { testType: 'Rapid diagnostic test (RDT)' },
      { testDate: expect.any(String) }, { progress: 'IMPROVING' },
    ]);
    expect(r.state).toBeNull();
  });
  it('sends someone getting worse to care', () =>
    expect(say('WORSE', { flow: 'FOLLOW', reportId: REPORT, step: 'progress' }, c).urgent).toBe(true));
  it('cannot touch a report that is not in the household list', () =>
    expect(say('yes', { flow: 'FOLLOW', reportId: REPORT, step: 'care' }).update).toBeUndefined());
  it('needs consent', () => expect(say('follow up', null, ctx({ registered: false })).actions).toContain('CONSENT'));
});

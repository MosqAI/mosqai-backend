// The AI Health Companion's conversation engine: deterministic and grounded only in
// the household's own data and the disease catalogue. It is not a generative model,
// so it cannot invent a diagnosis, dose or statistic. Pure: no storage, no network.
import { z } from 'zod';
import { plausibleDate } from '../health/rules.js';
import { addDays, isoDay, kigaliDay } from '../common/kigali.js';
import { hasUrgentSign, mentionsPerson, needsCareToday, normalise, URGENT_REPLY } from './safety.js';

export const ASSESS_STEPS = ['danger', 'who', 'fever', 'duration', 'other', 'care', 'test'] as const;
export const FOLLOW_STEPS = ['care', 'test', 'testType', 'testDate', 'progress'] as const;

export const stateSchema = z.discriminatedUnion('flow', [
  z.strictObject({
    flow: z.literal('ASSESS'),
    step: z.enum(ASSESS_STEPS),
    answers: z.partialRecord(z.enum(ASSESS_STEPS), z.string().max(40)),
  }),
  z.strictObject({ flow: z.literal('FOLLOW'), reportId: z.uuid(), step: z.enum(FOLLOW_STEPS) }),
]);
export type State = z.infer<typeof stateSchema>;

export interface Context {
  lang: 'en' | 'fr' | 'rw';
  insights: {
    days: number;
    devices: number;
    reportingDevices: number;
    total: number;
    today: number | null;
    change: number | null;
    coverage: number;
    species: { ANOPHELES: number; AEDES: number; CULEX: number; OTHER: number; UNIDENTIFIED: number };
    latest: { capturedAt: Date; deviceId: string } | null;
    isDemo: boolean;
  };
  diseases: {
    code: string;
    name: string;
    validated: boolean;
    sourceTitle: string;
    sourceUrl: string;
    vectorNote: string;
    content: { summary: string; symptoms: string[]; urgentSigns: string[]; prevention: string[]; care: string };
  }[];
  reports: {
    id: string;
    diseaseName: string;
    testTypes: string[];
    followUpSteps: string[];
    testStatus: string;
    progress: string;
    followUpDueAt: Date | null;
  }[];
  registered: boolean;
}

export type Action = 'CALL' | 'CARE' | 'REPORT' | 'CHECK_IN' | 'CONSENT' | 'INSIGHTS' | 'DISEASES' | 'DEVICES';
export interface Choice {
  id: string;
  label: string;
}
export interface Reply {
  messages: string[];
  urgent: boolean;
  choices: Choice[];
  actions: Action[];
  state: State | null;
  sources: { title: string; url: string }[];
  /** A change to one of the household's own reports, applied by the caller. */
  update?: { reportId: string; patch: Record<string, unknown> };
}

const reply = (messages: string[], extra: Partial<Reply> = {}): Reply => ({
  messages,
  urgent: false,
  choices: [],
  actions: [],
  state: null,
  sources: [],
  ...extra,
});

const c = (id: string, label: string): Choice => ({ id, label });
const YES_NO = [c('YES', 'Yes'), c('NO', 'No')];
const MENU = [
  c('explain my captures', 'Explain my captures'),
  c('has activity changed', 'Has activity changed?'),
  c('start health assessment', 'Someone feels unwell'),
  c('follow up', 'Update a health report'),
  c('how can I prevent malaria', 'Prevent malaria'),
];

const ASSESS: Record<(typeof ASSESS_STEPS)[number], { text: string; choices: Choice[] }> = {
  danger: {
    text: 'First, does the person have any of these: difficulty breathing, confusion or hard to wake, convulsions, abnormal bleeding, dark or bloody urine, yellow eyes or skin, extreme weakness, or repeated vomiting?',
    choices: [...YES_NO, c('UNSURE', 'Not sure')],
  },
  who: {
    text: 'Who is unwell?',
    choices: [
      c('CHILD', 'A child under 5'),
      c('PREGNANT', 'A pregnant person'),
      c('CONDITION', 'Someone with HIV or a long-term illness'),
      c('OTHER', 'Someone else'),
    ],
  },
  fever: { text: 'Do they have a fever, or have they had one in the last two days?', choices: YES_NO },
  duration: {
    text: 'How long have they felt unwell?',
    choices: [c('TODAY', 'Since today'), c('DAYS', '2 to 6 days'), c('WEEK', 'A week or more')],
  },
  other: {
    text: 'What else are they feeling?',
    choices: [
      c('HEADACHE', 'Chills or headache'),
      c('JOINTS', 'Joint pain or rash'),
      c('STOMACH', 'Nausea, vomiting or diarrhoea'),
      c('NONE', 'None of these'),
    ],
  },
  care: { text: 'Have they seen a health worker about this?', choices: YES_NO },
  test: {
    text: 'Were they tested, and what was the result?',
    choices: [
      c('NOT_TESTED', 'Not tested'),
      c('AWAITING', 'Waiting for the result'),
      c('POSITIVE', 'Positive'),
      c('NEGATIVE', 'Negative'),
    ],
  },
};

function urgent(ctx: Context): Reply {
  return reply([URGENT_REPLY[ctx.lang]], { urgent: true, actions: ['CALL', 'CARE'] });
}

function askAssess(step: (typeof ASSESS_STEPS)[number], answers: Record<string, string>, lead: string[] = []): Reply {
  return reply([...lead, ASSESS[step].text], {
    choices: ASSESS[step].choices,
    state: { flow: 'ASSESS', step, answers },
  });
}

/**
 * The fail-safe. The keyword screen will miss phrasings, so a message about a
 * person, or one that was not understood, always gets 912 and the danger question.
 */
function safetyFirst(lead: string[]): Reply {
  return {
    ...askAssess('danger', {}, [
      ...lead,
      'If someone is seriously ill, getting worse or you are worried, call 912 or go to a health facility now.',
    ]),
    actions: ['CALL', 'CARE'],
  };
}

function assessmentResult(a: Record<string, string>): Reply {
  const atRisk = a.who !== 'OTHER';
  const out: string[] = [];
  if (a.test === 'POSITIVE')
    out.push('Follow the instructions of the health worker who gave the result, and go back at once if anything gets worse.');
  else if (a.test === 'NEGATIVE')
    out.push('A negative test does not explain every illness. Go back to a health worker if symptoms continue or get worse.');
  else if (a.fever === 'YES')
    out.push('Get a malaria test today at a health facility or from a community health worker. Fever has many causes, and only a health professional with a test can tell which.');
  else if (a.duration === 'WEEK' || atRisk) out.push('See a health worker today.');
  else out.push('See a health worker if this continues, gets worse or a fever starts.');

  if (atRisk) out.push('This person is in a group at higher risk of severe illness, so do not delay care.');
  if (a.other === 'JOINTS') out.push('Mention the joint pain or rash, and ask before taking any pain reliever, because some increase bleeding risk.');
  out.push('Call 912 or go to care immediately if a danger sign appears. This was not a diagnosis, and nothing from this conversation was saved.');
  out.push('If you agree, you can save it as a health report so I can follow up with you.');
  return reply(out, { actions: ['CARE', 'REPORT', 'CALL'] });
}

/** A button id, its label or a plain yes/no in three languages. */
function pick(message: string, choices: Choice[]) {
  const m = normalise(message).replace(/[.!]+$/, '');
  const exact = choices.find((o) => normalise(o.id) === m || normalise(o.label) === m);
  if (exact) return exact.id;
  const has = (id: string) => choices.some((o) => o.id === id);
  if (has('YES') && /^(y|yes|yeah|yep|oui|yego)$/.test(m)) return 'YES';
  if (has('NO') && /^(n|no|nope|non|oya)$/.test(m)) return 'NO';
  return null;
}

function assessStep(message: string, state: Extract<State, { flow: 'ASSESS' }>, ctx: Context): Reply {
  const answer = pick(message, ASSESS[state.step].choices);
  const answers: Record<string, string> = { ...state.answers } as Record<string, string>;
  if (!answer) return askAssess(state.step, answers, ['Please choose one of the answers, or say "stop" to leave. If the person is seriously ill, call 912 or go to care now.']);
  answers[state.step] = answer;
  // Unsure about a danger sign is handled as a danger sign.
  if (state.step === 'danger' && answer !== 'NO') return urgent(ctx);
  // The state comes from the client, so the result is only given when every answer is there.
  const next =
    state.step === 'care' && answer === 'NO'
      ? undefined
      : ASSESS_STEPS.slice(ASSESS_STEPS.indexOf(state.step) + 1)[0];
  if (next) return askAssess(next, answers);
  if (answers.danger !== 'NO' || !answers.who) return askAssess('danger', {});
  return assessmentResult(answers);
}

type FollowReport = Context['reports'][number];

function askFollow(r: FollowReport, step: (typeof FOLLOW_STEPS)[number], lead: string[] = []): Reply {
  const questions = {
    care: [`About your ${r.diseaseName} report: did the person visit a health worker?`, YES_NO],
    test: ['Was a test done? What was the result?', ASSESS.test.choices],
    testType: ['Which test was it?', [...r.testTypes.map((t) => c(t, t)), c('UNKNOWN', "I don't know")]],
    testDate: [
      'When was the test? Choose one, or type the date as YYYY-MM-DD.',
      [c('TODAY', 'Today'), c('YESTERDAY', 'Yesterday'), c('UNKNOWN', "I don't know")],
    ],
    progress: [
      'How is the person now?',
      [c('WORSE', 'Worse'), c('OPEN', 'About the same'), c('IMPROVING', 'Getting better'), c('RECOVERED', 'Recovered')],
    ],
  } as const;
  const [question, choices] = questions[step];
  return reply([...lead, question], { choices: [...choices], state: { flow: 'FOLLOW', reportId: r.id, step } });
}

function followSteps(r: FollowReport) {
  return FOLLOW_STEPS.filter((s) =>
    s === 'care'
      ? r.followUpSteps.includes('CARE')
      : s === 'progress'
        ? r.followUpSteps.includes('PROGRESS')
        : r.followUpSteps.includes('TEST'),
  );
}

function followStep(message: string, state: Extract<State, { flow: 'FOLLOW' }>, ctx: Context, now: Date): Reply {
  const r = ctx.reports.find((x) => x.id === state.reportId);
  if (!r) return reply(['I could not find that report any more.'], { choices: MENU });
  const asked = askFollow(r, state.step);
  let answer = pick(message, asked.choices);
  if (state.step === 'testDate') {
    if (answer === 'TODAY') answer = isoDay(kigaliDay(now));
    else if (answer === 'YESTERDAY') answer = isoDay(addDays(kigaliDay(now), -1));
    else if (!answer && plausibleDate(message.trim(), now)) answer = message.trim();
  }
  if (!answer) return askFollow(r, state.step, ['Please choose one of the answers, or say "stop" to leave. If the person is seriously ill, call 912 or go to care now.']);

  const unknown = answer === 'UNKNOWN';
  const patch: Record<string, unknown> = {
    care: { visitedCare: answer === 'YES' },
    test: { testStatus: answer },
    testType: { testType: unknown ? null : answer },
    testDate: { testDate: unknown ? null : answer },
    progress: { progress: answer === 'WORSE' ? 'OPEN' : answer },
  }[state.step];
  const update = { reportId: r.id, patch };

  if (state.step === 'progress' && answer === 'WORSE')
    return reply(['Saved. Getting worse needs a health professional now. Call 912 if there is any danger sign or you cannot travel safely.'], {
      urgent: true,
      actions: ['CALL', 'CARE'],
      update,
    });

  let next = followSteps(r).slice(followSteps(r).indexOf(state.step) + 1);
  // Type and date only matter when there is a result.
  if (state.step === 'test' && answer !== 'POSITIVE' && answer !== 'NEGATIVE')
    next = next.filter((s) => s !== 'testType' && s !== 'testDate');
  const lead = state.step === 'care' && answer === 'NO' ? ['Please see a health worker, especially if there is a fever.'] : [];
  if (next[0]) return { ...askFollow(r, next[0], lead), update };
  return reply(
    [...lead, 'Thank you, your report is updated and I will remind you when the next follow-up is due. Follow your health worker’s advice and return to care if things get worse.'],
    { choices: MENU, update },
  );
}

function startFollowUp(ctx: Context): Reply {
  if (!ctx.registered)
    return reply(['To record and follow up health reports, I first need your consent to store them.'], { actions: ['CONSENT'] });
  const open = ctx.reports
    .filter((r) => r.progress !== 'RECOVERED' && r.progress !== 'CLOSED')
    .sort((a, b) => (a.followUpDueAt?.getTime() ?? Infinity) - (b.followUpDueAt?.getTime() ?? Infinity));
  if (!open.length)
    return reply(['You have no open health reports. You can add one if someone is unwell or has been diagnosed.'], {
      actions: ['REPORT'],
    });
  return askFollow(open[0], followSteps(open[0])[0] ?? 'progress');
}

const SPECIES = { ANOPHELES: 'Anopheles', AEDES: 'Aedes', CULEX: 'Culex', OTHER: 'other insects', UNIDENTIFIED: 'species not identified' } as const;
const LIMITS =
  'A capture shows what one trap caught. It cannot show that a mosquito was infected, that anyone has a disease, or how many mosquitoes are in the area. Days without data are unknown, not zero.';
const TRAP_TIP =
  'Keep your MosqAI Shield trap switched on from 18:00 to 06:00, when evening and night activity is usually highest.';

function explainCaptures(ctx: Context): Reply {
  const i = ctx.insights;
  if (!i.devices) return reply(['You have not linked a trap yet, so I have no captures to explain.'], { actions: ['DEVICES'] });
  const out: string[] = [];
  if (i.isDemo) out.push('Note: your linked trap data includes demonstration data.');
  if (i.coverage === 0)
    out.push(`Your traps have not reported in the last ${i.days} full days, so activity is unknown rather than zero.`);
  else {
    const parts = (Object.keys(SPECIES) as (keyof typeof SPECIES)[])
      .filter((k) => i.species[k] > 0)
      .map((k) => `${i.species[k]} ${SPECIES[k]}`);
    out.push(`In the last ${i.days} full days your traps recorded ${i.total} captures${parts.length ? `: ${parts.join(', ')}` : ''}.`);
  }
  if (i.today !== null) out.push(`So far today: ${i.today}. Today is not finished, so do not compare it with a full day.`);
  if (i.species.ANOPHELES) out.push('Some Anopheles species can transmit malaria, but only if infected. These counts cannot tell you that.');
  if (i.species.AEDES) out.push('Some Aedes species can transmit dengue, chikungunya or yellow fever, but only if infected.');
  if (i.species.UNIDENTIFIED) out.push('Some captures were counted without identifying the type, so I make no species claims about those.');
  out.push(LIMITS);
  return reply(out, { actions: ['INSIGHTS'], choices: MENU.slice(1) });
}

function explainChange(ctx: Context): Reply {
  const i = ctx.insights;
  if (!i.devices) return explainCaptures(ctx);
  const out: string[] = [];
  if (i.change === null) out.push('There is not enough reported data in both periods to say whether activity changed.');
  else if (Math.abs(i.change) < 0.15)
    out.push(`Captures per reporting trap-day are about the same as the previous ${i.days} days.`);
  else
    out.push(`Captures per reporting trap-day are ${i.change > 0 ? 'up' : 'down'} ${Math.round(Math.abs(i.change) * 100)}% on the previous ${i.days} days.`);
  if (i.coverage < 0.8 && i.change !== null) out.push('Some days are missing, so treat that change with care.');
  if (i.reportingDevices < i.devices) out.push('At least one trap is not reporting. Check that it has power and a connection.');
  out.push(`Weather, placement and power can all change captures. ${TRAP_TIP}`);
  return reply(out, { actions: ['INSIGHTS'], choices: MENU.slice(2) });
}

function findDisease(message: string, ctx: Context) {
  return ctx.diseases.find((d) => message.includes(normalise(d.name)) || message.includes(d.code));
}

function diseaseInfo(d: Context['diseases'][number], topic: 'ABOUT' | 'SYMPTOMS' | 'PREVENTION'): Reply {
  const out =
    topic === 'PREVENTION'
      ? [`To lower the risk of ${d.name.toLowerCase()}: ${d.content.prevention.join('; ')}.`, `${TRAP_TIP} A trap does not replace these measures.`]
      : topic === 'SYMPTOMS'
        ? [
            `Common ${d.name.toLowerCase()} symptoms: ${d.content.symptoms.join(', ')}. Other illnesses cause the same symptoms.`,
            `Get care immediately for: ${d.content.urgentSigns.join(', ')}. Call 912 in an emergency.`,
            d.content.care,
          ]
        : [d.content.summary, d.vectorNote, d.content.care];
  if (!d.validated) out.push('This summary follows the linked source but has not yet been reviewed by a health professional.');
  return reply(out, { sources: [{ title: d.sourceTitle, url: d.sourceUrl }], actions: ['DISEASES', 'CARE'] });
}

export function respond(message: string, state: State | null, ctx: Context, now = new Date()): Reply {
  const out = answerMessage(message, state, ctx, now);
  // Whatever the answer, calling for help stays one tap away.
  return out.actions.includes('CALL') ? out : { ...out, actions: [...out.actions, 'CALL'] };
}

function answerMessage(message: string, state: State | null, ctx: Context, now: Date): Reply {
  if (hasUrgentSign(message)) return urgent(ctx);

  const m = normalise(message);
  if (needsCareToday(message))
    return safetyFirst([
      'Fever in a young child, during pregnancy or with HIV needs care and a test today. Please do not wait.',
    ]);
  if (/^(stop|cancel|quit|exit|arreter|hagarara)$/.test(m)) return reply(['Okay. What would you like to do?'], { choices: MENU });

  // Never advise on medicines, even in the middle of a flow.
  if (
    /\b(dose|dosage|mg|tablets?|pills?|medicines?|medication|antimalarials?|antibiotics?|paracetamol|ibuprofen|aspirin|coartem|artemether|quinine|prescri\w*|medicaments?|imiti)\b/.test(m)
  )
    return reply(
      ['I cannot recommend, prescribe or dose medicines. A health worker or pharmacist can, after checking the person and any test result. Do not use someone else’s or leftover treatment.', 'If too much or the wrong medicine was taken, call 912 now.'],
      { actions: ['CARE', 'CALL'] },
    );
  if (/diagnos(e|is) me|\b(do|does|could|have|has) (i|he|she|they|my \w+)( \w+)? (have|has|got|caught) |is (it|this) (malaria|dengue|chikungunya|yellow fever)/.test(m))
    return safetyFirst([
      'I cannot diagnose, and symptoms or captures cannot confirm a disease. Only a health professional with a test can. I can help you decide how quickly to seek care.',
    ]);

  if (state) {
    // A clear new question leaves the flow; anything else answers it.
    if (!message.trim().endsWith('?') && !MENU.some((o) => normalise(o.id) === m))
      return state.flow === 'ASSESS' ? assessStep(message, state, ctx) : followStep(message, state, ctx, now);
  }

  const disease = findDisease(m, ctx);
  // A catalogue question such as "what are malaria symptoms" mentions bodies but nobody ill.
  const asksAbout = disease !== undefined && /^(what (is|are)|explain|tell me about) /.test(m);
  const asksPrevention = /^how (can|do|should) (i|we) (prevent|protect|avoid)/.test(m);
  if (!asksAbout && !asksPrevention && m !== 'someone feels unwell' && mentionsPerson(message) && !/confused (by|about) (this|the|my)/.test(m))
    return safetyFirst(['I cannot diagnose, but I can help you decide how quickly to get care.']);
  const aboutCaptures = /captur|caught|catch|trap|mosquito|moustique|umubu|imibu|species|anopheles|aedes|culex/.test(m);

  if (/follow.?up|update (a |my )?(health )?report|test result|got tested|been tested|went to (the )?(clinic|hospital|doctor)|suivi/.test(m))
    return startFollowUp(ctx);
  if (/prevent|protect|avoid|prevention|eviter|kwirinda/.test(m)) {
    const d = disease ?? ctx.diseases[0];
    return d ? diseaseInfo(d, 'PREVENTION') : reply([TRAP_TIP]);
  }
  if (/chang|trend|increas|decreas|more than|less than|going (up|down)|tendance/.test(m)) return explainChange(ctx);
  if (/limit|accura|reliab|mean|infected|prove/.test(m) && aboutCaptures) return reply([LIMITS], { actions: ['INSIGHTS'] });
  if (disease && /symptom|sign|symptome|ibimenyetso/.test(m)) return diseaseInfo(disease, 'SYMPTOMS');
  if (
    /assessment|unwell|\bsick\b|\bill\b|feel(s|ing)? (bad|hot|weak|awful)|fever|chills|headache|vomit|nausea|diarr|joint pain|\brash\b|body aches|symptom|malade|fievre|frissons|mal de tete|ndarwaye|ararwaye|umuriro|umutwe/.test(m) &&
    !(disease && /^(what|tell|explain|about)/.test(m))
  )
    return safetyFirst(['I am sorry someone is unwell. I will ask a few short questions. I cannot diagnose.']);
  if (disease) return diseaseInfo(disease, 'ABOUT');
  if (aboutCaptures) return explainCaptures(ctx);
  if (/clinic|hospital|facility|facilities|health (centre|center|worker)|doctor|nearby|hopital|ivuriro|muganga/.test(m))
    return reply(['Care Connect lists verified facilities and can open a map search near your area. In an emergency call 912.'], {
      actions: ['CARE', 'CALL'],
    });
  if (/check.?in|remind/.test(m))
    return ctx.registered
      ? reply(['A check-in takes under a minute, once a week.'], { actions: ['CHECK_IN'] })
      : reply(['Check-ins need your consent first.'], { actions: ['CONSENT'] });
  if (/\breport/.test(m)) return reply(['You can save a suspected illness, a diagnosis or a test result.'], { actions: ['REPORT'] });

  if (/^(hi|hello|hey|muraho|bonjour|help|menu|thanks?|thank you|ok|okay)\b.{0,12}$/.test(m))
    return reply(
      ['I can explain your trap captures, guide you when someone feels unwell, share sourced disease information and follow up on your reports. If someone is seriously ill, call 912 or go to a health facility now.'],
      { choices: MENU, actions: ['CALL'] },
    );
  // Not understood: it could be an emergency in words this does not know.
  const safe = safetyFirst(['I did not fully understand that.']);
  return { ...safe, choices: [...safe.choices, c('stop', 'It is not about illness')] };
}

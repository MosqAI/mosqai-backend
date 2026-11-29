// Starting disease catalogue. Rows are created when missing and never overwritten,
// so edits made through the API survive deploys. The wording paraphrases the linked
// WHO fact sheets; `reviewedBy` stays empty until a health professional signs it off.
import type { Prisma, PrismaClient } from '../generated/prisma/client.js';

export interface DiseaseContent {
  summary: string;
  symptoms: string[];
  urgentSigns: string[];
  prevention: string[];
  care: string;
}

const WHO = 'https://www.who.int/news-room/fact-sheets/detail';
const VIRAL = {
  category: 'Viral',
  support: 'AWARENESS',
  status: 'ACTIVE',
  vectors: ['AEDES'],
  reportBases: ['SYMPTOMS', 'PROVIDER', 'TEST'],
  followUpDays: [2, 7],
  followUpSteps: ['CARE', 'TEST', 'PROGRESS'],
} satisfies Partial<Prisma.DiseaseCreateManyInput>;

export const DISEASES: (Prisma.DiseaseCreateManyInput & { content: object })[] = [
  {
    code: 'malaria',
    name: 'Malaria',
    category: 'Parasitic',
    status: 'ACTIVE',
    support: 'FULL',
    sortOrder: 1,
    vectors: ['ANOPHELES'],
    vectorNote:
      'Only some Anopheles species transmit malaria, and only when infected. A trap cannot tell whether a mosquito is infected.',
    testTypes: ['Rapid diagnostic test (RDT)', 'Microscopy (blood smear)'],
    reportBases: ['SYMPTOMS', 'PROVIDER', 'TEST'],
    checkInQuestion: 'Has anyone had fever, chills or a headache, or been told they may have malaria?',
    followUpDays: [1, 3, 7],
    followUpSteps: ['CARE', 'TEST', 'PROGRESS'],
    content: {
      summary:
        'Malaria is a life-threatening disease caused by a parasite and spread by some mosquitoes. It is preventable and curable, and does not spread from person to person.',
      symptoms: ['Fever', 'Chills', 'Headache'],
      urgentSigns: [
        'Extreme tiredness',
        'Confusion or reduced consciousness',
        'Repeated convulsions',
        'Difficulty breathing',
        'Dark or bloody urine',
        'Yellow eyes or skin',
        'Abnormal bleeding',
      ],
      prevention: [
        'Sleep under a mosquito net where malaria is present',
        'Use repellent containing DEET, IR3535 or icaridin after dusk',
        'Wear protective clothing',
        'Use window screens',
        'Ask a health worker about preventive medicines and vaccines for those eligible',
      ],
      care: 'Get tested early at a health facility or by a community health worker. Infants, children under 5, pregnant women and people with HIV are at higher risk of severe illness.',
    },
    sourceTitle: 'WHO malaria fact sheet, 4 December 2025',
    sourceUrl: `${WHO}/malaria`,
  },
  {
    ...VIRAL,
    code: 'dengue',
    name: 'Dengue',
    sortOrder: 2,
    vectorNote: 'Some Aedes species transmit dengue, and only when infected. A capture is not evidence of dengue.',
    testTypes: ['NS1 antigen test', 'PCR', 'Antibody test'],
    checkInQuestion: 'Has anyone had high fever with body aches or a rash, or been told they may have dengue?',
    content: {
      summary:
        'Dengue is a viral infection spread by mosquitoes that bite mainly during the day. Many infections have no symptoms; some become severe.',
      symptoms: ['High fever', 'Headache', 'Body aches', 'Nausea', 'Rash'],
      urgentSigns: [
        'Severe belly pain',
        'Persistent vomiting',
        'Rapid breathing',
        'Bleeding gums or nose',
        'Blood in vomit or stool',
        'Pale, cold skin',
        'Restlessness',
      ],
      prevention: [
        'Cover skin with clothing during the day',
        'Use repellent and window screens',
        'Empty, clean and cover water containers every week',
      ],
      care: 'See a health worker. Severe signs often appear after the fever goes down. Ask before taking any medicine, because some pain relievers increase the risk of bleeding.',
    },
    sourceTitle: 'WHO dengue and severe dengue fact sheet',
    sourceUrl: `${WHO}/dengue-and-severe-dengue`,
  },
  {
    ...VIRAL,
    code: 'chikungunya',
    name: 'Chikungunya',
    sortOrder: 3,
    vectorNote: 'Some Aedes species transmit chikungunya, and only when infected. A capture is not evidence of it.',
    testTypes: ['PCR', 'Antibody test'],
    checkInQuestion: 'Has anyone had sudden fever with severe joint pain, or been told they may have chikungunya?',
    content: {
      summary:
        'Chikungunya is a viral disease spread by infected mosquitoes. Joint pain can last for weeks or months. It is easily confused with dengue.',
      symptoms: ['Sudden fever', 'Severe joint pain', 'Muscle pain', 'Headache', 'Rash', 'Nausea'],
      urgentSigns: ['Difficulty breathing', 'Confusion', 'Abnormal bleeding', 'A newborn or frail person with fever'],
      prevention: [
        'Use repellent and protective clothing',
        'Use nets and screens',
        'Remove standing water',
        'Avoid mosquito bites in the first week of illness to limit spread',
      ],
      care: 'See a health worker, who can rule out dengue. Ask before taking any pain reliever.',
    },
    sourceTitle: 'WHO chikungunya fact sheet',
    sourceUrl: `${WHO}/chikungunya`,
  },
  {
    ...VIRAL,
    code: 'yellow-fever',
    name: 'Yellow fever',
    sortOrder: 4,
    vectorNote:
      'Some Aedes and Haemagogus species transmit yellow fever, and only when infected. A capture is not evidence of it.',
    testTypes: ['RT-PCR', 'Antibody test (ELISA or PRNT)'],
    checkInQuestion: 'Has anyone had fever with yellow skin or eyes, or been told they may have yellow fever?',
    content: {
      summary:
        'Yellow fever is a viral disease spread mainly by day-biting mosquitoes. A single vaccine dose gives lifelong protection.',
      symptoms: ['Fever', 'Headache', 'Body aches', 'Nausea', 'Vomiting', 'Weakness'],
      urgentSigns: ['High fever that comes back', 'Yellow eyes or skin', 'Bleeding', 'Persistent vomiting', 'Signs of shock'],
      prevention: [
        'Ask a health worker whether vaccination is right for you',
        'Remove standing water',
        'Wear protective clothing and use repellent',
      ],
      care: 'See a health worker promptly. Yellow skin or eyes is a sign of severe disease and needs hospital care.',
    },
    sourceTitle: 'WHO yellow fever fact sheet, 20 October 2025',
    sourceUrl: `${WHO}/yellow-fever`,
  },
];

export async function ensureDiseases(prisma: Pick<PrismaClient, 'disease'>) {
  await prisma.disease.createMany({ data: DISEASES, skipDuplicates: true });
}

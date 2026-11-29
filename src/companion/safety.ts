// Runs on every message before anything else. It errs towards sending people to care.
// It is a keyword screen and will miss phrasings, so it is never the only safeguard:
// the app always shows 912, and every assessment opens by asking about danger signs.

/** Lower case, no accents, plain apostrophes. */
export const normalise = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/[’‘`]/g, "'")
    .replace(/\s+/g, ' ')
    .trim();

// Matched against normalised text with apostrophes removed ("can't" becomes "cant").
const CANT = "(not|no longer|cant|cannot|can not|wont|will not|isnt|is not|doesnt|does not|didnt|couldnt|could not|unable to|refus(es|ing|ed)( to)?|stopped|hardly|barely|hard to|difficult to|struggl(es|ing) to)";
const URGENT: RegExp[] = [
  // Convulsions
  /\bc[oa]n?v[ul]{1,3}[stc]|\bkonvul|\bs(ei|ie|e|i)(z|s)ures?\b|\bseiz(ing|ed)\b|\bfitting\b(?! (the|a|it))|\b(a|having|had|has|have) fits?\b(?! (of|in|on))|epilep|shaking (uncontroll|violently|badly|all over)|jerking|twitching|body (is |has )?(gone |going )?(stiff|rigid)/,
  // Consciousness
  /\bun ?con[sc]|\bnot (fully )?con(s|c|sc)i?ous|pass(ed|ing|es) out|black(ed|ing) out|collaps|\bfaint|unrespons|not respon|letharg|\blimp\b|floppy|coma\b|delir|hallucinat|talking (nonsense|strange)|not making (any )?sense|confusion|disorient|doesnt (know|recogni[sz]e) (me|us|where|who)/,
  /\bconfused\b(?! (by|about|with) (this|the|these|my|that) (chart|graph|app|data|number|report|result|trap|capture|count))/,
  new RegExp(`\\b${CANT} (be |to )?(wak|breath|brething|respond|stay(ing)? awake|stand|sit|walk|drink|swallow|feed|breast ?feed|suck|eat(ing)? or drink|mov(e|ing)\\b|keep (anything|water|fluids|food|it) down|urinat|pass(ing)? urine|pee(ing)?\\b)`),
  /too sleepy|(very|extremely|unusually|so) (sleepy|drowsy)|drows|hard(ly)? (to wake|waking)|difficult to wake/,
  // Breathing
  /breathless|out of breath|short(ness)? of breath|short of breath|gasp|wheez|suffocat|choking|\bno breath|(trouble|difficulty|difficulties|struggl\w*|problems?|hard|hard time|laboured|labored) (with |to |in )?(breath|brething)|(fast|rapid|heavy|noisy|shallow|laboured|labored) breath|breath(ing|es|e)? (is |very |really |so |too |has become )*(fast|heav|bad|hard|difficult|quick|rapid|strange|noisy|slow)|chest (pain|hurts|is tight|indrawing)|pain in (the |his |her |my |their )?chest/,
  // Colour and circulation
  /blue (lips|face|fingers|skin|tongue)|(lips|face|skin|fingers|tongue) (are |is |turn(ed|ing) |went |going )?(blue|grey|gray)|pale (and )?cold|cold,? (and )?(pale|clammy)|clammy|cold (skin|hands and feet)|no pulse|in shock/,
  // Bleeding and urine
  /bleed|haemorrhag|hemorrhag|losing (a lot of )?blood|(blood|bloody)( \w+){0,2} (urine|pee|stool|poo|vomit|nose|gums|mouth)|(vomit\w*|coughing|coughs?|spitting|throw\w* up|threw up|puking|peeing|passing) (up )?blood|blood (in|from|when)|bloody (urine|stool|diarr)/,
  /(dark|black|red|brown|cola)( colou?red)? (urine|pee|stools?|poo)|(urine|pee|stools?|poo) (is |are |looks |look |turned |has turned )?(very )?(dark|black|red|brown|like (coca|coke|cola|tea|blood))|no (urine|pee)\b/,
  // Jaundice
  /jaundi|yellow(ish|ing|ed)? (eyes|skin|eyeballs)|(eyes?|skin|eyeballs) (\w+ ){0,3}yellow/,
  // Severe vomiting and pain
  /(keeps?|constant(ly)?|repeated(ly)?|persistent(ly)?|nonstop|non stop) (on )?(vomit|throw\w* up|puk)|(vomit\w*|throw\w* up) (everything|constantly|repeatedly|all the time|non ?stop)|(severe|very bad|terrible|unbearable|extreme|intense|worst) (belly|stomach|abdominal|tummy|chest|head|headache)|stiff neck|sunken eyes/,
  // Said outright
  /\bdying\b|\bemergency\b|\bambulance\b|\burgen(ce|t)\b|going to die|life threatening|not feeding|stopped feeding|overdose|poison|(took|taken|swallowed|ate|drank) (all|too many|too much|the whole)|throat (is )?(swollen|swelling|closing)|swollen (throat|tongue)|snake ?bite/,
  /suicid|kill (myself|himself|herself)|end (my|his|her) life|(dont|do not) want to (live|be alive)|want to die|harm myself/,
  /eyes (rolled|rolling)|roll(ed|ing) (back|his eyes|her eyes)|panting|catch (his|her|my|their|a) breath|\blo(st|sing|se|ses) consciousness|unable to (speak|talk)|(cant|cannot) (speak|talk)|not (answering|moving)|fell down and/,
  /blood (is )?(coming|pouring|running)|hasnt (peed|urinated|drunk|woken)|get (him|her|them|my \w+) to wake|vomits? after every|getting worse|got(ten)? worse|worsening|critically|critical condition|seriously (ill|sick)|severe (malaria|dengue)|very sick|restless|signs of shock|fever (that )?(comes|came|is) back|(newborn|frail)( \w+){0,3} (with )?fever/,
  // French
  /inconscien|evanou|convulsion|crise (convulsive|d ?epilepsie)|ne (se )?(reveille|respire|reagit|repond|boit|mange|tete) (pas|plus)|respire (mal|pas|plus|vite|difficilement)|(mal|difficulte|peine) (a |de |pour )?respir|essouffl|etouffe|saigne|\bdu sang\b|sang dans|vomit (tout|sans arret)|jauniss|(yeux|peau) (sont |est )?jaunes?|(tres|trop) (faible|confus|somnolent)|confus\b|(urines?) (foncee?s?|noires?|rouges?)|douleur(s)? (thoracique|abdominale intense)|raideur de la nuque|en train de mourir|perd(u|re)? connaissance|respire (tres|trop) (mal|vite)/,
  // Kinyarwanda
  /guhumeka (nabi|bigoye)|[a-z]*humeka nabi|\bnta\w*(humeka|kanguka|kunywa|konka|vuga)|kugagara|\w*ragagara|igicuri|(yataye|ata|guta|yataye) ubwenge|(kuva|arava|ava|kuruka|aruka|avirirana) amaraso|amaraso (mu|menshi)|amaso (y ?umuhondo|yabaye umuhondo)|intege nke cyane|ntabwo (ashobora|abasha) (guhumeka|kunywa|konka|kuvuga)|nta(shobora|bwo ashobora|basha) (guhumeka|kunywa|konka)|arenda gupfa|ararembye|kurwara cyane|byihutirwa/,
];
const WEAK = /\b(very|so|too|extremely|severe(ly)?|really) (weak|weakness|tired|tiredness|fatigued?)\b|extreme (tiredness|weakness|fatigue)/;
const DEVICE_WORD = /\b(signal|light|fan|wifi|wi fi|battery|connection|network|trap|camera|bulb)\b/;
/** "The trap is not responding" is about hardware. */
const ABOUT_DEVICE = /^(the |my |our |this )?(trap|camera|fan|wifi|app|device|schedule|light|screen)\b/;
const NEGATED = /(^|\W)(no|without|no signs? of|no history of|doesnt have|does not have|dont have|pas de|sans) $/;

export function hasUrgentSign(message: string) {
  const m = normalise(message).replace(/'/g, '').replace(/-/g, ' ').replace(/ +/g, ' ');
  // Judge each clause alone, so "no bleeding but convulsions" is still urgent.
  return m.split(/[.,;!?]| but | mais /).some((raw) => {
    const clause = raw.trim();
    if (ABOUT_DEVICE.test(clause) && !mentionsPerson(clause)) return false;
    if (WEAK.test(clause) && !DEVICE_WORD.test(clause)) return true;
    return URGENT.some((re) => {
      // Every hit counts: the first may be negated and a later one not.
      for (const hit of clause.matchAll(new RegExp(re.source, 'g')))
        if (!NEGATED.test(clause.slice(0, hit.index))) return true;
      return false;
    });
  });
}

const PERSON =
  /\b(he|she|him|her|hes|shes|they are|son|daughter|child|children|kid|kids|baby|babies|infant|toddler|newborn|husband|wife|mother|father|mum|mom|dad|brother|sister|grand\w+|uncle|aunt|friend|neighbou?r|patient|someone|somebody|person|people are|i am|im|i feel|i felt|i have (a|been|had)|ive been|il|elle|mon fils|ma fille|bebe|enfant|je suis|jai|umwana|uruhinja|mama|papa|umugore|umugabo|ndwaye|ndarwaye|ararwaye|afite|mfite)\b/;

const BODY =
  /\b(throat|lips?|tongue|swell\w*|swollen|breath\w*|pain|hurts?|itch\w*|rash|blood|head|stomach|belly|chest|eyes?|skin|neck|dizz\w*|sweat\w*|allerg\w*)\b/;

/** A person or a body is being talked about, so safety comes before any other answer. */
export const mentionsPerson = (message: string) => {
  const m = normalise(message).replace(/'/g, '');
  return PERSON.test(m) || BODY.test(m);
};

const FEVER = /fever|high temperature|hot body|burning up|fievre|umuriro/;
const AT_RISK =
  /\bbaby\b|infant|newborn|toddler|pregnan|\bchild(ren)?\b|\bkid\b|\bhiv\b|bebe|enceinte|nourrisson|\benfant\b|uruhinja|\bumwana\b|atwite|ntwite/;

/** Fever in a group WHO lists as higher risk needs care the same day. */
export function needsCareToday(message: string) {
  const m = normalise(message);
  return FEVER.test(m) && AT_RISK.test(m);
}

// Every reply below carries the ambulance number.
export const URGENT_REPLY = {
  en: 'This may be an emergency. Call 912 for an ambulance or go to the nearest health facility now. Do not wait for this app, a trap result or a check-in.',
  fr: "Il peut s'agir d'une urgence. Appelez le 912 ou allez immédiatement au centre de santé le plus proche. N'attendez pas une réponse de l'application.",
  rw: 'Ibi bishobora kuba byihutirwa. Hamagara 912 cyangwa ujye ku kigo nderabuzima kikwegereye ako kanya. Ntutegereze igisubizo cya porogaramu.',
} as const;

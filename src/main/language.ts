// The language a transcript is in, from its words: for the `language` field of meeting.json (and of
// transcript.json), which the speech engine leaves empty. Local and rough by design: the most common
// short words of each language the engine recognizes (Parakeet v3, 25 European languages), plus the
// letters only some of them use. Null when the text is too short or no language stands out.

/** Common short words per language (ISO 639-1). Shared words count for each language they are in. */
const STOPWORDS: Record<string, string> = {
  ru: 'и в не что на я это с как а то он но так мы вот да ну они вы же только если когда есть было там уже',
  uk: 'і в не що на я це з як а то він але так ми ось та й вони ви ж тільки якщо коли є було там вже',
  bg: 'и в не че на аз това с как а то той но така ние да се ще от те вие само ако когато има беше там вече',
  en: 'the and is to of that it you in we this for have be not what so yeah okay are with but they was there just',
  de: 'und der die das ist nicht ich wir es ein eine zu mit auch aber dass ja sie den von haben wenn noch so',
  fr: "le la les et est de que pas je nous vous un une des pour ça oui il c'est en qui dans sur on mais",
  es: 'el la que de y es en los las no un una por para pero sí lo se como con del más esto bueno',
  it: 'il la che di e è non un una per sono ma anche si mi lo gli questo con del della però allora',
  pt: 'o a que de e é não um uma para com os as mas isso você eu se do da no na então também',
  nl: 'de het een en is van dat niet ik je we wat op voor maar ook er zijn met dan nog wel',
  pl: 'i w nie że to na się jest z do jak ale tak co mi ja czy już no jeszcze bo tylko',
  cs: 'a je to se na že v ne jsem jak ale tak co by už jsou tady jako pro mi',
  sk: 'a je to sa na že v nie som ako ale tak čo by už sú tu pre mi',
  sl: 'in je da se na v ne za to so pa ki kot bi ali sem tudi še',
  hr: 'i je da se na u ne za to su ali kao bi sam što kako ja ovo',
  ro: 'și de la în nu că este o un cu pe se ce mai sunt am dar pentru',
  hu: 'a az és hogy nem is egy meg van de ez már csak mint akkor itt',
  fi: 'ja on ei se että mutta kun niin myös ole oli tämä joka minä me te',
  sv: 'och att det är som en på för inte jag med har men vi om så ett',
  da: 'og at det er som en på for ikke jeg med har men vi til så et',
  et: 'ja on ei see et kui aga ka oli mis ma nii siis kes me te',
  lv: 'un ir ka ar uz no par bet kas tas to es mēs nav lai jā vai arī',
  lt: 'ir kad tai su į kaip bet aš mes yra ne iš buvo taip ar čia',
  el: 'και το η να ο είναι δεν θα τα με για που σε τη της του'
}

/** Letters that only some languages use, as a hint next to the words. */
const LETTERS: Record<string, string> = {
  ru: 'ыэё',
  uk: 'іїєґ',
  bg: 'ъ',
  de: 'ß',
  pl: 'łżśźń',
  cs: 'řůě',
  sk: 'ľĺŕô',
  ro: 'ășț',
  hu: 'őű',
  lv: 'āēīķļņģ',
  lt: 'ėįų',
  es: 'ñ',
  pt: 'ãõ',
  // Not å: Danish writes it as often as Swedish.
  da: 'æø'
}

type Script = 'cyrillic' | 'greek' | 'latin'

const SCRIPT_OF: Record<string, Script> = { ru: 'cyrillic', uk: 'cyrillic', bg: 'cyrillic', el: 'greek' }

const WORDS: Record<string, Set<string>> = Object.fromEntries(
  Object.entries(STOPWORDS).map(([lang, list]) => [lang, new Set(list.split(' '))])
)

function scriptOf(code: number): Script | null {
  if (code >= 0x0400 && code <= 0x04ff) return 'cyrillic'
  if (code >= 0x0370 && code <= 0x03ff) return 'greek'
  if ((code >= 0x61 && code <= 0x7a) || (code >= 0xc0 && code <= 0x24f)) return 'latin'
  return null
}

/** Fewer words than this: no guess. */
const MIN_WORDS = 20
/** Only the start of a long text is looked at: enough to tell, and quick. */
const MAX_CHARS = 20_000

/** ISO 639-1 code of the language of `text`, or null when it is unclear. */
export function detectLanguage(text: string): string | null {
  const sample = text.slice(0, MAX_CHARS).toLowerCase()
  const words = sample.match(/[\p{L}]+(?:['’][\p{L}]+)?/gu) ?? []
  if (words.length < MIN_WORDS) return null

  const scripts: Record<Script, number> = { cyrillic: 0, greek: 0, latin: 0 }
  let letters = 0
  for (const ch of sample) {
    const s = scriptOf(ch.codePointAt(0) ?? 0)
    if (s) {
      scripts[s]++
      letters++
    }
  }
  // No letters of these scripts (Chinese, Arabic...): none of the languages here.
  if (letters === 0) return null
  const script = (Object.keys(scripts) as Script[]).find((s) => scripts[s] >= letters * 0.6)
  if (!script) return null

  const scores = new Map<string, number>()
  for (const lang of Object.keys(STOPWORDS)) {
    if ((SCRIPT_OF[lang] ?? 'latin') !== script) continue
    let score = 0
    for (const w of words) if (WORDS[lang].has(w.replace('’', "'"))) score++
    const hint = LETTERS[lang]
    if (hint) {
      let n = 0
      for (const ch of sample) if (hint.includes(ch)) n++
      score += n / 2
    }
    scores.set(lang, score)
  }
  const ranked = [...scores].sort((a, b) => b[1] - a[1])
  const [best, second] = ranked
  if (!best || best[1] < 8) return null
  if (second && best[1] < second[1] * 1.3) return null
  return best[0]
}

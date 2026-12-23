/** Kinds of work with the words, English and Hindi, that name them in tenders and profiles. */
const TOPICS: Record<string, string[]> = {
  'road work':
    'road roads highway bitumen bituminous asphalt cc rcc pavement paving interlocking tarring सड़क मार्ग'.split(
      ' ',
    ),
  'building work':
    'building buildings hostel classroom quarters house housing hall boundary renovation भवन'.split(
      ' ',
    ),
  'bridge work': 'bridge bridges culvert culverts flyover पुल पुलिया सेतु'.split(' '),
  'water supply':
    'water pipeline pipelines borewell tubewell handpump jal drinking पेयजल जल नलकूप'.split(' '),
  'drainage and sewer work': 'drain drains drainage sewer sewerage sewage stp nali नाली सीवर'.split(
    ' ',
  ),
  'electrical work':
    'electrical electric electricity wiring transformer transformers substation lighting light streetlight cable विद्युत'.split(
      ' ',
    ),
  'solar work': 'solar photovoltaic सौर'.split(' '),
  'irrigation work': 'irrigation canal canals dam embankment flood सिंचाई नहर'.split(' '),
  'IT and computers':
    'computer computers laptop laptops software hardware server servers printer printers website networking cctv it कंप्यूटर'.split(
      ' ',
    ),
  'furniture supply': 'furniture desk desks chair chairs table tables almirah फर्नीचर'.split(' '),
  'medical supply': 'medical medicine medicines surgical pharmaceutical diagnostic दवा'.split(' '),
  'security services': 'security guard guards watchman सुरक्षा'.split(' '),
  'cleaning services': 'cleaning housekeeping sanitation sweeping waste garbage safai सफाई'.split(
    ' ',
  ),
  manpower: 'manpower staffing outsourcing labour'.split(' '),
  'vehicle hire': 'vehicle vehicles taxi car bus transport transportation hiring वाहन'.split(' '),
  catering: 'catering food canteen mess ration भोजन'.split(' '),
  printing: 'printing stationery books मुद्रण'.split(' '),
  'plantation and garden work': 'plantation garden horticulture landscaping nursery वृक्षारोपण'.split(
    ' ',
  ),
};

const TOPIC_OF = new Map(
  Object.entries(TOPICS).flatMap(([topic, words]) => words.map((word) => [word, topic] as const)),
);

/** Words that say nothing about the work. */
const COMMON = new Set(
  'the and for from with work works tender tenders name notice inviting nit construction supply providing of in at to on up we are is our do doing all other various under district block village state department class contractor contractors company business lakh crore year years rs no a an by as or per new having also have government govt india का के की में से और है हेतु कार्य निविदा'.split(
    ' ',
  ),
);

/** Lower-case words of a text; Hindi words keep their vowel signs. */
export function wordsOf(text: string): string[] {
  return (
    text
      .normalize('NFC')
      .toLowerCase()
      .match(/[\p{L}\p{M}]+/gu) ?? []
  );
}

export function describeWork(text: string): { topics: Set<string>; words: Set<string> } {
  const topics = new Set<string>();
  const words = new Set<string>();
  for (const word of wordsOf(text)) {
    const topic = TOPIC_OF.get(word);
    // "it" is also a pronoun: it counts only when it is written IT.
    if (topic && (word !== 'it' || /\bIT\b/.test(text))) topics.add(topic);
    if (word.length > 2 && !COMMON.has(word)) words.add(word);
  }
  return { topics, words };
}

/**
 * Sri Lankan banks and the spellings already typed for them ("BOC",
 * "PEOPLES BANK", "Amana gold"). Keep in step with the frontend list in
 * electro_mart_frontend/src/lib/banks.ts.
 *
 * Only used to group names when filtering and listing. Stored bank names and
 * keys are never rewritten.
 */
const BANKS: { name: string; aliases: string[] }[] = [
  {
    name: 'Amana Bank PLC',
    aliases: ['amana', 'amanabank', 'amanabankplc', 'amanagold'],
  },
  { name: 'Bank of Ceylon (BOC)', aliases: ['boc', 'bankofceylon', 'ceylon'] },
  {
    name: 'Cargills Bank PLC',
    aliases: ['cargills', 'cargillsbank', 'cargillsbankplc'],
  },
  {
    name: 'Commercial Bank of Ceylon PLC',
    aliases: [
      'commercial',
      'commercialbank',
      'combank',
      'cbc',
      'commercialbankofceylon',
    ],
  },
  { name: 'DFCC Bank PLC', aliases: ['dfcc', 'dfccbank'] },
  {
    name: 'Habib Bank Ltd.',
    aliases: ['habib', 'habibbank', 'hbl', 'habibbankltd'],
  },
  {
    name: 'Hatton National Bank (HNB)',
    aliases: ['hnb', 'hatton', 'hattonnational', 'hattonnationalbank'],
  },
  {
    name: 'National Development Bank (NDB)',
    aliases: [
      'ndb',
      'ndbbank',
      'nationaldevelopment',
      'nationaldevelopmentbank',
    ],
  },
  {
    name: 'Nations Trust Bank (NTB)',
    aliases: ['ntb', 'nations', 'nationstrust', 'nationstrustbank'],
  },
  {
    name: 'Pan Asia Banking Corporation PLC',
    aliases: ['panasia', 'panasiabank', 'pabc', 'panasiabanking'],
  },
  {
    name: "People's Bank",
    aliases: ['peoples', 'peoplesbank', 'people', 'peoplebank'],
  },
  {
    name: 'Sampath Bank PLC',
    aliases: ['sampath', 'sampathbank', 'sampathbankplc'],
  },
  {
    name: 'Seylan Bank PLC',
    aliases: ['seylan', 'seylanbank', 'seylanbankplc'],
  },
  {
    name: 'HSBC Sri Lanka',
    aliases: ['hsbc', 'hsbcsrilanka', 'hongkongandshanghai'],
  },
  {
    name: 'National Savings Bank (NSB)',
    aliases: ['nsb', 'nationalsavings', 'nationalsavingsbank'],
  },
];

/** Typed in place of a bank: "N/A", "-", "none". */
const NO_BANK = new Set(['', 'na', 'none', 'nil', 'unknown', 'nobank']);

export const UNKNOWN_BANK = 'Unknown bank';

const letters = (value: string) => value.toLowerCase().replace(/[^a-z]/g, '');

/** The listed bank's full name a typed name means, or undefined. */
export function listedBankName(
  name: string | null | undefined,
): string | undefined {
  const key = letters(name ?? '');
  if (!key) return undefined;
  const exact = BANKS.find(
    (bank) => letters(bank.name) === key || bank.aliases.includes(key),
  );
  if (exact) return exact.name;
  // Longer spellings first, so "nationaldevelopment" wins over "nations".
  const byLength = BANKS.flatMap((bank) =>
    bank.aliases.map((alias) => ({ bank, alias })),
  ).sort((a, b) => b.alias.length - a.alias.length);
  return byLength.find(({ alias }) => alias.length >= 3 && key.includes(alias))
    ?.bank.name;
}

/**
 * One key for every spelling of the same bank, ignoring case, spaces and
 * punctuation: "Peoples", "PEOPLES BANK" and "People's Bank" share one.
 */
export function bankGroupKey(name: string | null | undefined): string {
  const listed = listedBankName(name);
  if (listed) return `bank:${letters(listed)}`;
  const key = letters(name ?? '');
  return NO_BANK.has(key) ? 'bank:none' : `name:${key}`;
}

/** The name to show for a group: the listed bank's name, or Unknown bank. */
export function bankGroupLabel(
  name: string | null | undefined,
): string | undefined {
  const listed = listedBankName(name);
  if (listed) return listed;
  return NO_BANK.has(letters(name ?? '')) ? UNKNOWN_BANK : undefined;
}

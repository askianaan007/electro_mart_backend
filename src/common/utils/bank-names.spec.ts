import { bankGroupKey, bankGroupLabel, UNKNOWN_BANK } from './bank-names';

describe('bank names', () => {
  it('groups every spelling already stored under its listed bank', () => {
    const groups: Record<string, string[]> = {
      "People's Bank": ['Peoples', 'Peoples ', 'PEOPLES BANK', 'Peoples Bank'],
      'Sampath Bank PLC': ['Sampath', 'Sampath ', 'Sampath Bank'],
      'Amana Bank PLC': ['Amana', 'AMANA BANK', 'Amana bank', 'Amana gold'],
      'Bank of Ceylon (BOC)': ['BOC', 'Boc'],
      'Hatton National Bank (HNB)': ['HNB', 'Hnb'],
      'Commercial Bank of Ceylon PLC': ['Commercial', 'Commercial Bank'],
    };
    for (const [bank, spellings] of Object.entries(groups)) {
      const keys = new Set(spellings.map(bankGroupKey));
      expect(keys.size).toBe(1);
      for (const name of spellings) expect(bankGroupLabel(name)).toBe(bank);
    }
  });

  it('keeps an unlisted bank as one group whatever its case or spacing', () => {
    expect(bankGroupKey('Union Bank')).toBe(bankGroupKey(' union  BANK '));
    expect(bankGroupKey('Union Bank')).not.toBe(bankGroupKey('Sampath'));
    expect(bankGroupLabel('Union Bank')).toBeUndefined();
  });

  it('treats N/A and blanks as no bank', () => {
    expect(bankGroupKey('N/A')).toBe(bankGroupKey(''));
    expect(bankGroupLabel('N/A')).toBe(UNKNOWN_BANK);
  });
});

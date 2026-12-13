import { describe, expect, it } from 'vitest';
import { compareNames } from './names.js';

describe('comparing names from different sources', () => {
  it('the same words in any order, any case, with or without accents, match', () => {
    expect(compareNames('Adébáyọ̀ Ọlá Okafor', 'OKAFOR ADEBAYO OLA')).toBe('match');
    expect(compareNames('Musa Bello', 'bello, musa')).toBe('match');
  });

  it('a missing middle name or a shortened name is partial: a person should look', () => {
    expect(compareNames('Musa Ibrahim Bello', 'Musa Bello')).toBe('partial');
    expect(compareNames('Abdul Bello', 'Abdulrahman Bello')).toBe('partial');
    expect(compareNames('Chi Okafor', 'Chioma Okafor')).toBe('partial');
  });

  it('one shared name is not enough; different people do not match', () => {
    expect(compareNames('Musa Bello', 'Musa Danjuma')).toBe('mismatch');
    expect(compareNames('Amina Yusuf', 'Ngozi Eze')).toBe('mismatch');
    expect(compareNames('', 'Ngozi Eze')).toBe('mismatch');
    // A word is used once: "Bello Bello" does not pair twice with one "Bello".
    expect(compareNames('Ada Bello', 'Bello Bello Okoro')).toBe('mismatch');
  });
});

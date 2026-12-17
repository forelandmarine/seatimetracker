/**
 * Numerals typed one way, registered the other. Real case, 13 Dec 2026: a new
 * user typed "Aninha 2", 30 m, and got nothing. Datalastic vessel_find returns
 * nothing for "ANINHA 2" or "ANINHA", but "ANINHA II" returns the boat
 * (255916490, 30 m pleasure craft, Portugal). She left at the vessel step.
 */
import { describe, it, expect } from 'bun:test';
import {
  numeralVariant, normaliseVesselName, rankVesselCandidates, hasLengthMatch, type RawCandidate,
} from '../src/utils/vesselLookup.js';
import { runVesselLookup, type LookupSearchDeps, type FindStatus } from '../src/services/vesselLookupSearch.js';

const ANINHA_II: RawCandidate = {
  mmsi: '255916490', name: 'ANINHA II', flag_iso: 'PT', type: 'Pleasure Craft', length_m: 30, source: 'datalastic',
};

describe('numeralVariant', () => {
  it('swaps Arabic to Roman and Roman to Arabic', () => {
    expect(numeralVariant('Aninha 2')).toBe('ANINHA II');
    expect(numeralVariant('Sea Breeze III')).toBe('SEA BREEZE 3');
    expect(numeralVariant('Sea Breeze 3')).toBe('SEA BREEZE III');
    expect(numeralVariant('M/Y Lionheart 10')).toBe('LIONHEART X');
    expect(numeralVariant('Spirit IV of Hamble')).toBe('SPIRIT 4 OF HAMBLE');
  });
  it('leaves names without a numeral alone', () => {
    expect(numeralVariant('Aninha')).toBeNull();
    expect(numeralVariant('Blue Horizon')).toBeNull();
    expect(numeralVariant('Victoria')).toBeNull(); // V and I inside a word
    expect(numeralVariant('Aninha 12')).toBeNull(); // only 1 to 10
  });
  it('never swaps the first word, and a lone I only at the end', () => {
    expect(numeralVariant('X Factor')).toBeNull();
    expect(numeralVariant('V 8')).toBe('V VIII');
    expect(numeralVariant('Say I Do')).toBeNull();
    expect(numeralVariant('Lady I')).toBe('LADY 1');
  });
});

describe('own index (no retry needed)', () => {
  it('already matches 2 and II as the same name', () => {
    expect(normaliseVesselName('Aninha 2')).toBe(normaliseVesselName('ANINHA II'));
    const { candidates, strong } = rankVesselCandidates([{ ...ANINHA_II, source: 'vessels' }], 'Aninha 2', 30, 'm');
    expect(strong).toBe(true);
    expect(candidates[0].mmsi).toBe('255916490');
    expect(hasLengthMatch([ANINHA_II], 'Aninha 2', 30)).toBe(true);
  });
});

function deps(own: RawCandidate[] = []) {
  const calls = { web: [] as string[], find: [] as string[], saved: [] as { mmsi: string; source: string }[] };
  const d: LookupSearchDeps = {
    searchOwn: async () => own,
    searchWeb: async (name) => { calls.web.push(name); return { status: 'yes', rows: [], fresh: true }; },
    // Datalastic as it answered on 13 Dec: only the Roman form finds her.
    findByLength: async (name) => {
      calls.find.push(name);
      return { status: 'yes', rows: name === 'ANINHA II' ? [ANINHA_II] : [] };
    },
    save: async (row, source) => { calls.saved.push({ mmsi: row.mmsi, source }); },
  };
  return { d, calls };
}

const input = (typedName: string, lengthMetres: number | null) =>
  ({ typedName, length: lengthMetres, unit: 'm' as const, lengthMetres, limit: 5 });

describe('runVesselLookup with a numeral', () => {
  it('"Aninha 2", 30 m finds ANINHA II by retrying with the numeral swapped', async () => {
    const { d, calls } = deps();
    const res = await runVesselLookup(input('Aninha 2', 30), d);
    expect(calls.web).toEqual(['Aninha 2', 'ANINHA II']);
    expect(calls.find).toEqual(['Aninha 2', 'ANINHA II']);
    expect(res.candidates[0]).toMatchObject({ mmsi: '255916490', name: 'ANINHA II', length_metres: 30 });
    expect(res.length_match).toBe(true);
    expect(res.source).toBe('datalastic');
    expect(res.find).toBe('yes');
    expect(calls.saved).toEqual([{ mmsi: '255916490', source: 'datalastic' }]);
  });

  it('works the other way round: "Aninha II" retries as ANINHA 2', async () => {
    const { d, calls } = deps();
    d.findByLength = async (name) => {
      calls.find.push(name);
      return { status: 'yes', rows: name === 'ANINHA 2' ? [{ ...ANINHA_II, name: 'ANINHA 2' }] : [] };
    };
    const res = await runVesselLookup(input('Aninha II', 30), d);
    expect(calls.find).toEqual(['Aninha II', 'ANINHA 2']);
    expect(res.candidates[0].mmsi).toBe('255916490');
  });

  it('the web retry is used when the swapped name finds the boat there', async () => {
    const { d, calls } = deps();
    d.searchWeb = async (name) => {
      calls.web.push(name);
      return { status: 'yes', rows: name === 'ANINHA II' ? [{ ...ANINHA_II, source: 'web' }] : [], fresh: true };
    };
    const res = await runVesselLookup(input('Aninha 2', 30), d);
    expect(calls.web).toEqual(['Aninha 2', 'ANINHA II']);
    expect(calls.find).toEqual([]); // the web row already fits 30 m
    expect(res.candidates[0].mmsi).toBe('255916490');
    expect(res.source).toBe('web');
  });

  it('no retry when the typed name already finds a fit', async () => {
    const { d, calls } = deps();
    d.findByLength = async (name) => { calls.find.push(name); return { status: 'yes', rows: [{ ...ANINHA_II, name: 'ANINHA 2' }] }; };
    await runVesselLookup(input('Aninha 2', 30), d);
    expect(calls.find).toEqual(['Aninha 2']);
  });

  it('no retry for a name without a numeral', async () => {
    const { d, calls } = deps();
    await runVesselLookup(input('Aninha', 30), d);
    expect(calls.web).toEqual(['Aninha']);
    // No numeral swap; the second call is the fuzzy last resort (same name).
    expect(calls.find).toEqual(['Aninha', 'Aninha']);
  });

  it('no retry when the first call was capped, off or failed', async () => {
    for (const status of ['capped', 'off', 'error'] as FindStatus[]) {
      const { d, calls } = deps();
      d.findByLength = async (name) => { calls.find.push(name); return { status, rows: [] }; };
      d.searchWeb = async (name) => { calls.web.push(name); return { status: 'capped', rows: [], fresh: false }; };
      const res = await runVesselLookup(input('Aninha 2', 30), d);
      expect(calls.find).toEqual(['Aninha 2']);
      expect(calls.web).toEqual(['Aninha 2']);
      expect(res.find).toBe(status);
    }
  });
});

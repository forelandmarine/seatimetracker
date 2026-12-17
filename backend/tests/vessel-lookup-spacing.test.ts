/**
 * Spacing typed one way, registered the other. Real case, 16 Dec 2026: a new
 * user typed "Jetstream", 72 ft, twice. The web search found four other
 * JETSTREAMs and Datalastic's exact vessel_find found nothing; his boat is
 * JET STREAM (368396490, 22 m, US). He came back next day with the MMSI.
 */
import { describe, it, expect } from 'bun:test';
import { nameMatchScore, normaliseVesselName, hasLengthMatch, type RawCandidate } from '../src/utils/vesselLookup.js';
import { runVesselLookup, type LookupSearchDeps, type FindStatus } from '../src/services/vesselLookupSearch.js';

const JET_STREAM: RawCandidate = { mmsi: '368396490', name: 'JET STREAM', flag_iso: 'US', type: 'Pleasure Craft', length_m: 22, source: 'datalastic' };
const ONESTREAM: RawCandidate = { mmsi: '368238920', name: 'ONESTREAM', flag_iso: 'US', type: 'Pleasure Craft', length_m: 22, source: 'datalastic' };
const WEB_JETSTREAMS: RawCandidate[] = [
  { mmsi: '319210900', name: 'JETSTREAM', length_m: 39.6, source: 'web' },
  { mmsi: '367776120', name: 'JETSTREAM', length_m: null, source: 'web' },
  { mmsi: '235091032', name: 'JETSTREAM', length_m: 13, source: 'web' },
  { mmsi: '368064610', name: 'JETSTREAM', length_m: 12, source: 'web' },
];

describe('nameMatchScore ignores spacing', () => {
  it('scores JET STREAM as a strong match for "Jetstream" and back', () => {
    expect(nameMatchScore('JET STREAM', normaliseVesselName('Jetstream'))).toBeGreaterThanOrEqual(0.9);
    expect(nameMatchScore('JETSTREAM', normaliseVesselName('Jet Stream'))).toBeGreaterThanOrEqual(0.9);
  });
  it('still scores a different name low', () => {
    expect(nameMatchScore('ONESTREAM', normaliseVesselName('Jetstream'))).toBeLessThan(0.5);
  });
  it('counts JET STREAM at 22 m as a length match for "Jetstream" 72 ft', () => {
    expect(hasLengthMatch([JET_STREAM], 'Jetstream', 21.9)).toBe(true);
  });
});

describe('fuzzy vessel_find as the last resort', () => {
  const run = (fuzzyRows: RawCandidate[]) => {
    const calls: { name: string; fuzzy: boolean }[] = [];
    const deps: LookupSearchDeps = {
      searchOwn: async () => [],
      searchWeb: async () => ({ status: 'yes', rows: WEB_JETSTREAMS, fresh: false }),
      findByLength: async (name, fuzzy = false) => {
        calls.push({ name, fuzzy });
        return { status: 'yes' as FindStatus, rows: fuzzy ? fuzzyRows : [] };
      },
      save: async () => true,
    };
    return runVesselLookup({ typedName: 'Jetstream', length: 72, unit: 'ft', lengthMetres: 21.9, limit: 8 }, deps)
      .then((r) => ({ r, calls }));
  };

  it('finds JET STREAM and puts it first', async () => {
    const { r, calls } = await run([JET_STREAM, ONESTREAM]);
    expect(calls).toEqual([{ name: 'Jetstream', fuzzy: false }, { name: 'Jetstream', fuzzy: true }]);
    expect(r.length_match).toBe(true);
    expect(r.candidates[0].mmsi).toBe('368396490');
  });

  it('skips the fuzzy call when the exact find already fits', async () => {
    const calls: boolean[] = [];
    const deps: LookupSearchDeps = {
      searchOwn: async () => [],
      searchWeb: async () => ({ status: 'yes', rows: [], fresh: false }),
      findByLength: async (_n, fuzzy = false) => { calls.push(fuzzy); return { status: 'yes', rows: [JET_STREAM] }; },
      save: async () => true,
    };
    await runVesselLookup({ typedName: 'Jet Stream', length: 72, unit: 'ft', lengthMetres: 21.9, limit: 8 }, deps);
    expect(calls).toEqual([false]);
  });
});

/**
 * Days abroad: a Schengen area calendar.
 *
 * Crew tap a day to open a trip editor (arrival, number of days, note) and
 * log time in the Schengen area (no country needed). Tapping a logged day
 * edits or deletes that trip. The screen shows days used and left in the rolling 180-day window,
 * and an example: arrive on a date, latest day to leave. Logged by hand only.
 * The 90/180 count is worked out here from the user's stays. Stays logged in
 * 2.5.0 against a Schengen country still count. New days are saved as stays
 * with the placeholder code XS ("Schengen area"), not counted for tax.
 * Guidance text lives in the Terms of Service. One file for iOS and Android.
 */
import React, { useCallback, useMemo, useState } from 'react';
import {
  View,
  Text,
  ScrollView,
  TouchableOpacity,
  RefreshControl,
  ActivityIndicator,
  Alert,
  Linking,
  Platform,
  Modal,
  TextInput,
  KeyboardAvoidingView,
  StyleSheet,
  useColorScheme,
} from 'react-native';
import { useFocusEffect } from 'expo-router';
import { Calendar } from 'react-native-calendars';
import DateTimePicker from '@react-native-community/datetimepicker';
import { colors } from '@/styles/commonStyles';
import { todayIso } from '@/utils/localDate';
import { error as logError } from '@/utils/log';
import { addStay, deleteStay, getStays, updateStay, type PresenceStay } from '@/utils/presenceApi';
import { createDaysAbroadStyles } from '@/components/daysAbroad/styles';

const TERMS_URL = 'https://www.forelandmarine.com/tools/seatime-tracker/terms';
const LIMIT = 90;
const WINDOW = 180;
/** Placeholder country code for "somewhere in the Schengen area". */
const SCHENGEN_CODE = 'XS';
/** Members plus the microstates the backend counts. */
const SCHENGEN = new Set([
  'AT', 'BE', 'BG', 'HR', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR', 'HU', 'IT',
  'LV', 'LT', 'LU', 'MT', 'NL', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE',
  'IS', 'NO', 'CH', 'LI', 'MC', 'SM', 'VA', 'AD', SCHENGEN_CODE,
]);

// Date helpers on YYYY-MM-DD strings, done in UTC so there are no DST jumps.
const toNum = (d: string) => Math.round(Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)) / 86_400_000);
const fromNum = (n: number) => new Date(n * 86_400_000).toISOString().slice(0, 10);
const addDays = (d: string, k: number) => fromNum(toNum(d) + k);
const pretty = (d: string) =>
  new Date(toNum(d) * 86_400_000).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

const isSchengenStay = (s: PresenceStay) => s.kind === 'ashore' && SCHENGEN.has(s.country_code.toUpperCase());

/** Days used in the 180-day window ending on `day`, given a set of day numbers. */
const usedOn = (days: Set<number>, day: number) => {
  let n = 0;
  for (let d = day - WINDOW + 1; d <= day; d++) if (days.has(d)) n++;
  return n;
};

/** Last day you can stay if you arrive on `arrive` and stay every day after it. */
const latestDeparture = (days: Set<number>, arrive: number): number | null => {
  const sim = new Set(days);
  let last: number | null = null;
  for (let d = arrive; d < arrive + LIMIT + WINDOW; d++) {
    sim.add(d);
    if (usedOn(sim, d) > LIMIT) break;
    last = d;
  }
  return last;
};

export default function DaysAbroadScreen() {
  const isDark = useColorScheme() === 'dark';
  const styles = createDaysAbroadStyles(isDark);
  const today = todayIso();
  const [stays, setStays] = useState<PresenceStay[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [arrive, setArrive] = useState(today);
  const [showPicker, setShowPicker] = useState(false);
  // Trip editor: `editing` is the stay being edited, or null for a new trip.
  const [editorOpen, setEditorOpen] = useState(false);
  const [editing, setEditing] = useState<PresenceStay | null>(null);
  const [tripStart, setTripStart] = useState(today);
  const [tripDays, setTripDays] = useState('1');
  const [tripNote, setTripNote] = useState('');
  const [showStartPicker, setShowStartPicker] = useState(false);

  const load = useCallback(async () => {
    try {
      setStays(await getStays());
      setFailed(false);
    } catch (e: any) {
      logError('[DaysAbroad] Load failed:', e?.message || e);
      setFailed(true);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useFocusEffect(useCallback(() => { load(); }, [load]));

  const schengenStays = useMemo(
    () => stays.filter(isSchengenStay).sort((a, b) => b.start_date.localeCompare(a.start_date)),
    [stays],
  );

  /** Every logged Schengen day, as day numbers. Open stays run to today. */
  const days = useMemo(() => {
    const set = new Set<number>();
    for (const s of schengenStays) {
      const end = toNum(s.end_date ?? today);
      for (let d = toNum(s.start_date); d <= end; d++) set.add(d);
    }
    return set;
  }, [schengenStays, today]);

  const todayNum = toNum(today);
  const used = usedOn(days, todayNum);
  const left = Math.max(0, LIMIT - used);
  const departBy = latestDeparture(days, toNum(arrive));

  const markedDates = useMemo(() => {
    const m: Record<string, any> = {};
    days.forEach((n) => {
      m[fromNum(n)] = { selected: true, selectedColor: colors.primary };
    });
    return m;
  }, [days]);

  const run = async (work: () => Promise<unknown>) => {
    setSaving(true);
    try {
      await work();
      await load();
      return true;
    } catch (e: any) {
      logError('[DaysAbroad] Save failed:', e?.message || e);
      Alert.alert('Not saved', e?.message || 'Please check your connection and try again.');
      return false;
    } finally {
      setSaving(false);
    }
  };

  const tripLength = (s: PresenceStay) => toNum(s.end_date ?? today) - toNum(s.start_date) + 1;
  const tripTitle = (s: PresenceStay) => (s.note && s.note !== 'Schengen area' ? s.note : 'Trip');

  const openEditor = (stay: PresenceStay | null, start: string) => {
    setEditing(stay);
    setTripStart(stay ? stay.start_date : start);
    setTripDays(String(stay ? tripLength(stay) : 1));
    setTripNote(stay && stay.note !== 'Schengen area' ? stay.note ?? '' : '');
    setShowStartPicker(false);
    setEditorOpen(true);
  };

  const parsedDays = Math.max(1, Math.min(365, parseInt(tripDays, 10) || 1));
  const tripEnd = addDays(tripStart, parsedDays - 1);

  const saveTrip = async () => {
    const a = toNum(tripStart);
    const b = toNum(tripEnd);
    // The backend refuses overlapping stays, so check first and say which one is in the way.
    const clash = stays.find((s) => s.id !== editing?.id && toNum(s.start_date) <= b && a <= toNum(s.end_date ?? today));
    if (clash) {
      const what = isSchengenStay(clash) ? `your trip "${tripTitle(clash)}"` : 'another stay (outside the area or on board)';
      Alert.alert('Dates overlap', `These dates overlap ${what} from ${pretty(clash.start_date)}. Change the dates or edit that trip.`);
      return;
    }
    const note = tripNote.trim() || null;
    const ok = await run(() =>
      editing
        ? updateStay(editing.id, { start_date: tripStart, end_date: tripEnd, note })
        : addStay({ country_code: SCHENGEN_CODE, start_date: tripStart, end_date: tripEnd, kind: 'ashore', counts_tax: false, note }),
    );
    if (ok) setEditorOpen(false);
  };

  const removeTrip = () => {
    if (!editing) return;
    Alert.alert('Delete trip?', `${tripTitle(editing)}, ${pretty(editing.start_date)}`, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete',
        style: 'destructive',
        onPress: async () => {
          const ok = await run(() => deleteStay(editing.id));
          if (ok) setEditorOpen(false);
        },
      },
    ]);
  };

  const onDayPress = ({ dateString }: { dateString: string }) => {
    if (saving) return;
    const n = toNum(dateString);
    const hit = schengenStays.find((s) => toNum(s.start_date) <= n && n <= toNum(s.end_date ?? today));
    openEditor(hit ?? null, dateString);
  };

  if (loading) {
    return (
      <View style={[styles.container, { justifyContent: 'center' }]}>
        <ActivityIndicator color={colors.primary} />
      </View>
    );
  }

  const text = isDark ? colors.text : colors.textLight;
  const sub = isDark ? colors.textSecondary : colors.textSecondaryLight;

  return (
    <View style={styles.container}>
      <ScrollView
        contentContainerStyle={styles.scrollContent}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => { setRefreshing(true); load(); }} tintColor={colors.primary} />}
      >
        {failed ? <Text style={styles.empty}>Could not load your days. Pull down to try again.</Text> : null}

        <View style={[styles.card, { flexDirection: 'row', marginTop: 0 }]}>
          <View style={{ flex: 1 }}>
            <Text style={styles.small}>Days used</Text>
            <Text style={styles.big}>{used}</Text>
          </View>
          <View style={{ flex: 1 }}>
            <Text style={styles.small}>Days left</Text>
            <Text style={[styles.big, { color: left <= 10 ? colors.warning : text }]}>{left}</Text>
          </View>
        </View>
        <Text style={styles.small}>Schengen area, 90 days in any 180. Counted up to today.</Text>

        <View style={styles.card}>
          <Calendar
            markedDates={markedDates}
            onDayPress={onDayPress}
            theme={{
              backgroundColor: 'transparent',
              calendarBackground: 'transparent',
              textSectionTitleColor: sub,
              selectedDayBackgroundColor: colors.primary,
              selectedDayTextColor: '#FFFFFF',
              todayTextColor: colors.primary,
              dayTextColor: text,
              textDisabledColor: sub,
              arrowColor: colors.primary,
              monthTextColor: text,
              textMonthFontWeight: 'bold',
              textDayFontSize: 16,
              textMonthFontSize: 18,
            }}
          />
          <Text style={[styles.small, { marginTop: 8 }]}>
            {saving ? 'Saving...' : 'Tap a day to add a trip starting then. Tap a logged day to edit or delete that trip.'}
          </Text>
        </View>

        <View style={styles.card}>
          <Text style={styles.cardTitle}>Trips</Text>
          {schengenStays.length === 0 ? <Text style={styles.small}>No trips logged yet.</Text> : null}
          {schengenStays.map((s) => (
            <TouchableOpacity key={s.id} onPress={() => openEditor(s, s.start_date)} style={{ paddingVertical: 10, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: sub }}>
              <Text style={styles.body}>{tripTitle(s)}</Text>
              <Text style={styles.small}>
                {s.start_date === (s.end_date ?? today) ? pretty(s.start_date) : `${pretty(s.start_date)} to ${pretty(s.end_date ?? today)}`}
                {`, ${tripLength(s)} day${tripLength(s) === 1 ? '' : 's'}`}
              </Text>
            </TouchableOpacity>
          ))}
        </View>

        <View style={styles.card}>
          <Text style={styles.cardTitle}>Planning a trip</Text>
          <Text style={styles.body}>If you arrive on</Text>
          <TouchableOpacity onPress={() => setShowPicker((v) => !v)}>
            <Text style={[styles.link, { fontSize: 18, marginTop: 4 }]}>{pretty(arrive)}</Text>
          </TouchableOpacity>
          {showPicker ? (
            <DateTimePicker
              value={new Date(toNum(arrive) * 86_400_000)}
              mode="date"
              display={Platform.OS === 'ios' ? 'inline' : 'default'}
              onChange={(_e, d) => {
                if (Platform.OS !== 'ios') setShowPicker(false);
                if (d) setArrive(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`);
              }}
            />
          ) : null}
          <Text style={[styles.body, { marginTop: 8 }]}>you must leave by</Text>
          <Text style={[styles.big, { fontSize: 22 }]}>{departBy == null ? 'No days available' : pretty(fromNum(departBy))}</Text>
          {departBy != null ? (
            <Text style={styles.small}>{departBy - toNum(arrive) + 1} days in the area, counting arrival and departure days.</Text>
          ) : null}
        </View>

        <TouchableOpacity onPress={() => Linking.openURL(TERMS_URL)} style={{ marginTop: 16, marginBottom: 24 }}>
          <Text style={styles.small}>
            A guide only. <Text style={styles.link}>See Terms</Text>
          </Text>
        </TouchableOpacity>
      </ScrollView>

      <Modal visible={editorOpen} transparent animationType="fade" onRequestClose={() => setEditorOpen(false)}>
        <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={{ flex: 1, justifyContent: 'center', padding: 20, backgroundColor: 'rgba(0,0,0,0.5)' }}>
          <View style={[styles.card, { marginTop: 0 }]}>
            <Text style={styles.cardTitle}>{editing ? 'Edit trip' : 'New trip'}</Text>

            <Text style={styles.small}>Arrive</Text>
            <TouchableOpacity onPress={() => setShowStartPicker((v) => !v)}>
              <Text style={[styles.link, { fontSize: 18, marginVertical: 4 }]}>{pretty(tripStart)}</Text>
            </TouchableOpacity>
            {showStartPicker ? (
              <DateTimePicker
                value={new Date(toNum(tripStart) * 86_400_000)}
                mode="date"
                display={Platform.OS === 'ios' ? 'inline' : 'default'}
                onChange={(_e, d) => {
                  if (Platform.OS !== 'ios') setShowStartPicker(false);
                  if (d) setTripStart(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`);
                }}
              />
            ) : null}

            <Text style={[styles.small, { marginTop: 8 }]}>Days in the area (1 for a day trip)</Text>
            <View style={{ flexDirection: 'row', alignItems: 'center', marginVertical: 4 }}>
              <TouchableOpacity onPress={() => setTripDays(String(Math.max(1, parsedDays - 1)))} style={{ padding: 8 }}>
                <Text style={[styles.link, { fontSize: 24 }]}>-</Text>
              </TouchableOpacity>
              <TextInput
                value={tripDays}
                onChangeText={(v) => setTripDays(v.replace(/[^0-9]/g, ''))}
                keyboardType="number-pad"
                maxLength={3}
                style={{ minWidth: 60, textAlign: 'center', fontSize: 20, color: text, borderWidth: 1, borderColor: sub, borderRadius: 8, paddingVertical: 6 }}
              />
              <TouchableOpacity onPress={() => setTripDays(String(Math.min(365, parsedDays + 1)))} style={{ padding: 8 }}>
                <Text style={[styles.link, { fontSize: 24 }]}>+</Text>
              </TouchableOpacity>
            </View>
            <Text style={styles.small}>Leave {pretty(tripEnd)}</Text>

            <Text style={[styles.small, { marginTop: 12 }]}>Note</Text>
            <TextInput
              value={tripNote}
              onChangeText={setTripNote}
              placeholder="e.g. Palma refit, crew visa run"
              placeholderTextColor={sub}
              maxLength={80}
              style={{ fontSize: 16, color: text, borderWidth: 1, borderColor: sub, borderRadius: 8, padding: 10, marginTop: 4 }}
            />

            <View style={{ flexDirection: 'row', justifyContent: 'space-between', marginTop: 20 }}>
              {editing ? (
                <TouchableOpacity onPress={removeTrip} disabled={saving}>
                  <Text style={[styles.link, { color: colors.error }]}>Delete</Text>
                </TouchableOpacity>
              ) : <View />}
              <View style={{ flexDirection: 'row', gap: 24 }}>
                <TouchableOpacity onPress={() => setEditorOpen(false)} disabled={saving}>
                  <Text style={styles.link}>Cancel</Text>
                </TouchableOpacity>
                <TouchableOpacity onPress={saveTrip} disabled={saving}>
                  <Text style={[styles.link, { fontWeight: 'bold' }]}>{saving ? 'Saving...' : 'Save'}</Text>
                </TouchableOpacity>
              </View>
            </View>
          </View>
        </KeyboardAvoidingView>
      </Modal>
    </View>
  );
}

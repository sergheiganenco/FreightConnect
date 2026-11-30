import React, { useState, useEffect, useCallback } from 'react';
import { View, Text, ScrollView, TextInput, TouchableOpacity, StyleSheet } from 'react-native';
import api from '../services/api';
import { errMsg } from '../services/errors';
import { COLORS } from '../constants/config';
import ActionButton from '../components/ActionButton';
import StateView from '../components/StateView';

// Same statuses as the web page; personal use and yard moves must say why (the server refuses without a note).
const STATUSES = [
  { key: 'OFF_DUTY', label: 'Off Duty' },
  { key: 'SLEEPER_BERTH', label: 'Sleeper Berth' },
  { key: 'DRIVING', label: 'Driving' },
  { key: 'ON_DUTY_NOT_DRIVING', label: 'On Duty (Not Driving)' },
  { key: 'PERSONAL_CONVEYANCE', label: 'Personal Use', needsNote: true },
  { key: 'YARD_MOVE', label: 'Yard Move', needsNote: true },
];
const statusLabel = (key) => STATUSES.find((s) => s.key === key)?.label || key;

function fmtMinutes(mins) {
  if (mins == null) return '--';
  const h = Math.floor(Math.abs(mins) / 60);
  const m = Math.round(Math.abs(mins) % 60);
  return `${mins < 0 ? '-' : ''}${h}h ${String(m).padStart(2, '0')}m`;
}
const fmtTime = (d) => new Date(d).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });

export default function HoursScreen() {
  const [today, setToday] = useState(null);
  const [summary, setSummary] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(null); // the status being confirmed
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [changeError, setChangeError] = useState('');

  const load = useCallback(async () => {
    setError('');
    try {
      const [t, s] = await Promise.all([api.get('/eld/today'), api.get('/eld/summary')]);
      setToday(t.data);
      setSummary(s.data);
    } catch (err) {
      setError(errMsg(err, 'Could not load your hours.'));
    }
    setLoading(false);
  }, []);
  useEffect(() => { load(); }, [load]);

  const pick = (status) => {
    if (status.key === today?.currentStatus) return;
    setPending(status); setNote(''); setChangeError('');
  };

  const confirm = async () => {
    setBusy(true); setChangeError('');
    try {
      await api.post('/eld/status', { status: pending.key, notes: note.trim() || undefined });
      setPending(null);
      await load();
    } catch (err) {
      setChangeError(errMsg(err, 'Could not change your status'));
    }
    setBusy(false);
  };

  const remaining = today?.remaining || {};
  const events = [...(today?.events || [])].reverse();

  return (
    <ScrollView style={styles.container} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
      <StateView loading={loading} error={error} onRetry={load}>
        <Text style={styles.advisory}>
          Advisory planner, not an FMCSA-registered ELD. Keep using your registered ELD as your legal log.
        </Text>

        <View style={styles.card}>
          <Text style={styles.label}>Current status</Text>
          <Text style={styles.current}>{statusLabel(today?.currentStatus)}</Text>
          {today?.liveActiveMinutes > 0 && <Text style={styles.muted}>Active for {fmtMinutes(today.liveActiveMinutes)}</Text>}
          {today?.carriedOver && (
            <Text style={styles.muted}>
              {statusLabel(today.carriedOver.status)} since {new Date(today.carriedOver.startTime).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })} (started on an earlier day).
            </Text>
          )}
        </View>

        <View style={styles.card}>
          <Text style={styles.sectionTitle}>Time left</Text>
          <Stat label="Drive time left" value={fmtMinutes(remaining.driveMinutes)} color={COLORS.success} />
          <Stat label="On-duty window left" value={fmtMinutes(remaining.onDutyMinutes)} color={COLORS.warning} />
          <Stat label={`Cycle left (${summary?.cycleHours ?? 70}h / ${summary?.cycleDays ?? 8} days)`} value={summary ? `${summary.remainingCycleHours}h` : '--'} color={COLORS.indigo} />
          {remaining.breakDueIn != null && <Stat label="30-minute break due in" value={fmtMinutes(remaining.breakDueIn)} color={COLORS.info} />}
        </View>

        {(today?.violations || []).length > 0 && (
          <View style={[styles.card, { borderColor: COLORS.error }]}>
            <Text style={styles.sectionTitle}>Violations / warnings</Text>
            {today.violations.map((v, i) => (
              <Text key={i} style={{ color: v.severity === 'violation' ? COLORS.error : COLORS.warning, fontSize: 13, marginTop: 4 }}>{v.message}</Text>
            ))}
          </View>
        )}

        <View style={styles.card}>
          <Text style={styles.sectionTitle}>Change status</Text>
          {STATUSES.map((s) => (
            <TouchableOpacity
              key={s.key}
              style={[styles.status, s.key === today?.currentStatus && styles.statusOn, pending?.key === s.key && styles.statusPending]}
              onPress={() => pick(s)}
              disabled={busy}
            >
              <Text style={[styles.statusText, s.key === today?.currentStatus && { color: '#fff' }]}>{s.label}</Text>
            </TouchableOpacity>
          ))}
          {pending && (
            <View style={{ marginTop: 12 }}>
              <Text style={styles.name}>Change to {pending.label}</Text>
              <TextInput
                style={styles.input}
                value={note}
                onChangeText={setNote}
                placeholder={pending.needsNote ? 'Reason (required)' : 'Notes (optional)'}
                placeholderTextColor={COLORS.textMuted}
                maxLength={500}
              />
              {!!changeError && <Text style={styles.errorText}>{changeError}</Text>}
              <ActionButton label="Confirm" color={COLORS.success} onPress={confirm} disabled={busy || (pending.needsNote && !note.trim())} />
              <ActionButton label="Cancel" color={COLORS.textMuted} onPress={() => setPending(null)} disabled={busy} />
            </View>
          )}
        </View>

        <View style={styles.card}>
          <Text style={styles.sectionTitle}>Today's events</Text>
          {events.length === 0 && <Text style={styles.muted}>No entries today.</Text>}
          {events.map((e) => (
            <View key={e._id || e.startTime} style={styles.event}>
              <Text style={styles.name}>{statusLabel(e.status)}</Text>
              <Text style={styles.muted}>
                {fmtTime(e.startTime)} to {e.endTime ? fmtTime(e.endTime) : 'now'}{e.notes ? ` · ${e.notes}` : ''}
              </Text>
            </View>
          ))}
        </View>
      </StateView>
    </ScrollView>
  );
}

function Stat({ label, value, color }) {
  return (
    <View style={styles.stat}>
      <Text style={styles.muted}>{label}</Text>
      <Text style={[styles.statValue, { color }]}>{value}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: COLORS.bgDark },
  content: { padding: 16, paddingBottom: 100, width: '100%', maxWidth: 600, alignSelf: 'center' },
  advisory: { color: COLORS.textMuted, fontSize: 12, marginBottom: 12 },
  card: { backgroundColor: COLORS.bgCard, borderRadius: 12, padding: 16, marginBottom: 12, borderWidth: 1, borderColor: COLORS.border },
  sectionTitle: { color: '#fff', fontSize: 15, fontWeight: '700', marginBottom: 8 },
  label: { color: COLORS.textMuted, fontSize: 12, textTransform: 'uppercase', letterSpacing: 1 },
  current: { color: '#fff', fontSize: 22, fontWeight: '800', marginTop: 4 },
  stat: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: 6, gap: 12 },
  statValue: { fontSize: 16, fontWeight: '700' },
  status: { minHeight: 46, borderRadius: 10, borderWidth: 1, borderColor: COLORS.border, backgroundColor: COLORS.bgInput, justifyContent: 'center', paddingHorizontal: 14, marginBottom: 8 },
  statusOn: { backgroundColor: COLORS.primary, borderColor: COLORS.primary },
  statusPending: { borderColor: COLORS.warning },
  statusText: { color: COLORS.textMuted, fontWeight: '700', fontSize: 14 },
  input: { color: '#fff', backgroundColor: COLORS.bgInput, borderRadius: 10, borderWidth: 1, borderColor: COLORS.border, padding: 12, marginVertical: 8 },
  errorText: { color: COLORS.error, fontSize: 13, marginBottom: 8 },
  event: { paddingVertical: 6 },
  name: { color: '#fff', fontSize: 14, fontWeight: '700' },
  muted: { color: COLORS.textMuted, fontSize: 13, marginTop: 2 },
});

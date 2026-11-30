import React, { useState, useEffect, useCallback } from 'react';
import { View, Text, StyleSheet } from 'react-native';
import api from '../services/api';
import { errMsg } from '../services/errors';
import { COLORS } from '../constants/config';
import ActionButton from './ActionButton';

// The waiting clock at a pickup or delivery: arrival, free time left, and the fee building up after it.
// Mirrors the web DetentionClock for a carrier (arrival is also recorded automatically when GPS is on).
const money = (cents) => `$${(Math.max(0, cents) / 100).toFixed(2)}`;
const clock = (ms) => {
  const m = Math.max(0, Math.floor(ms / 60000));
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
};
const time = (d) => new Date(d).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export default function DetentionClock({ load }) {
  const [events, setEvents] = useState(null);
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const fetchEvents = useCallback(async () => {
    try {
      const { data } = await api.get(`/detention/load/${load._id}`);
      setEvents((Array.isArray(data) ? data : []).filter((e) => e.closedReason !== 'cancelled'));
    } catch (err) {
      setError(errMsg(err, 'Could not load the waiting time.'));
      setEvents([]);
    }
  }, [load._id]);
  useEffect(() => { fetchEvents(); }, [fetchEvents]);

  const waiting = (events || []).some((e) => e.arrivedAt && !e.departedAt);
  useEffect(() => {
    if (!waiting) return undefined;
    const t = setInterval(() => setNow(Date.now()), 30000);
    return () => clearInterval(t);
  }, [waiting]);

  if (!events) return null;
  const stopType = load.status === 'accepted' ? 'pickup' : 'delivery';
  const here = events.find((e) => e.stopType === stopType && (e.stopIndex || 0) === 0);

  const act = async (request) => {
    setBusy(true); setError('');
    try { await request(); await fetchEvents(); setNow(Date.now()); }
    catch (err) { setError(errMsg(err, 'That did not work. Try again.')); }
    setBusy(false);
  };

  return (
    <View style={styles.card}>
      <Text style={styles.title}>Waiting time</Text>
      {!!error && <Text style={styles.error}>{error}</Text>}
      {events.map((e) => {
        const elapsed = (e.departedAt ? new Date(e.departedAt).getTime() : now) - new Date(e.arrivedAt).getTime();
        const freeMs = (e.freeMinutes ?? 120) * 60000;
        const overMs = Math.max(0, elapsed - freeMs);
        const owed = Math.round((overMs / 3600000) * (e.detentionRateCents ?? 7500));
        const byHand = e.arrivalAuthenticated === false || e.departureAuthenticated === false;
        const freeEnds = time(new Date(e.arrivedAt).getTime() + freeMs);
        return (
          <View key={e._id} style={styles.event}>
            <Text style={styles.name}>{e.stopType === 'pickup' ? 'Pickup' : 'Delivery'}{e.facilityName ? `: ${e.facilityName}` : ''}</Text>
            <Text style={styles.muted}>Arrived {time(e.arrivedAt)}{e.departedAt ? ` · left ${time(e.departedAt)}` : ''}</Text>
            <Text style={styles.muted}>
              {e.departedAt ? `On site ${clock(elapsed)}.` : `On site ${clock(elapsed)} so far.`}{' '}
              {overMs > 0 ? `Free time (${clock(freeMs)}) ended ${freeEnds}.` : `Free time ends ${freeEnds}.`}
            </Text>
            <Text style={[styles.status, { color: overMs > 0 ? COLORS.warning : COLORS.success }]}>
              {overMs > 0
                ? `Detention ${clock(overMs)} · ${money(owed)}`
                : e.departedAt ? 'No detention' : `${clock(freeMs - elapsed)} free time left`}
            </Text>
            {byHand && <Text style={styles.muted}>Time entered by hand</Text>}
            {!e.departedAt && (
              <View style={{ marginTop: 8 }}>
                <ActionButton label="I have left this facility" color={COLORS.indigo} disabled={busy}
                  onPress={() => act(() => api.patch(`/detention/depart/${e._id}`, {}))} />
              </View>
            )}
          </View>
        );
      })}
      {!here && (
        <View style={{ marginTop: events.length ? 8 : 0 }}>
          <ActionButton label={`I have arrived at the ${stopType} facility`} color={COLORS.info} disabled={busy}
            onPress={() => act(() => api.post(`/detention/check-in/${load._id}`, { stopType }))} />
          <Text style={styles.muted}>
            Starts the waiting clock. Arrival is recorded automatically when location tracking is on; use this if it was not.
            Detention is ${((events[0]?.detentionRateCents ?? 7500) / 100).toFixed(0)} per hour after the free time, and a time entered by hand needs the shipper's approval.
          </Text>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { backgroundColor: COLORS.bgCard, borderRadius: 12, padding: 16, marginBottom: 12, borderWidth: 1, borderColor: COLORS.border },
  title: { color: '#fff', fontSize: 15, fontWeight: '700', marginBottom: 8 },
  event: { borderWidth: 1, borderColor: COLORS.border, borderRadius: 10, padding: 12, marginBottom: 8 },
  name: { color: '#fff', fontSize: 14, fontWeight: '700' },
  muted: { color: COLORS.textMuted, fontSize: 13, marginTop: 2 },
  status: { fontSize: 14, fontWeight: '700', marginTop: 6 },
  error: { color: COLORS.error, fontSize: 13, marginBottom: 8 },
});

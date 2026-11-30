import React, { useState, useEffect } from 'react';
import { View, Text, ScrollView, StyleSheet, Alert } from 'react-native';
import api from '../services/api';
import { errMsg } from '../services/errors';
import { COLORS } from '../constants/config';
import { useAuth } from '../context/AuthContext';
import ActionButton from '../components/ActionButton';
import StateView from '../components/StateView';
import TruckPicker from '../components/TruckPicker';

const money = (cents) => (cents == null ? '—' : (cents / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' }));
const miles = (n) => `${Math.round(n)} mi`;
const fmtTime = (d) => new Date(d).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

export default function NextLoadsScreen() {
  const { user } = useAuth();
  const isDriver = user?.companyRole === 'driver'; // booking is for the office; a driver asks
  const [trucks, setTrucks] = useState([]);
  const [truckId, setTruckId] = useState('');
  const [result, setResult] = useState(null);
  const [loading, setLoading] = useState(true);
  const [planning, setPlanning] = useState(false);
  const [error, setError] = useState('');
  const [asking, setAsking] = useState(false);

  const loadFleet = async () => {
    setError(''); setLoading(true);
    try {
      const { data } = await api.get('/users/fleet');
      const ids = (data.fleet || []).map((t) => t.truckId);
      setTrucks(ids);
      setTruckId((cur) => cur || ids[0] || '');
    } catch (err) {
      setError(errMsg(err, 'Could not load your trucks.'));
    }
    setLoading(false);
  };
  useEffect(() => { loadFleet(); }, []);

  const plan = async () => {
    setPlanning(true); setResult(null);
    try {
      const { data } = await api.get('/autopilot/plan', { params: { truckId } });
      setResult(data.data);
    } catch (err) {
      Alert.alert('Error', errMsg(err, 'Could not plan loads'));
    }
    setPlanning(false);
  };

  const ask = async (p) => {
    setAsking(true);
    try {
      const { data } = await api.post('/autopilot/request', { truckId: result.truck?.truckId || truckId, loadIds: p.loadIds });
      Alert.alert('Dispatch asked', data.data.alreadyAsked
        ? 'You already asked for this plan. Dispatch has it.'
        : 'Sent to dispatch. You will see the load in your loads once it is booked.');
    } catch (err) {
      Alert.alert('Error', errMsg(err, 'Could not send the request'));
    }
    setAsking(false);
  };

  return (
    <ScrollView style={styles.container} contentContainerStyle={styles.content}>
      <StateView loading={loading} error={error} onRetry={loadFleet}>
        <Text style={styles.muted}>
          Finds the best chain of up to 3 open loads this truck can run on time and within hours-of-service. Distances are estimates.
        </Text>
        <View style={styles.card}>
          {trucks.length === 0
            ? <Text style={styles.muted}>Your company has no trucks on file. A manager adds them under Fleet.</Text>
            : (
              <>
                <TruckPicker trucks={trucks} value={truckId} onChange={(t) => { setTruckId(t); setResult(null); }} />
                <View style={{ marginTop: 12 }}>
                  <ActionButton label="Plan my next loads" color={COLORS.primary} onPress={plan} disabled={!truckId || planning} />
                </View>
              </>
            )}
        </View>

        {planning && <StateView loading />}

        {result && (
          <>
            {(result.notes || []).map((n) => <Text key={n} style={styles.note}>{n}</Text>)}
            {result.plans.length === 0 && <Text style={styles.muted}>No feasible loads right now.</Text>}
            {result.plans.map((p, i) => (
              <View key={p.loadIds.join('-')} style={styles.card}>
                <Text style={styles.sectionTitle}>Plan {i + 1}: {p.legs.length} load{p.legs.length > 1 ? 's' : ''}</Text>
                {p.legs.map((leg) => (
                  <View key={leg.loadId} style={styles.leg}>
                    <Text style={styles.muted}>Drive {miles(leg.deadheadMiles)} empty{leg.milesAreEstimated ? ' (estimated)' : ''}</Text>
                    <Text style={styles.name}>Pickup {leg.load.origin} — {fmtTime(leg.arrivePickupAt)}</Text>
                    <Text style={styles.name}>Delivery {leg.load.destination} — {fmtTime(leg.arriveDeliveryAt)}</Text>
                    <Text style={styles.detail}>{leg.load.title} · {miles(leg.loadedMiles)} loaded · {money(leg.rateCents)} · {leg.load.equipmentType}</Text>
                  </View>
                ))}
                <Text style={styles.muted}>
                  Revenue {money(p.totals.revenueCents)} · {miles(p.totals.totalMiles)} total · {miles(p.totals.deadheadMiles)} empty ({p.totals.deadheadPct}%)
                </Text>
                {(p.warnings || []).map((w) => <Text key={w} style={styles.note}>{w}</Text>)}
                <View style={{ marginTop: 10 }}>
                  {isDriver
                    ? <ActionButton label="Ask dispatch to book" color={COLORS.success} onPress={() => ask(p)} disabled={asking} />
                    : <Text style={styles.muted}>Booking is done from the web planner.</Text>}
                </View>
              </View>
            ))}
          </>
        )}
      </StateView>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: COLORS.bgDark },
  content: { padding: 16, paddingBottom: 100, width: '100%', maxWidth: 600, alignSelf: 'center' },
  card: { backgroundColor: COLORS.bgCard, borderRadius: 12, padding: 16, marginBottom: 12, borderWidth: 1, borderColor: COLORS.border },
  sectionTitle: { color: '#fff', fontSize: 15, fontWeight: '700', marginBottom: 8 },
  leg: { borderLeftWidth: 2, borderLeftColor: COLORS.primary, paddingLeft: 10, marginBottom: 10 },
  name: { color: '#fff', fontSize: 14, fontWeight: '600', marginTop: 2 },
  detail: { color: '#a78bfa', fontSize: 13, marginTop: 2 },
  muted: { color: COLORS.textMuted, fontSize: 13, marginBottom: 4 },
  note: { color: COLORS.warning, fontSize: 13, marginBottom: 8 },
});

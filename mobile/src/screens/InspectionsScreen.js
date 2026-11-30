import React, { useState, useEffect, useCallback } from 'react';
import { View, Text, ScrollView, TextInput, TouchableOpacity, StyleSheet, Alert } from 'react-native';
import api from '../services/api';
import { errMsg } from '../services/errors';
import { COLORS } from '../constants/config';
import ActionButton from '../components/ActionButton';
import StateView from '../components/StateView';
import TruckPicker from '../components/TruckPicker';

const TYPES = [['pre_trip', 'Pre-trip'], ['post_trip', 'Post-trip']];
const fmt = (d) => new Date(d).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export default function InspectionsScreen() {
  const [lists, setLists] = useState({ items: [], trucks: [] });
  const [reports, setReports] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const [truckId, setTruckId] = useState('');
  const [type, setType] = useState('pre_trip');
  const [defects, setDefects] = useState({}); // item -> note, present when ticked
  const [safe, setSafe] = useState(true);
  const [remarks, setRemarks] = useState('');
  const [signedName, setSignedName] = useState('');

  const load = useCallback(async () => {
    setError('');
    try {
      const [c, r] = await Promise.all([api.get('/dvir/checklist'), api.get('/dvir')]);
      const trucks = c.data.trucks || [];
      setLists({ items: c.data.data || [], trucks });
      setReports(r.data.data || []);
      setTruckId((cur) => cur || (trucks.length === 1 ? trucks[0] : ''));
    } catch (err) {
      setError(errMsg(err, 'Could not load inspections.'));
    }
    setLoading(false);
  }, []);
  useEffect(() => { load(); }, [load]);

  const toggle = (item) => setDefects((d) => {
    const next = { ...d };
    if (item in next) delete next[item]; else next[item] = '';
    return next;
  });

  const ticked = Object.keys(defects);
  const unsafeUnsigned = !safe && ticked.length === 0;
  const ready = !!truckId && signedName.trim().length >= 2 && !unsafeUnsigned;

  const submit = async () => {
    setBusy(true);
    try {
      await api.post('/dvir', {
        truckId, type, safeToOperate: safe, remarks, signedName,
        defects: ticked.map((item) => ({ item, note: defects[item] })),
      });
      Alert.alert('Filed', 'Inspection report filed.');
      setDefects({}); setSafe(true); setRemarks(''); setSignedName('');
      await load();
    } catch (err) {
      Alert.alert('Error', errMsg(err, 'Could not file the report'));
    }
    setBusy(false);
  };

  const outOfService = [...new Set(reports.filter((r) => r.outOfService).map((r) => `truck ${r.truckId}`))];

  return (
    <ScrollView style={styles.container} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
      <StateView loading={loading} error={error} onRetry={load}>
        {outOfService.length > 0 && (
          <View style={[styles.card, { borderColor: COLORS.error }]}>
            <Text style={styles.errorText}>
              Out of service: {outOfService.join(', ')}. A truck reported unsafe cannot start a load until a manager certifies the repair.
            </Text>
          </View>
        )}

        <View style={styles.card}>
          <Text style={styles.sectionTitle}>New inspection report</Text>
          <Text style={styles.label}>Truck</Text>
          {lists.trucks.length === 0
            ? <Text style={styles.warn}>Your company has no trucks on file. A manager adds them under Fleet.</Text>
            : <TruckPicker trucks={lists.trucks} value={truckId} onChange={setTruckId} />}

          <Text style={styles.label}>Type</Text>
          <View style={styles.row}>
            {TYPES.map(([value, label]) => <Choice key={value} label={label} on={type === value} onPress={() => setType(value)} />)}
          </View>

          <Text style={styles.label}>Tick anything that has a defect</Text>
          {lists.items.map((item) => (
            <View key={item}>
              <TouchableOpacity style={styles.check} onPress={() => toggle(item)}>
                <Text style={styles.box}>{item in defects ? '☑' : '☐'}</Text>
                <Text style={styles.checkText}>{item}</Text>
              </TouchableOpacity>
              {item in defects && (
                <TextInput
                  style={styles.input}
                  value={defects[item]}
                  onChangeText={(t) => setDefects((d) => ({ ...d, [item]: t }))}
                  placeholder={`What is wrong: ${item}`}
                  placeholderTextColor={COLORS.textMuted}
                  maxLength={300}
                />
              )}
            </View>
          ))}

          <Text style={styles.label}>Is the truck safe to operate?</Text>
          <View style={styles.row}>
            <Choice label="Yes" on={safe} onPress={() => setSafe(true)} />
            <Choice label="No, out of service" on={!safe} danger onPress={() => setSafe(false)} />
          </View>
          {!safe && (
            <Text style={unsafeUnsigned ? styles.errorText : styles.warn}>
              {unsafeUnsigned
                ? 'Tick the defect that makes the truck unsafe.'
                : 'This truck will not be able to start a load until a manager certifies the repair.'}
            </Text>
          )}

          <Text style={styles.label}>Remarks</Text>
          <TextInput style={[styles.input, { minHeight: 70, textAlignVertical: 'top' }]} value={remarks} onChangeText={setRemarks} multiline maxLength={1000} />

          <Text style={styles.label}>Type your full name to sign</Text>
          <TextInput style={styles.input} value={signedName} onChangeText={setSignedName} maxLength={120} />

          <ActionButton label="Sign and file" color={COLORS.success} onPress={submit} disabled={busy || !ready} />
        </View>

        <Text style={styles.heading}>Recent reports</Text>
        {reports.length === 0 && <Text style={styles.muted}>No inspection reports yet.</Text>}
        {reports.map((r) => (
          <View key={r._id} style={styles.card}>
            <Text style={styles.name}>
              Truck {r.truckId}{r.trailerId ? ` · trailer ${r.trailerId}` : ''} · {r.type === 'pre_trip' ? 'Pre-trip' : 'Post-trip'}
            </Text>
            <Text style={styles.muted}>{fmt(r.createdAt)} · {r.driverName}</Text>
            <Text style={[styles.verdict, { color: r.outOfService ? COLORS.error : r.defects.length ? COLORS.warning : COLORS.success }]}>
              {r.outOfService ? 'Out of service' : r.defects.length ? (r.repair ? 'Certified' : 'Defects noted') : 'No defects'}
            </Text>
            {r.defects.map((d) => <Text key={d.item} style={styles.muted}>• {d.item}{d.note ? `: ${d.note}` : ''}</Text>)}
            {!!r.remarks && <Text style={styles.muted}>{r.remarks}</Text>}
            {!!r.repair && (
              <Text style={styles.muted}>
                {r.repair.repaired ? 'Repair certified' : 'Certified: no repair needed for safe operation'} by {r.repair.certifiedName}, {fmt(r.repair.at)}{r.repair.note ? `. ${r.repair.note}` : ''}
              </Text>
            )}
          </View>
        ))}
      </StateView>
    </ScrollView>
  );
}

function Choice({ label, on, onPress, danger }) {
  const color = danger ? COLORS.error : COLORS.primary;
  return (
    <TouchableOpacity style={[styles.choice, on && { backgroundColor: color, borderColor: color }]} onPress={onPress}>
      <Text style={[styles.choiceText, on && { color: '#fff' }]}>{label}</Text>
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: COLORS.bgDark },
  content: { padding: 16, paddingBottom: 100, width: '100%', maxWidth: 600, alignSelf: 'center' },
  card: { backgroundColor: COLORS.bgCard, borderRadius: 12, padding: 16, marginBottom: 12, borderWidth: 1, borderColor: COLORS.border },
  sectionTitle: { color: '#fff', fontSize: 15, fontWeight: '700', marginBottom: 4 },
  heading: { color: '#fff', fontSize: 16, fontWeight: '700', marginVertical: 8 },
  label: { color: COLORS.textMuted, fontSize: 12, textTransform: 'uppercase', letterSpacing: 1, marginTop: 14, marginBottom: 8 },
  row: { flexDirection: 'row', gap: 8 },
  choice: { flex: 1, minHeight: 44, borderRadius: 10, borderWidth: 1, borderColor: COLORS.border, backgroundColor: COLORS.bgInput, justifyContent: 'center', alignItems: 'center', paddingHorizontal: 6 },
  choiceText: { color: COLORS.textMuted, fontWeight: '700', fontSize: 14, textAlign: 'center' },
  check: { flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 44 },
  box: { color: '#fff', fontSize: 22 },
  checkText: { color: '#fff', fontSize: 14, flexShrink: 1 },
  input: { color: '#fff', backgroundColor: COLORS.bgInput, borderRadius: 10, borderWidth: 1, borderColor: COLORS.border, padding: 12, marginBottom: 8 },
  warn: { color: COLORS.warning, fontSize: 13, marginTop: 8 },
  errorText: { color: COLORS.error, fontSize: 13, marginTop: 8 },
  name: { color: '#fff', fontSize: 14, fontWeight: '700' },
  muted: { color: COLORS.textMuted, fontSize: 13, marginTop: 2 },
  verdict: { fontSize: 13, fontWeight: '700', marginTop: 6 },
});

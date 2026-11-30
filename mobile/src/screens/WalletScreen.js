import React, { useState, useEffect, useCallback } from 'react';
import { View, Text, ScrollView, StyleSheet } from 'react-native';
import api from '../services/api';
import { errMsg } from '../services/errors';
import { COLORS } from '../constants/config';
import StateView from '../components/StateView';

const KIND_LABELS = {
  registration: 'Registration', annual_inspection: 'Annual inspection', insurance_card: 'Insurance card',
  ifta_license: 'IFTA licence', irp_cab_card: 'IRP cab card', permit: 'Permit', lease_agreement: 'Lease agreement',
  cdl: 'CDL', medical_card: 'Medical card', hazmat_endorsement: 'Hazmat endorsement', twic: 'TWIC', other: 'Other',
};
const day = (d) => new Date(d).toLocaleDateString(undefined, { dateStyle: 'medium' });

// Expired, expiring within 30 days, or valid: the same thresholds as the web wallet.
function expiry(expiresAt) {
  if (!expiresAt) return { text: 'No expiry date', color: COLORS.textMuted };
  const days = Math.floor((new Date(expiresAt).getTime() - Date.now()) / 86400000);
  if (days < 0) return { text: `Expired ${day(expiresAt)}`, color: COLORS.error };
  if (days <= 30) return { text: `Expires ${day(expiresAt)}`, color: COLORS.warning };
  return { text: `Valid to ${day(expiresAt)}`, color: COLORS.success };
}

export default function WalletScreen() {
  const [docs, setDocs] = useState([]);
  const [drivers, setDrivers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    setError('');
    try {
      const [d, c] = await Promise.all([api.get('/compliance-docs'), api.get('/dvir/checklist')]);
      setDocs(d.data.data || []);
      setDrivers(c.data.drivers || []);
    } catch (err) {
      setError(errMsg(err, 'Could not load the documents.'));
    }
    setLoading(false);
  }, []);
  useEffect(() => { load(); }, [load]);

  const subjectName = (d) => {
    if (d.subjectType === 'company') return 'Company';
    if (d.subjectType === 'driver') return drivers.find((x) => x.driverId === d.subjectId)?.name || 'Driver';
    return `${d.subjectType === 'truck' ? 'Truck' : 'Trailer'} ${d.subjectId}`;
  };

  return (
    <ScrollView style={styles.container} contentContainerStyle={styles.content}>
      <StateView loading={loading} error={error} onRetry={load}>
        {docs.length === 0 && <Text style={styles.muted}>No documents yet. Your company office adds them.</Text>}
        {docs.map((d) => {
          const e = expiry(d.expiresAt);
          return (
            <View key={d._id} style={styles.card}>
              <Text style={styles.name}>{d.label || KIND_LABELS[d.kind] || d.kind}</Text>
              <Text style={styles.muted}>
                {subjectName(d)}{d.label ? ` · ${KIND_LABELS[d.kind] || d.kind}` : ''}{d.number ? ` · No. ${d.number}` : ''}
              </Text>
              <Text style={[styles.expiry, { color: e.color }]}>{e.text}</Text>
            </View>
          );
        })}
      </StateView>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: COLORS.bgDark },
  content: { padding: 16, paddingBottom: 100, width: '100%', maxWidth: 600, alignSelf: 'center' },
  card: { backgroundColor: COLORS.bgCard, borderRadius: 12, padding: 16, marginBottom: 12, borderWidth: 1, borderColor: COLORS.border },
  name: { color: '#fff', fontSize: 15, fontWeight: '700' },
  muted: { color: COLORS.textMuted, fontSize: 13, marginTop: 2 },
  expiry: { fontSize: 14, fontWeight: '700', marginTop: 8 },
});

import React, { useState } from 'react';
import { View, Text, TextInput, TouchableOpacity, StyleSheet, Alert } from 'react-native';
import api from '../services/api';
import { errMsg } from '../services/errors';
import { COLORS } from '../constants/config';
import ActionButton from './ActionButton';

const TYPES = [['breakdown', 'Breakdown'], ['accident', 'Accident']];

// Carrier reports a breakdown or accident on a booked load. The server sets the severity and tells the shipper and the office.
export default function ReportIssue({ loadId }) {
  const [open, setOpen] = useState(false);
  const [type, setType] = useState('breakdown');
  const [description, setDescription] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    setBusy(true);
    try {
      await api.post('/exceptions', { loadId, type, title: type === 'accident' ? 'Accident' : 'Breakdown', description: description.trim() });
      Alert.alert('Reported', 'The shipper and your office have been told.');
      setDescription('');
      setOpen(false);
    } catch (err) {
      Alert.alert('Error', errMsg(err, 'Could not send the report'));
    }
    setBusy(false);
  };

  if (!open) return <ActionButton label="Report breakdown / accident" color={COLORS.error} onPress={() => setOpen(true)} />;
  return (
    <View style={styles.card}>
      <Text style={styles.title}>Report breakdown / accident</Text>
      <View style={styles.types}>
        {TYPES.map(([value, label]) => (
          <TouchableOpacity key={value} style={[styles.type, type === value && styles.typeOn]} onPress={() => setType(value)}>
            <Text style={[styles.typeText, type === value && { color: '#fff' }]}>{label}</Text>
          </TouchableOpacity>
        ))}
      </View>
      <TextInput
        style={styles.input}
        value={description}
        onChangeText={setDescription}
        placeholder="What happened, and where are you?"
        placeholderTextColor={COLORS.textMuted}
        multiline
      />
      <ActionButton label="Send report" color={COLORS.error} onPress={submit} disabled={busy || !description.trim()} />
      <ActionButton label="Cancel" color={COLORS.textMuted} onPress={() => setOpen(false)} disabled={busy} />
    </View>
  );
}

const styles = StyleSheet.create({
  card: { backgroundColor: COLORS.bgCard, borderRadius: 12, padding: 16, marginBottom: 10, borderWidth: 1, borderColor: COLORS.error },
  title: { color: '#fff', fontSize: 15, fontWeight: '700', marginBottom: 10 },
  types: { flexDirection: 'row', gap: 8, marginBottom: 10 },
  type: { flex: 1, minHeight: 44, borderRadius: 10, borderWidth: 1, borderColor: COLORS.border, backgroundColor: COLORS.bgInput, justifyContent: 'center', alignItems: 'center' },
  typeOn: { backgroundColor: COLORS.error, borderColor: COLORS.error },
  typeText: { color: COLORS.textMuted, fontWeight: '700', fontSize: 14 },
  input: { color: '#fff', backgroundColor: COLORS.bgInput, borderRadius: 10, borderWidth: 1, borderColor: COLORS.border, padding: 12, minHeight: 90, textAlignVertical: 'top', marginBottom: 12 },
});

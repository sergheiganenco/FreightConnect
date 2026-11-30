import React from 'react';
import { View, Text, TouchableOpacity, StyleSheet } from 'react-native';
import { COLORS } from '../constants/config';

export default function TruckPicker({ trucks, value, onChange }) {
  return (
    <View style={styles.wrap}>
      {trucks.map((t) => (
        <TouchableOpacity key={t} style={[styles.chip, value === t && styles.chipOn]} onPress={() => onChange(t)}>
          <Text style={[styles.chipText, value === t && styles.chipTextOn]}>{t}</Text>
        </TouchableOpacity>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: { borderRadius: 9999, borderWidth: 1, borderColor: COLORS.border, backgroundColor: COLORS.bgInput, paddingHorizontal: 14, minHeight: 40, justifyContent: 'center' },
  chipOn: { backgroundColor: COLORS.primary, borderColor: COLORS.primary },
  chipText: { color: COLORS.textMuted, fontWeight: '600', fontSize: 14 },
  chipTextOn: { color: '#fff' },
});

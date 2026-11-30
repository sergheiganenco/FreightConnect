import React from 'react';
import { View, Text, TouchableOpacity, StyleSheet } from 'react-native';
import { COLORS } from '../constants/config';

const ITEMS = [
  { screen: 'Inspections', label: 'Inspections', hint: 'Pre-trip and post-trip truck inspection' },
  { screen: 'Wallet', label: 'Wallet', hint: 'Company documents and expiry dates' },
  { screen: 'Hours', label: 'Hours', hint: 'Drive, duty and cycle time left' },
  { screen: 'NextLoads', label: 'Next loads', hint: 'Suggested loads for your truck' },
];

export default function DriverMenuScreen({ navigation }) {
  return (
    <View style={styles.container}>
      {ITEMS.map((i) => (
        <TouchableOpacity key={i.screen} style={styles.item} onPress={() => navigation.navigate(i.screen)}>
          <Text style={styles.label}>{i.label}</Text>
          <Text style={styles.hint}>{i.hint}</Text>
        </TouchableOpacity>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: COLORS.bgDark, padding: 16, width: '100%', maxWidth: 600, alignSelf: 'center' },
  item: { backgroundColor: COLORS.bgCard, borderRadius: 12, padding: 16, marginBottom: 12, borderWidth: 1, borderColor: COLORS.border, minHeight: 64, justifyContent: 'center' },
  label: { color: '#fff', fontSize: 16, fontWeight: '700' },
  hint: { color: COLORS.textMuted, fontSize: 13, marginTop: 2 },
});

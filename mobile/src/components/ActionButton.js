import React from 'react';
import { Text, TouchableOpacity, StyleSheet } from 'react-native';

export default function ActionButton({ label, color, onPress, disabled }) {
  return (
    <TouchableOpacity
      style={[styles.btn, { backgroundColor: color }, disabled && { opacity: 0.5 }]}
      onPress={onPress}
      disabled={disabled}
    >
      <Text style={styles.text}>{label}</Text>
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  btn: { borderRadius: 10, paddingVertical: 14, minHeight: 48, justifyContent: 'center', alignItems: 'center', marginBottom: 10 },
  text: { color: '#000', fontSize: 15, fontWeight: '700' },
});

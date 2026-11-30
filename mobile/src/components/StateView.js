import React from 'react';
import { View, Text, ActivityIndicator, StyleSheet } from 'react-native';
import { COLORS } from '../constants/config';
import ActionButton from './ActionButton';

// Shows a spinner while loading, the server's message with a retry button on error, else the content.
export default function StateView({ loading, error, onRetry, children }) {
  if (loading) {
    return <View style={styles.center}><ActivityIndicator color={COLORS.primary} /></View>;
  }
  if (error) {
    return (
      <View style={styles.center}>
        <Text style={styles.error}>{error}</Text>
        <ActionButton label="Try again" color={COLORS.indigo} onPress={onRetry} />
      </View>
    );
  }
  return children;
}

const styles = StyleSheet.create({
  center: { padding: 24, alignItems: 'center' },
  error: { color: COLORS.error, fontSize: 14, textAlign: 'center', marginBottom: 12 },
});

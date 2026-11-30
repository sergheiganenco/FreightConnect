import React, { useState, useEffect, useCallback } from 'react';
import { Typography, Button, Stack, Box, Divider, Chip, CircularProgress } from '@mui/material';
import api from '../../services/api';
import { status as ST, semantic, surface, text as T } from '../../theme/tokens';

const STOP_COLOR = {
  pending:  semantic.muted,
  arrived:  semantic.warning,
  departed: semantic.success,
  skipped:  ST.disputed,
};

// The stops of a multi-stop load, in order. The carrier marks each one arrived, departed or skipped.
export default function StopsSection({ load, userRole }) {
  const [stops, setStops] = useState(load.stops || []);
  const [stopUpdating, setStopUpdating] = useState(null); // index being updated

  const fetchStops = useCallback(async () => {
    try {
      const { data } = await api.get(`/loads/${load._id}/stops`);
      setStops(data.stops || []);
    } catch { /* non-critical */ }
  }, [load._id]);

  // The parent replaces load.stops when the shipper changes the load; the server copy has the live statuses.
  useEffect(() => {
    setStops(load.stops || []);
    if ((load.stops?.length || 0) > 0) fetchStops();
  }, [load.stops, fetchStops]);

  const handleStopStatus = async (idx, status) => {
    setStopUpdating(idx);
    try {
      await api.put(`/loads/${load._id}/stops/${idx}/status`, { status });
      fetchStops();
    } catch { /* non-critical */ }
    setStopUpdating(null);
  };

  const canUpdate = userRole === 'carrier' && ['accepted', 'in-transit'].includes(load.status);
  if (stops.length === 0) return null;

  return (
    <Box mb={2}>
      <Typography variant="subtitle1" fontWeight={700} mb={1.5}>
        Stops ({stops.length})
      </Typography>
      <Box sx={{ position: 'relative', pl: 3 }}>
        {/* Vertical line */}
        <Box sx={{
          position: 'absolute', left: 10, top: 6, bottom: 6,
          width: 2, bgcolor: surface.indigoBorderLight, borderRadius: 1,
        }} />

        {stops.map((stop, idx) => {
          const color = STOP_COLOR[stop.status] || semantic.muted;
          return (
            <Box key={idx} sx={{ display: 'flex', alignItems: 'flex-start', mb: 2, position: 'relative' }}>
              {/* Stop dot */}
              <Box sx={{
                position: 'absolute', left: -18, top: 4,
                width: 16, height: 16, borderRadius: '50%',
                bgcolor: color, border: '2px solid #fff',
                boxShadow: `0 0 0 2px ${color}44`,
                flexShrink: 0,
              }} />
              <Box flex={1}>
                <Stack direction="row" alignItems="center" flexWrap="wrap" gap={1}>
                  <Typography variant="body2" fontWeight={700}>
                    Stop {stop.sequence} — {stop.type === 'pickup' ? 'Pickup' : 'Delivery'}
                  </Typography>
                  <Chip
                    label={stop.status}
                    size="small"
                    sx={{
                      bgcolor: `${color}22`, color, fontWeight: 700,
                      fontSize: '0.65rem', textTransform: 'capitalize',
                    }}
                  />
                </Stack>
                <Typography variant="caption" sx={{ color: T.secondary, display: 'block' }}>
                  {stop.address}
                </Typography>
                {stop.timeWindow?.start && (
                  <Typography variant="caption" sx={{ color: T.secondary, display: 'block' }}>
                    Window: {new Date(stop.timeWindow.start).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' })}
                    {stop.timeWindow.end && ` → ${new Date(stop.timeWindow.end).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' })}`}
                  </Typography>
                )}
                {stop.contactName && (
                  <Typography variant="caption" sx={{ color: T.secondary, display: 'block' }}>
                    Contact: {stop.contactName}{stop.contactPhone ? ` · ${stop.contactPhone}` : ''}
                  </Typography>
                )}
                {stop.arrivedAt && (
                  <Typography variant="caption" sx={{ color: semantic.warning, display: 'block' }}>
                    Arrived: {new Date(stop.arrivedAt).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' })}
                  </Typography>
                )}
                {stop.departedAt && (
                  <Typography variant="caption" sx={{ color: semantic.success, display: 'block' }}>
                    Departed: {new Date(stop.departedAt).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' })}
                  </Typography>
                )}

                {/* Carrier actions */}
                {canUpdate && stop.status !== 'departed' && stop.status !== 'skipped' && (
                  <Stack direction="row" spacing={0.5} mt={0.5} flexWrap="wrap">
                    {stop.status === 'pending' && (
                      <Button
                        size="small" variant="outlined"
                        disabled={stopUpdating === idx}
                        onClick={() => handleStopStatus(idx, 'arrived')}
                        sx={{ fontSize: '0.72rem', borderRadius: 9999, borderColor: semantic.warning, color: semantic.warning, py: 0.25 }}
                      >
                        {stopUpdating === idx ? <CircularProgress size={12} /> : 'Mark Arrived'}
                      </Button>
                    )}
                    {stop.status === 'arrived' && (
                      <Button
                        size="small" variant="outlined"
                        disabled={stopUpdating === idx}
                        onClick={() => handleStopStatus(idx, 'departed')}
                        sx={{ fontSize: '0.72rem', borderRadius: 9999, borderColor: semantic.success, color: semantic.success, py: 0.25 }}
                      >
                        {stopUpdating === idx ? <CircularProgress size={12} /> : 'Mark Departed'}
                      </Button>
                    )}
                    <Button
                      size="small" variant="text"
                      disabled={stopUpdating === idx}
                      onClick={() => handleStopStatus(idx, 'skipped')}
                      sx={{ fontSize: '0.72rem', borderRadius: 9999, color: semantic.muted, py: 0.25 }}
                    >
                      Skip
                    </Button>
                  </Stack>
                )}
              </Box>
            </Box>
          );
        })}
      </Box>
      <Divider sx={{ mt: 1, borderColor: surface.glassBorder }} />
    </Box>
  );
}

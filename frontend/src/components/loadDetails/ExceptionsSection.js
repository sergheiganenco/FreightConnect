import React, { useState, useEffect, useCallback } from 'react';
import { Typography, Button, Stack, Box, Divider, TextField, Chip, CircularProgress, Collapse, Alert, InputAdornment, Select, MenuItem, FormControl, InputLabel } from '@mui/material';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import ExpandLessIcon from '@mui/icons-material/ExpandLess';
import WarningAmberIcon from '@mui/icons-material/WarningAmber';
import api from '../../services/api';
import { semantic, severity as SEV, exceptionStatus as EXC_ST, surface, text as T, tint, darkFieldSx } from '../../theme/tokens';

const EXCEPTION_TYPES = [
  { value: 'dispute',        label: 'Dispute' },
  { value: 'delay',          label: 'Delay' },
  { value: 'cargo_damage',   label: 'Cargo Damage' },
  { value: 'missed_pickup',  label: 'Missed Pickup' },
  { value: 'overcharge',     label: 'Overcharge' },
  { value: 'breakdown',      label: 'Breakdown (carrier)' },
  { value: 'accident',       label: 'Accident (carrier)' },
  { value: 'other',          label: 'Other' },
];
const EXCEPTION_SEVERITIES = [
  { value: 'low',      label: 'Low' },
  { value: 'medium',   label: 'Medium' },
  { value: 'high',     label: 'High' },
  { value: 'critical', label: 'Critical' },
];

// Problems reported on a booked load (delay, damage, shortage ...): the list and the form to report one.
export default function ExceptionsSection({ load, onOk, userRole }) {
  // ── Exception state ─────────────────────────────────────────────
  const [exceptions, setExceptions] = useState([]);
  const [showExceptions, setShowExceptions] = useState(false);
  const [showExcForm, setShowExcForm] = useState(false);
  const [excType, setExcType] = useState('dispute');
  const [excSeverity, setExcSeverity] = useState('medium');
  const [excTitle, setExcTitle] = useState('');
  const [excDesc, setExcDesc] = useState('');
  const [excClaim, setExcClaim] = useState('');
  const [excSaving, setExcSaving] = useState(false);
  const [excError, setExcError] = useState('');

  // ── Fetch exceptions for this load ─────────────────────────────
  const fetchExceptions = useCallback(async () => {
    try {
      const { data } = await api.get(`/exceptions/load/${load._id}`);
      setExceptions(Array.isArray(data) ? data : []);
    } catch { /* non-critical */ }
  }, [load._id]);

  const canFileException = ['accepted', 'in-transit', 'delivered'].includes(load.status);

  useEffect(() => {
    if (canFileException) fetchExceptions();
  }, [canFileException, fetchExceptions]);

  // ── File a new exception ────────────────────────────────────────
  const handleFileException = async () => {
    if (!excTitle.trim() || !excDesc.trim()) {
      setExcError('Title and description are required.');
      return;
    }
    setExcSaving(true);
    setExcError('');
    try {
      await api.post('/exceptions', {
        loadId: load._id,
        type: excType,
        severity: excSeverity,
        title: excTitle.trim(),
        description: excDesc.trim(),
        claimAmount: excClaim ? Number(excClaim) : undefined,
      });
      setExcTitle(''); setExcDesc(''); setExcClaim('');
      setShowExcForm(false);
      setShowExceptions(true);
      fetchExceptions();
      onOk('Exception filed successfully. The other party and admins have been notified.');
    } catch (err) {
      setExcError(err.response?.data?.error || 'Failed to file exception');
    }
    setExcSaving(false);
  };

  if (!canFileException || (userRole === 'admin' && !exceptions.length)) return null; // admin reads only
  return (
      <Box mb={2}>
        <Divider sx={{ mb: 2, borderColor: surface.glassBorder }} />
        <Stack direction="row" alignItems="center" justifyContent="space-between" mb={1}>
          <Stack direction="row" alignItems="center" spacing={1}>
            <WarningAmberIcon sx={{ color: semantic.orange, fontSize: 20 }} />
            <Typography variant="subtitle1" fontWeight={700}>
              Exceptions {exceptions.length > 0 ? `(${exceptions.length})` : ''}
            </Typography>
          </Stack>
          <Stack direction="row" spacing={1}>
            {exceptions.length > 0 && (
              <Button
                size="small" variant="text"
                endIcon={showExceptions ? <ExpandLessIcon /> : <ExpandMoreIcon />}
                onClick={() => setShowExceptions(v => !v)}
                sx={{ color: T.secondary, fontSize: '0.78rem' }}
              >
                {showExceptions ? 'Hide' : 'View'}
              </Button>
            )}
            {userRole !== 'admin' && <Button
              size="small"
              variant={showExcForm ? 'outlined' : 'contained'}
              startIcon={<WarningAmberIcon />}
              onClick={() => setShowExcForm(v => !v)}
              sx={{
                borderRadius: 9999, fontSize: '0.78rem', fontWeight: 700,
                bgcolor: showExcForm ? 'transparent' : semantic.orange,
                borderColor: semantic.orange, color: showExcForm ? semantic.orange : T.primary,
                '&:hover': { bgcolor: showExcForm ? tint(semantic.orange, 0.08) : '#ea6c0d' },
              }}
            >
              File Exception
            </Button>}
          </Stack>
        </Stack>

        {/* Existing exceptions list */}
        <Collapse in={showExceptions && exceptions.length > 0}>
          <Stack spacing={1} mb={1.5}>
            {exceptions.map(exc => (
              <Box key={exc._id} sx={{
                p: 1.5, borderRadius: 2, border: `1px solid ${SEV[exc.severity]}44`,
                bgcolor: `${SEV[exc.severity]}0a`,
              }}>
                <Stack direction="row" alignItems="center" justifyContent="space-between" flexWrap="wrap" gap={1}>
                  <Typography variant="body2" fontWeight={700}>{exc.title}</Typography>
                  <Stack direction="row" spacing={0.5}>
                    <Chip label={exc.severity} size="small"
                          sx={{ bgcolor: `${SEV[exc.severity]}22`, color: SEV[exc.severity], fontWeight: 700, fontSize: '0.65rem', textTransform: 'capitalize' }} />
                    <Chip label={exc.status} size="small"
                          sx={{ bgcolor: `${EXC_ST[exc.status]}22`, color: EXC_ST[exc.status], fontWeight: 700, fontSize: '0.65rem', textTransform: 'capitalize' }} />
                  </Stack>
                </Stack>
                <Typography variant="caption" sx={{ color: T.secondary, display: 'block', mt: 0.25 }}>
                  {exc.type.replace('_', ' ')} · Filed {new Date(exc.createdAt).toLocaleDateString()}
                </Typography>
                {exc.description && (
                  <Typography variant="caption" sx={{ color: T.secondary, display: 'block', mt: 0.5 }}>
                    {exc.description.length > 120 ? exc.description.slice(0, 120) + '…' : exc.description}
                  </Typography>
                )}
              </Box>
            ))}
          </Stack>
        </Collapse>

        {/* File exception form */}
        <Collapse in={showExcForm}>
          <Stack spacing={1.5} sx={{ p: 2, borderRadius: 2, bgcolor: tint(semantic.orange, 0.06), border: `1px solid ${tint(semantic.orange, 0.2)}` }}>
            <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.5}>
              <FormControl size="small" fullWidth sx={darkFieldSx}>
                <InputLabel>Type</InputLabel>
                <Select value={excType} label="Type" onChange={e => setExcType(e.target.value)}>
                  {EXCEPTION_TYPES.map(t => <MenuItem key={t.value} value={t.value}>{t.label}</MenuItem>)}
                </Select>
              </FormControl>
              <FormControl size="small" fullWidth sx={darkFieldSx}>
                <InputLabel>Severity</InputLabel>
                <Select value={excSeverity} label="Severity" onChange={e => setExcSeverity(e.target.value)}>
                  {EXCEPTION_SEVERITIES.map(s => <MenuItem key={s.value} value={s.value}>{s.label}</MenuItem>)}
                </Select>
              </FormControl>
            </Stack>
            <TextField
              label="Title" size="small" fullWidth
              value={excTitle} onChange={e => setExcTitle(e.target.value)}
              placeholder="Brief summary of the issue"
              sx={darkFieldSx}
            />
            <TextField
              label="Description" size="small" fullWidth multiline minRows={3}
              value={excDesc} onChange={e => setExcDesc(e.target.value)}
              placeholder="Describe the issue in detail…"
              sx={darkFieldSx}
            />
            {['dispute', 'cargo_damage', 'overcharge'].includes(excType) && (
              <TextField
                label="Claim Amount (optional)" size="small" type="number"
                value={excClaim} onChange={e => setExcClaim(e.target.value)}
                sx={darkFieldSx}
                InputProps={{ startAdornment: <InputAdornment position="start">$</InputAdornment> }}
              />
            )}
            {excError && <Alert severity="error" sx={{ py: 0 }}>{excError}</Alert>}
            <Stack direction="row" spacing={1}>
              <Button
                variant="contained"
                onClick={handleFileException}
                disabled={excSaving || !excTitle.trim() || !excDesc.trim()}
                sx={{ bgcolor: semantic.orange, borderRadius: 9999, fontWeight: 700, '&:hover': { bgcolor: '#ea6c0d' } }}
              >
                {excSaving ? <CircularProgress size={18} sx={{ color: '#fff' }} /> : 'Submit Exception'}
              </Button>
              <Button variant="text" onClick={() => setShowExcForm(false)} sx={{ color: T.secondary }}>
                Cancel
              </Button>
            </Stack>
          </Stack>
        </Collapse>
      </Box>
  );
}

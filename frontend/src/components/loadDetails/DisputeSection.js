import React, { useState } from 'react';
import { Typography, Button, Stack, Box, Divider, TextField, CircularProgress, Collapse, Alert, InputAdornment, Select, MenuItem, FormControl, InputLabel } from '@mui/material';
import WarningAmberIcon from '@mui/icons-material/WarningAmber';
import api from '../../services/api';
import { semantic, surface, text as T, tint, darkFieldSx } from '../../theme/tokens';

// Dispute types must match the Load.disputeType enum on the backend.
const DISPUTE_TYPES = [
  { value: 'cargo_damage',           label: 'Cargo Damage' },
  { value: 'short_delivery',         label: 'Short Delivery' },
  { value: 'overcharge',             label: 'Overcharge' },
  { value: 'freight_misdescription', label: 'Freight Misdescription' },
  { value: 'payment',                label: 'Payment Issue' },
  { value: 'service',                label: 'Service Issue' },
  { value: 'general',                label: 'Other / General' },
];

// Disputes: the notice once one is filed, and the form either side uses to file one.
export default function DisputeSection({ load, setLoad, onOk, userRole }) {
  // ── Dispute state ───────────────────────────────────────────────
  const [showDisputeForm, setShowDisputeForm] = useState(false);
  const [dispType, setDispType] = useState('cargo_damage');
  const [dispReason, setDispReason] = useState('');
  const [dispClaim, setDispClaim] = useState('');
  const [dispFiles, setDispFiles] = useState([]);
  const [dispSaving, setDispSaving] = useState(false);
  const [dispError, setDispError] = useState('');

  // Disputes: either party, on in-transit/delivered loads only (matches backend).
  const canDispute = userRole !== 'admin' && ['in-transit', 'delivered'].includes(load.status);

  const handleFileDispute = async () => {
    if (!dispReason.trim()) { setDispError('Please describe the issue.'); return; }
    setDispSaving(true);
    setDispError('');
    try {
      const claimCents = dispClaim ? Math.round(Number(dispClaim) * 100) : 0;
      const { data } = await api.put(`/loads/${load._id}/dispute`, {
        reason: dispReason.trim(),
        type: dispType,
        claimAmountCents: claimCents > 0 ? claimCents : undefined,
      });
      // Attach evidence files to the created Exception (non-fatal if it fails).
      if (data?.exceptionId && dispFiles.length > 0) {
        try {
          const fd = new FormData();
          dispFiles.forEach(f => fd.append('files', f));
          await api.post(`/exceptions/${data.exceptionId}/evidence`, fd, {
            headers: { 'Content-Type': 'multipart/form-data' },
          });
        } catch (_) { /* dispute already filed — evidence can be re-attached later */ }
      }
      setLoad(p => ({ ...p, status: 'disputed', disputeReason: dispReason.trim(), disputeType: dispType }));
      setShowDisputeForm(false);
      setDispFiles([]);
      onOk('Dispute filed. Payment is on hold until an admin decides it.');
    } catch (err) {
      setDispError(err.response?.data?.error || 'Failed to file dispute.');
    }
    setDispSaving(false);
  };

  return (
    <>
      {load.status === 'disputed' && (
        <Box mb={2}>
          <Divider sx={{ mb: 2, borderColor: surface.glassBorder }} />
          <Alert severity="error" sx={{ bgcolor: tint(semantic.error, 0.08), color: T.primary }}>
            <Typography variant="body2" fontWeight={700}>
              Dispute filed{load.disputeType ? ` — ${String(load.disputeType).replace(/_/g, ' ')}` : ''}. Payment is on hold until an admin decides it.
            </Typography>
            {load.disputeReason && (
              <Typography variant="caption" sx={{ color: T.secondary }}>{load.disputeReason}</Typography>
            )}
          </Alert>
        </Box>
      )}
      {canDispute && (
        <Box mb={2}>
          <Divider sx={{ mb: 2, borderColor: surface.glassBorder }} />
          <Stack direction="row" alignItems="center" justifyContent="space-between" mb={1}>
            <Stack direction="row" alignItems="center" spacing={1}>
              <WarningAmberIcon sx={{ color: semantic.error, fontSize: 20 }} />
              <Typography variant="subtitle1" fontWeight={700}>Dispute</Typography>
            </Stack>
            <Button
              size="small"
              variant={showDisputeForm ? 'outlined' : 'contained'}
              color="error"
              onClick={() => setShowDisputeForm(v => !v)}
              sx={{ borderRadius: 9999, fontSize: '0.78rem', fontWeight: 700 }}
            >
              File Dispute
            </Button>
          </Stack>
          <Collapse in={showDisputeForm}>
            <Stack spacing={1.5} sx={{ p: 2, borderRadius: 2, bgcolor: tint(semantic.error, 0.06), border: `1px solid ${tint(semantic.error, 0.2)}` }}>
              <Typography variant="caption" sx={{ color: T.secondary }}>
                Filing a dispute puts payment on hold until an admin reviews the evidence and decides it.
              </Typography>
              <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.5}>
                <FormControl size="small" fullWidth sx={darkFieldSx}>
                  <InputLabel>Dispute Type</InputLabel>
                  <Select value={dispType} label="Dispute Type" onChange={e => setDispType(e.target.value)}>
                    {DISPUTE_TYPES.map(t => <MenuItem key={t.value} value={t.value}>{t.label}</MenuItem>)}
                  </Select>
                </FormControl>
                <TextField
                  label="Claim Amount (optional)" size="small" type="number" fullWidth
                  value={dispClaim} onChange={e => setDispClaim(e.target.value)}
                  sx={darkFieldSx}
                  InputProps={{ startAdornment: <InputAdornment position="start">$</InputAdornment> }}
                />
              </Stack>
              <TextField
                label="What happened?" size="small" fullWidth multiline minRows={3}
                value={dispReason} onChange={e => setDispReason(e.target.value)}
                placeholder="Describe the issue in detail…"
                sx={darkFieldSx}
              />
              <Stack direction="row" spacing={1.5} alignItems="center">
                <Button component="label" size="small" variant="outlined" sx={{ borderRadius: 9999, fontSize: '0.75rem' }}>
                  Attach Evidence
                  <input
                    type="file" hidden multiple
                    accept="image/jpeg,image/png,image/gif,image/webp,application/pdf"
                    onChange={e => setDispFiles([...e.target.files].slice(0, 5))}
                  />
                </Button>
                <Typography variant="caption" sx={{ color: T.secondary }}>
                  {dispFiles.length > 0 ? `${dispFiles.length} file(s) selected` : 'Photos or PDFs (POD, damage photos) — up to 5'}
                </Typography>
              </Stack>
              {dispError && <Alert severity="error" sx={{ py: 0 }}>{dispError}</Alert>}
              <Stack direction="row" spacing={1}>
                <Button
                  variant="contained" color="error"
                  onClick={handleFileDispute}
                  disabled={dispSaving || !dispReason.trim()}
                  sx={{ borderRadius: 9999, fontWeight: 700 }}
                >
                  {dispSaving ? <CircularProgress size={18} sx={{ color: '#fff' }} /> : 'Submit Dispute'}
                </Button>
                <Button variant="text" onClick={() => setShowDisputeForm(false)} sx={{ color: T.secondary }}>
                  Cancel
                </Button>
              </Stack>
            </Stack>
          </Collapse>
        </Box>
      )}
    </>
  );
}

import React, { useState, useEffect } from 'react';
import { Typography, Button, Stack, Box, Divider, TextField, Chip, CircularProgress, Collapse, Alert, InputAdornment, Select, MenuItem, FormControl, InputLabel } from '@mui/material';
import api from '../../services/api';
import { brand, semantic, surface, text as T, tint, darkFieldSx } from '../../theme/tokens';

// Detention is NOT carrier-requestable — it is auto-documented from facility
// dwell (see backend detentionBillingService). Carriers request the rest.
const ACCESSORIAL_TYPES = [
  { value: 'lumper',    label: 'Lumper' },
  { value: 'tonu',      label: 'TONU' },
  { value: 'layover',   label: 'Layover' },
  { value: 'other',     label: 'Other' },
];
const REDELIVERY_REASONS = [
  { value: 'receiver_closed',    label: 'Receiver Closed' },
  { value: 'missed_appointment', label: 'Missed Appointment' },
  { value: 'refused',            label: 'Refused' },
];
const ACC_STATUS_COLOR = { pending: semantic.warning, approved: semantic.success, rejected: semantic.error };

// Running a booked load: assign a driver, extra charges, change the delivery address, report a second delivery attempt.
export default function OperationsSection({ load, setLoad, userRole, onOk }) {
  const isCarrier = userRole === 'carrier';
  const isOwner = userRole === 'shipper';
  const isAssignedLoad = ['accepted', 'in-transit', 'delivered'].includes(load.status);
  const accCharges = load.accessorialCharges || [];

  // ── Driver assignment state ─────────────────────────────────────
  const [drivers, setDrivers] = useState([]);
  const [selectedDriver, setSelectedDriver] = useState('');
  const [assigningDriver, setAssigningDriver] = useState(false);

  // ── Accessorial state ───────────────────────────────────────────
  const [accType, setAccType] = useState('lumper');
  const [accAmount, setAccAmount] = useState('');
  const [accDesc, setAccDesc] = useState('');
  const [accSaving, setAccSaving] = useState(false);
  const [accBusyId, setAccBusyId] = useState(null);
  const [opError, setOpError] = useState('');

  // ── Reconsignment dialog state ──────────────────────────────────
  const [showReconForm, setShowReconForm] = useState(false);
  const [reconDest, setReconDest] = useState('');
  const [reconReason, setReconReason] = useState('');
  const [reconFee, setReconFee] = useState('');
  const [reconSaving, setReconSaving] = useState(false);

  // ── Redelivery dialog state ─────────────────────────────────────
  const [showRedeliverForm, setShowRedeliverForm] = useState(false);
  const [redelivReason, setRedelivReason] = useState('receiver_closed');
  const [redelivWhen, setRedelivWhen] = useState('');
  const [redelivFee, setRedelivFee] = useState('');
  const [redelivSaving, setRedelivSaving] = useState(false);

  // Fetch carrier's drivers (for driver assignment select)
  useEffect(() => {
    if (!isCarrier || !isAssignedLoad) return;
    (async () => {
      try {
        const { data } = await api.get('/drivers');
        const list = Array.isArray(data) ? data : (data.drivers || data.data || []);
        setDrivers(list);
      } catch { /* non-critical */ }
    })();
  }, [isCarrier, isAssignedLoad]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Assign driver ───────────────────────────────────────────────
  const handleAssignDriver = async () => {
    if (!selectedDriver) return;
    setAssigningDriver(true);
    setOpError('');
    try {
      const { data } = await api.put(`/loads/${load._id}/assign-driver`, { driverId: selectedDriver });
      const drv = drivers.find((d) => (d._id || d.driverId) === selectedDriver);
      setLoad((p) => ({
        ...p,
        assignedDriverId: selectedDriver,
        assignedDriverName: data?.assignedDriverName || drv?.name || p.assignedDriverName,
      }));
      onOk(data?.hosWarning ? `Driver assigned. ${data.hosWarning}` : 'Driver assigned.');
    } catch (err) {
      setOpError(err.response?.data?.error || 'Failed to assign driver.');
    }
    setAssigningDriver(false);
  };

  // ── Accessorials ────────────────────────────────────────────────
  const handleRequestAccessorial = async () => {
    const dollars = Number(accAmount);
    if (!dollars || dollars <= 0) { setOpError('Enter a valid amount.'); return; }
    setAccSaving(true);
    setOpError('');
    try {
      const { data } = await api.post(`/loads/${load._id}/accessorials`, {
        type: accType,
        description: accDesc.trim(),
        amountCents: Math.round(dollars * 100),
      });
      setLoad((p) => ({ ...p, accessorialCharges: data?.accessorialCharges || data?.load?.accessorialCharges || [
        ...(p.accessorialCharges || []),
        { _id: data?.charge?._id || Math.random().toString(36), type: accType, description: accDesc.trim(), amountCents: Math.round(dollars * 100), status: 'pending' },
      ] }));
      setAccAmount(''); setAccDesc('');
      onOk('Accessorial requested.');
    } catch (err) {
      setOpError(err.response?.data?.error || 'Failed to request accessorial.');
    }
    setAccSaving(false);
  };

  const updateChargeLocal = (chargeId, status) => {
    setLoad((p) => ({
      ...p,
      accessorialCharges: (p.accessorialCharges || []).map((c) =>
        (c._id || c.id) === chargeId ? { ...c, status } : c),
    }));
  };

  const handleApproveCharge = async (charge) => {
    const chargeId = charge._id || charge.id;
    setAccBusyId(chargeId);
    setOpError('');
    try {
      // Detention is frozen: echo back the exact evidence hash we were shown so
      // the server can reject a stale amount (the chargeback defense).
      const body = charge.source === 'system_detention'
        ? { evidenceHashShown: charge.evidenceHash }
        : {};
      const { data } = await api.put(`/loads/${load._id}/accessorials/${chargeId}/approve`, body);
      updateChargeLocal(chargeId, 'approved');
      // Path B: the off-session charge may need bank authentication (SCA).
      onOk(data && data.requiresAction
        ? 'Approved — your bank needs to verify this payment. Complete authentication to finish collecting it.'
        : data && data.awaitingReview
          ? data.message
          : 'Charge approved.');
    } catch (err) {
      setOpError(err.response?.data?.error || 'Failed to approve charge.');
    }
    setAccBusyId(null);
  };

  const handleRejectCharge = async (chargeId) => {
    setAccBusyId(chargeId);
    setOpError('');
    try {
      await api.put(`/loads/${load._id}/accessorials/${chargeId}/reject`, { reason: 'Rejected by shipper' });
      updateChargeLocal(chargeId, 'rejected');
      onOk('Charge rejected.');
    } catch (err) {
      setOpError(err.response?.data?.error || 'Failed to reject charge.');
    }
    setAccBusyId(null);
  };

  // ── Reconsignment (shipper changes delivery destination) ────────
  const handleReconsign = async () => {
    if (!reconDest.trim()) { setOpError('Enter a new destination.'); return; }
    setReconSaving(true);
    setOpError('');
    try {
      const { data } = await api.put(`/loads/${load._id}/reconsign`, {
        newDestination: reconDest.trim(),
        reason: reconReason.trim(),
        feeCents: reconFee ? Math.round(Number(reconFee) * 100) : 0,
      });
      setLoad((p) => ({
        ...p,
        destination: reconDest.trim(),
        reconsignment: data?.reconsignment || { newDestination: reconDest.trim(), reason: reconReason.trim(), feeCents: reconFee ? Math.round(Number(reconFee) * 100) : 0 },
      }));
      setShowReconForm(false);
      setReconDest(''); setReconReason(''); setReconFee('');
      onOk('Delivery reconsigned.');
    } catch (err) {
      setOpError(err.response?.data?.error || 'Failed to reconsign.');
    }
    setReconSaving(false);
  };

  // ── Redelivery ──────────────────────────────────────────────────
  const handleRedeliver = async () => {
    setRedelivSaving(true);
    setOpError('');
    try {
      const { data } = await api.post(`/loads/${load._id}/redeliver`, {
        reason: redelivReason,
        rescheduledFor: redelivWhen || undefined,
        feeCents: redelivFee ? Math.round(Number(redelivFee) * 100) : 0,
      });
      setLoad((p) => ({
        ...p,
        redelivery: data?.redelivery || { ...(p.redelivery || {}), count: ((p.redelivery?.count || 0) + 1) },
      }));
      setShowRedeliverForm(false);
      setRedelivWhen(''); setRedelivFee('');
      onOk('Redelivery reported.');
    } catch (err) {
      setOpError(err.response?.data?.error || 'Failed to report redelivery.');
    }
    setRedelivSaving(false);
  };

  if (!isAssignedLoad) return null;
  return (
      <Box mb={2}>
        <Divider sx={{ mb: 2, borderColor: surface.glassBorder }} />
        <Typography variant="subtitle1" fontWeight={700} mb={1.5}>Operations</Typography>

        {opError && <Alert severity="error" sx={{ mb: 1.5 }}>{opError}</Alert>}

        {/* Driver assignment (carrier) */}
        {isCarrier && (
          <Box sx={{ p: 1.5, mb: 2, borderRadius: 2, bgcolor: surface.indigoTint, border: `1px solid ${surface.indigoBorder}` }}>
            <Typography variant="body2" fontWeight={700} mb={1}>Driver Assignment</Typography>
            {load.assignedDriverName && (
              <Typography variant="body2" sx={{ color: semantic.success, mb: 1 }}>
                Current: {load.assignedDriverName}
              </Typography>
            )}
            <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.5} alignItems={{ sm: 'center' }}>
              <FormControl size="small" fullWidth sx={darkFieldSx}>
                <InputLabel>Select Driver</InputLabel>
                <Select value={selectedDriver} label="Select Driver" onChange={(e) => setSelectedDriver(e.target.value)}>
                  {drivers.length === 0 && <MenuItem value="" disabled>No drivers on roster</MenuItem>}
                  {drivers.map((d) => (
                    <MenuItem key={d._id || d.driverId} value={d._id || d.driverId}>{d.name}</MenuItem>
                  ))}
                </Select>
              </FormControl>
              <Button
                variant="contained"
                onClick={handleAssignDriver}
                disabled={!selectedDriver || assigningDriver}
                sx={{ bgcolor: brand.indigo, borderRadius: 9999, fontWeight: 700, whiteSpace: 'nowrap', '&:hover': { bgcolor: '#5558e6' } }}
              >
                {assigningDriver ? <CircularProgress size={18} sx={{ color: '#fff' }} /> : 'Assign Driver'}
              </Button>
            </Stack>
          </Box>
        )}

        {/* Accessorials */}
        <Box sx={{ p: 1.5, mb: 2, borderRadius: 2, bgcolor: surface.glassSubtle, border: `1px solid ${surface.glassBorder}` }}>
          <Typography variant="body2" fontWeight={700} mb={1}>
            Accessorial Charges {accCharges.length > 0 ? `(${accCharges.length})` : ''}
          </Typography>

          {/* Existing charges */}
          {accCharges.length > 0 ? (
            <Stack spacing={1} mb={isCarrier ? 1.5 : 0}>
              {accCharges.map((c) => {
                const cid = c._id || c.id;
                const cColor = ACC_STATUS_COLOR[c.status] || semantic.muted;
                return (
                  <Box key={cid} sx={{ p: 1.25, borderRadius: 1.5, bgcolor: surface.glass, border: `1px solid ${surface.glassBorder}` }}>
                    <Stack direction="row" justifyContent="space-between" alignItems="center" flexWrap="wrap" gap={1}>
                      <Box>
                        <Typography variant="body2" fontWeight={700} sx={{ textTransform: 'capitalize' }}>
                          {c.type} — ${((c.amountCents || 0) / 100).toLocaleString(undefined, { minimumFractionDigits: 2 })}
                        </Typography>
                        {c.description && (
                          <Typography variant="caption" sx={{ color: T.secondary }}>{c.description}</Typography>
                        )}
                        {c.source === 'system_detention' && c.locationVerified !== true && !c.adminConfirmedAt && c.status !== 'rejected' && (
                          <Typography variant="caption" sx={{ color: T.muted, display: 'block', fontWeight: 700 }}>
                            {c.status === 'pending'
                              ? 'Location not verified: even once approved, this charge waits for manual review before it is collected or paid.'
                              : 'Awaiting manual review: the location was not verified.'}
                          </Typography>
                        )}
                        {c.source === 'system_detention' && c.evidence && (
                          <Box sx={{ mt: 0.75, p: 1, borderRadius: 1, bgcolor: surface.glassSubtle, border: `1px dashed ${surface.glassBorder}` }}>
                            <Typography variant="caption" sx={{ color: T.secondary, fontWeight: 700, display: 'block' }}>
                              Auto-documented from facility dwell
                            </Typography>
                            <Typography variant="caption" sx={{ color: T.muted, display: 'block' }}>
                              {c.evidence.facilityName ? `${c.evidence.facilityName} · ` : ''}
                              dwell {c.evidence.dwellMinutes}m · free {c.evidence.freeMinutes}m · detention {c.evidence.detentionMinutes}m @ ${(((c.evidence.detentionRateCents || 0)) / 100).toFixed(0)}/hr
                            </Typography>
                            {c.evidence.arrivedAt && (
                              <Typography variant="caption" sx={{ color: T.muted, display: 'block' }}>
                                Arrived {new Date(c.evidence.arrivedAt).toLocaleString()} → Departed {c.evidence.departedAt ? new Date(c.evidence.departedAt).toLocaleString() : '—'}
                              </Typography>
                            )}
                            {(c.evidence.dockInAt || c.evidence.dockOutAt) && (
                              <Typography variant="caption" sx={{ color: T.muted, display: 'block' }}>
                                Dock in {c.evidence.dockInAt ? new Date(c.evidence.dockInAt).toLocaleTimeString() : '—'} → out {c.evidence.dockOutAt ? new Date(c.evidence.dockOutAt).toLocaleTimeString() : '—'}
                              </Typography>
                            )}
                          </Box>
                        )}
                      </Box>
                      <Stack direction="row" spacing={0.5} alignItems="center">
                        <Chip label={c.status} size="small"
                          sx={{ bgcolor: tint(cColor, 0.2), color: cColor, fontWeight: 700, fontSize: '0.65rem', textTransform: 'capitalize' }} />
                        {isOwner && c.status === 'pending' && (
                          <>
                            <Button size="small" variant="contained"
                              disabled={accBusyId === cid}
                              onClick={() => handleApproveCharge(c)}
                              sx={{ bgcolor: semantic.success, color: '#000', fontWeight: 700, borderRadius: 9999, py: 0.25, minWidth: 0, px: 1.25, fontSize: '0.7rem' }}>
                              {accBusyId === cid ? <CircularProgress size={12} /> : 'Approve'}
                            </Button>
                            <Button size="small" variant="outlined" color="error"
                              disabled={accBusyId === cid}
                              onClick={() => handleRejectCharge(cid)}
                              sx={{ borderRadius: 9999, py: 0.25, minWidth: 0, px: 1.25, fontSize: '0.7rem' }}>
                              Reject
                            </Button>
                          </>
                        )}
                      </Stack>
                    </Stack>
                  </Box>
                );
              })}
            </Stack>
          ) : (
            <Typography variant="caption" sx={{ color: T.muted, display: 'block', mb: isCarrier ? 1.5 : 0 }}>
              No accessorial charges yet.
            </Typography>
          )}

          {/* Carrier: request form */}
          {isCarrier && (
            <Stack spacing={1.5} sx={{ p: 1.5, borderRadius: 2, bgcolor: surface.indigoTintLight, border: `1px solid ${surface.indigoBorderLight}` }}>
              <Typography variant="caption" fontWeight={700} sx={{ color: T.secondary }}>Request Accessorial</Typography>
              <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.5}>
                <FormControl size="small" fullWidth sx={darkFieldSx}>
                  <InputLabel>Type</InputLabel>
                  <Select value={accType} label="Type" onChange={(e) => setAccType(e.target.value)}>
                    {ACCESSORIAL_TYPES.map((t) => <MenuItem key={t.value} value={t.value}>{t.label}</MenuItem>)}
                  </Select>
                </FormControl>
                <TextField
                  size="small" label="Amount" type="number" value={accAmount}
                  onChange={(e) => setAccAmount(e.target.value)}
                  sx={{ ...darkFieldSx, width: { sm: 160 } }}
                  InputProps={{ startAdornment: <InputAdornment position="start">$</InputAdornment> }}
                />
              </Stack>
              <TextField size="small" label="Description" fullWidth value={accDesc}
                onChange={(e) => setAccDesc(e.target.value)} sx={darkFieldSx} placeholder="e.g. unloading by lumper service at receiver"
                helperText={accType === 'lumper' ? 'First add a photo of the lumper receipt under Photos (kind: receipt). Each receipt backs one charge.' : undefined} />
              <Box>
                <Button variant="contained" onClick={handleRequestAccessorial} disabled={accSaving || !accAmount}
                  sx={{ bgcolor: brand.indigo, borderRadius: 9999, fontWeight: 700, '&:hover': { bgcolor: '#5558e6' } }}>
                  {accSaving ? <CircularProgress size={18} sx={{ color: '#fff' }} /> : 'Submit Request'}
                </Button>
              </Box>
            </Stack>
          )}
        </Box>

        {/* Reconsignment (shipper) */}
        {isOwner && ['accepted', 'in-transit'].includes(load.status) && (
          <Box sx={{ p: 1.5, mb: 2, borderRadius: 2, bgcolor: surface.glassSubtle, border: `1px solid ${surface.glassBorder}` }}>
            <Stack direction="row" justifyContent="space-between" alignItems="center" mb={showReconForm ? 1.5 : 0}>
              <Box>
                <Typography variant="body2" fontWeight={700}>Reconsignment</Typography>
                {load.reconsignment?.newDestination && (
                  <Typography variant="caption" sx={{ color: semantic.warning }}>
                    Changed to: {load.reconsignment.newDestination}
                  </Typography>
                )}
              </Box>
              <Button size="small" variant={showReconForm ? 'outlined' : 'contained'}
                onClick={() => setShowReconForm((v) => !v)}
                sx={{ borderRadius: 9999, fontWeight: 700, fontSize: '0.75rem',
                  bgcolor: showReconForm ? 'transparent' : brand.indigo,
                  borderColor: brand.indigo, color: showReconForm ? brand.indigoLight : '#fff',
                  '&:hover': { bgcolor: showReconForm ? surface.glassSubtle : '#5558e6' } }}>
                {showReconForm ? 'Cancel' : 'Change Delivery'}
              </Button>
            </Stack>
            <Collapse in={showReconForm}>
              <Stack spacing={1.5}>
                <TextField size="small" label="New Destination" fullWidth value={reconDest}
                  onChange={(e) => setReconDest(e.target.value)} sx={darkFieldSx} placeholder="City, State" />
                <TextField size="small" label="Reason" fullWidth value={reconReason}
                  onChange={(e) => setReconReason(e.target.value)} sx={darkFieldSx} />
                <TextField size="small" label="Fee (optional)" type="number" value={reconFee}
                  onChange={(e) => setReconFee(e.target.value)} sx={darkFieldSx}
                  InputProps={{ startAdornment: <InputAdornment position="start">$</InputAdornment> }} />
                <Box>
                  <Button variant="contained" onClick={handleReconsign} disabled={reconSaving || !reconDest.trim()}
                    sx={{ bgcolor: brand.indigo, borderRadius: 9999, fontWeight: 700, '&:hover': { bgcolor: '#5558e6' } }}>
                    {reconSaving ? <CircularProgress size={18} sx={{ color: '#fff' }} /> : 'Confirm Reconsignment'}
                  </Button>
                </Box>
              </Stack>
            </Collapse>
          </Box>
        )}

        {/* Redelivery (carrier or shipper) */}
        {['in-transit', 'delivered'].includes(load.status) && (
          <Box sx={{ p: 1.5, borderRadius: 2, bgcolor: surface.glassSubtle, border: `1px solid ${surface.glassBorder}` }}>
            <Stack direction="row" justifyContent="space-between" alignItems="center" mb={showRedeliverForm ? 1.5 : 0}>
              <Box>
                <Typography variant="body2" fontWeight={700}>Redelivery</Typography>
                {load.redelivery?.count > 0 && (
                  <Typography variant="caption" sx={{ color: semantic.orange }}>
                    Redelivery attempts: {load.redelivery.count}
                  </Typography>
                )}
              </Box>
              <Button size="small" variant={showRedeliverForm ? 'outlined' : 'contained'}
                onClick={() => setShowRedeliverForm((v) => !v)}
                sx={{ borderRadius: 9999, fontWeight: 700, fontSize: '0.75rem',
                  bgcolor: showRedeliverForm ? 'transparent' : semantic.orange,
                  borderColor: semantic.orange, color: showRedeliverForm ? semantic.orange : '#fff',
                  '&:hover': { bgcolor: showRedeliverForm ? surface.glassSubtle : '#ea6c0d' } }}>
                {showRedeliverForm ? 'Cancel' : 'Report Redelivery'}
              </Button>
            </Stack>
            <Collapse in={showRedeliverForm}>
              <Stack spacing={1.5}>
                <FormControl size="small" fullWidth sx={darkFieldSx}>
                  <InputLabel>Reason</InputLabel>
                  <Select value={redelivReason} label="Reason" onChange={(e) => setRedelivReason(e.target.value)}>
                    {REDELIVERY_REASONS.map((r) => <MenuItem key={r.value} value={r.value}>{r.label}</MenuItem>)}
                  </Select>
                </FormControl>
                <TextField size="small" label="Rescheduled For" type="datetime-local" value={redelivWhen}
                  onChange={(e) => setRedelivWhen(e.target.value)} sx={darkFieldSx} InputLabelProps={{ shrink: true }} />
                <TextField size="small" label="Fee (optional)" type="number" value={redelivFee}
                  onChange={(e) => setRedelivFee(e.target.value)} sx={darkFieldSx}
                  InputProps={{ startAdornment: <InputAdornment position="start">$</InputAdornment> }} />
                <Box>
                  <Button variant="contained" onClick={handleRedeliver} disabled={redelivSaving}
                    sx={{ bgcolor: semantic.orange, borderRadius: 9999, fontWeight: 700, '&:hover': { bgcolor: '#ea6c0d' } }}>
                    {redelivSaving ? <CircularProgress size={18} sx={{ color: '#fff' }} /> : 'Submit Redelivery'}
                  </Button>
                </Box>
              </Stack>
            </Collapse>
          </Box>
        )}
      </Box>
  );
}

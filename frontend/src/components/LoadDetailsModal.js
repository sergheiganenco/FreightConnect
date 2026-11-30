// src/components/LoadDetailsModal.js
import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  Modal, Paper, Typography, Button, Stack, DialogActions, Box,
  Divider, TextField, Chip, CircularProgress, Collapse, Alert,
  Tooltip, InputAdornment,
  Dialog, DialogTitle, DialogContent,
} from '@mui/material';
import { MapContainer, TileLayer, Marker, Polyline, Popup } from 'react-leaflet';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import TrendingUpIcon from '@mui/icons-material/TrendingUp';
import GavelIcon from '@mui/icons-material/Gavel';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import ExpandLessIcon from '@mui/icons-material/ExpandLess';
import PaymentIcon from '@mui/icons-material/Payment';
import LockIcon from '@mui/icons-material/Lock';
import ReceiptIcon from '@mui/icons-material/Receipt';
import StarIcon from '@mui/icons-material/Star';
import EditIcon from '@mui/icons-material/Edit';
import { useNavigate } from 'react-router-dom';
import RatingDialog from './RatingDialog';
import FundEscrowDialog from './FundEscrowDialog';
import api from '../services/api';
import { payMessage } from '../utils/payMessage';
import { getSocket } from '../services/socket';
import StatusChip from '../features/carrierDashboard/sections/components/StatusChip';
import ReeferMonitorPanel from '../features/shared/ReeferMonitorPanel';
import PickupHandshakePanel from '../features/shared/PickupHandshakePanel';
import PickupRiskPanel from '../features/shared/PickupRiskPanel';
import CheckCallPanel from '../features/shared/CheckCallPanel';
import DetentionClock from '../features/shared/DetentionClock';
import TenderProgress from '../features/shared/TenderProgress';
import PickupWindowPanel from '../features/shared/PickupWindowPanel';
import LoadEvidencePanel from '../features/shared/LoadEvidencePanel';
import ReputationBadges from './ReputationBadges';
import PriceBreakdown from '../features/shared/PriceBreakdown';
import OperationsSection from './loadDetails/OperationsSection';
import ExceptionsSection from './loadDetails/ExceptionsSection';
import DisputeSection from './loadDetails/DisputeSection';
import {
  brand, status as ST, semantic,
  bidStatus as BID_ST, surface, text as T, shadow, tint, darkFieldSx, gradient,
} from '../theme/tokens';

const CONFIDENCE_COLOR = { high: semantic.success, medium: semantic.warning, low: semantic.muted, none: '#475569' };

const TRUCK_ICON = new L.Icon({
  iconUrl: 'https://cdn-icons-png.flaticon.com/512/1086/1086933.png',
  iconSize: [30, 30],
  iconAnchor: [15, 30],
  popupAnchor: [0, -30],
});

export default function LoadDetailsModal({ load, userRole, onClose, onLoadAccepted, onLoadDeclined, notice, noticeFocus }) {
  const navigate = useNavigate();
  const [loadState, setLoadState] = useState(load);
  const [route, setRoute] = useState([]);
  const [distance, setDistance] = useState(null);
  const [eta, setEta] = useState(null);
  const [errorMessage, setError] = useState('');
  const [successMessage, setOk] = useState('');
  const [ratingOpen, setRatingOpen] = useState(false);
  const [declining, setDeclining] = useState(false);
  const [declineReason, setDeclineReason] = useState('');
  const [releaseNote, setReleaseNote] = useState(''); // result of 'Release to standby carriers' (its panel unmounts)

  // ── Payment state ───────────────────────────────────────────────
  const [payment, setPayment] = useState(null);     // existing payment record
  const [paymentLoading, setPaymentLoading] = useState(false);
  const [paymentError, setPaymentError] = useState('');
  const [invoice, setInvoice] = useState(null);
  const [fundOpen, setFundOpen] = useState(false);   // Fund Escrow dialog

  // ── Bidding state ───────────────────────────────────────────────
  const [suggestion, setSuggestion] = useState(null);
  const [suggLoading, setSuggLoading] = useState(false);
  const [bids, setBids] = useState([]);
  const [bidsLoading, setBidsLoading] = useState(false);
  const [myBid, setMyBid] = useState(null);          // carrier's own bid on this load
  const [bidAmount, setBidAmount] = useState('');
  const [bidMsg, setBidMsg] = useState('');
  const [bidSaving, setBidSaving] = useState(false);
  const [bidError, setBidError] = useState('');
  const [showBids, setShowBids] = useState(false);   // shipper accordion
  const [showBidForm, setShowBidForm] = useState(false); // carrier form toggle
  const [counterInput, setCounterInput] = useState({}); // {[bidId]: amount}
  const [accepting, setAccepting] = useState(false);     // accept request in flight
  const [scheduleBlock, setScheduleBlock] = useState(null); // schedule-check result when the server would refuse the accept
  const [cancelOpen, setCancelOpen] = useState(false);
  const [cancelReason, setCancelReason] = useState('');
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState('');
  const noticeTargetRef = useRef(null);                  // panel to scroll to when a notice is passed in
  const bidSectionRef = useRef(null);                    // scroll target for "Place Bid"

  // ── Multi-stop state ────────────────────────────────────────────
  const [stops, setStops] = useState(loadState.stops || []);
  const [stopUpdating, setStopUpdating] = useState(null); // index being updated

  const fetchStops = useCallback(async () => {
    try {
      const { data } = await api.get(`/loads/${loadState._id}/stops`);
      setStops(data.stops || []);
    } catch { /* non-critical */ }
  }, [loadState._id]);

  useEffect(() => {
    if ((loadState.stops?.length || 0) > 0) fetchStops();
  }, [loadState._id]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleStopStatus = async (idx, status) => {
    setStopUpdating(idx);
    try {
      await api.put(`/loads/${loadState._id}/stops/${idx}/status`, { status });
      fetchStops();
    } catch { /* non-critical */ }
    setStopUpdating(null);
  };

  // ── Live carrier location ────────────────────────────────────────
  const [carrierPos, setCarrierPos] = useState(
    loadState.carrierLocation?.latitude ? loadState.carrierLocation : null,
  );

  // Fetch initial carrier location + subscribe to live updates
  useEffect(() => {
    const isTracked = ['accepted', 'in-transit'].includes(loadState.status);
    if (!isTracked) return;

    // Fetch current position
    (async () => {
      try {
        const { data } = await api.get(`/tracking/${loadState._id}`);
        if (data.carrierLocation?.latitude) setCarrierPos(data.carrierLocation);
      } catch { /* non-critical */ }
    })();

    // Listen for live updates
    const socket = getSocket();
    const handler = (data) => {
      if (data.loadId === loadState._id) {
        setCarrierPos({ ...data, updatedAt: data.updatedAt || new Date().toISOString() });
      }
    };
    if (socket) socket.on('carrierLocationUpdate', handler);
    return () => { if (socket) socket.off('carrierLocationUpdate', handler); };
  }, [loadState._id, loadState.status]);

  // ── Real-time status ────────────────────────────────────────────
  useEffect(() => {
    const handler = ({ loadId, status }) => {
      if (loadId === loadState._id) setLoadState((prev) => ({ ...prev, status }));
    };
    const s = getSocket();
    if (s) s.on('loadStatusUpdated', handler);

    // Bid accepted notification
    const bidHandler = ({ loadId }) => {
      if (loadId === loadState._id) {
        setLoadState((prev) => ({ ...prev, status: 'accepted' }));
        fetchBids();
      }
    };
    if (s) s.on('bid:accepted', bidHandler);

    return () => {
      if (s) s.off('loadStatusUpdated', handler);
      if (s) s.off('bid:accepted', bidHandler);
    };
  }, [loadState._id]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Fetch route ─────────────────────────────────────────────────
  useEffect(() => {
    (async () => {
      try {
        const { data } = await api.get(`/loads/${loadState._id}/route`);
        if (data?.route) {
          setRoute(data.route.map(([lng, lat]) => [lat, lng]));
          setDistance(data.distance);
          setEta(data.estimatedTime);
        }
      } catch { setError('Failed to fetch route.'); }
    })();
  }, [loadState._id]);

  // ── Fetch payment & invoice status (shippers on accepted+ loads) ─
  useEffect(() => {
    if (userRole !== 'shipper' || !['accepted', 'in-transit', 'delivered'].includes(loadState.status)) return;
    api.get(`/payments/invoice/${loadState._id}`).then(({ data }) => setInvoice(data)).catch(() => {});
  }, [loadState._id, loadState.status, userRole]);

  // ── Rate suggestion ─────────────────────────────────────────────
  useEffect(() => {
    if (loadState.status !== 'open') return;
    setSuggLoading(true);
    api.get(`/bids/rate-suggestion/${loadState._id}`)
      .then(({ data }) => setSuggestion(data))
      .catch(() => {})
      .finally(() => setSuggLoading(false));
  }, [loadState._id, loadState.status]);

  // ── Fetch bids ──────────────────────────────────────────────────
  const fetchBids = useCallback(async () => {
    setBidsLoading(true);
    setBidError('');
    try {
      const { data } = await api.get(`/bids/load/${loadState._id}`);
      setBids(Array.isArray(data) ? data : []);
      if (userRole === 'carrier') {
        const own = (Array.isArray(data) ? data : []).find((b) => b.status !== 'withdrawn');
        setMyBid(own || null);
        if (own) setBidAmount(String(own.counterAmount || own.amount));
      }
    } catch (err) {
      console.error('fetchBids error:', err);
      setBidError('Could not load bid details. Please try refreshing.');
    }
    setBidsLoading(false);
  }, [loadState._id, userRole]);

  useEffect(() => { fetchBids(); }, [fetchBids]);

  // ── Role flags ──────────────────────────────────────────────────
  const isOwner = userRole === 'shipper';
  const isCarrier = userRole === 'carrier';
  const isOpen = loadState.status === 'open';
  const isTender = loadState.loadVisibility === 'tender';
  // A load without coordinates (or one the locator job gave up on) is hidden from carriers until its places are corrected.
  const hasCoord = (v) => typeof v === 'number' && Number.isFinite(v);
  const unlocated = !!loadState.locationProblem?.field
    || !(hasCoord(loadState.originLat) && hasCoord(loadState.originLng) && hasCoord(loadState.destinationLat) && hasCoord(loadState.destinationLng));
  const editLoad = () => navigate(`/dashboard/shipper/loads/${loadState._id}/edit`);

  // ── Operational: load this carrier's accepted load? ─────────────
  const isAssignedLoad = ['accepted', 'in-transit', 'delivered'].includes(loadState.status);


  // ── Carrier: place / update bid ─────────────────────────────────
  const handlePlaceBid = async () => {
    if (!bidAmount || Number(bidAmount) <= 0) return;
    setBidSaving(true);
    setBidError('');
    try {
      await api.post('/bids', { loadId: loadState._id, amount: Number(bidAmount), message: bidMsg });
      setOk('Bid placed!');
      setShowBidForm(false);
      fetchBids();
    } catch (err) {
      setBidError(err.response?.data?.error || 'Failed to place bid');
    }
    setBidSaving(false);
  };

  // ── Carrier: accept shipper counter ────────────────────────────
  const handleAcceptCounter = async (bidId) => {
    try {
      await api.put(`/bids/${bidId}/accept-counter`);
      setOk('Counter accepted! Load is now yours.');
      fetchBids();
      setLoadState((p) => ({ ...p, status: 'accepted' }));
    } catch (err) {
      setError(err.response?.data?.error || 'Failed');
    }
  };

  // ── Carrier: withdraw ───────────────────────────────────────────
  const handleWithdraw = async (bidId) => {
    try {
      await api.delete(`/bids/${bidId}`);
      setMyBid(null);
      setOk('Bid withdrawn.');
      fetchBids();
    } catch { setError('Failed to withdraw bid'); }
  };

  // ── Shipper: initiate payment ──────────────────────────────────
  const handleInitiatePayment = async () => {
    setPaymentLoading(true);
    setPaymentError('');
    try {
      const { data } = await api.post(`/payments/intent/${loadState._id}`);
      setPayment(data);
      // In production: open Stripe Elements with data.clientSecret
      // For now: show confirmation that intent was created
      setOk('Payment authorized and held in escrow. Funds release automatically on delivery.');
    } catch (err) {
      setPaymentError(payMessage(err.response?.data?.error, 'Failed to initiate payment'));
    }
    setPaymentLoading(false);
  };

  // ── Decline a tender offer (carrier) ───────────────────────────
  const declineOffer = async () => {
    setError('');
    setDeclining(true);
    try {
      await api.post(`/loads/${loadState._id}/tender/decline`, declineReason.trim() ? { reason: declineReason.trim().slice(0, 200) } : {});
      onLoadDeclined?.(loadState._id); // callers drop the load from their list (never the accept callback: one caller accepts in it)
      onClose();
    } catch (err) {
      setError(err.response?.data?.error || 'Could not decline this offer.');
    } finally {
      setDeclining(false);
    }
  };

  // ── Shipper: cancel own load (open: free; accepted: carrier owed a TONU fee) ──
  const cancelLoad = async () => {
    setCancelError('');
    setCancelling(true);
    try {
      const { data } = await api.put(`/loads/${loadState._id}/cancel`, cancelReason.trim() ? { reason: cancelReason.trim().slice(0, 500) } : {});
      setLoadState((prev) => ({ ...prev, status: 'cancelled' }));
      setCancelOpen(false);
      setOk(data?.message || 'Load cancelled.');
      onLoadAccepted?.(loadState._id);
    } catch (err) {
      setCancelError(err.response?.data?.error || 'Could not cancel this load.');
    } finally {
      setCancelling(false);
    }
  };

  // ── Direct accept (no bid negotiation) ─────────────────────────
  const acceptLoad = async () => {
    setError('');
    setAccepting(true);
    try {
      // The version of the terms this carrier is looking at: if the shipper changed the load meanwhile, the server refuses.
      await api.put(`/loads/${loadState._id}/accept`, { termsVersion: loadState.termsVersion ?? 1 });
      setLoadState((prev) => ({ ...prev, status: 'accepted' }));
      setOk('Load accepted!');
      onLoadAccepted?.(loadState._id);
    } catch (err) {
      setError(err.response?.data?.error || 'Could not accept load.');
      if (err.response?.data?.code === 'TERMS_CHANGED') {
        // Show the new terms so the carrier can review them (and bid / accept again).
        try {
          const { data } = await api.get(`/loads/${loadState._id}`);
          setLoadState((prev) => ({ ...prev, ...data }));
          if (data.stops) setStops(data.stops);
        } catch { /* the message above already tells them to review */ }
      }
    } finally {
      setAccepting(false);
    }
  };

  // ── Carrier: jump to the bidding section and open the bid form ──
  const scrollToBidSection = () => {
    setShowBidForm(true);
    // Wait for the form to expand before scrolling it into view.
    setTimeout(() => {
      bidSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 50);
  };

  // ── Shipper: accept bid ─────────────────────────────────────────
  const handleAcceptBid = async (bidId) => {
    try {
      const { data } = await api.put(`/bids/${bidId}/accept`);
      setOk(`Bid accepted at $${data.finalAmount?.toLocaleString()}!`);
      setLoadState((p) => ({ ...p, status: 'accepted' }));
      onLoadAccepted?.(loadState._id);
      fetchBids();
    } catch (err) {
      setError(err.response?.data?.error || 'Failed to accept bid');
    }
  };

  // ── Shipper: reject bid ─────────────────────────────────────────
  const handleRejectBid = async (bidId) => {
    try {
      await api.put(`/bids/${bidId}/reject`);
      fetchBids();
    } catch { setError('Failed to reject bid'); }
  };

  // ── Shipper: counter bid ────────────────────────────────────────
  const handleCounterBid = async (bidId) => {
    const amt = counterInput[bidId];
    if (!amt || Number(amt) <= 0) return;
    try {
      await api.put(`/bids/${bidId}/counter`, { counterAmount: Number(amt) });
      setCounterInput((p) => ({ ...p, [bidId]: '' }));
      fetchBids();
    } catch (err) {
      setError(err.response?.data?.error || 'Failed to counter');
    }
  };

  // ── Helpers ─────────────────────────────────────────────────────
  const fmt = (d) => d
    ? new Date(d).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
    : 'TBD';

  const pickup = loadState.pickupTimeWindow?.start || loadState.pickupStart
    ? `${fmt(loadState.pickupTimeWindow?.start || loadState.pickupStart)} → ${fmt(loadState.pickupTimeWindow?.end || loadState.pickupEnd)}`
    : 'TBD';

  const delivery = loadState.deliveryTimeWindow?.start || loadState.deliveryStart
    ? `${fmt(loadState.deliveryTimeWindow?.start || loadState.deliveryStart)} → ${fmt(loadState.deliveryTimeWindow?.end || loadState.deliveryEnd)}`
    : 'TBD';

  useEffect(() => {
    if (!notice) return undefined;
    const t = setTimeout(() => noticeTargetRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 500);
    return () => clearTimeout(t);
  }, [notice]);

  const pendingBids = bids.filter((b) => ['pending', 'countered'].includes(b.status));
  // ── Render ───────────────────────────────────────────────────────
  return (
    <Modal open={!!load} onClose={onClose}
           sx={{ display: 'flex', justifyContent: 'center', alignItems: 'center', p: { xs: 1, md: 2 } }}>
      <Paper role="dialog" aria-modal="true" aria-label={loadState.title || 'Load details'} sx={{
        p: { xs: 3, md: 4 },
        maxWidth: 960,
        width: '100%',
        maxHeight: '94vh',
        overflowY: 'auto',
        borderRadius: 4,
        bgcolor: surface.modal,
        color: T.primary,
        border: `1.5px solid ${surface.indigoGlow}`,
        boxShadow: shadow.modal,
        backdropFilter: 'blur(24px)',
        '& strong': { color: T.strong },
      }}>

        {notice && <Alert severity="warning" sx={{ mb: 2 }}>{notice}</Alert>}
        {releaseNote && <Alert severity="success" onClose={() => setReleaseNote('')} sx={{ mb: 2 }}>{releaseNote}</Alert>}
        {isOwner && isOpen && unlocated && (
          <Alert
            severity="warning"
            sx={{ mb: 2 }}
            action={<Button color="inherit" size="small" onClick={editLoad}>Fix location</Button>}
          >
            We couldn&apos;t find {loadState.locationProblem?.place ? `"${loadState.locationProblem.place}"` : 'one of this load\'s locations'} — carriers can&apos;t see this load yet.
          </Alert>
        )}

        {isOwner && (isTender || loadState.status === 'open') && <TenderProgress loadId={loadState._id} />}
        {isCarrier && isOpen && isTender && (
          <Alert severity="info" sx={{ mb: 2 }}>
            This shipper is offering you this load at the posted rate. It is yours alone
            {loadState.tender?.expiresAt ? ` until ${new Date(loadState.tender.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : ''}.
            <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1} mt={1.5}>
              <TextField size="small" fullWidth placeholder="Reason (optional)" value={declineReason}
                onChange={(e) => setDeclineReason(e.target.value)} inputProps={{ maxLength: 200, 'aria-label': 'Reason for declining (optional)' }}
                sx={{ '& .MuiInputBase-root': { bgcolor: '#fff' }, '& .MuiInputBase-input': { color: '#0f172a' }, '& .MuiInputBase-input::placeholder': { color: '#475569', opacity: 1 } }} />
              <Button variant="outlined" color="inherit" disabled={declining} onClick={declineOffer} sx={{ whiteSpace: 'nowrap' }}>
                {declining ? 'Declining…' : 'Decline offer'}
              </Button>
            </Stack>
          </Alert>
        )}

        {/* Header */}
        <Box display="flex" justifyContent="space-between" alignItems="flex-start" flexWrap="wrap" gap={1} mb={2}>
          <Box sx={{ minWidth: 0 }}>
            <Typography variant="h5" fontWeight={800} letterSpacing={0.5}>{loadState.title || 'Load Details'}</Typography>
            <Typography variant="body2" sx={{ color: T.secondary, mt: 0.5 }}>
              {loadState.origin} → {loadState.destination}
            </Typography>
          </Box>
          <Stack direction="row" spacing={1} useFlexGap flexWrap="wrap" alignItems="center">
            {loadState.delayAlertSentAt && loadState.status === 'in-transit' && (
              <Chip
                label="Running Late"
                size="small"
                sx={{ bgcolor: tint(semantic.error, 0.18), color: semantic.error, fontWeight: 700 }}
              />
            )}
            {loadState.status === 'disputed' && (
              <Chip
                label="Disputed — Escrow Frozen"
                size="small"
                sx={{ bgcolor: tint(semantic.error, 0.18), color: semantic.error, fontWeight: 700 }}
              />
            )}
            {loadState.escrowFunded ? (
              <Chip
                icon={<LockIcon sx={{ fontSize: 14 }} />}
                label="Escrow Funded ✓"
                size="small"
                sx={{ bgcolor: tint(semantic.success, 0.18), color: semantic.success, fontWeight: 700 }}
              />
            ) : (['accepted', 'in-transit'].includes(loadState.status) && (
              <Chip
                label="Escrow Pending"
                size="small"
                sx={{ bgcolor: tint(semantic.warning, 0.18), color: semantic.warning, fontWeight: 700 }}
              />
            ))}
            {userRole === 'shipper' && loadState.status === 'accepted' && !loadState.escrowFunded && (
              <Button
                size="small"
                variant="contained"
                startIcon={<LockIcon sx={{ fontSize: 14 }} />}
                onClick={() => setFundOpen(true)}
                sx={{ bgcolor: brand.indigo, borderRadius: 9999, fontWeight: 700, textTransform: 'none', '&:hover': { bgcolor: '#5558e6' } }}
              >
                Fund Escrow
              </Button>
            )}
            <StatusChip status={loadState.status} />
          </Stack>
        </Box>

        {/* Counterparty Reputation — carriers see shipper, shippers see carrier */}
        {(userRole === 'carrier' ? loadState.postedBy : loadState.acceptedBy) && (
          <ReputationBadges
            userId={userRole === 'carrier' ? (loadState.postedBy?._id || loadState.postedBy) : (loadState.acceptedBy?._id || loadState.acceptedBy)}
            userRole={userRole}
            loadId={loadState._id}
            loadStatus={loadState.status}
            onScheduleCheck={(d) => setScheduleBlock(d && d.canAccept === false ? d : null)}
          />
        )}

        {/* Rate + suggestion */}
        <Stack direction="row" alignItems="center" spacing={2} mb={2}
               sx={{ bgcolor: surface.indigoTint, borderRadius: 2, px: 2, py: 1.5 }}>
          <Typography variant="h5" fontWeight={900} sx={{ color: brand.indigoLight }}>
            ${loadState.rate?.toLocaleString()}
          </Typography>
          {suggestion && !suggLoading && suggestion.suggested && (
            <Tooltip
              title={`Basis: ${suggestion.basis}`}
              arrow
            >
              <Chip
                icon={<TrendingUpIcon sx={{ fontSize: 14 }} />}
                label={`Market: $${suggestion.min?.toLocaleString()}–$${suggestion.max?.toLocaleString()}`}
                size="small"
                sx={{
                  bgcolor: `${CONFIDENCE_COLOR[suggestion.confidence]}22`,
                  color: CONFIDENCE_COLOR[suggestion.confidence],
                  fontWeight: 600,
                  fontSize: '0.72rem',
                  cursor: 'help',
                }}
              />
            </Tooltip>
          )}
          {suggLoading && <CircularProgress size={14} />}
        </Stack>

        {userRole !== 'admin' && (
          <PriceBreakdown rateCents={Number.isInteger(loadState.rateCents) ? loadState.rateCents : Math.round(Number(loadState.rate) * 100)} />
        )}

        {/* Details grid */}
        <Box sx={{
          display: 'grid',
          gridTemplateColumns: { xs: '1fr', sm: '1fr 1fr' },
          gap: 1.5,
          mb: 2,
          bgcolor: surface.glassSubtle,
          borderRadius: 2,
          p: 2,
        }}>
          <Box>
            <Typography variant="caption" sx={{ color: T.muted, textTransform: 'uppercase', fontSize: '0.65rem', letterSpacing: 1 }}>Origin</Typography>
            <Typography fontWeight={600}>{loadState.origin}</Typography>
          </Box>
          <Box>
            <Typography variant="caption" sx={{ color: T.muted, textTransform: 'uppercase', fontSize: '0.65rem', letterSpacing: 1 }}>Destination</Typography>
            <Typography fontWeight={600}>{loadState.destination}</Typography>
          </Box>
          <Box>
            <Typography variant="caption" sx={{ color: T.muted, textTransform: 'uppercase', fontSize: '0.65rem', letterSpacing: 1 }}>Equipment</Typography>
            <Typography fontWeight={600}>{loadState.equipmentType}</Typography>
          </Box>
          <Box>
            <Typography variant="caption" sx={{ color: T.muted, textTransform: 'uppercase', fontSize: '0.65rem', letterSpacing: 1 }}>Weight</Typography>
            <Typography fontWeight={600}>{loadState.loadWeight ? `${Number(loadState.loadWeight).toLocaleString()} lbs` : 'N/A'}</Typography>
          </Box>
          <Box>
            <Typography variant="caption" sx={{ color: T.muted, textTransform: 'uppercase', fontSize: '0.65rem', letterSpacing: 1 }}>Pickup Window</Typography>
            <Typography fontWeight={600}>{pickup}</Typography>
          </Box>
          <Box>
            <Typography variant="caption" sx={{ color: T.muted, textTransform: 'uppercase', fontSize: '0.65rem', letterSpacing: 1 }}>Delivery Window</Typography>
            <Typography fontWeight={600}>{delivery}</Typography>
          </Box>
          <Box>
            <Typography variant="caption" sx={{ color: T.muted, textTransform: 'uppercase', fontSize: '0.65rem', letterSpacing: 1 }}>Distance</Typography>
            <Typography fontWeight={600}>{(loadState.distanceMiles || distance) ? `${loadState.distanceMiles || distance} miles` : 'Calculating\u2026'}</Typography>
          </Box>
          <Box>
            <Typography variant="caption" sx={{ color: T.muted, textTransform: 'uppercase', fontSize: '0.65rem', letterSpacing: 1 }}>ETA</Typography>
            <Typography fontWeight={600}>{eta ? `${eta} hours` : 'Calculating\u2026'}</Typography>
          </Box>
          {loadState.commodityType && (
            <Box>
              <Typography variant="caption" sx={{ color: T.muted, textTransform: 'uppercase', fontSize: '0.65rem', letterSpacing: 1 }}>Commodity</Typography>
              <Typography fontWeight={600}>{loadState.commodityType}</Typography>
            </Box>
          )}
          {/* What the driver needs at the dock and what goes on the bill of lading; empty ones are left out */}
          {[
            ['Pieces', loadState.pieceCount ? `${loadState.pieceCount}${loadState.packageType ? ` ${loadState.packageType}` : ''}` : ''],
            ['Hazardous material', loadState.hazardousMaterial ? [loadState.dangerousGoodsUN, loadState.hazmatShippingName, loadState.hazmatClass && `Class ${loadState.hazmatClass}`, loadState.hazmatPackingGroup && `PG ${loadState.hazmatPackingGroup}`].filter(Boolean).join(', ') || 'Yes' : ''],
            ['Hazmat emergency phone', loadState.hazardousMaterial ? loadState.hazmatEmergencyPhone : ''],
            ['Pickup facility', [loadState.pickupFacilityName, loadState.pickupAddress].filter(Boolean).join(', ')],
            ['Pickup contact', [loadState.pickupContactName, loadState.pickupContactPhone].filter(Boolean).join(' · ')],
            ['Pickup number', loadState.pickupNumber],
            ['Pickup hours', loadState.pickupHours],
            ['Delivery facility', [loadState.deliveryFacilityName, loadState.deliveryAddress].filter(Boolean).join(', ')],
            ['Delivery contact', [loadState.deliveryContactName, loadState.deliveryContactPhone].filter(Boolean).join(' · ')],
            ['Delivery hours', loadState.deliveryHours],
            ['PO number', loadState.poNumber],
            ['Seal number', loadState.sealNumber],
          ].filter(([, v]) => v).map(([label, v]) => (
            <Box key={label}>
              <Typography variant="caption" sx={{ color: T.muted, textTransform: 'uppercase', fontSize: '0.65rem', letterSpacing: 1 }}>{label}</Typography>
              <Typography fontWeight={600} sx={{ overflowWrap: 'anywhere' }}>{v}</Typography>
            </Box>
          ))}
        </Box>

        {/* Estimated profit (carrier managers only; server omits economics for drivers/shippers) */}
        {isCarrier && loadState.economics !== undefined && (() => {
          const e = loadState.economics;
          if (e === null) {
            return (
              <Typography variant="caption" sx={{ color: T.muted, display: 'block', mt: 1.5 }}>
                Estimated profit is off. <a href="/dashboard/carrier/profile" style={{ color: 'inherit' }}>Set your operating cost per mile</a> in your profile to see it.
              </Typography>
            );
          }
          // Prefer the stored road miles (same figure as the card), else the route call's.
          const road = Number(loadState.distanceMiles || distance);
          const useRoad = Number.isFinite(road) && road > 0;
          const dh = e.includesDeadhead ? loadState.deadheadMiles : 0;
          const miles = useRoad ? road + dh : e.totalMiles;
          const cost = useRoad ? Math.round(e.costPerMileCents * miles) : e.costCents;
          const profit = e.rateCents - cost;
          const ppm = Math.round(profit / miles);
          const $ = (c) => (c < 0 ? '-' : '') + '$' + (Math.abs(c) / 100).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
          const row = (k, v, color) => (
            <Box display="flex" justifyContent="space-between"><Typography variant="body2" sx={{ color: T.muted }}>{k}</Typography><Typography variant="body2" fontWeight={600} sx={color ? { color } : undefined}>{v}</Typography></Box>
          );
          return (
            <Box sx={{ mt: 1.5, p: 1.5, borderRadius: 2, border: '1px solid rgba(255,255,255,0.12)' }}>
              <Typography variant="caption" sx={{ color: T.muted, textTransform: 'uppercase', fontSize: '0.65rem', letterSpacing: 1 }}>Estimated profit</Typography>
              {row('Rate', $(e.rateCents))}
              {row('Miles used', `${miles.toLocaleString(undefined, { maximumFractionDigits: 2 })} (trip ${(useRoad ? road : e.totalMiles - dh).toLocaleString(undefined, { maximumFractionDigits: 2 })} ${useRoad ? 'road' : 'straight-line'}${e.includesDeadhead ? ` + ${dh.toLocaleString()} deadhead straight-line` : ', deadhead not included'})`)}
              {row('Your cost per mile', $(e.costPerMileCents))}
              {row('Estimated cost', $(cost))}
              {row('Estimated profit', $(profit), profit < 0 ? '#ef4444' : '#34d399')}
              {row('Profit per mile', $(ppm))}
              <Typography variant="caption" sx={{ color: T.muted, display: 'block', mt: 0.5 }}>
                Estimate from your own cost per mile; excludes tolls, detention and accessorials.
                {useRoad ? '' : ' Uses straight-line miles, which understate real driving distance, so actual profit is likely lower.'}
              </Typography>
            </Box>
          );
        })()}

        {/* Overweight alert */}
        {loadState.overweightAcknowledged && (
          <Alert severity="warning" variant="outlined"
            sx={{ mt: 1.5, bgcolor: 'rgba(239,68,68,0.08)', borderColor: 'rgba(239,68,68,0.4)',
              '& .MuiAlert-message': { color: '#fff' } }}>
            <Typography variant="body2" fontWeight={700} sx={{ color: '#ef4444' }}>
              Overweight Load — Permit {loadState.overweightPermitNumber ? `#${loadState.overweightPermitNumber}` : 'Required'}
            </Typography>
            <Typography variant="caption" sx={{ color: 'rgba(255,255,255,0.7)' }}>
              This load exceeds the standard {loadState.equipmentType} weight limit. Shipper has acknowledged an overweight/oversize permit is required.
            </Typography>
          </Alert>
        )}

        {/* Map */}
        {route.length ? (
          <MapContainer center={route[0]} zoom={6}
                        style={{ height: 360, width: '100%', marginBottom: 16, borderRadius: 8, position: 'relative', zIndex: 0 }}>
            <TileLayer url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png" />
            <Marker position={route[0]} />
            <Marker position={route[route.length - 1]} />
            <Polyline positions={route} color="#6366f1" weight={3} />
            {carrierPos?.latitude && carrierPos?.longitude && (
              <Marker position={[carrierPos.latitude, carrierPos.longitude]} icon={TRUCK_ICON}>
                <Popup>
                  <Typography variant="subtitle2" fontWeight={700}>Carrier Location</Typography>
                  {carrierPos.speed != null && (
                    <Typography variant="caption" display="block">Speed: {carrierPos.speed} km/h</Typography>
                  )}
                  <Typography variant="caption" display="block" sx={{
                    color: carrierPos.updatedAt && (Date.now() - new Date(carrierPos.updatedAt).getTime()) < 120000
                      ? 'green' : 'red',
                  }}>
                    {carrierPos.updatedAt
                      ? `Updated ${Math.round((Date.now() - new Date(carrierPos.updatedAt).getTime()) / 1000)}s ago`
                      : 'No timestamp'}
                  </Typography>
                </Popup>
              </Marker>
            )}
          </MapContainer>
        ) : (
          <Typography sx={{ mb: 2, color: T.muted }}>No route data available.</Typography>
        )}

        <Divider sx={{ my: 2, borderColor: surface.glassBorder }} />

        {/* ── Multi-Stop Progress ── */}
        {stops.length > 0 && (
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
                const STOP_COLOR = {
                  pending:   semantic.muted,
                  arrived:   semantic.warning,
                  departed:  semantic.success,
                  skipped:   ST.disputed,
                };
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
                      {isCarrier && ['accepted', 'in-transit'].includes(loadState.status) && stop.status !== 'departed' && stop.status !== 'skipped' && (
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
        )}

        {/* ── Carrier bidding section ── */}
        {isCarrier && isOpen && !isTender && (
          <Box mb={2} ref={bidSectionRef}>
            <Stack direction="row" alignItems="center" spacing={1} mb={1}>
              <GavelIcon sx={{ fontSize: 18, color: brand.indigoLight }} />
              <Typography variant="subtitle1" fontWeight={700}>Bidding</Typography>
              {bidsLoading && <CircularProgress size={16} sx={{ ml: 1 }} />}
            </Stack>

            {bidError && <Alert severity="error" sx={{ mb: 1.5 }}>{bidError}</Alert>}

            {/* Existing bid status */}
            {myBid && (
              <Box sx={{ p: 1.5, borderRadius: 2, bgcolor: surface.indigoTint, border: `1px solid ${surface.indigoBorder}`, mb: 1.5 }}>
                <Typography variant="body2" fontWeight={700}>
                  Your bid: ${myBid.amount?.toLocaleString()} — <span style={{ textTransform: 'capitalize' }}>{myBid.status}</span>
                </Typography>
                {myBid.status === 'countered' && (
                  <>
                    <Typography variant="body2" sx={{ color: semantic.warning, mt: 0.5 }}>
                      Shipper countered: ${myBid.counterAmount?.toLocaleString()}
                    </Typography>
                    <Stack direction="row" spacing={1} mt={1}>
                      <Button size="small" variant="contained"
                              sx={{ bgcolor: semantic.success, color: '#000', fontWeight: 700, borderRadius: 9999 }}
                              onClick={() => handleAcceptCounter(myBid._id)}>
                        Accept Counter
                      </Button>
                      <Button size="small" variant="outlined" color="error"
                              sx={{ borderRadius: 9999 }}
                              onClick={() => handleWithdraw(myBid._id)}>
                        Withdraw
                      </Button>
                    </Stack>
                  </>
                )}
                {myBid.status === 'pending' && (
                  <Button size="small" variant="text" color="error" sx={{ mt: 0.5 }}
                          onClick={() => handleWithdraw(myBid._id)}>
                    Withdraw bid
                  </Button>
                )}
              </Box>
            )}

            {/* Bid form */}
            {(!myBid || myBid.status === 'rejected' || myBid.status === 'withdrawn') && (
              <>
                <Button
                  size="small"
                  variant={showBidForm ? 'outlined' : 'contained'}
                  startIcon={<GavelIcon />}
                  onClick={() => setShowBidForm((v) => !v)}
                  endIcon={showBidForm ? <ExpandLessIcon /> : <ExpandMoreIcon />}
                  sx={{ borderRadius: 9999, bgcolor: showBidForm ? 'transparent' : brand.indigo, mb: 1 }}
                >
                  {myBid ? 'Place New Bid' : 'Place a Bid'}
                </Button>
                <Collapse in={showBidForm}>
                  <Stack spacing={1.5} sx={{ mt: 1, p: 2, borderRadius: 2, bgcolor: surface.indigoTintLight, border: `1px solid ${surface.indigoBorderLight}` }}>
                    {suggestion?.suggested && (
                      <Typography variant="caption" sx={{ color: T.secondary }}>
                        Suggested market rate: ${suggestion.suggested.toLocaleString()} · Click to pre-fill
                        <Button size="small" sx={{ ml: 1, p: 0, minWidth: 0, textDecoration: 'underline' }}
                                onClick={() => setBidAmount(String(suggestion.suggested))}>
                          Use
                        </Button>
                      </Typography>
                    )}
                    <TextField
                      label="Your bid amount"
                      type="number"
                      value={bidAmount}
                      onChange={(e) => setBidAmount(e.target.value)}
                      size="small"
                      sx={darkFieldSx}
                      InputProps={{
                        startAdornment: <InputAdornment position="start">$</InputAdornment>,
                      }}
                    />
                    <TextField
                      label="Note (optional)"
                      value={bidMsg}
                      onChange={(e) => setBidMsg(e.target.value)}
                      size="small"
                      multiline
                      maxRows={2}
                      placeholder="Why should they choose you?"
                      sx={darkFieldSx}
                    />
                    {bidError && <Alert severity="error" sx={{ py: 0 }}>{bidError}</Alert>}
                    <Button
                      variant="contained"
                      onClick={handlePlaceBid}
                      disabled={bidSaving || !bidAmount}
                      sx={{ bgcolor: brand.indigo, borderRadius: 9999, fontWeight: 700 }}
                    >
                      {bidSaving ? <CircularProgress size={18} /> : 'Submit Bid'}
                    </Button>
                  </Stack>
                </Collapse>
              </>
            )}
          </Box>
        )}

        {/* ── Shipper: view bids ── */}
        {isOwner && !isTender && (
          <Box mb={2}>
            <Button
              variant="text"
              startIcon={<GavelIcon />}
              endIcon={showBids ? <ExpandLessIcon /> : <ExpandMoreIcon />}
              onClick={() => setShowBids((v) => !v)}
              sx={{ fontWeight: 700, mb: 1 }}
            >
              Bids ({pendingBids.length} active{bids.length > pendingBids.length ? `, ${bids.length - pendingBids.length} resolved` : ''})
            </Button>
            <Collapse in={showBids}>
              {bidsLoading && <CircularProgress size={20} />}
              {bidError && <Alert severity="error" sx={{ mb: 1 }}>{bidError}</Alert>}
              {!bidsLoading && bids.length === 0 && !bidError && (
                <Typography variant="body2" sx={{ color: T.muted, pl: 1 }}>
                  No bids yet.
                </Typography>
              )}
              {bids.map((bid) => (
                <Box key={bid._id}
                     sx={{ p: 2, mb: 1, borderRadius: 2, border: `1px solid ${surface.glassBorder}`, bgcolor: surface.glassLight }}>
                  <Stack direction="row" justifyContent="space-between" alignItems="flex-start">
                    <Box>
                      <Typography variant="body2" fontWeight={700}>
                        {bid.carrierId?.companyName || bid.carrierId?.name} — ${bid.amount?.toLocaleString()}
                      </Typography>
                      {bid.message && (
                        <Typography variant="caption" sx={{ color: T.secondary, display: 'block' }}>
                          "{bid.message}"
                        </Typography>
                      )}
                      <Chip
                        label={bid.status}
                        size="small"
                        sx={{
                          mt: 0.5,
                          bgcolor: tint(BID_ST[bid.status] || BID_ST.pending, 0.13),
                          color: BID_ST[bid.status] || BID_ST.pending,
                          fontWeight: 700,
                          textTransform: 'capitalize',
                          fontSize: '0.68rem',
                        }}
                      />
                    </Box>
                    {isOpen && ['pending', 'countered'].includes(bid.status) && (
                      <Stack spacing={1} alignItems="flex-end">
                        {bid.status !== 'countered' && (
                          <>
                            <Stack direction="row" spacing={0.75}>
                              <Button size="small" variant="contained"
                                      sx={{ bgcolor: semantic.success, color: '#000', fontWeight: 700, borderRadius: 9999, fontSize: '0.72rem' }}
                                      onClick={() => handleAcceptBid(bid._id)}>
                                Accept
                              </Button>
                              <Button size="small" variant="outlined" color="error"
                                      sx={{ borderRadius: 9999, fontSize: '0.72rem' }}
                                      onClick={() => handleRejectBid(bid._id)}>
                                Reject
                              </Button>
                            </Stack>
                            <Stack direction="row" spacing={0.75} alignItems="center">
                              <TextField
                                size="small"
                                placeholder="Counter $"
                                type="number"
                                value={counterInput[bid._id] || ''}
                                onChange={(e) => setCounterInput((p) => ({ ...p, [bid._id]: e.target.value }))}
                                sx={{ width: 110, ...darkFieldSx }}
                                InputProps={{ startAdornment: <InputAdornment position="start">$</InputAdornment> }}
                              />
                              <Button size="small" variant="outlined"
                                      sx={{ borderRadius: 9999, fontSize: '0.72rem', borderColor: semantic.warning, color: semantic.warning }}
                                      onClick={() => handleCounterBid(bid._id)}>
                                Counter
                              </Button>
                            </Stack>
                          </>
                        )}
                        {bid.status === 'countered' && (
                          <Typography variant="caption" sx={{ color: semantic.warning }}>
                            Awaiting carrier response to ${bid.counterAmount?.toLocaleString()}
                          </Typography>
                        )}
                      </Stack>
                    )}
                  </Stack>
                </Box>
              ))}
            </Collapse>
          </Box>
        )}

        {/* ── Shipper: payment panel ── */}
        {isOwner && loadState.status === 'accepted' && (
          <Box mb={2}>
            <Divider sx={{ mb: 2, borderColor: surface.glassBorder }} />
            <Stack direction="row" alignItems="center" spacing={1} mb={1.5}>
              <PaymentIcon sx={{ color: brand.indigo }} />
              <Typography variant="subtitle1" fontWeight={700}>Payment</Typography>
            </Stack>
            {invoice ? (
              <Box sx={{ p: 2, borderRadius: 2, bgcolor: tint(semantic.success, 0.08), border: `1px solid ${tint(semantic.success, 0.25)}` }}>
                <Stack direction="row" alignItems="center" spacing={1} mb={0.5}>
                  <ReceiptIcon sx={{ color: semantic.success, fontSize: 18 }} />
                  <Typography fontWeight={700} sx={{ color: semantic.success }}>
                    Invoice {invoice.invoiceNumber} — {invoice.status.toUpperCase()}
                  </Typography>
                </Stack>
                <Typography variant="body2" sx={{ color: T.secondary }}>
                  Total: ${invoice.total?.toLocaleString()} · Paid: {invoice.paidAt ? new Date(invoice.paidAt).toLocaleDateString() : 'Pending'}
                </Typography>
              </Box>
            ) : payment ? (
              <Box sx={{ p: 2, borderRadius: 2, bgcolor: surface.indigoTint, border: `1px solid ${surface.indigoBorder}` }}>
                <Stack direction="row" alignItems="center" spacing={1}>
                  <LockIcon sx={{ color: brand.indigo, fontSize: 18 }} />
                  <Typography variant="body2" fontWeight={700} sx={{ color: brand.indigo }}>
                    ${loadState.rate?.toLocaleString()} held in escrow — releases automatically on delivery
                  </Typography>
                </Stack>
              </Box>
            ) : (
              <Stack spacing={1}>
                <Typography variant="body2" sx={{ color: T.secondary }}>
                  Secure your load by placing the payment in escrow. Funds are released to the carrier only after delivery is confirmed.
                </Typography>
                {paymentError && <Alert severity="error" sx={{ py: 0 }}>{paymentError}</Alert>}
                <Button
                  variant="contained"
                  startIcon={paymentLoading ? <CircularProgress size={16} /> : <LockIcon />}
                  disabled={paymentLoading}
                  onClick={handleInitiatePayment}
                  sx={{ alignSelf: 'flex-start', bgcolor: brand.indigo, borderRadius: 9999, fontWeight: 700 }}
                >
                  {paymentLoading ? 'Processing…' : `Pay $${loadState.rate?.toLocaleString()} into Escrow`}
                </Button>
              </Stack>
            )}
          </Box>
        )}

        <OperationsSection load={loadState} setLoad={setLoadState} userRole={userRole} onOk={setOk} />

        {/* ── Pickup no-show prediction ── */}
        {['carrier', 'shipper', 'admin'].includes(userRole) && (
          <PickupRiskPanel load={loadState} userRole={userRole} onChanged={(l, note) => { setLoadState((prev) => ({ ...prev, ...l, ...(l.status === 'open' ? { acceptedBy: null } : {}) })); if (note) setReleaseNote(note); if (l.status && l.status !== loadState.status) onLoadAccepted?.(loadState._id); }} />
        )}

        {/* ── Automatic check calls (booked / in transit / delivered) ── */}
        {['carrier', 'shipper', 'admin'].includes(userRole) && <CheckCallPanel load={loadState} userRole={userRole} />}
        {isAssignedLoad && ['carrier', 'shipper', 'admin'].includes(userRole) && <DetentionClock load={loadState} userRole={userRole} />}

        {/* The whole transaction on one page, the same for both sides (drivers do not see company money). */}
        {isAssignedLoad && ['carrier', 'shipper', 'admin'].includes(userRole) && localStorage.getItem('companyRole') !== 'driver' && (
          <Box sx={{ my: 2 }}>
            <Button size="small" variant="outlined" onClick={async () => {
              setError('');
              try {
                const res = await api.get(`/documents/${loadState._id}/record/pdf`, { responseType: 'blob' });
                const url = URL.createObjectURL(res.data);
                const a = document.createElement('a');
                a.href = url; a.download = `transaction-record-${String(loadState._id).slice(-8)}.pdf`; a.click();
                setTimeout(() => URL.revokeObjectURL(url), 10000);
              } catch { setError('Could not build the transaction record.'); }
            }}>
              Download transaction record
            </Button>
            <Typography variant="caption" color="text.secondary" display="block" mt={0.5}>
              Parties, freight charge, platform fee, carrier pay, signatures and every status change.
            </Typography>
          </Box>
        )}

        {/* The server omits a cleared proposal, so it is reset explicitly on refresh. */}
        {/* ── Change pickup / delivery time (shipper) and respond to a proposed pickup time (carrier) ── */}
        {['carrier', 'shipper', 'admin'].includes(userRole) && (
          <PickupWindowPanel load={loadState} userRole={userRole} onChanged={(l) => setLoadState((prev) => ({ ...prev, ...l, pickupWindowChange: l.pickupWindowChange }))} />
        )}

        {/* ── Pickup handshake (anti-impersonation) ── */}
        <Box ref={noticeFocus === 'pickup' ? noticeTargetRef : undefined}>
          <PickupHandshakePanel load={loadState} userRole={userRole} />
        </Box>

        {/* ── Photo record at pickup / delivery ── */}
        {(['accepted', 'in-transit', 'delivered'].includes(loadState.status) || (loadState.status === 'open' && userRole !== 'carrier')) && ['carrier', 'shipper', 'admin'].includes(userRole) && (
          <Box ref={noticeFocus === 'photos' ? noticeTargetRef : undefined}>
            <LoadEvidencePanel loadId={loadState._id} userRole={userRole} status={loadState.status} />
          </Box>
        )}

        <ExceptionsSection load={loadState} onOk={setOk} />

        <DisputeSection load={loadState} setLoad={setLoadState} onOk={setOk} />

        {/* ── Reefer Temperature Monitor ── */}
        {loadState.reefer?.enabled && ['accepted', 'in-transit', 'delivered'].includes(loadState.status) && (
          <Box mb={2}>
            <Divider sx={{ mb: 2, borderColor: surface.glassBorder }} />
            <ReeferMonitorPanel
              loadId={loadState._id}
              role={userRole}
              reefer={loadState.reefer}
            />
          </Box>
        )}

        {/* Messages */}
        {successMessage && <Alert severity="success" sx={{ mb: 1 }}>{successMessage}</Alert>}
        {errorMessage && <Alert severity="error" sx={{ mb: 1 }}>{errorMessage}</Alert>}

        {/* Sticky primary action bar — always reachable without scrolling */}
        <Box
          sx={{
            position: 'sticky',
            bottom: { xs: -24, md: -32 }, // pin to the bottom edge of the scrollable Paper padding
            mx: { xs: -3, md: -4 },
            mt: 2,
            px: { xs: 3, md: 4 },
            py: 2,
            bgcolor: surface.modal,
            backdropFilter: 'blur(18px)',
            borderTop: `1px solid ${surface.glassBorder}`,
            zIndex: 5,
          }}
        >
          {isCarrier && isOpen ? (
            <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.5} alignItems="center">
              {scheduleBlock && (
                <Typography variant="caption" sx={{ color: semantic.warning, flexBasis: '100%', textAlign: 'center' }}>
                  Accept is unavailable: this load conflicts with your schedule (see Schedule Conflict above).
                </Typography>
              )}
              <Button
                variant="contained"
                size="large"
                fullWidth
                disabled={accepting || !!scheduleBlock}
                onClick={acceptLoad}
                sx={{
                  flex: 1,
                  py: 1.4,
                  fontSize: '1rem',
                  fontWeight: 800,
                  textTransform: 'none',
                  borderRadius: 9999,
                  background: gradient.primary,
                  boxShadow: shadow.modal,
                  '&:hover': { background: 'linear-gradient(90deg, #7b2fe0, #f0239f)' },
                  '&.Mui-disabled': { color: 'rgba(255,255,255,0.7)' },
                }}
              >
                {accepting
                  ? <CircularProgress size={22} sx={{ color: '#fff' }} />
                  : 'Accept Load'}
              </Button>
              {loadState.allowCarrierBidding && !isTender && (
                <Button
                  variant="outlined"
                  size="large"
                  startIcon={<GavelIcon />}
                  onClick={scrollToBidSection}
                  sx={{
                    py: 1.4,
                    px: 3,
                    fontWeight: 700,
                    textTransform: 'none',
                    borderRadius: 9999,
                    whiteSpace: 'nowrap',
                    borderColor: brand.indigoLight,
                    color: brand.indigoLight,
                    '&:hover': { borderColor: brand.indigo, bgcolor: surface.glassSubtle },
                  }}
                >
                  Place Bid
                </Button>
              )}
              <Button
                variant="text"
                onClick={onClose}
                sx={{ color: T.secondary, textTransform: 'none', '&:hover': { bgcolor: surface.glassSubtle } }}
              >
                Close
              </Button>
            </Stack>
          ) : (
            <DialogActions disableSpacing sx={{ p: 0 }}>
              {loadState.status === 'delivered' && (
                <Button variant="outlined" color="secondary" onClick={() => setRatingOpen(true)} startIcon={<StarIcon />} sx={{ mr: 2, borderRadius: 9999, textTransform: 'none' }}>
                  Rate {userRole === 'carrier' ? 'Shipper' : 'Carrier'}
                </Button>
              )}
              {isOwner && isOpen && (
                <Button variant="contained" onClick={editLoad} startIcon={<EditIcon />} sx={{ mr: 2, borderRadius: 9999, fontWeight: 700, textTransform: 'none', bgcolor: brand.indigo, '&:hover': { bgcolor: '#5558e6' } }}>
                  Edit
                </Button>
              )}
              {isOwner && ['open', 'accepted'].includes(loadState.status) && (
                <Button variant="outlined" color="error" onClick={() => { setCancelError(''); setCancelOpen(true); }} sx={{ mr: 2, borderRadius: 9999, textTransform: 'none' }}>
                  Cancel load
                </Button>
              )}
              <Button variant="outlined" onClick={onClose} sx={{ borderRadius: 9999, textTransform: 'none', borderColor: surface.glassBorder, color: T.primary, '&:hover': { borderColor: T.muted, bgcolor: surface.glassSubtle } }}>Close</Button>
            </DialogActions>
          )}
        </Box>

        {/* Dialogs must live INSIDE the single Modal child (Paper), not as
            sibling children of Modal — Modal accepts exactly one child element.
            They portal to <body> regardless of where they're declared. */}
        <RatingDialog
          open={ratingOpen}
          onClose={() => setRatingOpen(false)}
          loadId={load?._id}
          toUserId={userRole === 'carrier' ? load?.postedBy : load?.acceptedBy}
          toRole={userRole === 'carrier' ? 'shipper' : 'carrier'}
          fromRole={userRole}
        />
        <Dialog open={cancelOpen} onClose={() => !cancelling && setCancelOpen(false)} maxWidth="xs" fullWidth>
          <DialogTitle>Cancel this load?</DialogTitle>
          <DialogContent>
            <Stack spacing={2} sx={{ pt: 1 }}>
              <Typography variant="body2">
                {loadState.status === 'accepted'
                  ? 'A carrier has already booked this load. Cancelling releases them, notifies them, and a $250 TONU (truck ordered, not used) fee is owed to the carrier unless your contract sets a different rate. Any escrow hold is released.'
                  : 'This load is still open and has no carrier. It will be withdrawn from the load board. No fee applies.'}
              </Typography>
              <TextField
                label="Reason (optional)" size="small" fullWidth multiline minRows={2}
                value={cancelReason} onChange={(e) => setCancelReason(e.target.value)}
                inputProps={{ maxLength: 500 }}
              />
              {cancelError && <Alert severity="error">{cancelError}</Alert>}
              <Stack direction="row" spacing={1} justifyContent="flex-end">
                <Button onClick={() => setCancelOpen(false)} disabled={cancelling}>Keep load</Button>
                <Button variant="contained" color="error" onClick={cancelLoad} disabled={cancelling}>
                  {cancelling ? <CircularProgress size={18} sx={{ color: '#fff' }} /> : 'Cancel load'}
                </Button>
              </Stack>
            </Stack>
          </DialogContent>
        </Dialog>
        <FundEscrowDialog
          open={fundOpen}
          onClose={() => setFundOpen(false)}
          loadId={loadState._id}
          onFunded={() => {
            // Optimistically reflect the funded hold + refresh related panels.
            setLoadState((p) => ({ ...p, escrowFunded: true }));
            setOk('Escrow authorized — funds held. Carrier can roll.');
            if (userRole === 'shipper' && ['accepted', 'in-transit', 'delivered'].includes(loadState.status)) {
              api.get(`/payments/invoice/${loadState._id}`).then(({ data }) => setInvoice(data)).catch(() => {});
            }
          }}
        />
      </Paper>
    </Modal>
  );
}

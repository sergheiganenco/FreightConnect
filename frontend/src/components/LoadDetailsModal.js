// src/components/LoadDetailsModal.js
import React, { useState, useEffect, useRef } from 'react';
import {
  Modal, Paper, Typography, Button, Stack, DialogActions, Box,
  Divider, TextField, Chip, CircularProgress, Alert,
  Tooltip,
  Dialog, DialogTitle, DialogContent,
} from '@mui/material';
import { MapContainer, TileLayer, Marker, Polyline, Popup } from 'react-leaflet';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { OSM_TILE_URL, OSM_ATTRIBUTION } from '../utils/leafletSetup';
import TrendingUpIcon from '@mui/icons-material/TrendingUp';
import GavelIcon from '@mui/icons-material/Gavel';
import LockIcon from '@mui/icons-material/Lock';
import StarIcon from '@mui/icons-material/Star';
import EditIcon from '@mui/icons-material/Edit';
import { useNavigate } from 'react-router-dom';
import RatingDialog from './RatingDialog';
import CardHoldDialog from './CardHoldDialog';
import api from '../services/api';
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
import StopsSection from './loadDetails/StopsSection';
import BidsSection from './loadDetails/BidsSection';
import AdminRecordSection from './loadDetails/AdminRecordSection';
import {
  brand, semantic,
  surface, text as T, shadow, tint, gradient,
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
  const [routeNote, setRouteNote] = useState(''); // why the road route is missing (caption under the map only)
  const [errorMessage, setError] = useState('');
  const [successMessage, setOk] = useState('');
  const [ratingOpen, setRatingOpen] = useState(false);
  const [declining, setDeclining] = useState(false);
  const [declineReason, setDeclineReason] = useState('');
  const [releaseNote, setReleaseNote] = useState(''); // result of 'Release to standby carriers' (its panel unmounts)

  // ── Payment state ───────────────────────────────────────────────
  const [fundOpen, setFundOpen] = useState(false);   // Fund Escrow dialog

  // ── Bidding state ───────────────────────────────────────────────
  const [suggestion, setSuggestion] = useState(null);
  const [suggLoading, setSuggLoading] = useState(false);
  const [showBidForm, setShowBidForm] = useState(false); // carrier form toggle
  const [accepting, setAccepting] = useState(false);     // accept request in flight
  const [scheduleBlock, setScheduleBlock] = useState(null); // schedule-check result when the server would refuse the accept
  const [cancelOpen, setCancelOpen] = useState(false);
  const [cancelReason, setCancelReason] = useState('');
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState('');
  const noticeTargetRef = useRef(null);                  // panel to scroll to when a notice is passed in
  const bidSectionRef = useRef(null);                    // scroll target for "Place Bid"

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
    return () => { if (s) s.off('loadStatusUpdated', handler); };
  }, [loadState._id]);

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
      } catch (e) {
        // Plain wording only; never show server text.
        const m = String(e.response?.data?.error || '');
        setRouteNote(/missing required location|coordinates/i.test(m) ? 'this load has no map location for pickup or delivery'
          : /no valid route/i.test(m) ? 'no truck route was found between these points'
          : 'the route service did not answer');
      }
    })();
  }, [loadState._id]);

  // ── Rate suggestion ─────────────────────────────────────────────
  useEffect(() => {
    if (loadState.status !== 'open') return;
    setSuggLoading(true);
    api.get(`/bids/rate-suggestion/${loadState._id}`)
      .then(({ data }) => setSuggestion(data))
      .catch(() => {})
      .finally(() => setSuggLoading(false));
  }, [loadState._id, loadState.status]);

  // ── Role flags ──────────────────────────────────────────────────
  const isOwner = userRole === 'shipper';
  const isCarrier = userRole === 'carrier';
  const isOpen = loadState.status === 'open';
  const isTender = loadState.loadVisibility === 'tender';
  // A load without coordinates (or one the locator job gave up on) is hidden from carriers until its places are corrected.
  const hasCoord = (v) => typeof v === 'number' && Number.isFinite(v);
  const unlocated = !!loadState.locationProblem?.field
    || !(hasCoord(loadState.originLat) && hasCoord(loadState.originLng) && hasCoord(loadState.destinationLat) && hasCoord(loadState.destinationLng));
  const straight = hasCoord(loadState.originLat) && hasCoord(loadState.originLng) && hasCoord(loadState.destinationLat) && hasCoord(loadState.destinationLng)
    ? [[loadState.originLat, loadState.originLng], [loadState.destinationLat, loadState.destinationLng]] : null;
  const editLoad = () => navigate(`/dashboard/shipper/loads/${loadState._id}/edit`);

  // ── Operational: load this carrier's accepted load? ─────────────
  const isAssignedLoad = ['accepted', 'in-transit', 'delivered'].includes(loadState.status);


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
                label="Disputed — Payment On Hold"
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
            <Typography fontWeight={600}>{(loadState.distanceMiles || distance) ? `${loadState.distanceMiles || distance} miles` : routeNote ? 'Not available' : 'Calculating\u2026'}</Typography>
          </Box>
          <Box>
            <Typography variant="caption" sx={{ color: T.muted, textTransform: 'uppercase', fontSize: '0.65rem', letterSpacing: 1 }}>ETA</Typography>
            <Typography fontWeight={600}>{eta ? `${eta} hours` : routeNote ? 'Not available' : 'Calculating\u2026'}</Typography>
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
        {(route.length || straight) ? (
          <>
          <MapContainer key={route.length ? 'road' : 'straight'} bounds={route.length ? route : straight} boundsOptions={{ padding: [40, 40] }}
                        style={{ height: 360, width: '100%', marginBottom: route.length ? 16 : 4, borderRadius: 8, position: 'relative', zIndex: 0 }}>
            <TileLayer url={OSM_TILE_URL} attribution={OSM_ATTRIBUTION} />
            <Marker position={route.length ? route[0] : straight[0]} />
            <Marker position={route.length ? route[route.length - 1] : straight[1]} />
            {route.length
              ? <Polyline positions={route} color="#6366f1" weight={3} />
              : <Polyline positions={straight} color="#6366f1" weight={3} dashArray="8 8" />}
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
          {!route.length && (
            <Typography variant="caption" display="block" sx={{ mb: 2, color: T.muted }}>
              Straight line shown. Road route not available{routeNote ? `: ${routeNote}` : ''}.
            </Typography>
          )}
          </>
        ) : (
          <Typography sx={{ mb: 2, color: T.muted }}>No map: this load has no map location for pickup or delivery.</Typography>
        )}

        <Divider sx={{ my: 2, borderColor: surface.glassBorder }} />

        <StopsSection load={loadState} userRole={userRole} />

        <Box ref={bidSectionRef}>
          <BidsSection load={loadState} setLoad={setLoadState} userRole={userRole} suggestion={suggestion}
            formOpen={showBidForm} setFormOpen={setShowBidForm} onOk={setOk} onError={setError} onLoadAccepted={onLoadAccepted} />
        </Box>

        {/* ── Shipper: where the payment stands ── */}
        {isOwner && loadState.status === 'accepted' && loadState.escrowFunded && (
          <Alert icon={<LockIcon fontSize="inherit" />} severity="info" sx={{ mb: 2 }}>
            ${loadState.rate?.toLocaleString()} is held on your card. It is charged 48 hours after delivery and goes straight to the carrier;
            a dispute filed before then stops the charge until it is decided.
          </Alert>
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
          {userRole !== 'admin' && <PickupHandshakePanel load={loadState} userRole={userRole} />}
        </Box>

        {/* ── Photo record at pickup / delivery ── */}
        {(['accepted', 'in-transit', 'delivered'].includes(loadState.status) || (loadState.status === 'open' && userRole !== 'carrier')) && ['carrier', 'shipper', 'admin'].includes(userRole) && (
          <Box ref={noticeFocus === 'photos' ? noticeTargetRef : undefined}>
            <LoadEvidencePanel loadId={loadState._id} userRole={userRole} status={loadState.status} readOnly={userRole === 'admin'} />
          </Box>
        )}

        <ExceptionsSection load={loadState} onOk={setOk} userRole={userRole} />

        <DisputeSection load={loadState} setLoad={setLoadState} onOk={setOk} userRole={userRole} />

        {userRole === 'admin' && <AdminRecordSection loadId={loadState._id} />}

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
              {loadState.status === 'delivered' && userRole !== 'admin' && (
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
                  ? 'A carrier has already booked this load. Cancelling releases them, notifies them, and a $250 TONU (truck ordered, not used) fee is owed to the carrier unless your contract sets a different rate. Any hold on your card is released.'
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
        <CardHoldDialog
          open={fundOpen}
          onClose={() => setFundOpen(false)}
          loadId={loadState._id}
          onFunded={() => {
            // Optimistically reflect the funded hold + refresh related panels.
            setLoadState((p) => ({ ...p, escrowFunded: true }));
            setOk('Card authorised. Nothing is charged until 48 hours after delivery.');
          }}
        />
      </Paper>
    </Modal>
  );
}

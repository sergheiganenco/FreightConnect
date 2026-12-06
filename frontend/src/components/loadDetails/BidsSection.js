import React, { useState, useEffect, useCallback } from 'react';
import { Typography, Button, Stack, Box, TextField, Chip, CircularProgress, Collapse, Alert, InputAdornment } from '@mui/material';
import GavelIcon from '@mui/icons-material/Gavel';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import ExpandLessIcon from '@mui/icons-material/ExpandLess';
import api from '../../services/api';
import { getSocket } from '../../services/socket';
import { brand, semantic, bidStatus as BID_ST, surface, text as T, tint, darkFieldSx } from '../../theme/tokens';

// Bidding on an open load: the carrier places, withdraws or accepts a counter; the shipper accepts, rejects or counters.
// The bid form's open state lives in the parent, whose "Place Bid" button opens it.
export default function BidsSection({ load, setLoad, userRole, suggestion, formOpen, setFormOpen, onOk, onError, onLoadAccepted }) {
  const [bids, setBids] = useState([]);
  const [bidsLoading, setBidsLoading] = useState(false);
  const [myBid, setMyBid] = useState(null);          // carrier's own bid on this load
  const [bidAmount, setBidAmount] = useState('');
  const [bidMsg, setBidMsg] = useState('');
  const [bidSaving, setBidSaving] = useState(false);
  const [bidError, setBidError] = useState('');
  const [showBids, setShowBids] = useState(false);   // shipper accordion
  const [counterInput, setCounterInput] = useState({}); // {[bidId]: amount}

  // ── Fetch bids ──────────────────────────────────────────────────
  const fetchBids = useCallback(async () => {
    setBidsLoading(true);
    setBidError('');
    try {
      const { data } = await api.get(`/bids/load/${load._id}`);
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
  }, [load._id, userRole]);

  useEffect(() => { fetchBids(); }, [fetchBids]);

  // A bid on this load was accepted (by the other side, possibly in another window).
  useEffect(() => {
    const s = getSocket();
    if (!s) return undefined;
    const handler = ({ loadId }) => {
      if (loadId !== load._id) return;
      setLoad((prev) => ({ ...prev, status: 'accepted' }));
      fetchBids();
    };
    s.on('bid:accepted', handler);
    return () => s.off('bid:accepted', handler);
  }, [load._id, setLoad, fetchBids]);

  // ── Carrier: place / update bid ─────────────────────────────────
  const handlePlaceBid = async () => {
    if (!bidAmount || Number(bidAmount) <= 0) return;
    setBidSaving(true);
    setBidError('');
    try {
      await api.post('/bids', { loadId: load._id, amount: Number(bidAmount), message: bidMsg });
      onOk('Bid placed!');
      setFormOpen(false);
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
      onOk('Counter accepted! Load is now yours.');
      fetchBids();
      setLoad((p) => ({ ...p, status: 'accepted' }));
    } catch (err) {
      onError(err.response?.data?.error || 'Failed');
    }
  };

  // ── Carrier: withdraw ───────────────────────────────────────────
  const handleWithdraw = async (bidId) => {
    try {
      await api.delete(`/bids/${bidId}`);
      setMyBid(null);
      onOk('Bid withdrawn.');
      fetchBids();
    } catch { onError('Failed to withdraw bid'); }
  };

  // ── Shipper: accept bid ─────────────────────────────────────────
  const handleAcceptBid = async (bidId) => {
    try {
      const { data } = await api.put(`/bids/${bidId}/accept`);
      onOk(`Bid accepted at $${data.finalAmount?.toLocaleString()}!`);
      setLoad((p) => ({ ...p, status: 'accepted' }));
      onLoadAccepted?.(load._id);
      fetchBids();
    } catch (err) {
      onError(err.response?.data?.error || 'Failed to accept bid');
    }
  };

  // ── Shipper: reject bid ─────────────────────────────────────────
  const handleRejectBid = async (bidId) => {
    try {
      await api.put(`/bids/${bidId}/reject`);
      fetchBids();
    } catch { onError('Failed to reject bid'); }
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
      onError(err.response?.data?.error || 'Failed to counter');
    }
  };

  const isOwner = userRole === 'shipper';
  const isCarrier = userRole === 'carrier';
  const isOpen = load.status === 'open';
  if (load.loadVisibility === 'tender') return null; // a tender is offered at the posted rate: no bidding
  const pendingBids = bids.filter((b) => ['pending', 'countered'].includes(b.status));

  return (
    <>
      {isCarrier && isOpen && (
        <Box mb={2}>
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
                variant={formOpen ? 'outlined' : 'contained'}
                startIcon={<GavelIcon />}
                onClick={() => setFormOpen((v) => !v)}
                endIcon={formOpen ? <ExpandLessIcon /> : <ExpandMoreIcon />}
                sx={{ borderRadius: 9999, bgcolor: formOpen ? 'transparent' : brand.indigo, mb: 1 }}
              >
                {myBid ? 'Place New Bid' : 'Place a Bid'}
              </Button>
              <Collapse in={formOpen}>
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

      {(isOwner || userRole === 'admin') && (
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
                  {isOwner && isOpen && ['pending', 'countered'].includes(bid.status) && (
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
    </>
  );
}

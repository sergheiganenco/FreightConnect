import React, { useCallback, useEffect, useState } from "react";
import { Alert, Box, Button, Chip, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle, IconButton, MenuItem, Paper, Stack, TextField, Typography } from "@mui/material";
import RefreshIcon from "@mui/icons-material/Refresh";
import { useNavigate } from "react-router-dom";
import api from "../../services/api";

const SEVERITY_COLOR = { critical: "error", high: "error", medium: "warning", low: "default" };
const ACTION_LABEL = { approve: "Recommend: approve", deny: "Recommend: deny", resolve: "Recommend: resolve", dismiss: "Recommend: dismiss", review: "Needs your decision" };
const KIND_LABEL = {
  payout: "Payout", dispute: "Dispute", detention_review: "Waiting time", claim: "Claim", exception: "Issue", fraud: "Fraud", review: "Account", carrier_verification: "Carrier", shipper_verification: "Shipper", contact: "Message",
};
// What each dispute decision pays the carrier. A split asks for the share.
const DECISIONS = [
  { value: "dismissed", label: "Dismiss the dispute (carrier paid in full)" },
  { value: "shipper_fault", label: "Shipper at fault (carrier paid in full)" },
  { value: "carrier_fault", label: "Carrier at fault (carrier paid nothing)" },
  { value: "split", label: "Split (carrier paid a share)" },
];
const age = (h) => (h < 1 ? "under an hour" : h < 48 ? `${h} h` : `${Math.round(h / 24)} days`);

/** Everything that needs a person, in one list, each with a rule-based recommendation. Recommendations never act. */
export default function AdminOpsDesk() {
  const navigate = useNavigate();
  const [desk, setDesk] = useState(null);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);
  const [sending, setSending] = useState(null);

  const load = useCallback(() => {
    setError(null);
    api.get("/admin/ops-desk").then((r) => setDesk(r.data)).catch(() => setError("The operations desk could not be loaded."));
  }, []);
  useEffect(load, [load]);

  const sendPayout = (id) => {
    if (!window.confirm("Send this payout to the carrier now?")) return;
    setSending(id); setNotice(null);
    api.post(`/payments/${id}/retry-payout`)
      .then(() => { setNotice({ severity: "success", text: "Payout sent to the carrier." }); load(); })
      .catch((e) => setNotice({ severity: "error", text: e.response?.data?.error || "The payout could not be sent." }))
      .finally(() => setSending(null));
  };

  const [deciding, setDeciding] = useState(null); // { loadId, title, resolution, percent, notes }
  const decideDispute = () => {
    const { loadId, resolution, percent, notes } = deciding;
    setSending(loadId); setNotice(null);
    api.put(`/loads/${loadId}/resolve`, { resolution, notes, ...(resolution === "split" ? { carrierPayoutPercent: Number(percent) } : {}) })
      .then(() => { setDeciding(null); setNotice({ severity: "success", text: "Dispute decided. Both sides have been told." }); load(); })
      .catch((e) => setNotice({ severity: "error", text: e.response?.data?.error || "The decision could not be saved." }))
      .finally(() => setSending(null));
  };
  const splitValid = deciding?.resolution !== "split" || (Number.isInteger(Number(deciding.percent)) && deciding.percent !== "" && Number(deciding.percent) >= 0 && Number(deciding.percent) <= 100);

  const confirmFee = ({ loadId, chargeId }) => {
    if (!window.confirm("Confirm this waiting-time charge? It will be collected from the shipper and paid to the carrier.")) return;
    setSending(chargeId); setNotice(null);
    api.put(`/loads/${loadId}/accessorials/${chargeId}/confirm-unverified`)
      .then(() => { setNotice({ severity: "success", text: "Waiting-time charge confirmed." }); load(); })
      .catch((e) => setNotice({ severity: "error", text: e.response?.data?.error || "The charge could not be confirmed." }))
      .finally(() => setSending(null));
  };

  const markFactorPaid = (id) => {
    const reference = window.prompt("Cheque or bank transfer reference for the payment to the factoring company:");
    if (!reference) return;
    setSending(id); setNotice(null);
    api.post(`/payments/${id}/factor-paid`, { reference })
      .then(() => { setNotice({ severity: "success", text: "Recorded as paid to the factoring company." }); load(); })
      .catch((e) => setNotice({ severity: "error", text: e.response?.data?.error || "This could not be recorded." }))
      .finally(() => setSending(null));
  };

  const collectOffline = ({ loadId, chargeId }) => {
    const reference = window.prompt("Cheque or bank transfer reference for the fee the shipper paid outside the platform:");
    if (!reference) return;
    setSending(chargeId); setNotice(null);
    api.put(`/loads/${loadId}/accessorials/${chargeId}/collected-offline`, { reference })
      .then(() => { setNotice({ severity: "success", text: "Recorded as collected outside the platform. Nothing was paid out." }); load(); })
      .catch((e) => setNotice({ severity: "error", text: e.response?.data?.error || "This could not be recorded." }))
      .finally(() => setSending(null));
  };

  return (
    <Box sx={{ width: "100%", maxWidth: 1100, mx: "auto", py: { xs: 1, md: 3 } }}>
      <Stack direction="row" alignItems="center" spacing={2} mb={1}>
        <Typography variant="h5" fontWeight={900} sx={{ flex: 1 }}>Operations Desk</Typography>
        <IconButton onClick={load} color="secondary" size="large" aria-label="Refresh"><RefreshIcon /></IconButton>
      </Stack>
      <Typography variant="body2" color="text.secondary" mb={2}>
        Every open case that needs a person. Recommendations come from fixed rules and never act on their own: you decide on the case&apos;s own screen.
      </Typography>
      {error && <Alert severity="error" sx={{ mb: 2 }}>{error}</Alert>}
      {notice && <Alert severity={notice.severity} onClose={() => setNotice(null)} sx={{ mb: 2 }}>{notice.text}</Alert>}
      {!desk && !error && <Box py={8} display="flex" justifyContent="center"><CircularProgress /></Box>}

      {desk && (
        <>
          {desk.autoResolved > 0 && (
            <Alert severity="success" sx={{ mb: 2 }}>
              {desk.autoResolved} late-load warning{desk.autoResolved > 1 ? "s were" : " was"} closed automatically because the load was delivered.
            </Alert>
          )}
          {desk.cases.length === 0 && <Alert severity="success">Nothing needs you right now.</Alert>}

          <Stack spacing={1.5}>
            {desk.cases.map((c) => (
              <Paper key={`${c.kind}-${c.id}`} sx={{ p: 2 }}>
                <Stack direction={{ xs: "column", sm: "row" }} spacing={1.5} alignItems={{ sm: "flex-start" }}>
                  <Box sx={{ flex: 1, minWidth: 0 }}>
                    <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap alignItems="center" mb={0.5}>
                      <Chip size="small" label={KIND_LABEL[c.kind] || c.kind} />
                      <Chip size="small" color={SEVERITY_COLOR[c.severity] || "default"} variant="outlined" label={c.severity} />
                      <Typography variant="caption" color="text.secondary">waiting {age(c.ageHours)}</Typography>
                    </Stack>
                    <Typography fontWeight={700} sx={{ overflowWrap: "anywhere" }}>{c.title}</Typography>
                    {c.detail && <Typography variant="body2" color="text.secondary" sx={{ overflowWrap: "anywhere", whiteSpace: "pre-wrap" }}>{c.detail}</Typography>}
                    <Alert severity={c.proposal.action === "review" ? "info" : "warning"} icon={false} sx={{ mt: 1, py: 0.5 }}>
                      <Typography variant="body2" fontWeight={700}>{ACTION_LABEL[c.proposal.action]}</Typography>
                      <Typography variant="body2" sx={{ overflowWrap: "anywhere" }}>{c.proposal.reason}</Typography>
                    </Alert>
                  </Box>
                  <Stack direction={{ xs: "row", sm: "column" }} spacing={1} sx={{ flexShrink: 0 }}>
                    {c.retryPayoutId && <Button variant="contained" disabled={sending === c.retryPayoutId} onClick={() => sendPayout(c.retryPayoutId)}>Send payout</Button>}
                    {c.factorPaidId && <Button variant="contained" disabled={sending === c.factorPaidId} onClick={() => markFactorPaid(c.factorPaidId)}>Mark factor paid</Button>}
                    {c.disputeLoadId && <Button variant="contained" onClick={() => setDeciding({ loadId: c.disputeLoadId, title: c.title, resolution: "dismissed", percent: "50", notes: "" })}>Decide</Button>}
                    {c.collectOffline && <Button variant="outlined" disabled={sending === c.collectOffline.chargeId} onClick={() => collectOffline(c.collectOffline)}>Collected outside the platform</Button>}
                    {c.confirmFee && <Button variant="contained" disabled={sending === c.confirmFee.chargeId} onClick={() => confirmFee(c.confirmFee)}>Confirm charge</Button>}
                    {c.link && <Button variant="outlined" onClick={() => navigate(c.link)}>Open</Button>}
                  </Stack>
                </Stack>
              </Paper>
            ))}
          </Stack>

          {desk.accuracy.length > 0 && (
            <Paper sx={{ p: 2, mt: 3 }}>
              <Typography fontWeight={800} mb={0.5}>How often the rules matched your decision</Typography>
              <Typography variant="body2" color="text.secondary" mb={1}>
                A rule is a candidate for automatic handling only after it has matched consistently over many cases.
              </Typography>
              {desk.accuracy.map((a) => (
                <Stack key={a.rule} direction="row" spacing={2} justifyContent="space-between" py={0.5}>
                  <Typography variant="body2" sx={{ overflowWrap: "anywhere" }}>{a.label}</Typography>
                  <Typography variant="body2" fontWeight={700} sx={{ whiteSpace: "nowrap" }}>{a.agreed} of {a.decided}</Typography>
                </Stack>
              ))}
            </Paper>
          )}
        </>
      )}

      <Dialog open={!!deciding} onClose={() => setDeciding(null)} maxWidth="xs" fullWidth>
        <DialogTitle>Decide this dispute</DialogTitle>
        {deciding && (
          <DialogContent>
            <Stack spacing={2} sx={{ pt: 1 }}>
              <Typography variant="body2" color="text.secondary">{deciding.title}. The decision is final: it charges the shipper&apos;s card for the carrier&apos;s share only.</Typography>
              <TextField select label="Decision" value={deciding.resolution} onChange={(e) => setDeciding({ ...deciding, resolution: e.target.value })}>
                {DECISIONS.map((d) => <MenuItem key={d.value} value={d.value}>{d.label}</MenuItem>)}
              </TextField>
              {deciding.resolution === "split" && (
                <TextField label="Carrier's share (%)" type="number" value={deciding.percent} error={!splitValid} helperText="A whole number from 0 to 100"
                  onChange={(e) => setDeciding({ ...deciding, percent: e.target.value })} inputProps={{ min: 0, max: 100, step: 1 }} />
              )}
              <TextField label="Reason shown to both sides" multiline minRows={2} value={deciding.notes} onChange={(e) => setDeciding({ ...deciding, notes: e.target.value })} inputProps={{ maxLength: 1000 }} />
            </Stack>
          </DialogContent>
        )}
        <DialogActions>
          <Button onClick={() => setDeciding(null)}>Cancel</Button>
          <Button variant="contained" disabled={!deciding || !splitValid || sending === deciding.loadId} onClick={decideDispute}>Save decision</Button>
        </DialogActions>
      </Dialog>
    </Box>
  );
}

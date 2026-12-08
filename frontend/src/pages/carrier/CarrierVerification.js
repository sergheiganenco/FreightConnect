import React, { useState, useEffect } from 'react';
import {
  Box, Typography, Stepper, Step, StepLabel, Button, TextField,
  Paper, Stack, Chip, CircularProgress, Alert, Divider,
} from '@mui/material';
import CheckCircleIcon from '@mui/icons-material/CheckCircle';
import CloudUploadIcon from '@mui/icons-material/CloudUpload';
import VerifiedIcon from '@mui/icons-material/Verified';
import api from '../../services/api';

const MANUAL_REVIEW_MSG = 'Automatic FMCSA checks are not switched on yet. Our team will review your details and verify your account by hand. You will get a notification when it is done.';

const STEPS = ['MC / DOT Lookup', 'Upload Documents', 'Confirmation'];

const DOC_TYPES = [
  { key: 'coi', label: 'Certificate of Insurance (COI)', required: true },
  { key: 'authority_letter', label: 'Operating Authority Letter', required: true },
  { key: 'w9', label: 'W-9 Form', required: false },
  { key: 'equipment_list', label: 'Equipment List', required: false },
];

export default function CarrierVerification({ onComplete }) {
  const [step, setStep] = useState(0);
  const [mcNumber, setMcNumber] = useState('');
  const [dotNumber, setDotNumber] = useState('');
  const [lookupStatus, setLookupStatus] = useState(null); // null | 'loading' | 'success' | 'error'
  const [lookupMsg, setLookupMsg] = useState('');
  const [uploads, setUploads] = useState({}); // { docType: 'done' | 'uploading' | 'error' }
  const [uploadError, setUploadError] = useState('');
  const [result, setResult] = useState(null); // verification.status/fmcsaData/insurance
  const [existing, setExisting] = useState(undefined); // undefined = loading; else the stored verification record
  const [reverify, setReverify] = useState(false);
  const [manualReview, setManualReview] = useState(false); // FMCSA checks are off: a person verifies by hand

  const manual = manualReview || !!existing?.fmcsaOff;

  useEffect(() => {
    api.get('/verification/carrier/status').then(({ data }) => { setExisting(data || null); setUploads((prev) => ({ ...Object.fromEntries((data?.documentsOnFile || []).map((d) => [d.docType, 'done'])), ...prev })); setMcNumber(data?.mcNumber || ''); setDotNumber(data?.dotNumber || ''); if (data?.manualReview) { setManualReview(true); setLookupStatus('success'); setLookupMsg(MANUAL_REVIEW_MSG); } }).catch(() => setExisting(null));
  }, []);

  // Poll the async FMCSA + insurance verification result for a few seconds.
  const pollStatus = async () => {
    for (let i = 0; i < 6; i++) {
      await new Promise((r) => setTimeout(r, i === 0 ? 1500 : 2500));
      try {
        const { data } = await api.get('/verification/carrier/status');
        if (data && data.status && data.status !== 'pending') {
          setResult(data);
          return;
        }
      } catch { /* keep polling */ }
    }
  };

  // Step 1 — FMCSA lookup
  const handleLookup = async () => {
    if (!mcNumber && !dotNumber) return;
    setLookupStatus('loading');
    setLookupMsg('');
    setResult(null);
    setManualReview(false);
    try {
      const body = {};
      if (mcNumber.trim()) body.mcNumber = mcNumber.trim();
      if (dotNumber.trim()) body.dotNumber = dotNumber.trim();
      const { data } = await api.post('/verification/carrier/start', body);
      setLookupStatus('success');
      setLookupMsg(data.message);
      if (data.manualReview) setManualReview(true);
      else pollStatus();
    } catch (err) {
      setLookupStatus('error');
      setLookupMsg(err.response?.data?.error || err.response?.data?.errors?.[0]?.msg || 'We could not start verification. Check the number and try again.');
    }
  };

  // Render the insurance-on-file verdict (from the real FMCSA financial record).
  const renderInsurance = (ins, fmcsaChecked = true) => {
    if (!fmcsaChecked && (!ins || !ins.status || ins.status === 'unknown')) {
      return {
        color: '#fbbf24', label: 'Insurance not checked automatically',
        detail: 'No federal insurance lookup was run. Our team verified your details by hand.',
      };
    }
    if (!ins || !ins.status || ins.status === 'unknown') {
      return {
        color: '#fbbf24', label: 'Insurance not on FMCSA file',
        detail: 'No insurance-on-file data in the federal record — upload your Certificate of Insurance below.',
      };
    }
    const amt = ins.autoLiability?.amount;
    if (ins.status === 'valid' && ins.meetsFederalMinimum) {
      return {
        color: '#34d399', label: 'Insurance verified — meets federal minimum',
        detail: `${amt ? `Auto liability $${amt.toLocaleString()} on file. ` : 'Coverage on file. '}` +
          `${ins.requiredMinimum ? `Federal minimum $${ins.requiredMinimum.toLocaleString()}. ` : ''}Source: FMCSA.`,
      };
    }
    return {
      color: '#ef4444', label: 'Insurance below federal minimum',
      detail: `${amt ? `On file: $${amt.toLocaleString()}. ` : ''}` +
        `${ins.requiredMinimum ? `Required: $${ins.requiredMinimum.toLocaleString()}. ` : ''}Update your coverage to accept loads.`,
    };
  };

  // Step 2 — document upload
  const handleUpload = async (docType, file) => {
    if (!file) return;
    setUploads((prev) => ({ ...prev, [docType]: 'uploading' }));
    setUploadError('');
    const formData = new FormData();
    formData.append('file', file);
    formData.append('docType', docType);
    try {
      await api.post('/verification/carrier/documents', formData, {
        headers: { 'Content-Type': 'multipart/form-data' },
      });
      setUploads((prev) => ({ ...prev, [docType]: 'done' }));
    } catch (err) {
      setUploads((prev) => ({ ...prev, [docType]: 'error' }));
      setUploadError(err.response?.data?.error || 'Upload failed');
    }
  };

  const requiredDone = DOC_TYPES.filter((d) => d.required).every(
    (d) => uploads[d.key] === 'done'
  );

  if (existing === undefined) {
    return <Box sx={{ textAlign: 'center', mt: 6 }}><CircularProgress /></Box>;
  }

  if (existing?.status === 'verified' && !reverify) {
    const ins = renderInsurance(existing.insurance, existing.fmcsaChecked);
    const f = existing.fmcsaData || {};
    return (
      <Box sx={{ maxWidth: 600, mx: 'auto', mt: 2 }}>
        <Paper sx={{ p: 3, background: 'rgba(255,255,255,0.05)', borderRadius: 3 }}>
          <Stack direction="row" alignItems="center" spacing={1.5} mb={2}>
            <VerifiedIcon sx={{ fontSize: 36, color: '#34d399' }} />
            <Box>
              <Typography variant="h6" fontWeight={700}>Verified carrier</Typography>
              <Typography variant="body2" sx={{ color: 'rgba(255,255,255,0.6)' }}>
                {existing.fmcsaChecked ? 'Your operating authority is verified with the FMCSA' : 'Our team verified your details'}{existing.verifiedAt ? ` (${new Date(existing.verifiedAt).toLocaleDateString()})` : ''}.
              </Typography>
            </Box>
          </Stack>
          <Stack spacing={0.5} mb={2}>
            {f.legalName && <Typography variant="body2"><strong>Legal name:</strong> {f.legalName}</Typography>}
            {f.dotNumber && <Typography variant="body2"><strong>DOT:</strong> {f.dotNumber}</Typography>}
            {f.mcNumber && <Typography variant="body2"><strong>MC:</strong> {f.mcNumber}</Typography>}
          </Stack>
          <Stack direction="row" alignItems="center" spacing={1}>
            <VerifiedIcon sx={{ fontSize: 18, color: ins.color }} />
            <Typography variant="body2" fontWeight={700} sx={{ color: ins.color }}>{ins.label}</Typography>
          </Stack>
          <Typography variant="caption" sx={{ color: 'rgba(255,255,255,0.65)', display: 'block', ml: 3.25 }}>{ins.detail}</Typography>
          <Stack direction="row" spacing={2} mt={3}>
            <Button variant="contained" onClick={onComplete} sx={{ background: 'linear-gradient(135deg, #6a1fcf, #e1129a)', borderRadius: 9999 }}>
              Go to Dashboard
            </Button>
            <Button variant="outlined" onClick={() => setReverify(true)} sx={{ borderRadius: 9999, color: '#fff', borderColor: 'rgba(255,255,255,0.4)' }}>
              Re-verify
            </Button>
          </Stack>
        </Paper>
      </Box>
    );
  }

  return (
    <Box sx={{ maxWidth: 600, mx: 'auto', mt: 2 }}>
      <Stepper activeStep={step} sx={{ mb: 4, overflowX: 'auto' }}>
        {STEPS.map((label) => (
          <Step key={label}>
            <StepLabel
              sx={{
                '& .MuiStepLabel-label': { color: 'rgba(255,255,255,0.7)' },
                '& .MuiStepLabel-label.Mui-active': { color: '#fff', fontWeight: 700 },
                '& .MuiStepLabel-label.Mui-completed': { color: '#34d399' },
              }}
            >
              {label}
            </StepLabel>
          </Step>
        ))}
      </Stepper>

      {/* ── Step 0: MC / DOT Lookup ── */}
      {step === 0 && (
        <Paper sx={{ p: 3, background: 'rgba(255,255,255,0.05)', borderRadius: 3 }}>
          <Typography variant="h6" fontWeight={700} mb={1}>Enter Your MC or DOT Number</Typography>
          <Typography variant="body2" sx={{ color: 'rgba(255,255,255,0.5)', mb: 3 }}>
            {manual ? 'Our team will review your details.' : "We'll verify your operating authority with the FMCSA database."}
          </Typography>
          <Stack spacing={2}>
            <TextField
              label="MC Number"
              value={mcNumber}
              onChange={(e) => setMcNumber(e.target.value)}
              placeholder="e.g. 123456"
              fullWidth
              sx={{ '& .MuiInputBase-input': { color: '#fff' }, '& .MuiInputLabel-root': { color: 'rgba(255,255,255,0.5)' } }}
            />
            <Typography variant="caption" sx={{ color: 'rgba(255,255,255,0.3)', textAlign: 'center' }}>— OR —</Typography>
            <TextField
              label="DOT Number"
              value={dotNumber}
              onChange={(e) => setDotNumber(e.target.value)}
              placeholder="e.g. 1234567"
              fullWidth
              sx={{ '& .MuiInputBase-input': { color: '#fff' }, '& .MuiInputLabel-root': { color: 'rgba(255,255,255,0.5)' } }}
            />
          </Stack>

          {lookupMsg && (
            <Alert severity={lookupStatus === 'success' ? 'success' : 'error'} sx={{ mt: 2 }}>
              {lookupMsg}
            </Alert>
          )}

          {/* Live FMCSA authority + real insurance-on-file result */}
          {lookupStatus === 'success' && !manualReview && (
            <Box sx={{ mt: 2, p: 2, borderRadius: 2, border: '1px solid rgba(255,255,255,0.1)', background: 'rgba(255,255,255,0.03)' }}>
              {!result ? (
                <Stack direction="row" alignItems="center" spacing={1.5}>
                  <CircularProgress size={18} />
                  <Typography variant="body2" sx={{ color: 'rgba(255,255,255,0.6)' }}>
                    Checking FMCSA authority and insurance on file…
                  </Typography>
                </Stack>
              ) : (
                <Stack spacing={1.5}>
                  {/* Authority */}
                  <Stack direction="row" alignItems="center" spacing={1}>
                    <CheckCircleIcon sx={{ fontSize: 18, color: result.status === 'verified' ? '#34d399' : '#ef4444' }} />
                    <Typography variant="body2" fontWeight={700} sx={{ color: '#fff' }}>
                      {result.status === 'verified' ? 'Operating authority active' : `Authority: ${result.status}`}
                    </Typography>
                    {result.fmcsaData?.legalName && (
                      <Typography variant="caption" sx={{ color: 'rgba(255,255,255,0.5)' }}>
                        · {result.fmcsaData.legalName}
                      </Typography>
                    )}
                  </Stack>
                  {/* Insurance */}
                  {(() => {
                    const ins = renderInsurance(result.insurance);
                    return (
                      <Box>
                        <Stack direction="row" alignItems="center" spacing={1}>
                          <VerifiedIcon sx={{ fontSize: 18, color: ins.color }} />
                          <Typography variant="body2" fontWeight={700} sx={{ color: ins.color }}>{ins.label}</Typography>
                        </Stack>
                        <Typography variant="caption" sx={{ color: 'rgba(255,255,255,0.55)', display: 'block', ml: 3.25 }}>
                          {ins.detail}
                        </Typography>
                      </Box>
                    );
                  })()}
                </Stack>
              )}
            </Box>
          )}

          <Box sx={{ display: 'flex', justifyContent: 'flex-end', mt: 3, gap: 2 }}>
            <Button
              variant="contained"
              onClick={handleLookup}
              disabled={lookupStatus === 'loading' || (!mcNumber && !dotNumber)}
              sx={{ background: 'linear-gradient(135deg, #6a1fcf, #e1129a)', color: '#fff', borderRadius: 9999, '&.Mui-disabled': { color: 'rgba(255,255,255,0.6)', background: 'rgba(255,255,255,0.12)' } }}
            >
              {lookupStatus === 'loading' ? <CircularProgress size={20} color="inherit" /> : (manual ? 'Submit for review' : 'Verify with FMCSA')}
            </Button>
            <Button
              variant="outlined"
              onClick={() => setStep(1)}
              disabled={lookupStatus !== 'success'}
              sx={{ borderRadius: 9999, color: '#fff', borderColor: 'rgba(255,255,255,0.3)' }}
            >
              Next
            </Button>
          </Box>
        </Paper>
      )}

      {/* ── Step 1: Document Upload ── */}
      {step === 1 && (
        <Paper sx={{ p: 3, background: 'rgba(255,255,255,0.05)', borderRadius: 3 }}>
          <Typography variant="h6" fontWeight={700} mb={1}>Upload Documents</Typography>
          <Typography variant="body2" sx={{ color: 'rgba(255,255,255,0.5)', mb: 3 }}>
            Required documents are marked with *. Accepted formats: PDF, JPG, PNG (max 10 MB).
          </Typography>

          {uploadError && <Alert severity="error" sx={{ mb: 2 }}>{uploadError}</Alert>}

          <Stack spacing={2}>
            {DOC_TYPES.map((doc) => {
              const status = uploads[doc.key];
              return (
                <Box
                  key={doc.key}
                  sx={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    p: 1.5,
                    borderRadius: 2,
                    border: '1px solid rgba(255,255,255,0.1)',
                    background: status === 'done' ? 'rgba(52,211,153,0.08)' : 'rgba(255,255,255,0.03)',
                  }}
                >
                  <Box>
                    <Typography variant="body2" fontWeight={600}>
                      {doc.label} {doc.required && <span style={{ color: '#ef4444' }}>*</span>}
                    </Typography>
                    {status === 'done' && (
                      <Chip size="small" label="Uploaded" icon={<CheckCircleIcon sx={{ fontSize: 14 }} />}
                        sx={{ background: 'rgba(52,211,153,0.2)', color: '#34d399', mt: 0.5, fontSize: '0.7rem' }} />
                    )}
                    {status === 'error' && (
                      <Typography variant="caption" sx={{ color: '#ef4444' }}>Upload failed</Typography>
                    )}
                  </Box>
                  <Button
                    component="label"
                    size="small"
                    variant={status === 'done' ? 'outlined' : 'contained'}
                    startIcon={status === 'uploading' ? <CircularProgress size={14} color="inherit" /> : <CloudUploadIcon />}
                    disabled={status === 'uploading'}
                    sx={{
                      borderRadius: 9999,
                      fontSize: '0.75rem',
                      background: status === 'done' ? 'transparent' : 'rgba(106,31,207,0.7)',
                      borderColor: status === 'done' ? 'rgba(255,255,255,0.2)' : 'transparent',
                    }}
                  >
                    {status === 'done' ? 'Replace' : 'Upload'}
                    <input type="file" hidden accept=".pdf,.jpg,.jpeg,.png"
                      onChange={(e) => handleUpload(doc.key, e.target.files[0])} />
                  </Button>
                </Box>
              );
            })}
          </Stack>

          <Box sx={{ display: 'flex', justifyContent: 'space-between', mt: 3 }}>
            <Button onClick={() => setStep(0)} sx={{ color: 'rgba(255,255,255,0.5)' }}>Back</Button>
            <Button
              variant="contained"
              onClick={() => setStep(2)}
              disabled={!requiredDone}
              sx={{ background: 'linear-gradient(135deg, #6a1fcf, #e1129a)', borderRadius: 9999 }}
            >
              Continue
            </Button>
          </Box>
        </Paper>
      )}

      {/* ── Step 2: Confirmation ── */}
      {step === 2 && (
        <Paper sx={{ p: 4, background: 'rgba(255,255,255,0.05)', borderRadius: 3, textAlign: 'center' }}>
          <VerifiedIcon sx={{ fontSize: 64, color: '#34d399', mb: 2 }} />
          <Typography variant="h5" fontWeight={800} mb={1}>Verification Submitted</Typography>
          <Typography sx={{ color: 'rgba(255,255,255,0.6)', mb: 3 }}>
            {manual
              ? 'Your details and documents have been submitted. A person on our team will review them, and you will get a notification when it is done.'
              : 'Your FMCSA verification and documents have been submitted. Your status will update within a few minutes. An admin may review your documents if additional confirmation is needed.'}
          </Typography>
          <Divider sx={{ borderColor: 'rgba(255,255,255,0.1)', mb: 3 }} />
          <Stack spacing={1} sx={{ textAlign: 'left', mb: 3 }}>
            {DOC_TYPES.map((doc) => (
              <Box key={doc.key} sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                <CheckCircleIcon sx={{ fontSize: 16, color: uploads[doc.key] === 'done' ? '#34d399' : 'rgba(255,255,255,0.2)' }} />
                <Typography variant="body2" sx={{ color: uploads[doc.key] === 'done' ? '#fff' : 'rgba(255,255,255,0.35)' }}>
                  {doc.label}
                </Typography>
              </Box>
            ))}
          </Stack>
          <Button
            variant="contained"
            onClick={onComplete}
            sx={{ background: 'linear-gradient(135deg, #6a1fcf, #e1129a)', borderRadius: 9999, px: 4 }}
          >
            Go to Dashboard
          </Button>
        </Paper>
      )}
    </Box>
  );
}

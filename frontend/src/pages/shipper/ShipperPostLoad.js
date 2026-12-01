import React, { useState, useEffect, useRef } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { Button, Typography, Box, Paper, Snackbar, Alert, CircularProgress, Stepper, Step, StepLabel } from '@mui/material';
import api from '../../services/api';
import { useDraftManager, DraftResumeDialog } from '../../components/DraftManager';
import { DIMENSION_PROMINENT_TYPES, EQUIPMENT_WEIGHT_LIMITS } from '../../data/freightOptions';
import { initialLoad, loadToForm, formToApi, diffApi, EDIT_REQUIRED, REQUIRED_MSG, OVERWEIGHT_MSG, FIELD_LABELS, HAZMAT_REQUIRED, EQUIPMENT_SUBTYPES, GENERIC_SUBTYPES } from '../../features/shipperDashboard/postLoad/formModel';
import StepBasics from '../../features/shipperDashboard/postLoad/StepBasics';
import StepRoute from '../../features/shipperDashboard/postLoad/StepRoute';
import StepPricing from '../../features/shipperDashboard/postLoad/StepPricing';

export default function ShipperPostLoad() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { id: editId } = useParams(); // present on /dashboard/shipper/loads/:id/edit: the same form edits an open load
  const isEdit = Boolean(editId);
  const [editLoading, setEditLoading] = useState(isEdit);
  const [editBlock, setEditBlock] = useState(''); // why the load cannot be edited (not open, not ours, not found)
  const editBase = useRef(null); // the loaded load as the PUT body would carry it, to send only the changes
  const [newLoad, setNewLoad] = useState(initialLoad);
  // A saved draft may predate fields added since: lay it over the defaults so every array/string exists.
  const restoreForm = (d) => setNewLoad(Object.fromEntries(Object.entries(initialLoad).map(([k, v]) => {
    const x = d?.[k];
    return [k, Array.isArray(v) ? (Array.isArray(x) ? x : v) : (x == null ? v : x)];
  })));
  const [stepSummary, setStepSummary] = useState('');
  const [submitError, setSubmitError] = useState('');
  const [openSnackbar, setOpenSnackbar] = useState(false);
  const [error, setError] = useState("");
  const [fieldErrors, setFieldErrors] = useState({});
  const [activeStep, setActiveStep] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false); // sync guard: state updates are async
  const paymentRef = useRef(null);

  // ── Auto-tender (new loads only): offer to my carriers one at a time ─────
  const [tenderMinutes, setTenderMinutes] = useState(30);
  const [tenderFallback, setTenderFallback] = useState('public');
  const [network, setNetwork] = useState(null); // null = not loaded yet
  const wantsTender = !isEdit && newLoad.loadVisibility === 'tender';
  useEffect(() => {
    if (!wantsTender || network) return;
    api.get('/preferred-carriers')
      .then(({ data }) => setNetwork(Array.isArray(data) ? data.filter((e) => e.isActive) : []))
      .catch(() => setNetwork([]));
  }, [wantsTender, network]);
  const tenderBlocked = wantsTender && network !== null && network.length === 0;

  // ── Draft Manager ────────────────────────────────────────────────────────
  // Editing uses its own draft slot so it never touches (or offers) the new-load draft.
  const { hasDraft, draftData, resumeDraft, discardDraft, clearDraft, showResumeDialog } = useDraftManager(isEdit ? `shipperEditLoad_${editId}` : 'shipperPostLoad', newLoad, restoreForm);

  // ── Edit mode: load the load and prefill the form ────────────────────────
  useEffect(() => {
    if (!isEdit) return undefined;
    let cancelled = false;
    (async () => {
      try {
        const { data } = await api.get(`/loads/${editId}`);
        if (cancelled) return;
        if (data.status !== 'open') { setEditBlock('This load can no longer be edited.'); return; }
        const { form, stops: loadedStops } = loadToForm(data);
        editBase.current = { api: formToApi(form, loadedStops, data.reefer), reefer: data.reefer, pickupLocal: form.pickupWindowStart, pickupEndLocal: form.pickupWindowEnd }; // reefer: keeps its other settings on save
        setNewLoad(form);
        setStops(loadedStops);
      } catch (err) {
        if (!cancelled) setEditBlock(err.response?.data?.error || 'Could not load this load.');
      } finally {
        if (!cancelled) setEditLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [editId, isEdit]);

  // ── Auto-title ───────────────────────────────────────────────────────────
  const [autoTitleEnabled, setAutoTitleEnabled] = useState(!isEdit); // an existing title is never regenerated
  const titleManuallyEdited = useRef(isEdit);

  useEffect(() => {
    if (!autoTitleEnabled || titleManuallyEdited.current) return;
    const parts = [];
    if (newLoad.equipmentType) parts.push(newLoad.equipmentType);
    if (newLoad.commodityType) parts.push(newLoad.commodityType);
    const originCity = newLoad.origin ? newLoad.origin.split(',')[0].trim() : '';
    const destCity = newLoad.destination ? newLoad.destination.split(',')[0].trim() : '';
    if (originCity && destCity) parts.push(`${originCity} → ${destCity}`);
    else if (originCity) parts.push(`from ${originCity}`);
    else if (destCity) parts.push(`to ${destCity}`);
    if (newLoad.weight) parts.push(`${Number(newLoad.weight).toLocaleString()} lbs`);
    // Only update title when at least one key field is filled; clear back to empty if none are
    setNewLoad(prev => ({ ...prev, title: parts.length > 0 ? parts.join(' | ') : '' }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [newLoad.equipmentType, newLoad.commodityType, newLoad.origin, newLoad.destination, newLoad.weight, autoTitleEnabled]);

  // ── Rate suggestion ──────────────────────────────────────────────────────
  const [rateSuggestion, setRateSuggestion] = useState(null);
  const [rateLoading, setRateLoading] = useState(false);

  useEffect(() => {
    if (!newLoad.origin || !newLoad.destination || !newLoad.equipmentType) {
      setRateSuggestion(null);
      return;
    }
    const timer = setTimeout(async () => {
      setRateLoading(true);
      try {
        const { data } = await api.post('/bids/rate-suggestion-preview', {
          origin: newLoad.origin,
          destination: newLoad.destination,
          equipmentType: newLoad.equipmentType,
        });
        setRateSuggestion(data);
      } catch {
        setRateSuggestion(null);
      }
      setRateLoading(false);
    }, 800);
    return () => clearTimeout(timer);
  }, [newLoad.origin, newLoad.destination, newLoad.equipmentType]);

  // ── Auto-add hazmat endorsement when hazmat toggle is on ─────────────────
  useEffect(() => {
    setNewLoad((prev) => {
      const has = prev.requiredEndorsements.includes('hazmat');
      if (prev.hazardousMaterial && !has) {
        return { ...prev, requiredEndorsements: [...prev.requiredEndorsements, 'hazmat'] };
      }
      return prev;
    });
  }, [newLoad.hazardousMaterial]);

  // ── Reset subtype if equipment type changes away from a valid option ─────
  useEffect(() => {
    setNewLoad((prev) => {
      const opts = EQUIPMENT_SUBTYPES[prev.equipmentType] || (prev.equipmentType ? GENERIC_SUBTYPES : []);
      if (prev.equipmentSubtype && !opts.some((o) => o.value === prev.equipmentSubtype)) {
        return { ...prev, equipmentSubtype: '' };
      }
      return prev;
    });
  }, [newLoad.equipmentType]);

  // ── Multi-Stop state ─────────────────────────────────────────────────────
  const [stops, setStops] = useState([]);

  const addStop = () => {
    setStops(prev => [...prev, {
      sequence: prev.length + 1,
      type: 'delivery',
      address: '',
      timeWindowStart: '',
      timeWindowEnd: '',
      contactName: '',
      contactPhone: '',
      notes: '',
    }]);
  };

  const updateStop = (index, field, value) => {
    setStops(prev => prev.map((s, i) => i === index ? { ...s, [field]: value } : s));
  };

  const removeStop = (index) => {
    setStops(prev => prev.filter((_, i) => i !== index).map((s, i) => ({ ...s, sequence: i + 1 })));
  };

  // ── Handlers ─────────────────────────────────────────────────────────────
  const handleChange = (field, value, maxLen) => {
    setNewLoad((prev) => ({
      ...prev,
      [field]: typeof maxLen === "number" ? String(value).slice(0, maxLen) : value,
    }));
    setFieldErrors((fe) => ({ ...fe, [field]: false }));
  };

  // ── Validation ───────────────────────────────────────────────────────────
  const requiredFields = isEdit ? EDIT_REQUIRED : [
    "title", "commodityType", "commodityCategory", "weight",
    "equipmentType", "origin", "pickupWindowStart",
    "destination", "deliveryWindowStart",
    "rate", "currency", "paymentTerms", "termsAccepted",
  ];

  // Same rules as the server (utils/windowValidation): pickup not already over, ends not before starts, delivery not before pickup.
  const dateProblems = () => {
    const e = {};
    const ms = (v) => (v ? new Date(v).getTime() : NaN);
    const ps = ms(newLoad.pickupWindowStart), pe = ms(newLoad.pickupWindowEnd);
    const ds = ms(newLoad.deliveryWindowStart), de = ms(newLoad.deliveryWindowEnd);
    const pickupUnchanged = isEdit && newLoad.pickupWindowStart === editBase.current?.pickupLocal && newLoad.pickupWindowEnd === editBase.current?.pickupEndLocal;
    const pLast = Number.isNaN(pe) ? ps : pe;
    if (!Number.isNaN(pLast) && !pickupUnchanged && pLast < Date.now() - 60 * 60 * 1000) e.pickupWindowStart = 'The pickup time is in the past.';
    if (!Number.isNaN(ps) && !Number.isNaN(pe) && pe < ps) e.pickupWindowEnd = 'Pickup end cannot be before pickup start.';
    if (!Number.isNaN(ds) && !Number.isNaN(de) && de < ds) e.deliveryWindowEnd = 'Delivery end cannot be before delivery start.';
    const dLast = Number.isNaN(de) ? ds : de;
    if (!Number.isNaN(ps) && !Number.isNaN(dLast) && dLast < ps) e.deliveryWindowStart = 'Delivery cannot be before pickup.';
    return e;
  };

  // Show the problems: red helper text per field, a summary by the buttons, and focus on the first bad field.
  const reportErrors = (errors, merge) => {
    setFieldErrors((prev) => (merge ? { ...prev, ...errors } : errors));
    const keys = Object.keys(errors);
    if (!keys.length) return;
    setStepSummary(`Fix ${keys.length} field${keys.length === 1 ? '' : 's'} to continue: ${keys.map((k) => FIELD_LABELS[k] || k).join(', ')}`);
    setTimeout(() => {
      const el = document.querySelector('form [aria-invalid="true"], form .Mui-error');
      if (!el) return;
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      el.focus?.({ preventScroll: true });
    }, 60);
  };

  // What the bill of lading cannot be printed without, and values the server would refuse.
  const paperworkProblems = (step) => {
    const e = {};
    if (step !== 1) {
      if (newLoad.hazardousMaterial) HAZMAT_REQUIRED.forEach((k) => { if (!String(newLoad[k] || '').trim()) e[k] = 'Required for a hazardous load.'; });
      if (newLoad.pieceCount !== '' && !(Number.isInteger(Number(newLoad.pieceCount)) && Number(newLoad.pieceCount) >= 1)) e.pieceCount = 'Enter a whole number.';
    }
    if (step !== 0 && newLoad.deliveryContactEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newLoad.deliveryContactEmail.trim())) e.deliveryContactEmail = 'Enter an email address.';
    return e;
  };

  const validateFields = () => {
    let errors = {};
    requiredFields.forEach((k) => {
      if (!newLoad[k]) errors[k] = REQUIRED_MSG;
    });
    Object.assign(errors, dateProblems(), paperworkProblems());
    // Block submission when overweight and not acknowledged
    if (newLoad.weight && newLoad.equipmentType) {
      const maxLbs = EQUIPMENT_WEIGHT_LIMITS[newLoad.equipmentType];
      if (maxLbs && Number(newLoad.weight) > maxLbs && !newLoad.overweightAcknowledged) {
        errors["overweightAcknowledged"] = OVERWEIGHT_MSG;
      }
    }
    reportErrors(errors, false);
    return Object.keys(errors).length === 0;
  };

  // ── Wizard ───────────────────────────────────────────────────────────────
  const STEP_LABELS = ['Load Basics', 'Route & Schedule', 'Pricing, Docs & Review'];

  // Required fields per step (subset of requiredFields). Step 3 is gated by the
  // full validateFields() in handleSubmit, so it has no separate "Next".
  const STEP_REQUIRED = [
    // Step 1 — Load Basics
    ['title', 'commodityCategory', 'commodityType', 'weight', 'equipmentType'],
    // Step 2 — Route & Schedule
    ['origin', 'pickupWindowStart', 'destination', 'deliveryWindowStart'],
  ];

  const validateStep = (step) => {
    let errors = {};
    (STEP_REQUIRED[step] || []).filter((k) => !isEdit || EDIT_REQUIRED.includes(k)).forEach((k) => {
      if (!newLoad[k]) errors[k] = REQUIRED_MSG;
    });
    // Step 1: block advancing while overweight is not acknowledged
    if (step === 0 && newLoad.weight && newLoad.equipmentType) {
      const maxLbs = EQUIPMENT_WEIGHT_LIMITS[newLoad.equipmentType];
      if (maxLbs && Number(newLoad.weight) > maxLbs && !newLoad.overweightAcknowledged) {
        errors["overweightAcknowledged"] = OVERWEIGHT_MSG;
      }
    }
    if (step === 1) Object.assign(errors, dateProblems());
    Object.assign(errors, paperworkProblems(step));
    reportErrors(errors, true);
    return Object.keys(errors).length === 0;
  };

  const handleNext = () => {
    if (!validateStep(activeStep)) {
      const maxLbs = EQUIPMENT_WEIGHT_LIMITS[newLoad.equipmentType];
      const isOverweightBlocked = activeStep === 0 && maxLbs &&
        Number(newLoad.weight) > maxLbs && !newLoad.overweightAcknowledged;
      setError(isOverweightBlocked
        ? "This load exceeds the weight limit. Please acknowledge the overweight permit requirement before continuing."
        : "Please fill all required fields on this step before continuing.");
      setOpenSnackbar(true);
      return;
    }
    setStepSummary('');
    setActiveStep((s) => Math.min(s + 1, STEP_LABELS.length - 1));
  };

  const handleBack = () => { setStepSummary(''); setActiveStep((s) => Math.max(s - 1, 0)); };

  // ── Submit ───────────────────────────────────────────────────────────────
  const handleSubmit = async (e) => {
    e.preventDefault();
    if (submittingRef.current) return;
    setSubmitError('');
    if (tenderBlocked || (wantsTender && network === null)) {
      setError('Add carriers to My Carriers first, or choose a different visibility.');
      setOpenSnackbar(true);
      return;
    }
    if (!validateFields()) {
      // Check overweight specifically for a targeted error message
      const maxLbs = EQUIPMENT_WEIGHT_LIMITS[newLoad.equipmentType];
      const isOverweightBlocked = maxLbs && Number(newLoad.weight) > maxLbs && !newLoad.overweightAcknowledged;
      // Jump back to the first step that has a missing/invalid field so the
      // shipper can see the highlighted error indicators.
      if (!validateStep(0)) setActiveStep(0);
      else if (!validateStep(1)) setActiveStep(1);
      setError(isOverweightBlocked
        ? "This load exceeds the weight limit. Please acknowledge the overweight permit requirement before posting."
        : "Please fill all required fields correctly.");
      setOpenSnackbar(true);
      if (!newLoad.paymentTerms) {
        setTimeout(() => paymentRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 0);
      }
      return;
    }
    submittingRef.current = true;
    setSubmitting(true);
    try {
      if (isEdit) {
        // Same JSON the server validates for posting, but only the fields that changed.
        const changes = diffApi(formToApi(newLoad, stops, editBase.current?.reefer), editBase.current?.api || {});
        if (Object.keys(changes).length === 0) {
          navigate('/dashboard/shipper/loads', { state: { flash: 'No changes to save.' } });
          return;
        }
        const { data } = await api.put(`/loads/${editId}`, changes);
        clearDraft();
        queryClient.invalidateQueries({ queryKey: ['loads'] }); // the board shows the new values
        const notes = ['Load updated.'];
        if (data.voidedBids) notes.push(`${data.voidedBids} open bid${data.voidedBids === 1 ? ' was' : 's were'} withdrawn and the carrier${data.voidedBids === 1 ? ' was' : 's were'} asked to bid again.`);
        if (data.needsLocation) notes.push("We still couldn't find a location, so carriers can't see this load yet.");
        navigate('/dashboard/shipper/loads', { state: { flash: notes.join(' ') } });
        return;
      }

      const token = localStorage.getItem("token");

      // Resolve insurance: if "custom", use the custom amount
      const resolvedInsurance = newLoad.insuranceRequired === 'custom'
        ? newLoad.customInsuranceAmount
        : newLoad.insuranceRequired;

      const headers = { "Authorization": `Bearer ${token}` };
      {
        const payload = {
          ...newLoad,
          insuranceRequired: resolvedInsurance || undefined,
          stops: stops.length > 0 ? stops.map(s => ({
            sequence: s.sequence,
            type: s.type,
            address: s.address,
            timeWindow: s.timeWindowStart ? { start: s.timeWindowStart, end: s.timeWindowEnd || undefined } : undefined,
            contactName: s.contactName || undefined,
            contactPhone: s.contactPhone || undefined,
            notes: s.notes || undefined,
          })) : undefined,
        };
        // Remove fields not needed by backend
        delete payload.customInsuranceAmount;
        if (wantsTender) {
          // The server sets loadVisibility to 'tender' itself.
          delete payload.loadVisibility;
          payload.tender = { responseMinutes: tenderMinutes, fallback: tenderFallback };
        }
        await api.post("/loads", payload, { headers });
      }
      clearDraft();
      navigate("/dashboard/shipper/loads");
    } catch (err) {
      const d = err.response?.data;
      const msg = d?.error
        || (Array.isArray(d?.errors) && d.errors.map((x) => x.msg).filter(Boolean).join(' '))
        || (isEdit ? "Failed to save changes. Please check all fields and try again." : "Failed to post load. Please check all fields and try again.");
      // Server names the bad city: return to the step with that field and mark it.
      const lower = msg.toLowerCase();
      const bad = {};
      if (lower.includes('pickup') || lower.includes('origin')) bad.origin = true;
      if (lower.includes('delivery') || lower.includes('destination')) bad.destination = true;
      if (Object.keys(bad).length) {
        setFieldErrors((fe) => ({ ...fe, ...bad }));
        setActiveStep(1);
      }
      setError(msg);
      setSubmitError(msg);
      setOpenSnackbar(true);
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  const showDimensionsProminent = DIMENSION_PROMINENT_TYPES.includes(newLoad.equipmentType);
  const isReefer = newLoad.equipmentType === 'Reefer';
  const subtypeOptions = EQUIPMENT_SUBTYPES[newLoad.equipmentType] || (newLoad.equipmentType ? GENERIC_SUBTYPES : []);


  if (isEdit && (editLoading || editBlock)) {
    return (
      <Paper sx={{ p: 4, maxWidth: 880, mx: "auto", textAlign: "center" }}>
        {editLoading ? <CircularProgress /> : (
          <>
            <Alert severity="warning" sx={{ mb: 2, textAlign: "left" }}>{editBlock}</Alert>
            <Button variant="contained" onClick={() => navigate('/dashboard/shipper/loads')}>Back to my loads</Button>
          </>
        )}
      </Paper>
    );
  }

  // Everything the three steps read or change.
  const step = {
    newLoad, autoTitleEnabled, setAutoTitleEnabled, titleManuallyEdited, handleChange, fieldErrors, subtypeOptions, showDimensionsProminent,
    isReefer, stops, updateStop, removeStop, addStop, rateLoading, rateSuggestion, paymentRef,
    isEdit, editBase, wantsTender, tenderBlocked, tenderMinutes, setTenderMinutes, tenderFallback, setTenderFallback,
  };

  return (
    <Paper
      sx={{
        p: { xs: 2, md: 4 },
        borderRadius: 5,
        boxShadow: "0 8px 32px #32159e55",
        background: "rgba(27,22,72,0.72)", // dark glass like every other card (was a full blue-to-pink gradient)
        color: "#fff",
        backdropFilter: "blur(18px)",
        maxWidth: 880,
        mx: "auto",
        border: "1px solid rgba(255,255,255,0.10)",
        "& .MuiInputBase-root": {
          bgcolor: "rgba(255,255,255,0.11)",
          color: "#fff",
          borderRadius: 2,
          fontWeight: 600,
          boxShadow: "0 1px 7px #1f2dff11"
        },
        "& .MuiFormLabel-root": { color: "#e4e2f7" },
        "& .MuiInputLabel-root": { color: "#e4e2f7" },
        "& .MuiTextField-root .MuiInputLabel-root, & .MuiFormControl-root .MuiInputLabel-root": { color: "rgba(255,255,255,0.75)" },
        "& .MuiTextField-root .MuiInputLabel-root.Mui-focused, & .MuiFormControl-root .MuiInputLabel-root.Mui-focused": { color: "#c4b5fd" },
        "& .MuiOutlinedInput-notchedOutline": {
          borderColor: "rgba(255,255,255,0.17)"
        },
        "& .Mui-focused .MuiOutlinedInput-notchedOutline": {
          borderColor: "#a48bf7"
        },
        "& .Mui-error .MuiOutlinedInput-notchedOutline": {
          borderColor: "#fca5a5"
        },
        "& .MuiFormHelperText-root.Mui-error, & .MuiInputLabel-root.Mui-error, & .MuiFormLabel-asterisk.Mui-error": {
          color: "#fecaca"
        }
      }}
    >
      {!isEdit && <DraftResumeDialog open={showResumeDialog && hasDraft} draft={draftData} onResume={resumeDraft} onDiscard={discardDraft} />}

      <Typography variant="h4" fontWeight={900} color="#fff" mb={isEdit ? 2 : 4} align="center" letterSpacing={1.4}
        sx={{ textShadow: "0 2px 16px #6a1fcf66" }}>
        {isEdit ? 'Edit load' : 'Post a New Load'}
      </Typography>
      {isEdit && (
        <Alert severity="info" sx={{ mb: 3 }}>
          Changing the route, rate, equipment, weight, dates, stops or commodity withdraws any open bids; those carriers are told to review the new terms and bid again.
        </Alert>
      )}

      {/* ── Wizard progress ─────────────────────────────────────────────── */}
      <Stepper
        activeStep={activeStep}
        alternativeLabel
        sx={{
          mb: 4,
          "& .MuiStepLabel-label": { color: "rgba(255,255,255,0.55)", fontWeight: 600 },
          "& .MuiStepLabel-label.Mui-active": { color: "#fff", fontWeight: 800 },
          "& .MuiStepLabel-label.Mui-completed": { color: "rgba(255,255,255,0.85)" },
          "& .MuiStepIcon-root": { color: "rgba(255,255,255,0.25)" },
          "& .MuiStepIcon-root.Mui-active": { color: "#22d3ee" },
          "& .MuiStepIcon-root.Mui-completed": { color: "#34d399" },
          "& .MuiStepConnector-line": { borderColor: "rgba(255,255,255,0.18)" },
        }}
      >
        {STEP_LABELS.map((label) => (
          <Step key={label}>
            <StepLabel>{label}</StepLabel>
          </Step>
        ))}
      </Stepper>

      <Box component="form" onSubmit={handleSubmit}>

        {activeStep === 0 && <StepBasics {...step} />}

        {activeStep === 1 && <StepRoute {...step} />}

        {activeStep === 2 && <StepPricing {...step} />}

        {/* ═══════════════════════════════════════════════════════════════════ */}
        {/* WIZARD FOOTER NAVIGATION                                           */}
        {/* ═══════════════════════════════════════════════════════════════════ */}
        {stepSummary && (
          <Alert severity="error" sx={{ mt: 3, bgcolor: 'rgba(127,29,29,0.55)', color: '#fecaca', '& .MuiAlert-icon': { color: '#fecaca' } }}>
            {stepSummary}
          </Alert>
        )}
        {submitError && (
          <Alert severity="error" onClose={() => setSubmitError('')} sx={{ mt: 3, bgcolor: 'rgba(127,29,29,0.55)', color: '#fecaca', '& .MuiAlert-icon': { color: '#fecaca' } }}>
            {submitError}
          </Alert>
        )}
        <Box sx={{ display: "flex", alignItems: "center", gap: 2, mt: 4 }}>
          <Button
            type="button"
            variant="outlined"
            disabled={activeStep === 0}
            onClick={handleBack}
            sx={{
              fontWeight: 700,
              borderRadius: 3.2,
              py: 1.1,
              px: 3,
              color: "#fff",
              borderColor: "rgba(255,255,255,0.4)",
              "&:hover": { borderColor: "#fff", bgcolor: "rgba(255,255,255,0.08)" },
              "&.Mui-disabled": { color: "rgba(255,255,255,0.6)", borderColor: "rgba(255,255,255,0.12)" },
            }}
          >
            Back
          </Button>
          <Box sx={{ flex: 1 }} />
          {activeStep < STEP_LABELS.length - 1 ? (
            <Button
              key="next"
              type="button"
              variant="contained"
              onClick={handleNext}
              sx={{
                fontWeight: 900,
                borderRadius: 3.2,
                py: 1.1,
                px: 4,
                fontSize: "1.02em",
                letterSpacing: "0.04em",
                background: "linear-gradient(90deg,#ec4899,#9333ea)",
                boxShadow: "0 8px 32px #e1129a44, 0 2px 12px #32159e22",
                "&:hover": {
                  boxShadow: "0 12px 40px #6a1fcf55, 0 4px 24px #e1129a33",
                  background: "linear-gradient(90deg,#e1129a 10%,#6a1fcf 90%)",
                  transform: "scale(1.015)",
                },
              }}
            >
              Next
            </Button>
          ) : (
            <Button
              key="post"
              variant="contained"
              color="primary"
              type="submit"
              disabled={submitting}
              startIcon={submitting ? <CircularProgress size={18} color="inherit" /> : null}
              sx={{
                fontWeight: 900,
                borderRadius: 3.2,
                py: 1.28,
                px: 5,
                fontSize: "1.14em",
                background: "linear-gradient(90deg,#ec4899,#9333ea)",
                boxShadow: "0 8px 32px #e1129a44, 0 2px 12px #32159e22",
                letterSpacing: "0.06em",
                transition: "box-shadow 0.2s cubic-bezier(.21,1.11,.81,.99),transform 0.1s",
                "&:hover": {
                  boxShadow: "0 12px 40px #6a1fcf55, 0 4px 24px #e1129a33",
                  background: "linear-gradient(90deg,#e1129a 10%,#6a1fcf 90%)",
                  transform: "scale(1.015)"
                }
              }}
            >
              {isEdit ? (submitting ? 'Saving…' : 'Save changes') : (submitting ? 'Posting…' : 'Post Load')}
            </Button>
          )}
        </Box>
      </Box>

      {/* Snackbar */}
      <Snackbar
        open={openSnackbar}
        autoHideDuration={3500}
        onClose={() => setOpenSnackbar(false)}
        anchorOrigin={{ vertical: "top", horizontal: "center" }}
      >
        <Alert severity={error ? "error" : "success"} sx={{ width: "100%" }}>
          {error ? error : "Load successfully posted!"}
        </Alert>
      </Snackbar>
    </Paper>
  );
}


// Post a load, step 3 of 3: rate, who can see the load, paperwork and review.
import React from 'react';
import { Link as RouterLink } from 'react-router-dom';
import { TextField, Button, Grid, Typography, Box, Alert, Select, MenuItem, FormControl, FormHelperText, InputLabel, FormControlLabel, Switch, Checkbox, Divider, Chip, CircularProgress, Tooltip, Link } from '@mui/material';
import Autocomplete from '@mui/material/Autocomplete';
import AssignmentOutlinedIcon from '@mui/icons-material/AssignmentOutlined';
import MonetizationOnIcon from '@mui/icons-material/MonetizationOn';
import VisibilityIcon from '@mui/icons-material/Visibility';
import StraightenIcon from '@mui/icons-material/Straighten';
import AutoFixHighIcon from '@mui/icons-material/AutoFixHigh';
import { PAYMENT_TERMS, ACCESSORIAL_OPTIONS, INSURANCE_LEVELS, DOCUMENTS_REQUIRED_OPTIONS } from '../../../data/freightOptions';
import { LIMITS } from './formModel';
import { SectionHeader, DimensionFields } from './formParts';

export default function StepPricing({
  newLoad, handleChange, fieldErrors, rateLoading, rateSuggestion, paymentRef, isEdit, editBase,
  wantsTender, tenderBlocked, tenderMinutes, setTenderMinutes, tenderFallback, setTenderFallback, showDimensionsProminent,
}) {
  return (
    <Box>

    {/* ═══════════════════════════════════════════════════════════════════ */}
    {/* 6. RATE & PAYMENT                                                  */}
    {/* ═══════════════════════════════════════════════════════════════════ */}
    <SectionHeader icon={<MonetizationOnIcon fontSize="large" sx={{ color: "#34d399" }} />} label="Rate & Payment" />
    <Grid container spacing={2} sx={{ mb: 2 }}>
      <Grid item xs={12} sm={4}>
        <TextField
          label="Rate ($)"
          required
          type="number"
          fullWidth
          value={newLoad.rate}
          onChange={e => handleChange("rate", e.target.value)}
          error={!!fieldErrors.rate} helperText={fieldErrors.rate || undefined}
          inputProps={{ min: 0 }}
        />
        {/* Rate Suggestion */}
        {rateLoading && (
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mt: 1 }}>
            <CircularProgress size={16} sx={{ color: '#34d399' }} />
            <Typography variant="caption" color="rgba(255,255,255,0.6)">
              Calculating market rate...
            </Typography>
          </Box>
        )}
        {rateSuggestion?.suggested && !rateLoading && (
          <Box sx={{ mt: 1, p: 1.5, borderRadius: 2, bgcolor: 'rgba(52,211,153,0.1)', border: '1px solid rgba(52,211,153,0.3)' }}>
            <Box sx={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 0.5 }}>
              <AutoFixHighIcon sx={{ fontSize: 16, color: '#34d399' }} />
              <Typography variant="caption" color="#34d399" fontWeight={700}>
                Market Rate: ${rateSuggestion.suggested.toLocaleString()}
              </Typography>
              <Typography variant="caption" color="rgba(255,255,255,0.5)">
                (${rateSuggestion.min?.toLocaleString()} – ${rateSuggestion.max?.toLocaleString()})
              </Typography>
              <Tooltip title="Use this rate">
                <Button
                  size="small"
                  sx={{ ml: 0.5, color: '#34d399', textDecoration: 'underline', p: 0, minWidth: 0, fontSize: '0.75rem' }}
                  onClick={() => handleChange("rate", String(rateSuggestion.suggested))}
                >
                  Use
                </Button>
              </Tooltip>
            </Box>
            <Typography variant="caption" display="block" color="rgba(255,255,255,0.4)" mt={0.5}>
              {rateSuggestion.basis} &middot; {rateSuggestion.confidence} confidence
            </Typography>
          </Box>
        )}
      </Grid>
      <Grid item xs={12} sm={4}>
        <FormControl fullWidth>
          <InputLabel>Currency</InputLabel>
          <Select value={newLoad.currency} label="Currency"
            onChange={e => handleChange("currency", e.target.value)}>
            <MenuItem value="USD">USD</MenuItem>
            <MenuItem value="CAD">CAD</MenuItem>
            <MenuItem value="EUR">EUR</MenuItem>
          </Select>
        </FormControl>
      </Grid>
      <Grid item xs={12} sm={4}>
        <FormControl fullWidth error={!!fieldErrors.paymentTerms} ref={paymentRef}>
          <InputLabel required>Payment Terms</InputLabel>
          <Select
            value={newLoad.paymentTerms}
            label="Payment Terms"
            onChange={e => handleChange("paymentTerms", e.target.value)}
          >
            <MenuItem value="">Select</MenuItem>
            {PAYMENT_TERMS.map(t => (
              <MenuItem value={t} key={t}>{t}</MenuItem>
            ))}
          </Select>
          {fieldErrors.paymentTerms && <FormHelperText>{fieldErrors.paymentTerms}</FormHelperText>}
        </FormControl>
      </Grid>

      {/* Accessorials (multi-select chips) */}
      <Grid item xs={12}>
        <Autocomplete
          multiple
          options={ACCESSORIAL_OPTIONS}
          value={newLoad.accessorials}
          onChange={(_, val) => handleChange("accessorials", val)}
          renderTags={(value, getTagProps) =>
            value.map((option, index) => (
              <Chip {...getTagProps({ index })} key={option} label={option} size="small"
                sx={{ bgcolor: 'rgba(52,211,153,0.15)', color: '#fff' }} />
            ))
          }
          renderInput={(params) => (
            <TextField {...params} label="Accessorials" placeholder="Select services..." helperText="Optional. Extra services needed for this load." />
          )}
        />
      </Grid>
    </Grid>

    {/* ═══════════════════════════════════════════════════════════════════ */}
    {/* 7. MARKETPLACE SETTINGS                                            */}
    {/* ═══════════════════════════════════════════════════════════════════ */}
    <SectionHeader icon={<VisibilityIcon fontSize="large" sx={{ color: "#a259f7" }} />} label="Marketplace / Board Settings" />
    <Grid container spacing={2} sx={{ mb: 2 }}>
      <Grid item xs={12} sm={4}>
        <FormControl fullWidth>
          <InputLabel>Load Visibility</InputLabel>
          <Select value={newLoad.loadVisibility} label="Load Visibility"
            onChange={e => handleChange("loadVisibility", e.target.value)}>
            <MenuItem value="public">Public (all carriers)</MenuItem>
            <MenuItem value="preferred">Preferred carriers only</MenuItem>
            <MenuItem value="private">Private (invite only)</MenuItem>
            {!isEdit && <MenuItem value="tender">Offer to my carriers one at a time</MenuItem>}
            {isEdit && editBase.current?.api?.loadVisibility === 'tender' && (
              <MenuItem value="tender">Offering to your carriers one at a time</MenuItem>
            )}
          </Select>
          {isEdit && editBase.current?.api?.loadVisibility === 'tender' && (
            <FormHelperText>Choosing another option stops the offer.</FormHelperText>
          )}
        </FormControl>
      </Grid>
      {wantsTender && (
        <Grid item xs={12}>
          {tenderBlocked ? (
            <Alert severity="info">
              You have no active carriers in your list yet.{' '}
              <Link component={RouterLink} to="/dashboard/shipper/network">Add carriers in My Carriers</Link> to use this option.
            </Alert>
          ) : (
            <Grid container spacing={2}>
              <Grid item xs={12} sm={4}>
                <FormControl fullWidth>
                  <InputLabel>Time to answer</InputLabel>
                  <Select value={tenderMinutes} label="Time to answer" onChange={(e) => setTenderMinutes(e.target.value)}>
                    {[[15, '15 minutes'], [30, '30 minutes'], [60, '1 hour'], [120, '2 hours'], [240, '4 hours']].map(([m, l]) => (
                      <MenuItem key={m} value={m}>{l}</MenuItem>
                    ))}
                  </Select>
                  <FormHelperText>Each carrier gets this long to accept before the next is asked.</FormHelperText>
                </FormControl>
              </Grid>
              <Grid item xs={12} sm={4}>
                <FormControl fullWidth>
                  <InputLabel>If nobody accepts</InputLabel>
                  <Select value={tenderFallback} label="If nobody accepts" onChange={(e) => setTenderFallback(e.target.value)}>
                    <MenuItem value="public">Public load board</MenuItem>
                    <MenuItem value="private">All my carriers at once</MenuItem>
                  </Select>
                </FormControl>
              </Grid>
              <Grid item xs={12} sm={4}>
                <Typography variant="body2" sx={{ color: '#cbd5e1' }}>
                  Gold carriers are asked first, then silver, then standard.{' '}
                  <Link component={RouterLink} to="/dashboard/shipper/network">Manage My Carriers</Link>
                </Typography>
              </Grid>
            </Grid>
          )}
        </Grid>
      )}
      <Grid item xs={12} sm={4}>
        <TextField
          label="Expiration Date/Time"
          type="datetime-local"
          fullWidth
          InputLabelProps={{ shrink: true }}
          value={newLoad.expirationDateTime}
          onChange={e => handleChange("expirationDateTime", e.target.value)}
          helperText="Optional: auto-expires if not covered"
        />
      </Grid>
      <Grid item xs={12} sm={4}>
        <FormControlLabel
          control={
            <Switch
              checked={newLoad.allowCarrierBidding}
              onChange={e => handleChange("allowCarrierBidding", e.target.checked)}
            />
          }
          label="Allow carrier bidding"
        />
      </Grid>
    </Grid>

    {/* ═══════════════════════════════════════════════════════════════════ */}
    {/* 8. NOTES & ATTACHMENTS                                             */}
    {/* ═══════════════════════════════════════════════════════════════════ */}
    <SectionHeader icon={<AssignmentOutlinedIcon fontSize="large" sx={{ color: "#fff" }} />} label="Notes (Optional)" />
    <TextField
      label="Additional Notes"
      fullWidth
      multiline
      minRows={2}
      value={newLoad.notes}
      onChange={e => handleChange("notes", e.target.value, LIMITS.notes)}
      inputProps={{ maxLength: LIMITS.notes }}
      sx={{ mb: 2 }}
      helperText={`Optional. ${newLoad.notes.length}/${LIMITS.notes}`}
    />

    {/* ═══════════════════════════════════════════════════════════════════ */}
    {/* 9. ADVANCED / ENTERPRISE FIELDS                                    */}
    {/* ═══════════════════════════════════════════════════════════════════ */}
    <Divider sx={{ my: 3, borderColor: "#b8b8b822" }}>Advanced / Enterprise Fields (Optional)</Divider>
    <Grid container spacing={2} sx={{ mb: 2 }}>
      {/* Reference numbers */}
      <Grid item xs={12} sm={6}>
        <TextField label="PO Number" fullWidth value={newLoad.poNumber}
          onChange={e => handleChange("poNumber", e.target.value, LIMITS.poNumber)}
          inputProps={{ maxLength: LIMITS.poNumber }} helperText="Optional" />
      </Grid>
      <Grid item xs={12} sm={6}>
        <TextField label="Shipper Reference Number" fullWidth value={newLoad.shipperReferenceNumber}
          onChange={e => handleChange("shipperReferenceNumber", e.target.value, LIMITS.shipperReferenceNumber)}
          inputProps={{ maxLength: LIMITS.shipperReferenceNumber }} helperText="Optional" />
      </Grid>
      <Grid item xs={12} sm={6}>
        <TextField label="Consignee Reference" fullWidth value={newLoad.consigneeReference}
          onChange={e => handleChange("consigneeReference", e.target.value, LIMITS.consigneeReference)}
          inputProps={{ maxLength: LIMITS.consigneeReference }} helperText="Optional" />
      </Grid>

      {/* Cargo value */}
      <Grid item xs={12} sm={6}>
        <TextField label="Cargo Value ($)" fullWidth type="number" value={newLoad.cargoValue}
          onChange={e => handleChange("cargoValue", e.target.value, LIMITS.cargoValue)}
          inputProps={{ min: 0 }} helperText="Optional. Declared value for insurance." />
      </Grid>

      {/* Insurance — dropdown */}
      <Grid item xs={12} sm={6}>
        <FormControl fullWidth>
          <InputLabel>Insurance Required</InputLabel>
          <Select value={newLoad.insuranceRequired} label="Insurance Required"
            onChange={e => handleChange("insuranceRequired", e.target.value)}>
            {INSURANCE_LEVELS.map(ins => (
              <MenuItem value={ins.value} key={ins.value || 'none'}>{ins.label}</MenuItem>
            ))}
          </Select>
        </FormControl>
      </Grid>
      {newLoad.insuranceRequired === 'custom' && (
        <Grid item xs={12} sm={6}>
          <TextField
            label="Custom Insurance Amount ($)"
            type="number"
            fullWidth
            value={newLoad.customInsuranceAmount}
            onChange={e => handleChange("customInsuranceAmount", e.target.value, LIMITS.customInsuranceAmount)}
            inputProps={{ min: 0 }}
          />
        </Grid>
      )}

      {/* Carrier instructions */}
      <Grid item xs={12} sm={6}>
        <TextField label="Carrier Instructions" fullWidth multiline minRows={2}
          value={newLoad.carrierInstructions}
          onChange={e => handleChange("carrierInstructions", e.target.value, LIMITS.carrierInstructions)}
          inputProps={{ maxLength: LIMITS.carrierInstructions }}
          helperText={`Optional. ${newLoad.carrierInstructions.length}/${LIMITS.carrierInstructions}`} />
      </Grid>

      {/* Pickup handshake (anti-impersonation) */}
      <Grid item xs={12}>
        <FormControlLabel
          control={
            <Checkbox
              checked={newLoad.requirePickupVerification}
              onChange={e => handleChange("requirePickupVerification", e.target.checked)}
            />
          }
          label="Require pickup verification code at the dock"
          sx={{ color: "#fff" }}
        />
      </Grid>
      <Grid item xs={12}>
        <FormControlLabel
          control={
            <Checkbox
              checked={newLoad.requirePickupPhotos}
              onChange={e => handleChange("requirePickupPhotos", e.target.checked)}
            />
          }
          label="Require pickup photos (freight or seal) before the driver can start the trip"
          sx={{ color: "#fff" }}
        />
        <FormControlLabel
          control={
            <Checkbox
              checked={newLoad.requireDeliveryPhotos}
              onChange={e => handleChange("requireDeliveryPhotos", e.target.checked)}
            />
          }
          label="Require delivery photos before the load can be marked delivered"
          sx={{ color: "#fff" }}
        />
      </Grid>

      {/* Documents Required (expanded multi-select) */}
      <Grid item xs={12} sm={6}>
        <FormControl fullWidth>
          <InputLabel>Documents Required</InputLabel>
          <Select
            multiple
            value={newLoad.documentsRequired}
            label="Documents Required"
            onChange={e => handleChange("documentsRequired", e.target.value)}
            renderValue={selected => (
              <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.5 }}>
                {selected.map(value => (
                  <Chip key={value} label={value} size="small" sx={{ bgcolor: 'rgba(255,255,255,0.15)', color: '#fff' }} />
                ))}
              </Box>
            )}
          >
            {DOCUMENTS_REQUIRED_OPTIONS.map(doc => (
              <MenuItem key={doc} value={doc}>{doc}</MenuItem>
            ))}
          </Select>
        </FormControl>
      </Grid>

      {/* Dimensions — shown here for non-flatbed types */}
      {!showDimensionsProminent && (
        <>
          <Grid item xs={12}>
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, mb: -1 }}>
              <StraightenIcon sx={{ color: 'rgba(255,255,255,0.5)', fontSize: 18 }} />
              <Typography variant="body2" color="rgba(255,255,255,0.6)">Load Dimensions (Optional)</Typography>
            </Box>
          </Grid>
          <DimensionFields newLoad={newLoad} handleChange={handleChange} prominent={showDimensionsProminent} />
        </>
      )}
    </Grid>

    {/* ═══════════════════════════════════════════════════════════════════ */}
    {/* 10. TERMS & SUBMIT                                                 */}
    {/* ═══════════════════════════════════════════════════════════════════ */}
    {!isEdit && (
    <FormControlLabel
      control={
        <Switch
          checked={newLoad.termsAccepted}
          onChange={e => handleChange("termsAccepted", e.target.checked)}
          inputProps={{ 'aria-invalid': !!fieldErrors.termsAccepted }}
          color="primary"
        />
      }
      label="I agree to platform Terms & Conditions"
      sx={{ color: "#fff", mb: 2 }}
    />
    )}
    {!isEdit && fieldErrors.termsAccepted && (
      <Typography color="error" fontSize="0.9em">Accept the Terms & Conditions to post this load.</Typography>
    )}
    </Box>
  );
}

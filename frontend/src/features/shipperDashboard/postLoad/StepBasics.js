// Post a load, step 1 of 3: what is being shipped and on what trailer.
import React from 'react';
import { TextField, Grid, Typography, Box, Alert, Select, MenuItem, FormControl, FormHelperText, InputLabel, FormControlLabel, Switch, Chip, Collapse } from '@mui/material';
import Autocomplete from '@mui/material/Autocomplete';
import AssignmentOutlinedIcon from '@mui/icons-material/AssignmentOutlined';
import LocalShippingIcon from '@mui/icons-material/LocalShipping';
import WarningAmberIcon from '@mui/icons-material/WarningAmber';
import AcUnitIcon from '@mui/icons-material/AcUnit';
import AutoFixHighIcon from '@mui/icons-material/AutoFixHigh';
import { EQUIPMENT_TYPES, COMMODITY_CATEGORIES, COMMODITY_TYPES_BY_CATEGORY, SPECIAL_HANDLING_OPTIONS, HAZMAT_CLASSES, HAZMAT_PACKING_GROUPS, EQUIPMENT_WEIGHT_LIMITS } from '../../../data/freightOptions';
import { PACKAGE_TYPES, REQUIRED_ENDORSEMENT_OPTIONS, LIMITS } from './formModel';
import { SectionHeader, DimensionFields } from './formParts';

export default function StepBasics({
  newLoad, autoTitleEnabled, setAutoTitleEnabled, titleManuallyEdited, handleChange, fieldErrors, subtypeOptions, showDimensionsProminent,
  isReefer,
}) {
  return (
    <Box>
    {/* ═══════════════════════════════════════════════════════════════════ */}
    {/* 1. LOAD DETAILS                                                    */}
    {/* ═══════════════════════════════════════════════════════════════════ */}
    <SectionHeader icon={<AssignmentOutlinedIcon fontSize="large" sx={{ color: "#22d3ee" }} />} label="Load Details" />
    <Grid container spacing={2} sx={{ mb: 2 }}>
      {/* Title with auto-generate toggle */}
      <Grid item xs={12} sm={6}>
        <TextField
          label="Title"
          required
          fullWidth
          value={newLoad.title}
          onChange={e => {
            if (autoTitleEnabled) {
              setAutoTitleEnabled(false);
              titleManuallyEdited.current = true;
            }
            handleChange("title", e.target.value, LIMITS.title);
          }}
          inputProps={{ maxLength: LIMITS.title }}
          placeholder={autoTitleEnabled ? 'e.g. Flatbed | Fertilizer | Dallas → NYC | 41,000 lbs' : ''}
          error={!!fieldErrors.title}
          helperText={fieldErrors.title ? fieldErrors.title : (
            <Box component="span" sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
              {autoTitleEnabled
                ? <><AutoFixHighIcon sx={{ fontSize: 14, color: '#22d3ee' }} /> Auto-fills as you select Equipment, Cities & Weight</>
                : `${newLoad.title.length}/${LIMITS.title}`
              }
            </Box>
          )}
        />
      </Grid>
      <Grid item xs={12} sm={6}>
        <Box sx={{ display: 'flex', alignItems: 'center', height: '100%', pt: 1 }}>
          <FormControlLabel
            sx={{ ml: { xs: '-7px', sm: undefined } }} // small switch has 7px padding: puts the visible track flush with the fields
            control={
              <Switch
                checked={autoTitleEnabled}
                onChange={e => {
                  setAutoTitleEnabled(e.target.checked);
                  if (e.target.checked) titleManuallyEdited.current = false;
                }}
                size="small"
                sx={{
                  '& .MuiSwitch-switchBase': { color: '#fff' },
                  '& .MuiSwitch-track': { bgcolor: 'rgba(255,255,255,0.45)', opacity: 1, border: '1px solid rgba(255,255,255,0.7)' },
                  '& .Mui-checked + .MuiSwitch-track': { bgcolor: '#22d3ee', opacity: 1 },
                }}
              />
            }
            label={<Typography variant="body2" color="rgba(255,255,255,0.7)">Auto-generate title</Typography>}
          />
        </Box>
      </Grid>

      {/* Commodity Category (dropdown) */}
      <Grid item xs={12} sm={6}>
        <FormControl fullWidth error={!!fieldErrors.commodityCategory}>
          <InputLabel required>Commodity Category</InputLabel>
          <Select
            required
            value={newLoad.commodityCategory}
            label="Commodity Category"
            onChange={e => {
              handleChange("commodityCategory", e.target.value);
              handleChange("commodityType", "");
            }}
          >
            <MenuItem value="">Select</MenuItem>
            {COMMODITY_CATEGORIES.map(cat => (
              <MenuItem value={cat} key={cat}>{cat}</MenuItem>
            ))}
          </Select>
          {fieldErrors.commodityCategory && <FormHelperText>{fieldErrors.commodityCategory}</FormHelperText>}
        </FormControl>
      </Grid>

      {/* Commodity Type (cascading dropdown) */}
      <Grid item xs={12} sm={6}>
        <FormControl fullWidth error={!!fieldErrors.commodityType}>
          <InputLabel required>Commodity Type</InputLabel>
          <Select
            required
            value={newLoad.commodityType}
            label="Commodity Type"
            onChange={e => handleChange("commodityType", e.target.value)}
            disabled={!newLoad.commodityCategory}
          >
            <MenuItem value="">Select</MenuItem>
            {(COMMODITY_TYPES_BY_CATEGORY[newLoad.commodityCategory] || []).map(ct => (
              <MenuItem value={ct} key={ct}>{ct}</MenuItem>
            ))}
          </Select>
          {fieldErrors.commodityType && <FormHelperText>{fieldErrors.commodityType}</FormHelperText>}
        </FormControl>
      </Grid>

      {/* Pieces and packaging (printed on the bill of lading) */}
      <Grid item xs={6} sm={3}>
        <TextField
          label="Pieces"
          type="number"
          fullWidth
          value={newLoad.pieceCount}
          onChange={e => handleChange("pieceCount", e.target.value, LIMITS.pieceCount)}
          inputProps={{ min: 1, step: 1 }}
          error={!!fieldErrors.pieceCount} helperText={fieldErrors.pieceCount || "Handling units"}
        />
      </Grid>
      <Grid item xs={6} sm={3}>
        <FormControl fullWidth>
          <InputLabel>Packaging</InputLabel>
          <Select value={newLoad.packageType} label="Packaging"
            onChange={e => handleChange("packageType", e.target.value)}>
            <MenuItem value="">Not stated</MenuItem>
            {PACKAGE_TYPES.map(p => <MenuItem value={p.toLowerCase()} key={p}>{p}</MenuItem>)}
          </Select>
        </FormControl>
      </Grid>
      {/* Weight */}
      <Grid item xs={12} sm={6}>
        <TextField
          label="Weight (lbs)"
          required
          type="number"
          fullWidth
          value={newLoad.weight}
          onChange={e => handleChange("weight", e.target.value, LIMITS.weight)}
          inputProps={{ min: 0 }}
          error={!!fieldErrors.weight} helperText={fieldErrors.weight || undefined}
        />
        {/* Weight overload warning + acknowledgment gate */}
        {newLoad.weight && newLoad.equipmentType && (() => {
          const maxLbs = EQUIPMENT_WEIGHT_LIMITS[newLoad.equipmentType];
          const w = Number(newLoad.weight);
          if (!maxLbs || !w) return null;
          const pct = Math.round((w / maxLbs) * 100);
          if (w > maxLbs) {
            return (
              <Box sx={{ mt: 1 }}>
                <Alert severity="error" variant="outlined"
                  icon={<WarningAmberIcon sx={{ color: '#ef4444' }} />}
                  sx={{ bgcolor: 'rgba(239,68,68,0.08)', borderColor: 'rgba(239,68,68,0.4)', color: '#fff',
                    '& .MuiAlert-message': { color: '#fff' } }}>
                  <Typography variant="body2" fontWeight={700} color="#ef4444">
                    Overweight! {w.toLocaleString()} lbs exceeds the {newLoad.equipmentType} limit of {maxLbs.toLocaleString()} lbs by {(w - maxLbs).toLocaleString()} lbs
                  </Typography>
                  <Typography variant="caption" color="rgba(255,255,255,0.7)" display="block" mb={1}>
                    Federal GVW limit is 80,000 lbs. Without an overweight permit, drivers will be turned away at weigh stations.
                  </Typography>
                  <FormControlLabel
                    control={
                      <Switch
                        checked={newLoad.overweightAcknowledged}
                        onChange={e => handleChange("overweightAcknowledged", e.target.checked)}
                        size="small"
                        sx={{ '& .MuiSwitch-switchBase.Mui-checked': { color: '#ef4444' },
                          '& .MuiSwitch-switchBase.Mui-checked + .MuiSwitch-track': { bgcolor: '#ef4444' } }}
                      />
                    }
                    label={
                      <Typography variant="body2" color="#fff" fontWeight={600}>
                        I confirm this load has or will have an overweight/oversize permit
                      </Typography>
                    }
                  />
                  <Collapse in={newLoad.overweightAcknowledged}>
                    <TextField
                      label="Permit Number (optional)"
                      fullWidth
                      size="small"
                      value={newLoad.overweightPermitNumber}
                      onChange={e => handleChange("overweightPermitNumber", e.target.value, 40)}
                      inputProps={{ maxLength: 40 }}
                      placeholder="e.g. OW-2026-TX-12345"
                      sx={{ mt: 1 }}
                      helperText="Carriers will see this load tagged as 'Overweight — Permit Required'"
                    />
                  </Collapse>
                </Alert>
              </Box>
            );
          }
          if (pct >= 90) {
            return (
              <Alert severity="warning" variant="outlined"
                sx={{ mt: 1, bgcolor: 'rgba(251,191,36,0.08)', borderColor: 'rgba(251,191,36,0.3)', color: '#fff',
                  '& .MuiAlert-message': { color: '#fff' } }}>
                <Typography variant="body2" fontWeight={600} color="#fbbf24">
                  Near capacity: {pct}% of {newLoad.equipmentType} max ({maxLbs.toLocaleString()} lbs)
                </Typography>
                <Typography variant="caption" color="rgba(255,255,255,0.6)">
                  Close to legal limit. Actual capacity may vary by truck tare weight.
                </Typography>
              </Alert>
            );
          }
          return null;
        })()}
      </Grid>
    </Grid>

    {/* ═══════════════════════════════════════════════════════════════════ */}
    {/* 5. CARGO & EQUIPMENT                                               */}
    {/* ═══════════════════════════════════════════════════════════════════ */}
    <SectionHeader icon={<LocalShippingIcon fontSize="large" sx={{ color: "#fbbf24" }} />} label="Cargo & Equipment" />
    <Grid container spacing={2} sx={{ mb: 2 }}>
      {/* Equipment Type (expanded dropdown) */}
      <Grid item xs={12} sm={6}>
        <FormControl fullWidth error={!!fieldErrors.equipmentType}>
          <InputLabel required>Equipment Type</InputLabel>
          <Select
            required
            value={newLoad.equipmentType}
            label="Equipment Type"
            onChange={e => handleChange("equipmentType", e.target.value)}
          >
            <MenuItem value="">Select</MenuItem>
            {EQUIPMENT_TYPES.map(eq => (
              <MenuItem value={eq} key={eq}>{eq}</MenuItem>
            ))}
          </Select>
          {fieldErrors.equipmentType && <FormHelperText>{fieldErrors.equipmentType}</FormHelperText>}
        </FormControl>
      </Grid>

      {/* Equipment Subtype (conditional on equipment type) */}
      {subtypeOptions.length > 0 && (
        <Grid item xs={12} sm={6}>
          <FormControl fullWidth>
            <InputLabel>Equipment Subtype</InputLabel>
            <Select
              value={newLoad.equipmentSubtype}
              label="Equipment Subtype"
              onChange={e => handleChange("equipmentSubtype", e.target.value)}
            >
              <MenuItem value="">None</MenuItem>
              {subtypeOptions.map(s => (
                <MenuItem value={s.value} key={s.value}>{s.label}</MenuItem>
              ))}
            </Select>
          </FormControl>
        </Grid>
      )}

      {/* Required Endorsements (multi-select) */}
      <Grid item xs={12} sm={6}>
        <Autocomplete
          multiple
          options={REQUIRED_ENDORSEMENT_OPTIONS}
          getOptionLabel={(o) => o.label}
          isOptionEqualToValue={(o, v) => o.value === v.value}
          value={REQUIRED_ENDORSEMENT_OPTIONS.filter(o => newLoad.requiredEndorsements.includes(o.value))}
          onChange={(_, val) => handleChange("requiredEndorsements", val.map(v => v.value))}
          renderTags={(value, getTagProps) =>
            value.map((option, index) => (
              <Chip {...getTagProps({ index })} key={option.value} label={option.label} size="small"
                sx={{ bgcolor: 'rgba(255,255,255,0.15)', color: '#fff' }} />
            ))
          }
          renderInput={(params) => (
            <TextField {...params} label="Required Endorsements" placeholder="Driver CDL endorsements..." />
          )}
        />
      </Grid>

      {/* Dimensions — shown prominently for flatbed/step deck/etc */}
      {showDimensionsProminent && <DimensionFields newLoad={newLoad} handleChange={handleChange} prominent={showDimensionsProminent} />}

      {/* Special Handling (multi-select chips) */}
      <Grid item xs={12} sm={6}>
        <Autocomplete
          multiple
          options={SPECIAL_HANDLING_OPTIONS}
          value={newLoad.specialHandling}
          onChange={(_, val) => handleChange("specialHandling", val)}
          renderTags={(value, getTagProps) =>
            value.map((option, index) => (
              <Chip {...getTagProps({ index })} key={option} label={option} size="small"
                sx={{ bgcolor: 'rgba(255,255,255,0.15)', color: '#fff' }} />
            ))
          }
          renderInput={(params) => (
            <TextField {...params} label="Special Handling" placeholder="Select requirements..." />
          )}
        />
      </Grid>

      {/* Special Instructions (free text — intentionally kept) */}
      <Grid item xs={12}>
        <TextField
          label="Special Instructions"
          fullWidth
          multiline
          minRows={2}
          value={newLoad.specialInstructions}
          onChange={e => handleChange("specialInstructions", e.target.value, LIMITS.specialInstructions)}
          inputProps={{ maxLength: LIMITS.specialInstructions }}
          helperText={`Optional. ${newLoad.specialInstructions.length}/${LIMITS.specialInstructions}`}
        />
      </Grid>
    </Grid>

    {/* ═══════════════════════════════════════════════════════════════════ */}
    {/* 5a. REEFER SETTINGS (conditional)                                  */}
    {/* ═══════════════════════════════════════════════════════════════════ */}
    <Collapse in={isReefer}>
      <SectionHeader icon={<AcUnitIcon fontSize="large" sx={{ color: "#38bdf8" }} />} label="Reefer / Temperature Control" />
      <Grid container spacing={2} sx={{ mb: 2 }}>
        <Grid item xs={12} sm={4}>
          <TextField
            label="Temperature Min"
            type="number"
            fullWidth
            value={newLoad.temperatureMin}
            onChange={e => handleChange("temperatureMin", e.target.value, LIMITS.temperatureMin)}
          />
        </Grid>
        <Grid item xs={12} sm={4}>
          <TextField
            label="Temperature Max"
            type="number"
            fullWidth
            value={newLoad.temperatureMax}
            onChange={e => handleChange("temperatureMax", e.target.value, LIMITS.temperatureMax)}
          />
        </Grid>
        <Grid item xs={12} sm={4}>
          <FormControl fullWidth>
            <InputLabel>Temperature Unit</InputLabel>
            <Select value={newLoad.temperatureUnit} label="Temperature Unit"
              onChange={e => handleChange("temperatureUnit", e.target.value)}>
              <MenuItem value="F">Fahrenheit (&deg;F)</MenuItem>
              <MenuItem value="C">Celsius (&deg;C)</MenuItem>
            </Select>
          </FormControl>
        </Grid>
      </Grid>
    </Collapse>

    {/* ═══════════════════════════════════════════════════════════════════ */}
    {/* 5b. HAZMAT (conditional)                                           */}
    {/* ═══════════════════════════════════════════════════════════════════ */}
    <Box sx={{ mt: 1, mb: 2 }}>
      <FormControlLabel
        control={
          <Switch
            checked={newLoad.hazardousMaterial}
            onChange={e => handleChange("hazardousMaterial", e.target.checked)}
          />
        }
        label={
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
            <WarningAmberIcon sx={{ color: '#fbbf24', fontSize: 20 }} />
            <Typography color="#fff">Hazardous Material</Typography>
          </Box>
        }
      />
    </Box>
    <Collapse in={newLoad.hazardousMaterial}>
      <Box sx={{ p: 2, mb: 2, borderRadius: 3, bgcolor: 'rgba(251,191,36,0.08)', border: '1.5px solid rgba(251,191,36,0.25)' }}>
        <Grid container spacing={2}>
          <Grid item xs={12} sm={4}>
            <FormControl fullWidth>
              <InputLabel>Hazard Class</InputLabel>
              <Select value={newLoad.hazmatClass} label="Hazard Class" error={!!fieldErrors.hazmatClass}
                onChange={e => handleChange("hazmatClass", e.target.value)}>
                <MenuItem value="">Select</MenuItem>
                {HAZMAT_CLASSES.map(h => (
                  <MenuItem value={h.value} key={h.value}>{h.label}</MenuItem>
                ))}
              </Select>
            </FormControl>
          </Grid>
          <Grid item xs={12} sm={4}>
            <FormControl fullWidth>
              <InputLabel>Packing Group</InputLabel>
              <Select value={newLoad.hazmatPackingGroup} label="Packing Group"
                onChange={e => handleChange("hazmatPackingGroup", e.target.value)}>
                <MenuItem value="">Select</MenuItem>
                {HAZMAT_PACKING_GROUPS.map(p => (
                  <MenuItem value={p.value} key={p.value}>{p.label}</MenuItem>
                ))}
              </Select>
            </FormControl>
          </Grid>
          <Grid item xs={12} sm={4}>
            <TextField
              label="UN Number"
              fullWidth
              value={newLoad.dangerousGoodsUN}
              onChange={e => handleChange("dangerousGoodsUN", e.target.value, LIMITS.dangerousGoodsUN)}
              inputProps={{ maxLength: LIMITS.dangerousGoodsUN }}
              placeholder="e.g. UN1203"
              error={!!fieldErrors.dangerousGoodsUN} helperText={fieldErrors.dangerousGoodsUN || undefined}
            />
          </Grid>
          <Grid item xs={12} sm={7}>
            <TextField
              label="Proper Shipping Name"
              fullWidth
              value={newLoad.hazmatShippingName}
              onChange={e => handleChange("hazmatShippingName", e.target.value, LIMITS.hazmatShippingName)}
              inputProps={{ maxLength: LIMITS.hazmatShippingName }}
              placeholder="e.g. Gasoline"
              error={!!fieldErrors.hazmatShippingName}
              helperText={fieldErrors.hazmatShippingName || "As listed in the hazardous materials table. Printed on the bill of lading."}
            />
          </Grid>
          <Grid item xs={12} sm={5}>
            <TextField
              label="24-Hour Emergency Phone"
              fullWidth
              type="tel"
              value={newLoad.hazmatEmergencyPhone}
              onChange={e => handleChange("hazmatEmergencyPhone", e.target.value, LIMITS.hazmatEmergencyPhone)}
              inputProps={{ maxLength: LIMITS.hazmatEmergencyPhone }}
              error={!!fieldErrors.hazmatEmergencyPhone}
              helperText={fieldErrors.hazmatEmergencyPhone || "Answered at any hour while the load is moving."}
            />
          </Grid>
        </Grid>
      </Box>
    </Collapse>
    </Box>
  );
}

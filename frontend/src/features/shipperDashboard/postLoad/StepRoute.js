// Post a load, step 2 of 3: pickup, delivery and extra stops.
import React from 'react';
import { TextField, Button, Grid, Typography, Box, Select, MenuItem, FormControl, IconButton } from '@mui/material';
import Autocomplete from '@mui/material/Autocomplete';
import PlaceIcon from '@mui/icons-material/Place';
import AddCircleOutlineIcon from '@mui/icons-material/AddCircleOutline';
import DeleteOutlineIcon from '@mui/icons-material/DeleteOutline';
import StopIcon from '@mui/icons-material/Stop';
import cities from '../../../data/usCities.json';
import { LIMITS } from './formModel';
import { SectionHeader } from './formParts';

export default function StepRoute({
  newLoad, handleChange, fieldErrors, stops, updateStop, removeStop, addStop,
}) {
  return (
    <Box>

    {/* ═══════════════════════════════════════════════════════════════════ */}
    {/* 2. PICKUP LOCATION                                                 */}
    {/* ═══════════════════════════════════════════════════════════════════ */}
    <SectionHeader icon={<PlaceIcon fontSize="large" sx={{ color: "#22d3ee" }} />} label="Pickup Location" />
    <Grid container spacing={2} sx={{ mb: 2 }}>
      <Grid item xs={12} sm={6}>
        <Autocomplete
          freeSolo
          options={cities}
          getOptionLabel={opt => (typeof opt === "string" ? opt : opt.label)}
          value={newLoad.origin || ""}
          inputValue={newLoad.origin || ""}
          onInputChange={(_, val) => handleChange("origin", val)}
          renderInput={params =>
            <TextField {...params} label="Pickup City" required error={!!fieldErrors.origin} helperText={fieldErrors.origin || "Pick a suggestion or type City, ST (e.g. Austin, TX)"} />
          }
        />
      </Grid>
      <Grid item xs={12} sm={6}>
        <TextField
          label="Pickup Window Start"
          required
          type="datetime-local"
          fullWidth
          InputLabelProps={{ shrink: true }}
          value={newLoad.pickupWindowStart}
          onChange={e => handleChange("pickupWindowStart", e.target.value)}
          error={!!fieldErrors.pickupWindowStart} helperText={fieldErrors.pickupWindowStart || undefined}
        />
      </Grid>
      <Grid item xs={12} sm={6}>
        <TextField
          label="Pickup Window End"
          type="datetime-local"
          fullWidth
          InputLabelProps={{ shrink: true }}
          value={newLoad.pickupWindowEnd}
          onChange={e => handleChange("pickupWindowEnd", e.target.value)}
          error={!!fieldErrors.pickupWindowEnd}
          helperText={fieldErrors.pickupWindowEnd || "Optional"}
        />
      </Grid>
      <Grid item xs={12} sm={6}>
        <TextField
          label="Pickup Facility Name"
          fullWidth
          value={newLoad.pickupFacilityName}
          onChange={e => handleChange("pickupFacilityName", e.target.value, LIMITS.pickupFacilityName)}
          inputProps={{ maxLength: LIMITS.pickupFacilityName }}
          helperText="Optional. Can add after booking."
        />
      </Grid>
      <Grid item xs={12} sm={6}>
        <TextField
          label="Pickup Address"
          fullWidth
          value={newLoad.pickupAddress}
          onChange={e => handleChange("pickupAddress", e.target.value, LIMITS.pickupAddress)}
          inputProps={{ maxLength: LIMITS.pickupAddress }}
          helperText="Optional. Can add after booking."
        />
      </Grid>
      <Grid item xs={12} sm={6}>
        <TextField
          label="Pickup Contact Name"
          fullWidth
          value={newLoad.pickupContactName}
          onChange={e => handleChange("pickupContactName", e.target.value, LIMITS.pickupContactName)}
          inputProps={{ maxLength: LIMITS.pickupContactName }}
          helperText="Optional"
        />
      </Grid>
      <Grid item xs={12} sm={6}>
        <TextField
          label="Pickup Contact Phone"
          fullWidth
          value={newLoad.pickupContactPhone}
          onChange={e => handleChange("pickupContactPhone", e.target.value, LIMITS.pickupContactPhone)}
          inputProps={{ maxLength: LIMITS.pickupContactPhone }}
          helperText="Optional"
        />
      </Grid>
      <Grid item xs={12} sm={6}>
        <TextField
          label="Pickup Number"
          fullWidth
          value={newLoad.pickupNumber}
          onChange={e => handleChange("pickupNumber", e.target.value, LIMITS.pickupNumber)}
          inputProps={{ maxLength: LIMITS.pickupNumber }}
          helperText="Optional. The number the dock will ask the driver for."
        />
      </Grid>
      <Grid item xs={12} sm={6}>
        <TextField
          label="Pickup Facility Hours"
          fullWidth
          value={newLoad.pickupHours}
          onChange={e => handleChange("pickupHours", e.target.value, LIMITS.pickupHours)}
          inputProps={{ maxLength: LIMITS.pickupHours }}
          placeholder="e.g. Mon-Fri 7:00-15:00"
          helperText="Optional"
        />
      </Grid>
    </Grid>

    {/* ═══════════════════════════════════════════════════════════════════ */}
    {/* 3. DELIVERY LOCATION                                               */}
    {/* ═══════════════════════════════════════════════════════════════════ */}
    <SectionHeader icon={<PlaceIcon fontSize="large" sx={{ color: "#a78bfa" }} />} label="Delivery Location" />
    <Grid container spacing={2} sx={{ mb: 2 }}>
      <Grid item xs={12} sm={6}>
        <Autocomplete
          freeSolo
          options={cities}
          getOptionLabel={opt => (typeof opt === "string" ? opt : opt.label)}
          value={newLoad.destination || ""}
          inputValue={newLoad.destination || ""}
          onInputChange={(_, val) => handleChange("destination", val)}
          renderInput={params =>
            <TextField {...params} label="Delivery City" required error={!!fieldErrors.destination} helperText={fieldErrors.destination || "Pick a suggestion or type City, ST (e.g. Austin, TX)"} />
          }
        />
      </Grid>
      <Grid item xs={12} sm={6}>
        <TextField
          label="Delivery Facility Name"
          fullWidth
          value={newLoad.deliveryFacilityName}
          onChange={e => handleChange("deliveryFacilityName", e.target.value, LIMITS.deliveryFacilityName)}
          inputProps={{ maxLength: LIMITS.deliveryFacilityName }}
          error={!!fieldErrors.deliveryFacilityName} helperText={fieldErrors.deliveryFacilityName || "Optional"}
        />
      </Grid>
      <Grid item xs={12} sm={6}>
        <TextField
          label="Delivery Address"
          fullWidth
          value={newLoad.deliveryAddress}
          onChange={e => handleChange("deliveryAddress", e.target.value, LIMITS.deliveryAddress)}
          inputProps={{ maxLength: LIMITS.deliveryAddress }}
          error={!!fieldErrors.deliveryAddress} helperText={fieldErrors.deliveryAddress || "Optional"}
        />
      </Grid>
      <Grid item xs={12} sm={6}>
        <TextField
          label="Delivery Contact Name"
          fullWidth
          value={newLoad.deliveryContactName}
          onChange={e => handleChange("deliveryContactName", e.target.value, LIMITS.deliveryContactName)}
          inputProps={{ maxLength: LIMITS.deliveryContactName }}
          error={!!fieldErrors.deliveryContactName} helperText={fieldErrors.deliveryContactName || "Optional"}
        />
      </Grid>
      <Grid item xs={12} sm={6}>
        <TextField
          label="Delivery Contact Phone"
          fullWidth
          value={newLoad.deliveryContactPhone}
          onChange={e => handleChange("deliveryContactPhone", e.target.value, LIMITS.deliveryContactPhone)}
          inputProps={{ maxLength: LIMITS.deliveryContactPhone }}
          error={!!fieldErrors.deliveryContactPhone} helperText={fieldErrors.deliveryContactPhone || "Optional"}
        />
      </Grid>
      <Grid item xs={12} sm={6}>
        <TextField
          label="Receiver Email"
          fullWidth
          type="email"
          value={newLoad.deliveryContactEmail}
          onChange={e => handleChange("deliveryContactEmail", e.target.value, LIMITS.deliveryContactEmail)}
          inputProps={{ maxLength: LIMITS.deliveryContactEmail }}
          error={!!fieldErrors.deliveryContactEmail} helperText={fieldErrors.deliveryContactEmail || "Optional"}
        />
      </Grid>
      <Grid item xs={12} sm={6}>
        <TextField
          label="Delivery Facility Hours"
          fullWidth
          value={newLoad.deliveryHours}
          onChange={e => handleChange("deliveryHours", e.target.value, LIMITS.deliveryHours)}
          inputProps={{ maxLength: LIMITS.deliveryHours }}
          placeholder="e.g. 24 hours, by appointment"
          helperText="Optional"
        />
      </Grid>
      <Grid item xs={12} sm={6}>
        <TextField
          label="Delivery Window Start"
          required
          type="datetime-local"
          fullWidth
          InputLabelProps={{ shrink: true }}
          value={newLoad.deliveryWindowStart}
          onChange={e => handleChange("deliveryWindowStart", e.target.value)}
          error={!!fieldErrors.deliveryWindowStart} helperText={fieldErrors.deliveryWindowStart || undefined}
        />
      </Grid>
      <Grid item xs={12} sm={6}>
        <TextField
          label="Delivery Window End"
          type="datetime-local"
          fullWidth
          InputLabelProps={{ shrink: true }}
          value={newLoad.deliveryWindowEnd}
          onChange={e => handleChange("deliveryWindowEnd", e.target.value)}
          error={!!fieldErrors.deliveryWindowEnd}
          helperText={fieldErrors.deliveryWindowEnd || "Optional"}
        />
      </Grid>
    </Grid>

    {/* ═══════════════════════════════════════════════════════════════════ */}
    {/* 4. INTERMEDIATE STOPS                                              */}
    {/* ═══════════════════════════════════════════════════════════════════ */}
    <SectionHeader icon={<StopIcon fontSize="large" sx={{ color: "#fb923c" }} />} label="Intermediate Stops" />
    <Typography variant="body2" color="rgba(255,255,255,0.72)" mb={2}>
      Optional. Add pickup or delivery stops between the origin and final destination.
    </Typography>

    {stops.map((stop, idx) => (
      <Box
        key={idx}
        sx={{
          mb: 2, p: 2, borderRadius: 3,
          bgcolor: 'rgba(255,255,255,0.07)',
          border: '1.5px solid rgba(255,255,255,0.13)',
        }}
      >
        <Box sx={{ display: 'flex', alignItems: 'center', mb: 1.5, gap: 1 }}>
          <Typography fontWeight={700} color="#fb923c">Stop {stop.sequence}</Typography>
          <FormControl size="small" sx={{ minWidth: 120 }}>
            <Select
              value={stop.type}
              onChange={e => updateStop(idx, 'type', e.target.value)}
              sx={{ color: '#fff', '.MuiOutlinedInput-notchedOutline': { borderColor: 'rgba(255,255,255,0.25)' } }}
            >
              <MenuItem value="pickup">Pickup</MenuItem>
              <MenuItem value="delivery">Delivery</MenuItem>
            </Select>
          </FormControl>
          <Box flex={1} />
          <IconButton size="small" onClick={() => removeStop(idx)} sx={{ color: '#f87171' }}>
            <DeleteOutlineIcon fontSize="small" />
          </IconButton>
        </Box>
        <Grid container spacing={2}>
          <Grid item xs={12} sm={6}>
            <TextField label="Address" required fullWidth size="small" value={stop.address}
              onChange={e => updateStop(idx, 'address', e.target.value)} placeholder="e.g. 123 Main St, Chicago, IL" />
          </Grid>
          <Grid item xs={12} sm={3}>
            <TextField label="Time Window Start" type="datetime-local" fullWidth size="small"
              InputLabelProps={{ shrink: true }} value={stop.timeWindowStart}
              onChange={e => updateStop(idx, 'timeWindowStart', e.target.value)} />
          </Grid>
          <Grid item xs={12} sm={3}>
            <TextField label="Time Window End" type="datetime-local" fullWidth size="small"
              InputLabelProps={{ shrink: true }} value={stop.timeWindowEnd}
              onChange={e => updateStop(idx, 'timeWindowEnd', e.target.value)} helperText="Optional" />
          </Grid>
          <Grid item xs={12} sm={4}>
            <TextField label="Contact Name" fullWidth size="small" value={stop.contactName}
              onChange={e => updateStop(idx, 'contactName', e.target.value)} helperText="Optional" />
          </Grid>
          <Grid item xs={12} sm={4}>
            <TextField label="Contact Phone" fullWidth size="small" value={stop.contactPhone}
              onChange={e => updateStop(idx, 'contactPhone', e.target.value)} helperText="Optional" />
          </Grid>
          <Grid item xs={12} sm={4}>
            <TextField label="Notes" fullWidth size="small" value={stop.notes}
              onChange={e => updateStop(idx, 'notes', e.target.value)} helperText="Optional" />
          </Grid>
        </Grid>
      </Box>
    ))}

    <Button startIcon={<AddCircleOutlineIcon />} onClick={addStop} variant="outlined"
      sx={{ mb: 3, color: '#fb923c', borderColor: 'rgba(251,146,60,0.5)',
        '&:hover': { borderColor: '#fb923c', bgcolor: 'rgba(251,146,60,0.08)' } }}
    >
      Add Intermediate Stop
    </Button>
    </Box>
  );
}

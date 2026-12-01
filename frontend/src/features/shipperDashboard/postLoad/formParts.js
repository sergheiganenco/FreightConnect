import React from 'react';
import { TextField, Grid, Typography, Box, Divider } from '@mui/material';
import { LIMITS } from './formModel';

// The heading that opens each block of the form.
export function SectionHeader({ icon, label }) {
  return (
    <Box sx={{ display: "flex", alignItems: "center", mb: 2, mt: 4 }}>
      {icon}
      <Typography variant="h6" fontWeight={800} color="#fff" ml={1.5} letterSpacing={1}>
        {label}
      </Typography>
      <Divider sx={{ flex: 1, ml: 2, borderColor: "rgba(255,255,255,0.12)" }} />
    </Box>
  );
}

// Length, width and height. `prominent` is set for trailers where they decide whether the freight fits.
export function DimensionFields({ newLoad, handleChange, prominent }) {
  return (
  <>
    <Grid item xs={4} sm={2}>
      <TextField
        label="Length (ft)"
        type="number"
        fullWidth
        value={newLoad.loadLength}
        onChange={e => handleChange("loadLength", e.target.value, LIMITS.loadLength)}
        inputProps={{ min: 0 }}
        helperText={prominent ? "Required for this trailer" : "Optional"}
      />
    </Grid>
    <Grid item xs={4} sm={2}>
      <TextField
        label="Width (ft)"
        type="number"
        fullWidth
        value={newLoad.loadWidth}
        onChange={e => handleChange("loadWidth", e.target.value, LIMITS.loadWidth)}
        inputProps={{ min: 0 }}
      />
    </Grid>
    <Grid item xs={4} sm={2}>
      <TextField
        label="Height (ft)"
        type="number"
        fullWidth
        value={newLoad.loadHeight}
        onChange={e => handleChange("loadHeight", e.target.value, LIMITS.loadHeight)}
        inputProps={{ min: 0 }}
      />
    </Grid>
  </>
  );
}

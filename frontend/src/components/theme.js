// ── src/components/theme.js ─────────────────────────────────────
// MUI theme — all colours come from the centralized design tokens.
// To change any colour, edit  src/theme/tokens.js  (one file, whole app).
// ─────────────────────────────────────────────────────────────────
import { createTheme, responsiveFontSizes } from '@mui/material/styles';
import { brand, status, surface, text as T, semantic, severity, exceptionStatus, bidStatus } from '../theme/tokens';

let theme = createTheme({
  palette: {
    primary:   { main: brand.primary },
    secondary: { main: brand.secondary },

    /* accent strip colours for load statuses */
    accent: {
      open:      status.open,
      accepted:  status.accepted,
      inTransit: status.inTransit,
      delivered: status.delivered,
      cancelled: status.cancelled,
      disputed:  status.disputed,
    },

    /* semantic colours (usable as theme.palette.success.main etc.) */
    success: { main: semantic.success },
    warning: { main: semantic.warning },
    error:   { main: semantic.error },
    info:    { main: semantic.info },

    /* extended token maps — accessible via useTheme() */
    brand,
    status,
    bidStatus,
    severity,
    exceptionStatus,
    surface,

    /* one-stop RGBA tint for glass cards */
    glass: surface.glass,

    background: {
      default: surface.background,
      paper:   surface.glass,
    },
    text: {
      primary:   T.primary,
      secondary: T.secondary,
      disabled:  'rgba(255,255,255,0.55)', // MUI's default is black at 38%, invisible here
    },
    /* Icons, dropdown arrows and icon buttons take these: MUI's defaults are black, invisible on our dark background. */
    action: {
      active: 'rgba(255,255,255,0.8)',
      hover: 'rgba(255,255,255,0.08)',
      selected: 'rgba(255,255,255,0.14)',
      disabled: 'rgba(255,255,255,0.4)',
      disabledBackground: 'rgba(255,255,255,0.12)',
    },
  },

  typography: {
    fontFamily: 'Roboto, Arial, sans-serif',
    fontWeightMedium: 600,
    allVariants: { color: T.primary },
  },

  components: {
    /* transparent NavBar everywhere */
    MuiAppBar: {
      styleOverrides: {
        root: {
          background: 'transparent',
          boxShadow: 'none',
        },
      },
      defaultProps: { color: 'inherit' },
    },
    /* rounded, glass-effect Paper for cards & dialogs */
    MuiPaper: {
      styleOverrides: {
        rounded: {
          borderRadius: 24,
          backdropFilter: 'blur(24px)',
          background: surface.glass,
        },
      },
    },
    /* pill buttons */
    MuiButton: {
      styleOverrides: {
        root: {
          borderRadius: 9999,
          textTransform: 'none',
          // Every surface in the app is dark glass: keep disabled buttons readable instead of dark-on-dark.
          '&.Mui-disabled': { color: 'rgba(255,255,255,0.6)' },
          '@media (max-width:599.95px)': { minHeight: 40 }, // touch target
        },
        contained: {
          '&.Mui-disabled': { color: 'rgba(255,255,255,0.6)', backgroundColor: 'rgba(255,255,255,0.12)' },
        },
        outlined: {
          '&.Mui-disabled': { borderColor: 'rgba(255,255,255,0.2)' },
        },
        // The brand purple is too dark to read as text on the dark background: text-style buttons use its light tint.
        textPrimary: { color: '#c4b5fd' },
        outlinedPrimary: { color: '#c4b5fd', borderColor: 'rgba(196,181,253,0.5)', '&:hover': { borderColor: '#c4b5fd' } },
      },
    },
    /* Menus, dropdown lists and pop-up panels are solid, so the page never shows through their text. */
    MuiPopover: { styleOverrides: { paper: { background: '#1b1648', backdropFilter: 'none', border: '1px solid rgba(255,255,255,0.1)' } } },
    MuiLink: { styleOverrides: { root: { color: '#c4b5fd' } } },
    MuiIconButton: {
      styleOverrides: {
        root: { '&.Mui-disabled': { color: 'rgba(255,255,255,0.35)' }, '@media (max-width:599.95px)': { minWidth: 40, minHeight: 40 } },
        colorPrimary: { color: '#c4b5fd' }, // brand purple is unreadable as an icon on dark
      },
    },
    MuiSvgIcon: { styleOverrides: { colorPrimary: { color: '#c4b5fd' } } },
    /* Dividers visible on dark backgrounds */
    MuiDivider: {
      styleOverrides: {
        root: {
          borderColor: surface.glassBorder,
        },
      },
    },
    /* ── Chip — glass-style chips ── */
    MuiChip: {
      styleOverrides: {
        root: {
          backdropFilter: 'blur(8px)',
          fontWeight: 500,
          '@media (max-width:599.95px)': { '&.MuiChip-clickable': { minHeight: 40 } }, // touch target
        },
        outlined: {
          borderColor: surface.glassBorder,
          backgroundColor: surface.glassSubtle,
        },
      },
    },
    /* ── Dialog — glass panels ── */
    MuiDialog: {
      styleOverrides: {
        paper: {
          background: surface.cardBg,
          backdropFilter: 'blur(24px)',
          border: `1px solid ${surface.glassBorder}`,
          borderRadius: 16,
        },
      },
    },
    /* ── Tooltip — dark glass ── */
    MuiTooltip: {
      styleOverrides: {
        tooltip: {
          background: 'rgba(15,10,40,0.95)',
          backdropFilter: 'blur(12px)',
          border: `1px solid ${surface.glassBorder}`,
          borderRadius: 8,
          fontSize: '0.8125rem',
        },
      },
    },
    /* ── TextField — consistent dark input ── */
    MuiTextField: {
      styleOverrides: {
        root: {
          '& .MuiInputBase-root': {
            color: T.primary,
            backgroundColor: surface.glass,
          },
          '& .MuiOutlinedInput-notchedOutline': {
            borderColor: surface.glassBorder,
          },
          '& .MuiOutlinedInput-root:hover .MuiOutlinedInput-notchedOutline': {
            borderColor: 'rgba(255,255,255,0.3)',
          },
          '& .MuiOutlinedInput-root.Mui-focused .MuiOutlinedInput-notchedOutline': {
            borderColor: brand.primary,
          },
          '& .MuiInputLabel-root': {
            color: T.secondary,
          },
          '& .MuiInputLabel-root.Mui-focused': {
            color: brand.primary,
          },
        },
      },
    },
    /* Browser autofill paints a pale rectangle over the input. Keep the dark field instead: an opaque inset shadow
       in the field's colour, light text, the field's own corners, and a transition so Chrome's colour never lands. */
    MuiOutlinedInput: {
      styleOverrides: {
        input: {
          '&.MuiInputBase-inputAdornedStart': { paddingLeft: 4 },
          '&:-webkit-autofill, &:-webkit-autofill:hover, &:-webkit-autofill:focus, &:-webkit-autofill:active': {
            WebkitBoxShadow: '0 0 0 100px #2a2057 inset',
            boxShadow: '0 0 0 100px #2a2057 inset',
            WebkitTextFillColor: T.primary,
            caretColor: T.primary,
            borderRadius: 'inherit',
            transition: 'background-color 99999s ease-in-out 0s',
          },
        },
      },
    },
    /* ── Alert — glass alert ── */
    /* ── Alert: the app is dark everywhere, so notices are dark tints with light text (MUI's defaults are pale
       boxes, on which our white text disappeared). ── */
    MuiAlert: {
      styleOverrides: {
        root: ({ ownerState }) => {
          const tone = {
            info: ['rgba(34,211,238,0.14)', '#a5f3fc'],
            success: ['rgba(52,211,153,0.14)', '#a7f3d0'],
            warning: ['rgba(251,191,36,0.14)', '#fde68a'],
            error: ['rgba(248,113,113,0.16)', '#fecaca'],
          }[ownerState.severity || 'success'];
          return {
            backdropFilter: 'blur(12px)',
            borderRadius: 12,
            ...(ownerState.variant !== 'filled' && tone && {
              backgroundColor: tone[0],
              border: `1px solid ${tone[1]}40`,
              color: '#f1f5f9',
              '& .MuiAlert-icon': { color: tone[1] },
              '& .MuiAlertTitle-root': { color: tone[1], fontWeight: 700 },
              '& .MuiAlert-action .MuiButton-root, & .MuiAlert-action .MuiIconButton-root': { color: tone[1] },
            }),
          };
        },
      },
    },
    /* ── Card — default glass card ── */
    MuiCard: {
      styleOverrides: {
        root: {
          background: surface.glass,
          backdropFilter: 'blur(20px)',
          border: `1px solid ${surface.glassBorder}`,
          borderRadius: 16,
        },
      },
    },
    /* ── Tab — styled for dark theme ── */
    MuiTab: {
      styleOverrides: {
        root: {
          color: T.secondary,
          textTransform: 'none',
          fontWeight: 500,
          '&.Mui-selected': {
            color: T.primary,
          },
        },
      },
    },
    /* ── TableCell — dark theme table ── */
    MuiTableCell: {
      styleOverrides: {
        root: {
          borderColor: surface.glassBorder,
          color: T.primary,
        },
        head: {
          color: T.secondary,
          fontWeight: 600,
        },
      },
    },
  },
});

theme = responsiveFontSizes(theme);
export default theme;

import React from 'react';
import { Box, Typography, Tooltip, Chip } from '@mui/material';
import { surface, text as T } from '../../theme/tokens';

function formatTime(dateStr) {
  if (!dateStr) return '';
  const d = new Date(dateStr);
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export default function MessageBubble({ message, isOwn }) {
  const team = !!message.teamOnlyFor;
  const isSystem = message.messageType === 'system';

  if (isSystem) {
    return (
      <Box sx={{ textAlign: 'center', my: 1, px: 2 }}>
        <Typography
          variant="caption"
          sx={{ color: T.muted, fontStyle: 'italic' }}
        >
          {message.content}
        </Typography>
      </Box>
    );
  }

  return (
    <Box
      sx={{
        display: 'flex',
        justifyContent: isOwn ? 'flex-end' : 'flex-start',
        mb: 1,
        px: 1,
      }}
    >
      <Box sx={{ maxWidth: { xs: '86%', md: '70%' }, minWidth: 0 }}>
        {!isOwn && (
          <Typography
            component="div"
            variant="caption"
            sx={{ color: T.secondary, mb: 0.25, display: 'block', pl: 1 }}
          >
            {message.sender?.name || 'Unknown'}
            {message.sender?.support && <Chip label="Support" size="small" color="primary" sx={{ ml: 0.75, height: 16, fontSize: '0.6rem' }} />}
          </Typography>
        )}
        <Tooltip title={formatTime(message.createdAt)} placement={isOwn ? 'left' : 'right'}>
          <Box
            sx={{
              px: 2,
              py: 1,
              borderRadius: isOwn ? '18px 18px 4px 18px' : '18px 18px 18px 4px',
              background: team ? 'rgba(237,167,0,0.22)' : isOwn ? '#5b2bc4' : surface.glassBorder, // own messages: one calm brand purple, on the right
              backdropFilter: 'blur(8px)',
              border: team ? '1px dashed #eda700' : `1px solid ${surface.glassBorder}`,
              overflowWrap: 'anywhere',
            }}
          >
            {team && <Typography variant="caption" sx={{ display: 'block', fontWeight: 700, fontSize: '0.65rem', color: '#eda700' }}>Team only</Typography>}
            <Typography variant="body2" sx={{ color: T.primary, lineHeight: 1.5 }}>
              {message.deleted ? (
                <em style={{ opacity: 0.5 }}>[Message deleted]</em>
              ) : (
                message.content
              )}
            </Typography>
            {message.edited && !message.deleted && (
              <Typography variant="caption" sx={{ opacity: 0.45, fontSize: '0.65rem' }}>
                {' '}edited
              </Typography>
            )}
          </Box>
        </Tooltip>
        <Typography
          variant="caption"
          sx={{
            color: T.hint,
            display: 'block',
            textAlign: isOwn ? 'right' : 'left',
            mt: 0.25,
            px: 1,
            fontSize: '0.65rem',
          }}
        >
          {formatTime(message.createdAt)}
        </Typography>
      </Box>
    </Box>
  );
}

import React, { useState, useEffect } from 'react';
import { Typography, Box, Link, Stack, Divider, CircularProgress } from '@mui/material';
import api from '../../services/api';
import { surface, text as T } from '../../theme/tokens';

const origin = () => (api.defaults.baseURL || '').replace(/\/api\/?$/, '');
const when = (d) => (d ? new Date(d).toLocaleString() : '');
const who = (p) => (p ? [p.companyName, p.name].filter(Boolean).join(' / ') : 'Not assigned');

function Heading({ children }) {
  return <Typography sx={{ fontWeight: 700, color: T.primary, mt: 2, mb: 0.5 }}>{children}</Typography>;
}
function Empty({ children }) {
  return <Typography variant="body2" sx={{ color: T.muted }}>{children}</Typography>;
}

// Admin only, read only: the parties, documents, dated history and chat thread of one load.
export default function AdminRecordSection({ loadId }) {
  const [rec, setRec] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let live = true;
    setRec(null); setError('');
    api.get(`/admin/loads/${loadId}/record`)
      .then((r) => { if (live) setRec(r.data.data); })
      .catch((e) => { if (live) setError(e.response?.data?.error || 'Could not load the record.'); });
    return () => { live = false; };
  }, [loadId]);

  return (
    <Box sx={{ mb: 2, minWidth: 0 }}>
      <Divider sx={{ mb: 2, borderColor: surface.glassBorder }} />
      <Typography variant="h6" sx={{ fontWeight: 800, color: T.primary }}>Record for review (read only)</Typography>
      {error && <Typography color="error" variant="body2">{error}</Typography>}
      {!rec && !error && <CircularProgress size={22} />}
      {rec && (
        <>
          <Heading>Parties</Heading>
          <Typography variant="body2" sx={{ color: T.muted, overflowWrap: 'anywhere' }}>Shipper: {who(rec.shipper)}</Typography>
          <Typography variant="body2" sx={{ color: T.muted, overflowWrap: 'anywhere' }}>Carrier: {who(rec.carrier)}</Typography>

          <Heading>Documents</Heading>
          {rec.documents.length === 0 ? <Empty>No documents on this load</Empty> : (
            <Stack spacing={0.5}>
              {rec.documents.map((d, i) => (
                <Typography key={i} variant="body2" sx={{ color: T.muted, overflowWrap: 'anywhere' }}>
                  {d.url && d.url.startsWith('/documents/') ? <Link href={origin() + d.url} target="_blank" rel="noopener">{d.type}</Link> : d.type}
                  {d.signerName ? ` signed by ${d.signerName}` : ''}{d.date ? `, ${when(d.date)}` : ''}
                  {d.uploader && <Box component="span" display="block">Uploaded by {d.uploader.name} ({d.uploader.role}){d.date ? ` on ${when(d.date)}` : ''}</Box>}
                  {!d.uploader && d.url && <Box component="span" display="block">{d.type === 'Proof of delivery' ? 'Uploader not recorded' : 'Created by the system'}</Box>}
                </Typography>
              ))}
              <Typography variant="caption" sx={{ color: T.muted }}>Photos open in the photo section above.</Typography>
            </Stack>
          )}

          <Heading>Pickup window changes</Heading>
          {!rec.pickupWindowHistory || rec.pickupWindowHistory.length === 0 ? <Empty>No pickup window changes recorded</Empty> : (
            <Stack spacing={0.5}>
              {rec.pickupWindowHistory.map((h, i) => (
                <Typography key={i} variant="body2" sx={{ color: T.muted, overflowWrap: 'anywhere' }}>
                  <Box component="span" sx={{ color: T.primary }}>{when(h.at)}</Box> {h.action} by {h.by ? `${h.by.name} (${h.by.role})` : (h.role || 'system')}{h.start ? `: ${when(h.start)}${h.end ? ` to ${when(h.end)}` : ''}` : ''}
                </Typography>
              ))}
            </Stack>
          )}

          <Heading>History</Heading>
          {rec.timeline.length === 0 ? <Empty>No dated events on this load</Empty> : (
            <Stack spacing={0.5}>
              {rec.timeline.map((e, i) => (
                <Typography key={i} variant="body2" sx={{ color: T.muted, overflowWrap: 'anywhere' }}>
                  <Box component="span" sx={{ color: T.primary }}>{when(e.at)}</Box> {e.text}
                </Typography>
              ))}
            </Stack>
          )}

          <Heading>Messages</Heading>
          {rec.messages.length === 0 ? <Empty>No messages on this load</Empty> : (
            <Stack spacing={1}>
              {rec.messageTotal > rec.messageCap && <Empty>Showing the last {rec.messageCap} of {rec.messageTotal} messages.</Empty>}
              {rec.messages.map((m, i) => (
                <Box key={i} sx={{ minWidth: 0 }}>
                  <Typography variant="caption" sx={{ color: T.muted }}>
                    {m.sender ? `${m.sender.name} (${m.sender.role})` : 'System'}, {when(m.at)}{m.teamOnly ? ' - TEAM NOTE (sender company only)' : ''}{m.currentBooking ? '' : ' - earlier booking'}{m.deleted ? ` - Deleted by sender${m.deletedAt ? ` on ${when(m.deletedAt)}` : ''}` : ''}
                  </Typography>
                  <Typography variant="body2" sx={{ color: T.primary, overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' }}>{m.text}</Typography>
                  {(m.editHistory || []).length > 0 && (
                    <>
                      {!m.deleted && <Typography variant="caption" sx={{ color: T.muted }} display="block">Edited{m.editedAt ? ` ${when(m.editedAt)}` : ''}</Typography>}
                      {m.editHistory.map((h, k) => (
                        <Typography key={k} variant="caption" display="block" sx={{ color: T.muted, overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' }}>
                          Earlier: {h.text} ({when(h.at)})
                        </Typography>
                      ))}
                    </>
                  )}
                  {m.attachments.map((a, j) => (
                    <Typography key={j} variant="caption" display="block" sx={{ overflowWrap: 'anywhere' }}>
                      {a.url && a.url.startsWith('/documents/')
                        ? <Link href={origin() + a.url} target="_blank" rel="noopener">{a.filename || 'Attachment'}</Link>
                        : (a.filename || 'Attachment')}
                    </Typography>
                  ))}
                </Box>
              ))}
            </Stack>
          )}
        </>
      )}
    </Box>
  );
}

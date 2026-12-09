import React, { useEffect, useState } from 'react';
import {
  Dialog, DialogTitle, DialogContent, TextField, List, ListItemButton, ListItemText,
  Typography, CircularProgress, Alert,
} from '@mui/material';
import api from '../../services/api';
import { useChatContext } from './ChatProvider';

const ROLE_LABEL = { owner: 'Owner', dispatcher: 'Dispatcher', driver: 'Driver' };

export default function NewMessageDialog({ open, onClose }) {
  const { fetchChannels, openChannel } = useChatContext();
  const isAdmin = localStorage.getItem('role') === 'admin';
  const [q, setQ] = useState('');
  const [contacts, setContacts] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const needMore = isAdmin && q.trim().length < 2;

  // Debounced search; non-admin loads the full list straight away (q empty).
  useEffect(() => {
    if (!open || needMore) { setContacts([]); return undefined; }
    let stale = false;
    setLoading(true);
    setError('');
    const t = setTimeout(async () => {
      try {
        const { data } = await api.get('/chat/contacts', { params: { q: q.trim() } });
        if (!stale) setContacts(data);
      } catch (err) {
        if (!stale) setError(err.response?.data?.error || 'Could not load contacts');
      } finally {
        if (!stale) setLoading(false);
      }
    }, 250);
    return () => { stale = true; clearTimeout(t); };
  }, [open, q, needMore]);

  const pick = async (c) => {
    setError('');
    try {
      const { data } = await api.post('/chat/channels', { channelType: 'direct', participantIds: [c.id] });
      await fetchChannels();
      openChannel(data.channelId);
      setQ('');
      onClose();
    } catch (err) {
      setError(err.response?.data?.error || 'Could not start the conversation');
    }
  };

  const sub = (c) => (isAdmin
    ? [c.companyName, c.role === 'admin' ? 'Admin' : ROLE_LABEL[c.companyRole] || c.role].filter(Boolean).join(' · ')
    : c.support ? 'Support' : ROLE_LABEL[c.companyRole] || '');

  const sorted = [...contacts].sort((a, b) => (b.support ? 1 : 0) - (a.support ? 1 : 0));
  const onlySupport = !isAdmin && !q.trim() && contacts.length > 0 && contacts.every((c) => c.support);

  return (
    <Dialog open={open} onClose={onClose} fullWidth maxWidth="xs">
      <DialogTitle>New message</DialogTitle>
      <DialogContent>
        <TextField
          autoFocus fullWidth size="small" placeholder={isAdmin ? 'Search name, company or role' : 'Search people'}
          value={q} onChange={(e) => setQ(e.target.value)} sx={{ mb: 1 }}
        />
        {error && <Alert severity="error" sx={{ mb: 1 }}>{error}</Alert>}
        {needMore && <Typography variant="caption" color="text.secondary">Type at least 2 letters</Typography>}
        {loading && <CircularProgress size={18} sx={{ display: 'block', mx: 'auto', my: 1 }} />}
        <List dense disablePadding>
          {sorted.map((c) => (
            <ListItemButton key={c.id} onClick={() => pick(c)}>
              <ListItemText
                primary={c.name}
                secondary={sub(c)}
                primaryTypographyProps={{ noWrap: true }}
                secondaryTypographyProps={{ noWrap: true }}
              />
            </ListItemButton>
          ))}
        </List>
        {onlySupport && (
          <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 1 }}>
            No one else in your company yet
          </Typography>
        )}
        {!needMore && !loading && !error && contacts.length === 0 && (
          <Typography variant="caption" color="text.secondary">No matches</Typography>
        )}
      </DialogContent>
    </Dialog>
  );
}

import React, { useEffect, useState } from 'react';
import {
  Box, Typography, TextField, InputAdornment, Chip, CircularProgress, Button, FormControlLabel, Switch,
} from '@mui/material';
import api from '../../services/api';
import EditIcon from '@mui/icons-material/Edit';
import SearchIcon from '@mui/icons-material/Search';
import LocalShippingIcon from '@mui/icons-material/LocalShipping';
import ChatBubbleIcon from '@mui/icons-material/ChatBubble';
import GroupsIcon from '@mui/icons-material/Groups';
import CampaignIcon from '@mui/icons-material/Campaign';
import { useChatContext } from './ChatProvider';
import NewMessageDialog from './NewMessageDialog';
import { brand, surface, text as T, tint } from '../../theme/tokens';

function timeAgo(dateStr) {
  if (!dateStr) return '';
  const diff = Date.now() - new Date(dateStr).getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'now';
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h`;
  return `${Math.floor(hrs / 24)}d`;
}

const TYPE_LABELS = {
  announcement: { label: 'Announcements', icon: <CampaignIcon sx={{ fontSize: 14 }} /> },
  load_thread: { label: 'Load Threads', icon: <LocalShippingIcon sx={{ fontSize: 14 }} /> },
  direct: { label: 'Direct Messages', icon: <ChatBubbleIcon sx={{ fontSize: 14 }} /> },
  community: { label: 'Communities', icon: <GroupsIcon sx={{ fontSize: 14 }} /> },
};

export default function ChatSidebar() {
  const { channels, activeChannelId, openChannel, loadingChannels } = useChatContext();
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState('all'); // all | unread | waiting
  const [composing, setComposing] = useState(false);
  const userId = localStorage.getItem('userId');
  const myRole = localStorage.getItem('role');
  const showFilters = channels.length > 8;

  // Driver logins only: "Off duty" tells dispatch at once when the other company writes. State comes from the profile.
  const isDriver = localStorage.getItem('companyRole') === 'driver';
  const [offDuty, setOffDuty] = useState(false);
  useEffect(() => {
    if (isDriver) api.get('/users/me').then(({ data }) => setOffDuty(!!data.chatOffDuty)).catch(() => {});
  }, [isDriver]);
  const toggleDuty = async (e) => {
    const next = e.target.checked;
    setOffDuty(next);
    try { await api.put('/chat/duty', { offDuty: next }); } catch { setOffDuty(!next); }
  };

  // Last message came from the other side. Load chats: the sender is a participant whose role differs from mine
  // (an unlisted sender is a teammate who never joined, so counts as mine). Others: sender is not me.
  const waiting = (ch) => {
    const s = ch.lastMessageSender?._id;
    if (!s || s === userId) return false;
    if (ch.channelType !== 'load_thread') return true;
    const p = ch.participants?.find((x) => x.user?._id === s);
    return !!p && p.role !== myRole;
  };

  const q = showFilters ? search.trim().toLowerCase() : '';
  const filtered = channels.filter((ch) => {
    if (showFilters && filter === 'unread' && !(ch.unreadCount > 0)) return false;
    if (showFilters && filter === 'waiting' && !waiting(ch)) return false;
    if (!q) return true;
    const hay = [
      ch.lastMessagePreview, ch.loadId?.title, ch.communityInfo?.name, ch.loadId?.origin,
      ch.loadId?.destination, ch.loadId?.assignedDriverName, ...(ch.participants || []).map((p) => p.user?.name),
    ];
    return hay.some((v) => v && String(v).toLowerCase().includes(q));
  });

  const grouped = { announcement: [], load_thread: [], direct: [], community: [] };
  filtered.forEach((ch) => {
    if (grouped[ch.channelType]) grouped[ch.channelType].push(ch);
  });

  const otherOf = (ch) => ch.participants?.find((p) => p.user?._id !== userId)?.user;
  const getChannelTitle = (ch) => {
    if (ch.channelType === 'load_thread') return ch.loadId?.title || `Load ${ch.channelId}`;
    if (ch.channelType === 'direct') return otherOf(ch)?.name || 'Direct Message';
    if (ch.channelType === 'announcement') return 'Announcements';
    return ch.communityInfo?.name || 'Community';
  };

  return (
    <Box
      sx={{
        width: '100%',
        borderRight: `1px solid ${surface.glassBorder}`,
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        background: surface.glassSubtle,
      }}
    >
      {/* Header */}
      <Box sx={{ px: 2, pt: 2, pb: 1 }}>
        <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', mb: 1 }}>
          <Typography variant="h6" fontWeight={700}>Messages</Typography>
          <Button size="small" startIcon={<EditIcon />} onClick={() => setComposing(true)}>New message</Button>
        </Box>
        {isDriver && (
          <FormControlLabel sx={{ ml: 0, mb: 0.5 }} control={<Switch size="small" checked={offDuty} onChange={toggleDuty} />} label="Off duty" />
        )}
        {showFilters && (
          <>
          <TextField
            fullWidth
            size="small"
            placeholder="Search…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            InputProps={{
              startAdornment: (
                <InputAdornment position="start">
                  <SearchIcon sx={{ color: T.hint, fontSize: 18 }} />
                </InputAdornment>
              ),
            }}
            sx={{
              '& .MuiOutlinedInput-root': {
                borderRadius: 2,
                background: surface.glassLight,
                '& fieldset': { borderColor: surface.glassBadge },
              },
              '& .MuiInputBase-input': { color: T.primary, fontSize: '0.85rem' },
            }}
          />
            <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.5, mt: 1 }}>
              {[['all', 'All'], ['unread', 'Unread'], ['waiting', 'Waiting for reply']].map(([k, l]) => (
                <Chip key={k} label={l} size="small" clickable color={filter === k ? 'primary' : 'default'} onClick={() => setFilter(k)} />
              ))}
            </Box>
          </>
        )}
      </Box>
      <NewMessageDialog open={composing} onClose={() => setComposing(false)} />

      {/* Channel list */}
      <Box sx={{ flex: 1, overflowY: 'auto', px: 1 }}>
        {loadingChannels && (
          <Box sx={{ textAlign: 'center', pt: 3 }}>
            <CircularProgress size={20} />
          </Box>
        )}
        {!loadingChannels && channels.length === 0 && (
          <Typography
            variant="caption"
            sx={{ color: T.hint, display: 'block', textAlign: 'center', pt: 3 }}
          >
            No conversations yet
          </Typography>
        )}
        {Object.entries(grouped).map(([type, list]) => {
          if (!list.length) return null;
          const { label, icon } = TYPE_LABELS[type];
          return (
            <Box key={type} sx={{ mb: 1 }}>
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, px: 1, py: 0.75 }}>
                {icon}
                <Typography variant="caption" sx={{ color: T.hint, fontWeight: 700, letterSpacing: 0.8 }}>
                  {label.toUpperCase()}
                </Typography>
              </Box>
              {list.map((ch) => {
                const isActive = ch.channelId === activeChannelId;
                const hasUnread = ch.unreadCount > 0;
                return (
                  <Box
                    key={ch.channelId}
                    onClick={() => openChannel(ch.channelId)}
                    sx={{
                      px: 1.5,
                      py: 1,
                      borderRadius: 2,
                      cursor: 'pointer',
                      background: isActive ? tint(brand.primary, 0.25) : 'transparent',
                      borderLeft: isActive ? `3px solid ${brand.primary}` : '3px solid transparent',
                      '&:hover': { background: surface.glassLight },
                      mb: 0.25,
                    }}
                  >
                    <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <Typography
                        component="div"
                        variant="body2"
                        fontWeight={hasUnread ? 700 : 500}
                        noWrap
                        sx={{ flex: 1, color: hasUnread ? T.primary : T.strong }}
                      >
                        {getChannelTitle(ch)}
                        {ch.channelType === 'direct' && otherOf(ch)?.support && <Chip label="Support" size="small" color="primary" sx={{ ml: 0.75, height: 16, fontSize: '0.6rem' }} />}
                      </Typography>
                      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, ml: 1 }}>
                        {hasUnread && (
                          <Chip
                            label={ch.unreadCount > 9 ? '9+' : ch.unreadCount}
                            size="small"
                            sx={{
                              height: 18,
                              fontSize: '0.6rem',
                              background: brand.secondary,
                              color: T.primary,
                              '& .MuiChip-label': { px: 0.75 },
                            }}
                          />
                        )}
                        <Typography variant="caption" sx={{ color: T.hint, fontSize: '0.65rem', whiteSpace: 'nowrap' }}>
                          {timeAgo(ch.lastMessageAt)}
                        </Typography>
                      </Box>
                    </Box>
                    {ch.channelType === 'load_thread' && ch.loadId && (
                      <Typography variant="caption" noWrap sx={{ color: T.muted, display: 'block', mt: 0.25 }}>
                        {ch.loadId.origin} → {ch.loadId.destination}{ch.loadId.assignedDriverName ? ` · ${ch.loadId.assignedDriverName}` : ''}
                      </Typography>
                    )}
                    {myRole === 'admin' && ch.channelType === 'direct' && (
                      <Typography variant="caption" noWrap sx={{ color: T.muted, display: 'block', mt: 0.25 }}>
                        {[otherOf(ch)?.name, otherOf(ch)?.companyName, otherOf(ch)?.role].filter(Boolean).join(' · ')}
                      </Typography>
                    )}
                    {ch.lastMessagePreview && (
                      <Typography
                        variant="caption"
                        noWrap
                        sx={{ color: T.hint, display: 'block', mt: 0.25 }}
                      >
                        {ch.lastMessagePreview}
                      </Typography>
                    )}
                  </Box>
                );
              })}
            </Box>
          );
        })}
      </Box>
    </Box>
  );
}

import React, { useEffect, useRef, useState } from 'react';
import {
  Box, Typography, TextField, IconButton, CircularProgress, Divider, Chip,
} from '@mui/material';
import SendIcon from '@mui/icons-material/Send';
import ArrowBackIcon from '@mui/icons-material/ArrowBack';
import MessageBubble from './MessageBubble';
import { useChatContext } from './ChatProvider';
import { surface, text as T, gradient, semantic } from '../../theme/tokens';

const QUICK_REPLIES = ['On my way', 'Arrived', 'Loading', 'Loaded', 'Running late', 'Delivered'];

export default function ChatWindow({ channelId }) {
  const {
    channels, messages, typingUsers, sendMessage, emitTyping, fetchMessages, closeChannel,
  } = useChatContext();

  const userId = localStorage.getItem('userId');
  const [input, setInput] = useState('');
  const [teamNote, setTeamNote] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const bottomRef = useRef(null);
  const containerRef = useRef(null);

  const channel = channels.find((c) => c.channelId === channelId);
  const channelMessages = messages[channelId] || [];
  const typing = typingUsers[channelId] || [];
  const isLocked = channel?.status === 'locked';

  // Scroll to bottom on new messages
  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [channelMessages.length]);

  // Load older messages on scroll to top
  const handleScroll = async () => {
    if (!containerRef.current) return;
    if (containerRef.current.scrollTop > 50) return;
    if (loadingOlder || channelMessages.length === 0) return;
    const oldest = channelMessages[0];
    setLoadingOlder(true);
    await fetchMessages(channelId, oldest.createdAt);
    setLoadingOlder(false);
  };

  const handleSend = () => {
    const trimmed = input.trim();
    if (!trimmed || isLocked) return;
    sendMessage(channelId, trimmed, 'text', teamNote);
    setInput('');
    setTeamNote(false);
  };

  const handleKeyDown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  const handleInputChange = (e) => {
    setInput(e.target.value);
    if (!teamNote) emitTyping(channelId);
  };

  if (!channel) {
    return (
      <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'center', flex: 1 }}>
        <Typography sx={{ color: T.hint, textAlign: 'center', maxWidth: 420, px: 2 }}>
          {channels.length === 0
            ? 'No conversations yet. A conversation starts automatically when a load is booked, so shipper and carrier can talk about that load. Use New message to reach someone on your team or FreightConnect Support.'
            : 'Select a conversation'}
        </Typography>
      </Box>
    );
  }

  const other = channel.channelType === 'direct' ? channel.participants?.find((p) => p.user?._id !== userId)?.user : null;
  const isAnnouncement = channel.channelType === 'announcement';
  const readOnly = isAnnouncement && localStorage.getItem('companyRole') === 'driver';
  const showQuickReplies = !teamNote && channel.channelType === 'load_thread' && !isLocked
    && channel.status !== 'archived' && localStorage.getItem('role') === 'carrier';
  const title = channel.channelType === 'load_thread'
    ? `Load: ${channel.loadId?.title || channelId}`
    : channel.channelType === 'direct'
    ? other?.name || 'Direct Message'
    : isAnnouncement ? 'Announcements'
    : channel.communityInfo?.name || 'Community';

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      {/* Header */}
      <Box sx={{ px: 2, py: 1.5, borderBottom: `1px solid ${surface.glassBorder}`, display: 'flex', alignItems: 'center', gap: 1 }}>
        <IconButton aria-label="Back to conversations" onClick={closeChannel} size="small" sx={{ display: { md: 'none' }, ml: -1 }}>
          <ArrowBackIcon />
        </IconButton>
        <Box sx={{ minWidth: 0 }}>
        <Typography component="div" variant="subtitle1" fontWeight={700} sx={{ overflowWrap: 'anywhere' }}>
          {title}{other?.support && <Chip label="Support" size="small" color="primary" sx={{ ml: 1, height: 18, fontSize: '0.65rem' }} />}
        </Typography>
        {channel.channelType === 'load_thread' && channel.loadId && (
          <Typography variant="caption" sx={{ color: T.muted }}>
            {channel.loadId.origin} → {channel.loadId.destination}
          </Typography>
        )}
        {isLocked && (
          <Typography variant="caption" sx={{ color: semantic.warning, display: 'block' }}>
            This chat is locked
          </Typography>
        )}
        </Box>
      </Box>

      {/* Messages */}
      <Box
        ref={containerRef}
        onScroll={handleScroll}
        sx={{ flex: 1, overflowY: 'auto', py: 1, px: 0.5 }}
      >
        {loadingOlder && (
          <Box sx={{ textAlign: 'center', py: 1 }}>
            <CircularProgress size={16} />
          </Box>
        )}
        {channelMessages.length === 0 && (
          <Box sx={{ textAlign: 'center', mt: 4 }}>
            <Typography sx={{ color: T.hint, fontSize: '0.85rem' }}>
              No messages yet. Say hello!
            </Typography>
          </Box>
        )}
        {channelMessages.map((msg) => (
          <MessageBubble
            key={msg._id}
            message={msg}
            isOwn={msg.sender?._id === userId || msg.sender === userId}
          />
        ))}
        {typing.length > 0 && (
          <Box sx={{ pl: 2, pb: 1 }}>
            <Typography variant="caption" sx={{ color: T.hint, fontStyle: 'italic' }}>
              Someone is typing…
            </Typography>
          </Box>
        )}
        <div ref={bottomRef} />
      </Box>

      <Divider sx={{ borderColor: surface.glassBorder }} />

      {/* One-tap replies for drivers */}
      {showQuickReplies && (
        <Box sx={{ px: 2, pt: 1, display: 'flex', gap: 0.75, overflowX: 'auto', flexWrap: 'nowrap', flexShrink: 0 }}>
          {QUICK_REPLIES.map((label) => (
            <Chip
              key={label}
              label={label}
              size="small"
              variant="outlined"
              onClick={() => sendMessage(channelId, label)}
              sx={{ flexShrink: 0, color: T.primary, borderColor: surface.glassBorder }}
            />
          ))}
        </Box>
      )}

      {channel.channelType === 'load_thread' && !isLocked && (
        <Box sx={{ px: 2, pt: 1 }}>
          <Chip
            label="Team note (your company only)"
            size="small"
            clickable
            variant={teamNote ? 'filled' : 'outlined'}
            color={teamNote ? 'warning' : 'default'}
            onClick={() => setTeamNote((v) => !v)}
            sx={teamNote ? undefined : { color: T.primary, borderColor: surface.glassBorder }}
          />
        </Box>
      )}

      {/* Input */}
      {readOnly ? (
        <Typography variant="caption" sx={{ color: T.hint, px: 2, py: 1.5, textAlign: 'center' }}>Only dispatch can post here</Typography>
      ) : (
      <Box sx={{ px: 2, py: 1.5, display: 'flex', gap: 1, alignItems: 'flex-end' }}>
        <TextField
          fullWidth
          multiline
          maxRows={4}
          size="small"
          placeholder={isLocked ? 'This conversation is locked' : 'Type a message…'}
          disabled={isLocked}
          value={input}
          onChange={handleInputChange}
          onKeyDown={handleKeyDown}
          sx={{
            '& .MuiOutlinedInput-root': {
              borderRadius: 3,
              background: surface.glassLight,
              color: T.primary,
              '& fieldset': { borderColor: surface.glassBorder },
              '&:hover fieldset': { borderColor: T.hint },
            },
            '& .MuiInputBase-input': { color: T.primary },
          }}
        />
        <IconButton
          onClick={handleSend}
          disabled={isLocked || !input.trim()}
          sx={{
            background: gradient.primary,
            color: T.primary,
            '&:hover': { opacity: 0.85 },
            '&.Mui-disabled': { background: surface.glassHover, color: T.hint },
          }}
        >
          <SendIcon fontSize="small" />
        </IconButton>
      </Box>
      )}
    </Box>
  );
}

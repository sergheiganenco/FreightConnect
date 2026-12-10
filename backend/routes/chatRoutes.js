const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const auth = require('../middlewares/authMiddleware');
const Channel = require('../models/Channel');
const Message = require('../models/Message');
const User = require('../models/User');
const Load = require('../models/Load');
const { body, param, query } = require('express-validator');
const validate = require('../middlewares/validate');
const { getIO } = require('../utils/socket');

// Helper — verify caller is a participant
const { canAccessChannel, memberScope, threadId, announceId, ensureAnnouncements, emitToTeam, alertIfDriverOffDuty } = require('../services/loadThread');
const { notifyUserSafe } = require('../utils/notifyUser');
// Team notes are visible to the sender's own company only (admins read them in the admin record, not here).
const teamFilter = (user) => ({ $or: [{ teamOnlyFor: null }, { teamOnlyFor: user.companyOwnerId }] });
const isParticipant = (channel, user) => canAccessChannel(channel, user);

// A company member who opens or posts in a load chat joins its participant list with their real role
// (unread counts and read marks are per message, so they work without it; this is for mute and the member list).
async function joinIfMissing(channel, user) {
  if (channel.channelType !== 'load_thread' || channel.participants.some((p) => String(p.user) === String(user.userId))) return;
  channel.participants.push({ user: user.userId, role: user.role });
  await channel.save();
}
// The channel preview must never show text that was edited away or deleted: rebuild it from the newest live message.
async function refreshPreview(channelId) {
  const last = await Message.findOne({ channelId, deleted: false, teamOnlyFor: null, messageType: { $ne: 'system' } }).sort({ createdAt: -1 }).select('content').lean();
  await Channel.updateOne({ channelId }, { $set: { lastMessagePreview: last ? last.content.substring(0, 80) : '' } });
}
const SUPPORT_NAME = 'FreightConnect Support';
// Non-admins never see an admin's real identity: every admin sender/participant shows as Support.
// `support: true` is set here from the role, never from input; clients mark Support by it, not by the display name.
const maskUser = (u) => (u && u.role === 'admin' ? { _id: u._id, name: SUPPORT_NAME, role: 'admin', support: true } : u);
// Plain copy of a message with its sender masked (socket emits are always masked, whoever receives them).
const maskedMessage = (m, viewerIsAdmin) => {
  const o = m.toObject ? m.toObject() : { ...m };
  if (!viewerIsAdmin) o.sender = maskUser(o.sender);
  return o;
};
// A deleted message is listed as a bare placeholder: nothing of what it held (text, files, place, history) is sent.
const placeholder = (o) => ({
  _id: o._id, channelId: o.channelId, channelType: o.channelType, sender: o.sender, messageType: o.messageType,
  createdAt: o.createdAt, updatedAt: o.updatedAt, deleted: true, deletedAt: o.deletedAt, content: '[Message deleted]',
});
const oneString = (v) => typeof v === 'string';
const escapeRe = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ----------------------------------------
// POST /api/chat/channels
// Create a direct or community channel manually
// (load_thread channels are created automatically on load acceptance)
// ----------------------------------------
const createRules = [
  body('channelType').isIn(['direct', 'community']).withMessage('Invalid channel type for manual creation'),
  body('participantIds').optional().isArray({ max: 1 }).withMessage('participantIds must be a list of one id'),
  body('participantIds.*').isMongoId().withMessage('Invalid participant id'),
];
router.post('/channels', auth, createRules, validate, async (req, res) => {
  try {
    const { channelType, participantIds, communityInfo } = req.body;

    let channelId;
    let participants = [];

    if (channelType === 'direct') {
      if (!participantIds || participantIds.length !== 1) {
        return res.status(400).json({ error: 'Direct channels require exactly one other participant' });
      }
      const otherId = String(participantIds[0]).toLowerCase();
      if (otherId === String(req.user.userId)) return res.status(400).json({ error: 'You cannot start a chat with yourself' });
      const other = await User.findById(otherId).select('role parentAccountId active').lean();
      if (!other || other.active === false) return res.status(404).json({ error: 'User not found' });
      // Same company, or support (admin) on either side. Nothing else.
      const sameCompany = String(other.parentAccountId || other._id) === String(req.user.companyOwnerId);
      if (!sameCompany && req.user.role !== 'admin' && other.role !== 'admin') {
        return res.status(403).json({ error: 'You can only chat directly with your own team or FreightConnect Support' });
      }
      const ids = [String(req.user.userId), otherId].sort();
      channelId = `direct_${ids[0]}_${ids[1]}`;

      const existing = await Channel.findOne({ channelId });
      if (existing) return res.json(existing);

      participants = [
        { user: req.user.userId, role: req.user.role },
        { user: otherId, role: other.role },
      ];
    } else {
      channelId = `community_${Date.now()}`;
      participants = [{ user: req.user.userId, role: req.user.role }];
    }

    let channel;
    try {
      channel = await Channel.create({
        channelType,
        channelId,
        participants,
        communityInfo: channelType === 'community' ? communityInfo : undefined,
      });
    } catch (e) {
      if (e.code !== 11000) throw e;
      return res.json(await Channel.findOne({ channelId })); // a parallel request created it first
    }

    res.status(201).json(channel);
  } catch (err) {
    console.error('Create channel error:', err);
    res.status(500).json({ error: 'Failed to create channel' });
  }
});

// ----------------------------------------
// GET /api/chat/channels
// List all channels for the authenticated user
// ----------------------------------------
router.get('/channels', auth, async (req, res) => {
  try {
    const me = await memberScope(req.user.userId);
    if (!me) return res.status(403).json({ error: 'Access denied' });
    // Direct/community: where I am a participant. Load chats: my company's (owner, dispatcher) or the loads assigned to me (driver).
    // Announcements: my company's, when it has a team.
    const or = [{ channelType: { $nin: ['load_thread', 'announcement'] }, 'participants.user': req.user.userId }];
    const announce = await ensureAnnouncements(me.company);
    if (announce) or.push({ channelId: announceId(me.company) });
    if (!me.isDriver) {
      or.push({ channelType: 'load_thread', 'participants.user': me.company });
    } else if (me.driverId) {
      const loadIds = await Load.find({ acceptedBy: me.company, assignedDriverId: me.driverId }).distinct('_id');
      or.push({ channelId: { $in: loadIds.map(threadId) }, 'participants.user': me.company });
    }

    const channels = await Channel.find({ $or: or, status: { $ne: 'archived' } })
      .sort({ lastMessageAt: -1 })
      .populate('loadId', 'title origin destination status assignedDriverName acceptedBy')
      .populate('participants.user', req.user.role === 'admin' ? 'name role companyName' : 'name role'); // company names are for the admin inbox only

    // Manager of a company with a team: a load chat with a driver on it counts toward the TOTAL badge only if I wrote in it
    // or an unanswered alert is pending. (Per-chat unreadCount is unchanged.)
    const team = !!announce && !me.isDriver;
    const posted = team ? new Set(await Message.distinct('channelId', { channelId: { $in: channels.map((c) => c.channelId) }, sender: req.user.userId })) : null;
    const alertPending = async (ch) => {
      if (!ch.unansweredAlertFor) return false;
      const newest = await Message.findOne({ channelId: ch.channelId, deleted: false, teamOnlyFor: null, sender: { $ne: null }, messageType: { $ne: 'system' } }).sort({ createdAt: -1 }).select('_id sender').populate('sender', 'parentAccountId').lean();
      // pending only while the newest message is the one alerted AND it came from the other side
      return !!newest && String(newest._id) === String(ch.unansweredAlertFor) && String((newest.sender && newest.sender.parentAccountId) || (newest.sender && newest.sender._id)) !== String(me.company);
    };

    const enriched = await Promise.all(
      channels.map(async (ch) => {
        const countsForBadge = !(team && ch.channelType === 'load_thread' && ch.loadId && String(ch.loadId.acceptedBy) === String(me.company) && ch.loadId.assignedDriverName && !posted.has(ch.channelId)) || await alertPending(ch);
        const [unread, last] = await Promise.all([
          Message.countDocuments({
            channelId: ch.channelId,
            deleted: false,
            'readBy.user': { $ne: req.user.userId },
            sender: { $ne: req.user.userId },
            ...teamFilter(req.user),
          }),
          Message.findOne({ channelId: ch.channelId, deleted: false, ...teamFilter(req.user), messageType: { $ne: 'system' } })
            .sort({ createdAt: -1 }).select('sender').populate('sender', 'name role').lean(),
        ]);
        const out = { ...ch.toObject(), unreadCount: unread, countsForBadge, lastMessageSender: last && last.sender ? { _id: last.sender._id, name: last.sender.name, role: last.sender.role } : null };
        if (req.user.role !== 'admin') {
          out.participants = out.participants.map((p) => ({ ...p, user: maskUser(p.user) }));
          out.lastMessageSender = maskUser(out.lastMessageSender);
        }
        return out;
      })
    );

    res.json(enriched);
  } catch (err) {
    console.error('List channels error:', err);
    res.status(500).json({ error: 'Failed to fetch channels' });
  }
});

// ----------------------------------------
// PUT /api/chat/duty — a driver login switches ITSELF on/off duty for chat (never someone else)
// ----------------------------------------
router.put('/duty', auth, [body('offDuty').isBoolean({ strict: true }).withMessage('offDuty must be true or false')], validate, async (req, res) => {
  try {
    const me = await memberScope(req.user.userId);
    if (!me || !me.isDriver) return res.status(403).json({ error: 'Only driver logins can set this' });
    await User.updateOne({ _id: req.user.userId }, { $set: { chatOffDuty: req.body.offDuty } });
    res.json({ chatOffDuty: req.body.offDuty });
  } catch (err) {
    console.error('[duty] failed:', err.message);
    res.status(500).json({ error: 'Failed to update duty status' });
  }
});

// ----------------------------------------
// GET /api/chat/contacts?q=
// Who the caller may start a direct chat with: own company + support (admin: anyone, q required)
// ----------------------------------------
router.get('/contacts', auth, [query('q').optional().custom(oneString).withMessage('Search must be text').isLength({ max: 60 }).withMessage('Search is too long')], validate, async (req, res) => {
  try {
    const q = (req.query.q || '').trim();
    const rx = q ? new RegExp(escapeRe(q), 'i') : null;
    if (req.user.role === 'admin') {
      if (q.length < 2) return res.status(400).json({ error: 'Type at least 2 characters to search' });
      const users = await User.find({ _id: { $ne: req.user.userId }, active: { $ne: false }, $or: [{ name: rx }, { companyName: rx }, { role: rx }] })
        .select('name companyName role companyRole').limit(20).lean();
      return res.json(users.map((u) => ({ id: u._id, name: u.name, companyName: u.companyName || null, role: u.role, companyRole: u.companyRole || 'owner' })));
    }
    const company = req.user.companyOwnerId;
    const team = await User.find({
      $or: [{ _id: company }, { parentAccountId: company }],
      _id: { $ne: req.user.userId }, active: { $ne: false }, ...(rx ? { name: rx } : {}),
    }).select('name companyRole').limit(50).lean();
    const admins = await User.find({ role: 'admin', active: { $ne: false } }).select('_id').lean();
    res.json([
      ...team.map((u) => ({ id: u._id, name: u.name, companyRole: u.companyRole || 'owner' })),
      ...admins.map((a) => ({ id: a._id, name: SUPPORT_NAME, support: true })),
    ]);
  } catch (err) {
    console.error('[contacts] failed:', err.message);
    res.status(500).json({ error: 'Failed to fetch contacts' });
  }
});

// ----------------------------------------
// GET /api/chat/channels/:channelId
// Get channel details
// ----------------------------------------
router.get('/channels/:channelId', auth, async (req, res) => {
  try {
    const channel = await Channel.findOne({ channelId: req.params.channelId })
      .populate('loadId', 'title origin destination status rate equipmentType')
      .populate('participants.user', 'name role');

    if (!channel) return res.status(404).json({ error: 'Channel not found' });
    if (!(await isParticipant(channel, req.user))) {
      return res.status(403).json({ error: 'Access denied' });
    }

    const out = channel.toObject();
    if (req.user.role !== 'admin') out.participants = out.participants.map((p) => ({ ...p, user: maskUser(p.user) }));
    res.json(out);
  } catch (err) {
    console.error('Get channel error:', err);
    res.status(500).json({ error: 'Failed to fetch channel' });
  }
});

// ----------------------------------------
// GET /api/chat/channels/:channelId/messages
// Paginated messages (cursor-based, newest first)
// ----------------------------------------
const pageRules = [
  query('before').optional().custom(oneString).isISO8601().withMessage('Invalid before date'),
  query('limit').optional().custom(oneString).isInt().withMessage('Invalid limit'),
];
router.get('/channels/:channelId/messages', auth, pageRules, validate, async (req, res) => {
  try {
    const channel = await Channel.findOne({ channelId: req.params.channelId });
    if (!channel) return res.status(404).json({ error: 'Channel not found' });
    if (!(await isParticipant(channel, req.user))) {
      return res.status(403).json({ error: 'Access denied' });
    }

    await joinIfMissing(channel, req.user);

    const { before, limit = 50 } = req.query;
    const query = { channelId: req.params.channelId, ...teamFilter(req.user) };
    if (before) query.createdAt = { $lt: new Date(before) };

    const messages = await Message.find(query)
      .sort({ createdAt: -1 })
      .limit(Math.min(Math.max(parseInt(limit), 1), 100))
      .populate('sender', 'name role');

    // oldest-first for display
    res.json(messages.reverse().map((m) => { const o = maskedMessage(m, req.user.role === 'admin'); return o.deleted ? placeholder(o) : o; }));
  } catch (err) {
    console.error('Get messages error:', err);
    res.status(500).json({ error: 'Failed to fetch messages' });
  }
});

// ----------------------------------------
// POST /api/chat/channels/:channelId/messages
// Send a message
// ----------------------------------------
// Attachments must be our own evidence uploads, never an arbitrary or script URL (no client sends any today).
const attachmentRules = [
  body('attachments').optional().isArray({ max: 10 }).withMessage('Up to 10 attachments per message'),
  body('attachments.*.url').matches(/^\/documents\/evidence\/[A-Za-z0-9._-]+$/).withMessage('Attachment url must be an uploaded evidence file'),
  body('attachments.*.filename').optional().isString().isLength({ max: 200 }),
];
// Only these types can be sent by a user; 'system' notices are written by the server alone.
const contentRule = body('content').isString().trim().isLength({ min: 1, max: 2000 }).withMessage('Message must be 1-2000 characters');
const sendRules = [
  contentRule,
  body('messageType').optional().isIn(['text', 'photo', 'location']).withMessage('Invalid message type'),
  body('teamOnly').optional().isBoolean({ strict: true }).withMessage('teamOnly must be true or false'),
  body('location').optional().isObject().withMessage('Invalid location'),
  body('location.latitude').if(body('location').exists()).isFloat({ min: -90, max: 90 }).withMessage('Invalid latitude'),
  body('location.longitude').if(body('location').exists()).isFloat({ min: -180, max: 180 }).withMessage('Invalid longitude'),
];
router.post('/channels/:channelId/messages', auth, sendRules, attachmentRules, validate, async (req, res) => {
  try {
    let channel = await Channel.findOne({ channelId: req.params.channelId });
    if (!channel && req.params.channelId === announceId(req.user.companyOwnerId)) channel = await ensureAnnouncements(req.user.companyOwnerId); // first use
    if (!channel) return res.status(404).json({ error: 'Channel not found' });
    if (!(await isParticipant(channel, req.user))) {
      return res.status(403).json({ error: 'Access denied' });
    }
    // Announcements: only the owner and dispatchers post; drivers read.
    if (channel.channelType === 'announcement' && (await memberScope(req.user.userId)).isDriver) {
      return res.status(403).json({ error: 'Only dispatch can post here' });
    }
    if (channel.status === 'locked') {
      return res.status(403).json({ error: 'This channel is locked' });
    }

    await joinIfMissing(channel, req.user);

    const { content, messageType, attachments, location, teamOnly } = req.body;
    if (teamOnly && (channel.channelType !== 'load_thread' || req.user.role === 'admin')) {
      return res.status(400).json({ error: 'Team notes are only for load chats' });
    }

    const message = await Message.create({
      channelType: channel.channelType,
      channelId: channel.channelId,
      sender: req.user.userId,
      content: content.trim(),
      messageType: messageType || 'text',
      attachments: attachments || [],
      location: location || undefined,
      readBy: [{ user: req.user.userId }],
      teamOnlyFor: teamOnly ? req.user.companyOwnerId : null,
    });

    // Update channel metadata (a team note changes nothing the other company sees)
    if (!teamOnly) await Channel.findOneAndUpdate(
      { channelId: channel.channelId },
      {
        lastMessageAt: new Date(),
        lastMessagePreview: content.trim().substring(0, 80),
      }
    );

    const populated = await message.populate('sender', 'name role');

    // Broadcast to channel room; a team note goes only to the sender's company members' personal rooms
    const io = getIO();
    if (teamOnly) await emitToTeam(channel, req.user.companyOwnerId, 'newMessage', maskedMessage(populated, false));
    else if (io) io.to(channel.channelId).emit('newMessage', maskedMessage(populated, false));

    if (!teamOnly && channel.channelType === 'load_thread') await alertIfDriverOffDuty(channel, message, req.user.companyOwnerId);
    if (channel.channelType === 'announcement') try {
      // One query for the company's active members; everyone but the sender hears of it without having the chat open.
      const members = await User.find({ active: { $ne: false }, _id: { $ne: req.user.userId }, $or: [{ _id: channel.companyId }, { parentAccountId: channel.companyId }] }).select('_id').lean();
      const body = content.trim().substring(0, 120);
      await Promise.all(members.map((m) => notifyUserSafe(String(m._id), { type: 'chat:announcement', title: `Announcement from ${populated.sender.name}`, body, link: `/dashboard/${req.user.role}`, metadata: { channelId: channel.channelId } })));
    } catch (e) { console.error('[chat announcement notify] failed:', e.message); }

    res.status(201).json(maskedMessage(populated, req.user.role === 'admin'));
  } catch (err) {
    console.error('Send message error:', err);
    res.status(500).json({ error: 'Failed to send message' });
  }
});

// ----------------------------------------
// PUT /api/chat/channels/:channelId/messages/:messageId
// Edit a message (own messages only)
// ----------------------------------------
// Loads the message only through ITS channel, for its sender, who must still have access to that channel.
async function ownMessage(req, res, select = '') {
  const channel = await Channel.findOne({ channelId: req.params.channelId });
  if (!channel) { res.status(404).json({ error: 'Channel not found' }); return null; }
  if (!(await isParticipant(channel, req.user))) { res.status(403).json({ error: 'Access denied' }); return null; }
  if (channel.channelType === 'announcement' && (await memberScope(req.user.userId)).isDriver) { res.status(403).json({ error: 'Only dispatch can change announcements' }); return null; }
  if (channel.status === 'locked' || channel.status === 'archived') { res.status(403).json({ error: 'This channel is locked' }); return null; }
  const message = await Message.findOne({ _id: req.params.messageId, channelId: channel.channelId, deleted: false, ...teamFilter(req.user) }).select(select);
  if (!message) { res.status(404).json({ error: 'Message not found' }); return null; }
  req.channel = channel;
  if (message.sender?.toString() !== req.user.userId.toString()) { res.status(403).json({ error: 'Can only change your own messages' }); return null; }
  return message;
}
const messageIdRule = [param('messageId').isMongoId().withMessage('Invalid message id')];

router.put('/channels/:channelId/messages/:messageId', auth, messageIdRule, contentRule, validate, async (req, res) => {
  try {
    const message = await ownMessage(req, res, '+editHistory');
    if (!message) return;
    if (message.messageType === 'system') {
      return res.status(400).json({ error: 'Cannot edit system messages' });
    }

    const { content } = req.body;

    message.editHistory.push({ body: message.content, at: new Date() });
    if (message.editHistory.length > 20) message.editHistory.splice(1, 1); // keep the original, drop the oldest in between
    message.content = content;
    message.edited = true;
    message.editedAt = new Date();
    await message.save();
    await refreshPreview(message.channelId);

    const out = message.toObject();
    delete out.editHistory; // the earlier texts are for the admin record only
    const io = getIO();
    if (message.teamOnlyFor) await emitToTeam(req.channel, message.teamOnlyFor, 'messageEdited', out);
    else if (io) io.to(req.params.channelId).emit('messageEdited', out);

    res.json(out);
  } catch (err) {
    console.error('Edit message error:', err);
    res.status(500).json({ error: 'Failed to edit message' });
  }
});

// ----------------------------------------
// DELETE /api/chat/channels/:channelId/messages/:messageId
// Soft-delete a message (own messages only)
// ----------------------------------------
router.delete('/channels/:channelId/messages/:messageId', auth, messageIdRule, validate, async (req, res) => {
  try {
    const message = await ownMessage(req, res, '+editHistory');
    if (!message) return;

    message.editHistory.push({ body: message.content, at: new Date() }); // the original stays for the admin record
    message.deleted = true;
    message.deletedAt = new Date();
    message.deletedBy = req.user.userId;
    message.content = '[Message deleted]';
    await message.save();
    await refreshPreview(message.channelId);

    const io = getIO();
    const gone = { messageId: message._id, channelId: message.channelId };
    if (message.teamOnlyFor) await emitToTeam(req.channel, message.teamOnlyFor, 'messageDeleted', gone);
    else if (io) io.to(req.params.channelId).emit('messageDeleted', gone);

    res.json({ success: true });
  } catch (err) {
    console.error('Delete message error:', err);
    res.status(500).json({ error: 'Failed to delete message' });
  }
});

// ----------------------------------------
// POST /api/chat/channels/:channelId/read
// Mark messages as read up to now
// ----------------------------------------
router.post('/channels/:channelId/read', auth, async (req, res) => {
  try {
    const channel = await Channel.findOne({ channelId: req.params.channelId });
    if (!channel) return res.status(404).json({ error: 'Channel not found' });
    if (!(await isParticipant(channel, req.user))) {
      return res.status(403).json({ error: 'Access denied' });
    }

    await Message.updateMany(
      {
        channelId: req.params.channelId,
        'readBy.user': { $ne: req.user.userId },
        sender: { $ne: req.user.userId },
        ...teamFilter(req.user),
      },
      { $addToSet: { readBy: { user: req.user.userId, readAt: new Date() } } }
    );

    const io = getIO();
    if (io) {
      io.to(req.params.channelId).emit('readReceipt', {
        channelId: req.params.channelId,
        userId: req.user.userId,
        readAt: new Date(),
      });
    }

    res.json({ success: true });
  } catch (err) {
    console.error('Mark read error:', err);
    res.status(500).json({ error: 'Failed to mark as read' });
  }
});

// ----------------------------------------
// POST /api/chat/channels/:channelId/mute
// Toggle mute for current user
// ----------------------------------------
router.post('/channels/:channelId/mute', auth, async (req, res) => {
  try {
    const channel = await Channel.findOne({ channelId: req.params.channelId });
    if (!channel) return res.status(404).json({ error: 'Channel not found' });
    if (!(await isParticipant(channel, req.user))) {
      return res.status(403).json({ error: 'Access denied' });
    }

    await joinIfMissing(channel, req.user);
    const participant = channel.participants.find(
      (p) => p.user.toString() === req.user.userId.toString()
    );
    if (!participant) return res.status(400).json({ error: 'This chat cannot be muted' });
    participant.muted = !participant.muted;
    await channel.save();

    res.json({ muted: participant.muted });
  } catch (err) {
    console.error('Mute channel error:', err);
    res.status(500).json({ error: 'Failed to toggle mute' });
  }
});

module.exports = router;

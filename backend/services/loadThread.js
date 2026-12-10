/**
 * loadThread.js — the chat thread of a load belongs to ONE booking (one shipper company + one carrier company).
 *
 * Every booking path opens the thread through openLoadThread(); when a load goes back on the board the Load model
 * calls archiveLoadThread(). A thread that is not the current carrier's is never reused, never read by the next
 * carrier, and never deleted: it is re-filed under its own id, where the two parties of that booking keep it.
 */
const Channel = require('../models/Channel');
const Message = require('../models/Message');
const User = require('../models/User');
const { getIO } = require('../utils/socket');

const threadId = (loadId) => `load_${loadId}`;
const announceId = (company) => `announce_${company}`;
const same = (a, b) => a != null && b != null && String(a) === String(b);

/** Who the caller is inside their company: { company (owner id), isDriver, driverId (roster id of a driver login, else null) }, or null when inactive/unknown. */
async function memberScope(userId) {
  const u = await User.findById(userId).select('companyRole parentAccountId active').lean();
  if (!u || u.active === false) return null;
  const company = u.parentAccountId || u._id;
  // A sub-account is a manager only when stored as a dispatcher; anything else (driver, missing role) gets least privilege.
  const isDriver = !!u.parentAccountId && u.companyRole !== 'dispatcher';
  let driverId = null;
  if (isDriver) {
    // Only the explicit roster link counts for chat (not the same-name fallback of driverLink.rosterDriverForLogin).
    const owner = await User.findById(company).select('drivers').lean();
    const me = ((owner && owner.drivers) || []).find((d) => d.loginUserId && same(d.loginUserId, userId));
    driverId = me ? me.driverId : null;
  }
  return { company, isDriver, driverId };
}

/**
 * May this caller read/join/post in the channel?
 * Direct/community: participants only. Announcements: every active member of that company (no list). Load thread: the owner and dispatchers of a participating company,
 * and a driver only while the load is assigned to them (live thread only).
 */
async function canAccessChannel(channel, { userId } = {}) {
  if (!channel || !userId) return false;
  const inList = (id) => (channel.participants || []).some((p) => same(p.user, id));
  if (channel.channelType === 'announcement') {
    const m = await memberScope(userId);
    return !!m && same(m.company, channel.companyId);
  }
  if (channel.channelType !== 'load_thread') return inList(userId);
  const me = await memberScope(userId);
  if (!me || !inList(me.company)) return false;
  if (!me.isDriver) return true;
  const loadId = channel.loadId && channel.loadId._id ? channel.loadId._id : channel.loadId;
  if (!me.driverId || !loadId || channel.channelId !== threadId(loadId)) return false;
  return !!(await require('../models/Load').exists({ _id: loadId, acceptedBy: me.company, assignedDriverId: me.driverId }));
}

/**
 * The company's one Announcements channel (channelId is unique, so concurrent first uses end up with one), created on first use.
 * Only a company that has team members gets one; returns null otherwise.
 */
async function ensureAnnouncements(company) {
  const found = await Channel.findOne({ channelId: announceId(company) }); // read first: the common case writes nothing
  if (found) return found;
  if (!(await User.exists({ parentAccountId: company, active: { $ne: false } }))) return null;
  const channelId = announceId(company);
  try {
    return await Channel.findOneAndUpdate({ channelId }, { $setOnInsert: { channelType: 'announcement', channelId, companyId: company, status: 'active', participants: [] } }, { upsert: true, new: true });
  } catch (e) {
    if (e.code !== 11000) throw e; // a parallel request created it first
    return Channel.findOne({ channelId });
  }
}

/** Emit only to the personal rooms of one company's members who can open the channel (team notes never go to the shared room). */
async function emitToTeam(channel, companyId, event, payload) {
  const io = getIO();
  if (!io) return;
  const team = await User.find({ active: { $ne: false }, $or: [{ _id: companyId }, { parentAccountId: companyId, companyRole: 'dispatcher' }] }).select('_id drivers').lean();
  const ids = team.map((u) => String(u._id));
  // The one driver login linked to this load's assigned driver, while that driver still belongs to this company.
  const loadId = channel.loadId && channel.loadId._id ? channel.loadId._id : channel.loadId;
  const owner = team.find((u) => same(u._id, companyId));
  if (owner && loadId && channel.channelId === threadId(loadId)) {
    const load = await require('../models/Load').findOne({ _id: loadId, acceptedBy: companyId }).select('assignedDriverId').lean();
    const d = load && load.assignedDriverId && (owner.drivers || []).find((x) => x.driverId === load.assignedDriverId && x.loginUserId);
    if (d && await User.exists({ _id: d.loginUserId, parentAccountId: companyId, active: { $ne: false } })) ids.push(String(d.loginUserId));
  }
  for (const id of ids) io.to(`user_${id}`).emit(event, payload);
}

/**
 * A message from the shipper company landed in a load thread: if the assigned driver is off duty, tell the carrier's owner and
 * dispatchers at once and mark the message as alerted (so the 15-minute job stays quiet and the thread counts toward their badge).
 * Only for live public messages of the other company; callers skip team notes. Never throws.
 */
async function alertIfDriverOffDuty(channel, message, senderCompany) {
  try {
    const loadId = channel.loadId && channel.loadId._id ? channel.loadId._id : channel.loadId;
    if (channel.channelType !== 'load_thread' || !loadId || channel.channelId !== threadId(loadId) || message.teamOnlyFor || !message.sender) return;
    const load = await require('../models/Load').findById(loadId).select('origin destination status postedBy acceptedBy assignedDriverId').lean();
    if (load && same(load.acceptedBy, senderCompany)) { await Channel.updateOne({ _id: channel._id }, { $set: { offDutyAlertAt: null } }); return; } // the carrier side replied: the next off-duty alert may fire
    if (!load || !load.assignedDriverId || !same(load.postedBy, senderCompany) || !['accepted', 'in-transit'].includes(load.status)) return;
    const owner = await User.findOne({ _id: load.acceptedBy, active: { $ne: false } }).select('drivers').lean();
    const d = owner && (owner.drivers || []).find((x) => x.driverId === load.assignedDriverId && x.loginUserId);
    if (!d || !(await User.exists({ _id: d.loginUserId, parentAccountId: owner._id, active: { $ne: false }, chatOffDuty: true }))) return;
    // One off-duty alert per channel until the carrier side replies or 15 minutes pass (later messages fall back to the 15-minute job).
    const now = new Date();
    const won = await Channel.updateOne(
      { _id: channel._id, unansweredAlertFor: { $ne: message._id }, $or: [{ offDutyAlertAt: null }, { offDutyAlertAt: { $lt: new Date(now - 15 * 60000) } }] },
      { $set: { unansweredAlertFor: message._id, offDutyAlertAt: now } });
    if (!won.modifiedCount) return;
    const managers = await User.find({ active: { $ne: false }, $or: [{ _id: owner._id }, { parentAccountId: owner._id, companyRole: 'dispatcher' }] }).select('_id').lean();
    const { notifyUserSafe } = require('../utils/notifyUser');
    for (const m of managers) {
      await notifyUserSafe(String(m._id), {
        type: 'chat:driver_off_duty', title: 'Driver is off duty',
        body: `Driver is off duty. New message on load ${load.origin} → ${load.destination}.`,
        link: '/dashboard/carrier/my-loads', metadata: { loadId, channelId: channel.channelId, priority: 'high' },
      });
    }
  } catch (e) { console.error('[offDutyAlert] failed:', e.message); }
}

/** Set the live thread of a load aside (messages first, so nothing stays readable under the live id if a step fails). */
async function archiveLoadThread(loadId) {
  const from = threadId(loadId);
  const to = `${from}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  await Message.updateMany({ channelId: from }, { $set: { channelId: to } });
  // Locked: the old booking's parties keep the history but can no longer post.
  await Channel.updateOne({ channelId: from }, { $set: { channelId: to, status: 'locked' } });
  // Anyone still sitting in the live socket room belonged to the old booking.
  try { const io = getIO(); if (io) io.in(from).socketsLeave(from); } catch (_) { /* no socket server (jobs/tests) */ }
}

/**
 * Open (or reuse) the thread for the CURRENT booking. Reused only when its carrier participant is this carrier;
 * anything else under the live id (another booking's thread, or leftover messages) is archived first.
 * Returns { channel, created }.
 */
async function openLoadThread({ loadId, carrierId, shipperId, welcome, preview }) {
  const channelId = threadId(loadId);
  const existing = await Channel.findOne({ channelId });
  if (existing && existing.participants.some((p) => p.role === 'carrier' && same(p.user, carrierId))) {
    return { channel: existing, created: false };
  }
  await archiveLoadThread(loadId);
  const channel = await Channel.create({
    channelType: 'load_thread', channelId, loadId,
    participants: [{ user: carrierId, role: 'carrier' }, { user: shipperId, role: 'shipper' }],
    lastMessageAt: new Date(),
    lastMessagePreview: preview || 'Load booked',
  });
  if (welcome) {
    await Message.create({ channelType: 'load_thread', channelId, sender: null, content: welcome, messageType: 'system', readBy: [] });
  }
  try {
    const io = getIO();
    if (io) for (const u of [shipperId, carrierId]) io.to(`user_${u}`).emit('chat:channelCreated', {});
  } catch (_) { /* non-fatal */ }
  return { channel, created: true };
}

/** Post a server-written notice into a load's live thread (no thread, or a locked one: nothing). Users can never send 'system' messages. */
async function postThreadNotice(loadId, content) {
  const channelId = threadId(loadId);
  if (!(await Channel.exists({ channelId, status: { $ne: 'locked' } }))) return null;
  const msg = await Message.create({ channelType: 'load_thread', channelId, sender: null, content, messageType: 'system', readBy: [] });
  try { const io = getIO(); if (io) io.to(channelId).emit('newMessage', msg.toObject()); } catch (_) { /* no socket server */ }
  return msg;
}

module.exports = { postThreadNotice, openLoadThread, archiveLoadThread, canAccessChannel, memberScope, threadId, announceId, ensureAnnouncements, emitToTeam, alertIfDriverOffDuty };

/**
 * Unanswered load chat: when one side of a booking wrote and the other side has not answered within
 * WAIT_MS (and less than MAX_AGE_MS ago, on an accepted or in-transit load), the other side's owner and dispatchers are told once (Channel.unansweredAlertFor = that message).
 * Team notes and system messages are neither messages nor replies.
 */
const cron = require('node-cron');
const Channel = require('../models/Channel');
const Message = require('../models/Message');
const Load = require('../models/Load');
const User = require('../models/User');
const { notifyUserSafe } = require('../utils/notifyUser');
const { threadId } = require('../services/loadThread');

const WAIT_MS = 15 * 60 * 1000;      // how long a message may sit unanswered
const MAX_AGE_MS = 24 * 3600 * 1000; // a message unanswered for longer than this is no longer alerted (also avoids a burst on first deploy)

async function runUnansweredChat(now = new Date()) {
  let sent = 0;
  const channels = await Channel.find({
    channelType: 'load_thread', status: 'active',
    lastMessageAt: { $gte: new Date(now - MAX_AGE_MS), $lte: new Date(now - WAIT_MS) },
  }).select('channelId loadId unansweredAlertFor').lean();

  for (const ch of channels) {
    if (!ch.loadId || ch.channelId !== threadId(ch.loadId)) continue; // live booking only
    const last = await Message.findOne({ channelId: ch.channelId, deleted: false, teamOnlyFor: null, sender: { $ne: null }, messageType: { $ne: 'system' } })
      .sort({ createdAt: -1 }).select('sender createdAt').lean();
    if (!last || last.createdAt > new Date(now - WAIT_MS) || last.createdAt < new Date(now - MAX_AGE_MS) || String(ch.unansweredAlertFor) === String(last._id)) continue;

    const load = await Load.findById(ch.loadId).select('origin destination status postedBy acceptedBy').lean();
    if (!load || !load.postedBy || !load.acceptedBy) continue;
    if (!['accepted', 'in-transit'].includes(load.status)) continue; // only a load being run is worth a nudge

    const sender = await User.findById(last.sender).select('parentAccountId').lean();
    const senderCompany = sender && String(sender.parentAccountId || last.sender);
    const other = senderCompany === String(load.postedBy) ? load.acceptedBy : senderCompany === String(load.acceptedBy) ? load.postedBy : null;
    if (!other) continue; // an admin wrote: no side is waiting

    // Claim the alert first, so two runs cannot both send it.
    const won = await Channel.updateOne({ _id: ch._id, unansweredAlertFor: { $ne: last._id } }, { $set: { unansweredAlertFor: last._id } });
    if (!won.modifiedCount) continue;

    const waiting = await User.findById(senderCompany).select('companyName name').lean();
    const recipients = await User.find({ active: { $ne: false }, $or: [{ _id: other }, { parentAccountId: other, companyRole: 'dispatcher' }] }).select('_id role').lean();
    for (const r of recipients) {
      await notifyUserSafe(String(r._id), {
        type: 'chat:unanswered',
        title: 'A message is waiting for your reply',
        body: `${(waiting && (waiting.companyName || waiting.name)) || 'The other party'} is waiting for a reply on ${load.origin} → ${load.destination}`,
        link: String(other) === String(load.postedBy) ? '/dashboard/shipper/loads' : '/dashboard/carrier/my-loads',
        metadata: { loadId: ch.loadId, channelId: ch.channelId, priority: 'high' },
      });
      sent++;
    }
  }
  if (sent) console.log(`[UnansweredChat] alerts sent: ${sent}`);
  return { sent };
}

function start() {
  cron.schedule('*/5 * * * *', () => { runUnansweredChat().catch((e) => console.error('[UnansweredChat] run failed:', e.message)); });
  console.log('[UnansweredChat] Scheduled — runs every 5 minutes');
}

module.exports = { start, runUnansweredChat, WAIT_MS };

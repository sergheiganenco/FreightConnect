/**
 * Read-only record of one load for an admin settling a dispute: documents, every dated event the data already
 * holds, and the chat thread. Built from stored data only; explicit field lists, no signature images, no tokens.
 */
const Load = require('../models/Load');
const User = require('../models/User');
const Bid = require('../models/Bid');
const Exception = require('../models/Exception');
const Payment = require('../models/Payment');
const DwellEvent = require('../models/DwellEvent');
const StatusHistory = require('../models/StatusHistory');
const Channel = require('../models/Channel');
const Message = require('../models/Message');

const MESSAGE_CAP = 500;
// Only our own served upload paths become links; stored chat urls are user-supplied.
const isDocPath = (p) => typeof p === 'string' && /^\/documents\/[A-Za-z0-9._/-]+$/.test(p) && !p.includes('..');
const DOC_LABELS = { rateConfirmation: 'Rate confirmation', bol: 'Bill of lading', pod: 'Proof of delivery' };

async function buildAdminLoadRecord(loadId) {
  const load = await Load.findById(loadId).select('+evidence').lean();
  if (!load) return null;
  const channels = await Channel.find({ loadId: load._id }).select('channelId').lean();
  const live = `load_${load._id}`;
  const channelIds = [...new Set([live, ...channels.map((c) => c.channelId)])];

  const [history, bids, exceptions, payments, dwell, msgs, msgTotal] = await Promise.all([
    StatusHistory.find({ entityType: 'load', entityId: load._id }).sort({ timestamp: 1 }).limit(500).select('fromStatus toStatus changedBy reason timestamp').populate('changedBy', 'name role').lean(),
    Bid.find({ loadId: load._id }).select('carrierId history').populate('carrierId', 'name companyName').lean(),
    Exception.find({ loadId: load._id }).select('type title status filedByRole createdAt resolvedAt notes.authorRole notes.createdAt').lean(),
    Payment.find({ loadId: load._id }).select('status createdAt releasedAt refundedAt failedAt').lean(),
    DwellEvent.find({ load: load._id }).select('stopType facilityName arrivedAt departedAt').lean(),
    Message.find({ channelId: { $in: channelIds } })
      .sort({ createdAt: -1 }).limit(MESSAGE_CAP)
      .select('channelId sender content messageType attachments.url attachments.filename attachments.mimeType createdAt deleted deletedAt editedAt teamOnlyFor +editHistory')
      .populate('sender', 'name companyName role').lean(),
    Message.countDocuments({ channelId: { $in: channelIds } }),
  ]);

  // Links are the served /documents paths: the file server checks the admin's signed-in cookie. Photos and
  // signature images are listed without a link (photos open in the evidence panel; signatures are in the BOL).
  const documents = [];
  for (const [key, label] of Object.entries(DOC_LABELS)) {
    const p = load.documents && load.documents[key];
    if (isDocPath(p)) documents.push({ type: label, url: p, date: key === 'pod' ? load.documents.podUploadedAt || null : null, uploadedBy: key === 'pod' ? load.documents.podUploadedBy || null : null });
  }
  const sigs = [['Pickup signature (driver)', load.pickupSignature], ['Shipper signature', load.shipperSignature], ['Delivery signature', load.deliverySignature]];
  for (const [label, s] of sigs) if (s && (s.dataUrl || s.signerName)) documents.push({ type: label, signerName: s.signerName || null, date: s.signedAt || null, url: null });
  for (const e of load.evidence || []) {
    documents.push({ type: `Photo (${e.stage}, ${e.kind})`, date: e.capturedAt || e.uploadedAt || null, url: null });
  }

  const ev = [];
  const add = (at, text) => { if (at) ev.push({ at, text }); };
  add(load.createdAt, 'Load posted');
  add(load.bookedAt, 'Load booked by carrier');
  add(load.escrowFundedAt, 'Payment hold placed');
  add(load.deliveredAt, 'Delivered');
  add(load.cancelledAt, `Cancelled${load.cancelledByRole ? ` by ${load.cancelledByRole}` : ''}`);
  add(load.disputeFiledAt, `Dispute filed${load.disputedByRole ? ` by ${load.disputedByRole}` : ''}`);
  add(load.disputeResolvedAt, `Dispute resolved${load.disputeResolution ? ` (${load.disputeResolution.replace('_', ' ')})` : ''}`);
  for (const [label, s] of sigs) if (s && s.signedAt) add(s.signedAt, `${label} captured`);
  const w = load.pickupWindowChange;
  if (w) { add(w.proposedAt, 'Pickup window change proposed'); add(w.respondedAt, `Pickup window change ${w.status || 'answered'}`); }
  for (const h of history) add(h.timestamp, `Status ${h.fromStatus} to ${h.toStatus}${h.changedBy ? ` by ${h.changedBy.name || h.changedBy.role}` : ' (system)'}${h.reason ? `: ${h.reason}` : ''}`);
  for (const b of bids) for (const h of b.history || []) add(h.at, `Bid ${h.action} by ${h.actor}${b.carrierId && b.carrierId.name ? ` (${b.carrierId.companyName || b.carrierId.name})` : ''}${h.amount != null ? `, $${h.amount}` : ''}`);
  for (const x of exceptions) {
    add(x.createdAt, `Exception filed (${x.type}): ${x.title}`);
    add(x.resolvedAt, `Exception ${x.status}: ${x.title}`);
    for (const n of x.notes || []) add(n.createdAt, `Note on exception "${x.title}" by ${n.authorRole}`);
  }
  for (const p of payments) {
    add(p.createdAt, 'Payment created'); add(p.releasedAt, 'Payment released to carrier');
    add(p.refundedAt, 'Payment refunded'); add(p.failedAt, 'Payment failed');
  }
  for (const d of dwell) { add(d.arrivedAt, `Arrived at ${d.stopType}${d.facilityName ? ` (${d.facilityName})` : ''}`); add(d.departedAt, `Departed ${d.stopType}`); }
  for (const a of load.accessorialCharges || []) { add(a.requestedAt, `Charge requested: ${a.type}`); add(a.approvedAt, `Charge approved: ${a.type}`); add(a.paidAt, `Charge paid: ${a.type}`); }
  ev.sort((a, b) => new Date(a.at) - new Date(b.at));

  const wh = load.pickupWindowHistory || [];
  const ids = [load.postedBy, load.acceptedBy, ...documents.map((d) => d.uploadedBy), ...wh.map((h) => h.by)].filter(Boolean);
  const parties = await User.find({ _id: { $in: ids } }).select('name companyName role').lean();
  const party = (id) => { const u = parties.find((p) => String(p._id) === String(id)); return u ? { name: u.name, companyName: u.companyName || null } : null; };

  const person = (id) => { const u = parties.find((x) => String(x._id) === String(id)); return u ? { name: u.name, role: u.role, companyName: u.companyName || null } : null; };
  return {
    shipper: party(load.postedBy),
    carrier: party(load.acceptedBy),
    documents: documents.map(({ uploadedBy, ...d }) => ({ ...d, uploader: uploadedBy ? person(uploadedBy) : null })),
    pickupWindowHistory: wh.map((h) => ({ action: h.action, role: h.role || null, by: h.by ? person(h.by) : null, start: h.start || null, end: h.end || null, at: h.at })),
    timeline: ev,
    messages: msgs.reverse().map((m) => ({
      at: m.createdAt, deleted: !!m.deleted, deletedAt: m.deletedAt || null, text: m.content, editedAt: m.editedAt || null, editHistory: (m.editHistory || []).map((h) => ({ text: h.body, at: h.at })), type: m.messageType, teamOnly: !!m.teamOnlyFor, currentBooking: m.channelId === live,
      sender: m.sender ? { name: m.sender.name, companyName: m.sender.companyName || null, role: m.sender.role } : null,
      attachments: (m.attachments || []).map((a) => ({ url: isDocPath(a.url) ? a.url : null, filename: a.filename, mimeType: a.mimeType })),
    })),
    messageCap: MESSAGE_CAP,
    messageTotal: msgTotal,
  };
}

module.exports = { buildAdminLoadRecord };

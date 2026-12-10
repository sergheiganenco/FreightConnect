const mongoose = require('mongoose');

const ChannelSchema = new mongoose.Schema({
  channelType: {
    type: String,
    enum: ['load_thread', 'direct', 'community', 'announcement'],
    required: true,
    index: true,
  },
  channelId: {
    type: String,
    required: true,
    unique: true,
  },
  participants: [{
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    role: { type: String, enum: ['carrier', 'shipper', 'admin'] },
    joinedAt: { type: Date, default: Date.now },
    muted: { type: Boolean, default: false },
  }],
  loadId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Load',
    default: null,
  },
  companyId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null }, // announcement channel: the company (owner id) it belongs to; its members are the company, not a list
  communityInfo: {
    name: String,
    description: String,
    region: String,
    equipmentType: String,
    minTrustScore: { type: Number, default: 50 },
    moderators: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
  },
  status: {
    type: String,
    enum: ['active', 'archived', 'locked'],
    default: 'active',
  },
  lastMessageAt: Date,
  lastMessagePreview: String,
  archiveAfter: Date,
  unansweredAlertFor: { type: mongoose.Schema.Types.ObjectId, default: null }, // last message already alerted as unanswered
  offDutyAlertAt: { type: Date, default: null }, // last immediate off-duty alert (one per channel until a reply or 15 min)
}, { timestamps: true });

ChannelSchema.index({ 'participants.user': 1 });
ChannelSchema.index({ channelType: 1, 'participants.user': 1 });
ChannelSchema.index({ channelType: 1, lastMessageAt: 1 });
ChannelSchema.index({ loadId: 1 });
ChannelSchema.index({ status: 1, lastMessageAt: -1 });

module.exports = mongoose.model('Channel', ChannelSchema);

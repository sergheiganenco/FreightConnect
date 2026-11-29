// Changes after pickup: a new delivery address (reconsign) or a second delivery attempt.
const auth = require('../../middlewares/authMiddleware');
const Load = require('../../models/Load');
const { loadDistanceFields } = require('../../services/routingService');

module.exports = (router, shared) => {
  const { io } = shared;

  // ========================================================================
  //  RECONSIGNMENT — Shipper (or admin) changes delivery destination mid-haul
  //  Allowed only while accepted or in-transit. Shipper-initiated fee is owed
  //  to the carrier and auto-approved.
  // ========================================================================
  router.put('/:id/reconsign', auth, async (req, res) => {
    try {
      const load = await Load.findById(req.params.id);
      if (!load) return res.status(404).json({ error: 'Load not found' });

      const isShipper = String(load.postedBy) === (req.user.companyOwnerId || req.user.userId);
      const isAdmin = req.user.role === 'admin';
      if (!isShipper && !isAdmin) {
        return res.status(403).json({ error: 'Only the shipper or an admin can reconsign a load' });
      }

      if (!['accepted', 'in-transit'].includes(load.status)) {
        return res.status(409).json({ error: `Cannot reconsign a load in "${load.status}" status` });
      }

      const { newDestination, newDestinationLat, newDestinationLng, reason, feeCents } = req.body;
      if (!newDestination) return res.status(400).json({ error: 'newDestination is required' });

      const fee = Number.isInteger(feeCents) && feeCents > 0 ? feeCents : 0;

      load.reconsignment = {
        changed: true,
        originalDestination: load.destination,
        newDestination,
        newDestinationLat: newDestinationLat ?? null,
        newDestinationLng: newDestinationLng ?? null,
        reason: reason || null,
        feeChargedCents: fee,
        changedAt: new Date(),
        changedBy: req.user.userId,
      };

      load.destination = newDestination;
      if (newDestinationLat != null) load.destinationLat = newDestinationLat;
      if (newDestinationLng != null) load.destinationLng = newDestinationLng;
      // Destination changed: recompute road miles (null if unknown) rather than keep a stale one.
      Object.assign(load, newDestinationLat != null && newDestinationLng != null
        ? await loadDistanceFields(load) : { distanceMiles: null, distanceSource: null });

      if (fee > 0) {
        load.accessorialCharges.push({
          type: 'reconsignment',
          description: `Reconsignment: ${reason || 'destination change'}`,
          amountCents: fee,
          status: 'approved',
          requestedBy: load.postedBy,
          approvedBy: load.postedBy,
          approvedAt: new Date(),
        });
      }

      await load.save();

      try {
        const payload = { loadId: load._id, newDestination, feeChargedCents: fee };
        if (load.acceptedBy) io.to(`user_${load.acceptedBy}`).emit('load:reconsigned', payload);
        io.to(`user_${load.postedBy}`).emit('load:reconsigned', payload);
      } catch (_) {}

      res.json({ message: 'Load reconsigned', load });
    } catch (err) {
      console.error('Error reconsigning load:', err);
      res.status(500).json({ error: 'Server error' });
    }
  });

  // ========================================================================
  //  REDELIVERY — Receiver closed / missed appointment / refused
  //  Carrier, shipper, or admin can record. Fee (if any) needs shipper approval.
  // ========================================================================
  router.post('/:id/redeliver', auth, async (req, res) => {
    try {
      const load = await Load.findById(req.params.id);
      if (!load) return res.status(404).json({ error: 'Load not found' });

      const isShipper = String(load.postedBy) === (req.user.companyOwnerId || req.user.userId);
      const isCarrier = String(load.acceptedBy) === (req.user.companyOwnerId || req.user.userId);
      const isAdmin = req.user.role === 'admin';
      if (!isShipper && !isCarrier && !isAdmin) {
        return res.status(403).json({ error: 'Only the carrier, shipper, or an admin can record a redelivery' });
      }

      const { reason, rescheduledFor, feeCents } = req.body;
      const allowedReasons = ['receiver_closed', 'missed_appointment', 'refused'];
      if (!allowedReasons.includes(reason)) {
        return res.status(400).json({ error: `reason must be one of: ${allowedReasons.join(', ')}` });
      }

      const fee = Number.isInteger(feeCents) && feeCents > 0 ? feeCents : 0;
      const rescheduled = rescheduledFor ? new Date(rescheduledFor) : null;

      if (!load.redelivery) load.redelivery = {};
      load.redelivery.required = true;
      load.redelivery.reason = reason;
      load.redelivery.originalDeliveryAt = load.deliveredAt || null;
      load.redelivery.rescheduledFor = rescheduled;
      load.redelivery.feeChargedCents = (load.redelivery.feeChargedCents || 0) + fee;
      load.redelivery.count = (load.redelivery.count || 0) + 1;
      load.redelivery.history = load.redelivery.history || [];
      load.redelivery.history.push({ reason, at: new Date(), rescheduledFor: rescheduled });

      if (fee > 0) {
        load.accessorialCharges.push({
          type: 'redelivery',
          description: `Redelivery: ${reason}`,
          amountCents: fee,
          status: 'pending',
          requestedBy: req.user.userId,
        });
      }

      await load.save();

      try {
        const payload = { loadId: load._id, reason, rescheduledFor: rescheduled, feeChargedCents: fee };
        if (load.acceptedBy) io.to(`user_${load.acceptedBy}`).emit('load:redelivery', payload);
        io.to(`user_${load.postedBy}`).emit('load:redelivery', payload);
      } catch (_) {}

      res.json({ message: 'Redelivery recorded', load });
    } catch (err) {
      console.error('Error recording redelivery:', err);
      res.status(500).json({ error: 'Server error' });
    }
  });
};

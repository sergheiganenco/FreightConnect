// Moving a booked load forward: picked up, in transit, delivered.
const auth = require('../../middlewares/authMiddleware');
const Load = require('../../models/Load');
const User = require('../../models/User');
const { transitionLoadStatus } = require('../../services/loadStateMachine');
const { pickupBlockers, deliveryBlockers } = require('../../services/evidenceService');
const antiFraudGuard = require('../../services/antiFraudGuard');

module.exports = (router, shared) => {
  const { io, autoGenerateBOL } = shared;

  // PUT /api/loads/:id/deliver
  router.put("/:id/deliver", auth, async (req, res) => {
    try {
      // Only carriers should mark loads as delivered
      if (req.user.role !== "carrier") {
        return res.status(403).json({ error: "Only carriers can mark loads as delivered" });
      }

      const load = await Load.findById(req.params.id);
      if (!load) {
        return res.status(404).json({ error: "Load not found" });
      }

      // ── Anti double-brokering: the COMPANY marking delivered MUST be the same
      //    carrier company that accepted the load (a sub-account counts as its
      //    company). ─────────────────────────────────────────────────────────────
      const haulerCheck = antiFraudGuard.verifyHaulerMatchesAcceptor(load, req.user.companyOwnerId || req.user.userId);
      if (!haulerCheck.ok) {
        return res.status(403).json({ error: haulerCheck.reason });
      }

      const photoBlock = (await pickupBlockers(load)) || (await deliveryBlockers(load));
      if (photoBlock) return res.status(409).json(photoBlock);

      // Atomic, audited transition via the state machine (in-transit/accepted → delivered)
      const result = await transitionLoadStatus(
        req.params.id,
        load.status,
        'delivered',
        { deliveredAt: new Date() },
        req.user.userId,
        'Delivered by carrier'
      );
      if (!result.success) {
        return res.status(409).json({ error: result.error });
      }
      const deliveredLoad = result.load;

      res.json({ message: "Load marked as delivered successfully", load: deliveredLoad });

      // Notify shipper + carrier rooms in real time
      try {
        const payload = {
          loadId: deliveredLoad._id,
          status: deliveredLoad.status,
          acceptedBy: deliveredLoad.acceptedBy?._id || deliveredLoad.acceptedBy,
        };
        io.to(`user_${deliveredLoad.postedBy?._id || deliveredLoad.postedBy}`).emit("loadStatusUpdated", payload);
        io.to(`user_${deliveredLoad.acceptedBy?._id || deliveredLoad.acceptedBy}`).emit("loadStatusUpdated", payload);
      } catch (_) {}

      // Refresh the BOL with delivery data/signature (non-blocking). The /status
      // path already does this; the /deliver path previously did not.
      autoGenerateBOL(deliveredLoad._id);
    } catch (err) {
      console.error("Error marking load as delivered:", err);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  // PUT /api/loads/:id/status - Update load status (accepted, in-transit, delivered)
  router.put("/:id/status", auth, async (req, res) => {
    try {
      const { status } = req.body;

      if (!["accepted", "in-transit", "delivered"].includes(status)) {
        return res.status(400).json({ error: "Invalid status provided." });
      }

      // Pre-fetch load for auth check
      const existingLoad = await Load.findById(req.params.id);
      if (!existingLoad) {
        return res.status(404).json({ error: "Load not found." });
      }

      if (req.user.role !== "carrier" || String(existingLoad.acceptedBy) !== (req.user.companyOwnerId || req.user.userId)) {
        return res.status(403).json({ error: "Unauthorized action." });
      }

      // Pickup handshake: when the shipper required it, the carrier cannot start the
      // trip until the dock/shipper has verified the driver's code.
      if (status === 'in-transit' && existingLoad.pickupVerification?.required && !existingLoad.pickupVerification.verifiedAt) {
        return res.status(409).json({
          error: 'Pickup verification required: the dock or shipper must verify your pickup code before this load can be marked picked up.',
          reason: 'pickup_verification_required',
        });
      }

      // A truck a driver reported unsafe stays parked until a manager certifies the repair (49 CFR 396.11).
      if (status === 'in-transit' && existingLoad.assignedTruckId
        && await require('../../models/Dvir').outOfService(existingLoad.acceptedBy, existingLoad.assignedTruckId)) {
        return res.status(409).json({
          error: `Truck ${existingLoad.assignedTruckId} is out of service: an inspection report lists an unsafe defect and the repair has not been certified.`,
          reason: 'truck_out_of_service',
        });
      }

      // Photo evidence the shipper required (pickup photos before pickup/delivery, delivery photos before delivery).
      const photoBlock = status === 'in-transit' ? await pickupBlockers(existingLoad)
        : status === 'delivered' ? (await pickupBlockers(existingLoad)) || (await deliveryBlockers(existingLoad)) : null;
      if (photoBlock) return res.status(409).json(photoBlock);

      // On delivery, also stamp deliveredAt (so the timestamp + downstream docs are recorded)
      const updateFields = status === 'delivered' ? { deliveredAt: new Date() } : {};
      const result = await transitionLoadStatus(req.params.id, existingLoad.status, status, updateFields, req.user.userId, `Status updated by carrier`);
      if (!result.success) {
        return res.status(409).json({ error: result.error });
      }
      const load = result.load;

      // Auto-generate Bill of Lading on delivery (non-blocking)
      // The truck's own status follows the load: booked is "Assigned", picked up is "In Transit".
      if (status === 'in-transit' && existingLoad.assignedTruckId) {
        await User.updateOne(
          { _id: existingLoad.acceptedBy, 'fleet.truckId': existingLoad.assignedTruckId },
          { $set: { 'fleet.$.status': 'In Transit', 'fleet.$.lastStatusUpdate': new Date() } },
        ).catch((e) => console.error('[status] truck status update failed (non-fatal):', e.message));
      }

      if (status === 'delivered') {
        autoGenerateBOL(load._id);
        // Charge the shipper and pay the carrier. Before this, only the fleet page did it, so a load
        // delivered from the phone or My Loads left the card hold uncollected and the carrier unpaid.
        await require('../../services/deliveryPayment').settleOnDelivery(load._id);
      }

      // Emit only to the shipper and carrier involved — not all connected users
      // (the load's parties are populated: use their ids for the room names and payload)
      const statusPayload = { loadId: load._id, status: load.status, acceptedBy: load.acceptedBy?._id || load.acceptedBy };
      io.to(`user_${load.postedBy?._id || load.postedBy}`).emit("loadStatusUpdated", statusPayload);
      io.to(`user_${load.acceptedBy?._id || load.acceptedBy}`).emit("loadStatusUpdated", statusPayload);

      res.json({ message: `Load status updated to ${status}.`, load });
    } catch (err) {
      console.error("Error updating load status:", err);
      res.status(500).json({ error: "Internal Server Error." });
    }
  });
};

// Putting a load on a truck, taking it off, and delivering it.
const express = require("express");
const Load = require("../../models/Load");
const Channel = require("../../models/Channel");
const User = require("../../models/User");
const auth = require("../../middlewares/authMiddleware");
const { managerOnly } = require("../../middlewares/companyRoles");
const { getIO } = require('../../utils/socket');
const { notifyUserSafe } = require('../../utils/notifyUser');
const { generateBOL } = require('../../utils/pdfGenerator');
const { pickupBlockers, deliveryBlockers } = require('../../services/evidenceService');

const router = express.Router();

// PUT /api/users/fleet/:truckId/assign-load
router.put('/fleet/:truckId/assign-load', auth, managerOnly, async (req, res) => {
  try {
    const { truckId } = req.params;
    const { loadId } = req.body;
    if (!loadId) return res.status(400).json({ error: "Missing loadId." });

    // 1. Validate carrier — the fleet + verification live on the company owner, so a
    //    dispatcher assigns from the company fleet and books as the company (user._id
    //    below is the owner, which flows into the gate and acceptedBy attribution).
    const user = await User.findById(req.user.companyOwnerId || req.user.userId);
    if (!user || user.role !== "carrier") {
      return res.status(403).json({ error: "Only carriers can assign loads to trucks." });
    }

    // 2. Find the truck
    const truck = user.fleet.find(t => t.truckId === truckId);
    if (!truck) return res.status(404).json({ error: "Truck not found in your fleet." });

    // 3. Check if already assigned
    if (truck.assignedLoadId && truck.assignedLoadId !== loadId) {
      return res.status(409).json({ error: "Truck already has an assigned load. Unassign first." });
    }

    // 4. Validate Load
    const load = await Load.findById(loadId);
    if (!load) return res.status(404).json({ error: "Load not found." });
    if (load.status !== "open") {
      return res.status(400).json({ error: "Load is not open for assignment." });
    }

    // 4b. Booking gate — assign-load BOOKS the load, so it must pass the same
    // eligibility + anti-fraud enforcement as every other booking path.
    const { evaluateBookingGate, atomicBookLoad } = require("../../services/bookingGuard");
    const gate = await evaluateBookingGate({ load, carrierId: user._id, req, carrier: user });
    if (gate.notVisible) return res.status(404).json({ error: "Load not found." });
    if (!gate.allowed) {
      return res.status(403).json({
        error: "Cannot book this load: " + gate.reasons.join("; "),
        reasons: gate.reasons,
        verificationStatus: gate.verificationStatus,
      });
    }

    // 5. Book atomically (prevents double-booking), then assign the truck.
    const booked = await atomicBookLoad({
      loadId,
      carrierId: user._id,
      gate,
      termsVersion: load.termsVersion || 1, // the terms the gate just evaluated
      extra: { assignedTruckId: truckId },
    });
    if (!booked) {
      return res.status(409).json({ error: "Load is no longer available for booking." });
    }

    truck.assignedLoadId = loadId;
    truck.status = "Assigned";                 // booked, not yet picked up
    truck.available = false;                   // Truck is now busy!
    truck.lastStatusUpdate = new Date();       // Track when the status changed

    await user.save();
    load.status = booked.status;
    load.acceptedBy = booked.acceptedBy;
    load.assignedTruckId = booked.assignedTruckId;

    // Tell the shipper the load is booked (it is not picked up yet: that is a separate step)
    notifyUserSafe(load.postedBy?.toString(), {
      type: 'load:status',
      title: 'Your load was booked',
      body: `"${load.title}" — ${load.origin} → ${load.destination}. Truck ${truckId} is assigned.`,
      link: '/dashboard/shipper/loads',
      metadata: { loadId: load._id, status: 'accepted' },
    });

    // Post system message to load thread on dispatch
    try {
      const Message = require("../../models/Message");
      const channelId = `load_${load._id}`;
      const { channel } = await require('../../services/loadThread').openLoadThread({ loadId: load._id, carrierId: user._id, shipperId: load.postedBy, preview: 'Carrier dispatched' });
      if (channel) {
        const driverInfo = truck.driverName ? ` Driver: ${truck.driverName}.` : "";
        await Message.create({
          channelType: "load_thread",
          channelId,
          sender: null,
          content: `🚚 Carrier dispatched.${driverInfo} Truck ID: ${truck.truckId}.`,
          messageType: "system",
          readBy: [],
        });
        const io = getIO();
        if (io) io.to(channelId).emit("newMessage", {
          channelId,
          content: `🚚 Carrier dispatched.${driverInfo}`,
          messageType: "system",
          createdAt: new Date(),
        });
      }
    } catch (chatErr) {
      console.error("Failed to post dispatch system message (non-fatal):", chatErr);
    }

    // 6. Enrich fleet with assigned load details for frontend
    const updatedUser = await User.findById(req.user.companyOwnerId || req.user.userId);
    const fleetWithAssignedLoads = await Promise.all(
      updatedUser.fleet.map(async (t) => {
        let assignedLoad = null;
        if (t.assignedLoadId) {
          assignedLoad = await Load.findById(t.assignedLoadId)
            .select('title origin destination status equipmentType rate');
        }
        return {
          ...t.toObject(),
          assignedLoad,
        };
      })
    );

    // 7. Emit live update (for all connected clients, you can limit to user if needed)
    const io = getIO();
    if (io) io.emit("fleetUpdated", { userId: user._id });

    // 8. Respond
    res.json({
      message: "Load assigned to truck.",
      fleet: fleetWithAssignedLoads,
      truck: {
        truckId: truck.truckId,
        driverName: truck.driverName,
        assignedLoadId: truck.assignedLoadId,
        assignedLoad: fleetWithAssignedLoads.find(f => f.truckId === truck.truckId)?.assignedLoad || null,
        status: truck.status,
        available: truck.available,
        lastStatusUpdate: truck.lastStatusUpdate,
      },
      load: {
        _id: load._id,
        title: load.title,
        status: load.status,
        acceptedBy: load.acceptedBy,
        assignedTruckId: load.assignedTruckId
      }
    });

  } catch (err) {
    console.error("Error assigning load:", err);
    res.status(500).json({ error: "Server error assigning load." });
  }
});

// PUT /api/users/fleet/:truckId/unassign-load
router.put('/fleet/:truckId/unassign-load', auth, managerOnly, async (req, res) => {
  try {
    const { truckId } = req.params;

    // 1. Validate carrier (company fleet lives on the owner)
    const user = await User.findById(req.user.companyOwnerId || req.user.userId);
    if (!user || user.role !== "carrier") {
      return res.status(403).json({ error: "Only carriers can unassign loads from trucks." });
    }

    // 2. Find the truck
    const truck = user.fleet.find(t => t.truckId === truckId);
    if (!truck) return res.status(404).json({ error: "Truck not found in your fleet." });

    if (!truck.assignedLoadId) return res.status(400).json({ error: "No load assigned to this truck." });

    // 3. Unassign the load
    const load = await Load.findById(truck.assignedLoadId);

    if (!load) return res.status(404).json({ error: "Assigned load not found." });

    // Stale pointer (load cancelled / re-booked elsewhere): free the truck but
    // never reopen a load this company no longer holds.
    if (String(load.acceptedBy) !== String(user._id) || load.status !== 'accepted') {
      truck.assignedLoadId = null;
      truck.status = "Available";
      truck.available = true;
      truck.lastStatusUpdate = new Date();
      await user.save();
      return res.status(409).json({ error: "This load is not currently assigned to your company (or is already in transit). The truck has been freed." });
    }

    // Defensive: If equipmentType is missing, patch for validation (if needed)
    if (!load.equipmentType) {
      console.warn("Load missing equipmentType. Setting default for recovery.", load);
      load.equipmentType = "Unknown"; // or another sensible default
    }

    // -- AUTOMATED LOGIC ADDED HERE --
    // Unassign from truck and update status/availability/lastStatusUpdate
    truck.assignedLoadId = null;
    truck.status = "Available";           // System auto-sets status
    truck.available = true;               // Allow manual toggle again
    truck.lastStatusUpdate = new Date();  // Track when this changed

    load.status = "open";
    load.acceptedBy = null;
    load.assignedTruckId = null;

    await user.save();
    await load.save();

    // 4. Enrich the updated fleet with assigned load details
    const updatedUser = await User.findById(req.user.companyOwnerId || req.user.userId);
    const fleetWithAssignedLoads = await Promise.all(
      updatedUser.fleet.map(async (t) => {
        let assignedLoad = null;
        if (t.assignedLoadId) {
          assignedLoad = await Load.findById(t.assignedLoadId)
            .select('title origin destination status equipmentType rate');
        }
        return {
          ...t.toObject(),
          assignedLoad,
        };
      })
    );

    // 5. Emit live update (socket.io)
    const io = getIO();
    if (io) io.emit("fleetUpdated", { userId: user._id });

    // 6. Respond with the enriched data
    res.json({
      message: "Load unassigned from truck.",
      fleet: fleetWithAssignedLoads,
      truck: {
        truckId: truck.truckId,
        driverName: truck.driverName,
        assignedLoadId: truck.assignedLoadId,
        assignedLoad: null,
        status: truck.status,
        available: truck.available,
        lastStatusUpdate: truck.lastStatusUpdate,
      },
      load: {
        _id: load._id,
        title: load.title,
        status: load.status,
        acceptedBy: load.acceptedBy,
        assignedTruckId: load.assignedTruckId,
      }
    });
  } catch (err) {
    console.error("Error unassigning load:", err);
    res.status(500).json({ error: "Server error unassigning load." });
  }
});

// PUT /api/users/fleet/:truckId/deliver
router.put('/fleet/:truckId/deliver', auth, async (req, res) => {
  try {
    const { truckId } = req.params;

    // 1. Validate carrier (company fleet lives on the owner)
    const user = await User.findById(req.user.companyOwnerId || req.user.userId);
    if (!user || user.role !== "carrier") {
      return res.status(403).json({ error: "Only carriers can mark loads as delivered." });
    }

    // 2. Find the truck
    const truck = user.fleet.find(t => t.truckId === truckId);
    if (!truck) return res.status(404).json({ error: "Truck not found in your fleet." });
    if (!truck.assignedLoadId) return res.status(400).json({ error: "No load assigned to this truck." });

    // 3. Find the load
    const load = await Load.findById(truck.assignedLoadId);
    if (!load) return res.status(404).json({ error: "Assigned load not found." });

    // The truck's pointer can be stale (load cancelled, then re-booked elsewhere):
    // never act on a load this company no longer holds.
    if (String(load.acceptedBy) !== String(user._id) || !['accepted', 'in-transit'].includes(load.status)) {
      truck.assignedLoadId = null;
      truck.status = "Available";
      truck.available = true;
      truck.lastStatusUpdate = new Date();
      await user.save();
      return res.status(409).json({ error: "This load is no longer assigned to your company. The truck has been freed." });
    }
    // Same pickup-verification gate as the normal status route.
    if (load.pickupVerification?.required && !load.pickupVerification?.verifiedAt) {
      return res.status(409).json({
        error: 'Pickup verification required: the dock or shipper must verify your pickup code before this load can be completed.',
        reason: 'pickup_verification_required',
      });
    }

    const photoBlock = (await pickupBlockers(load)) || (await deliveryBlockers(load));
    if (photoBlock) return res.status(409).json(photoBlock);

    // 4. Mark as delivered through the same rules as every other delivery: only from in transit (a load
    //    is picked up before it is delivered), in one guarded write, and recorded in the load's history.
    if (load.status !== 'in-transit') {
      return res.status(409).json({ error: 'Mark the load picked up (in transit) before marking it delivered.', reason: 'not_in_transit' });
    }
    const deliveredFields = { deliveredAt: new Date(), completedBy: user._id, assignedTruckId: null };
    const moved = await require('../../services/loadStateMachine').transitionLoadStatus(
      load._id, 'in-transit', 'delivered', deliveredFields, req.user.userId, 'Delivered from the fleet page');
    if (!moved.success) return res.status(409).json({ error: moved.error });
    load.set({ status: 'delivered', ...deliveredFields }); // the rest of this handler reads the local copy

    // Free up the truck
    truck.status = "Available";
    truck.available = true;
    truck.lastStatusUpdate = new Date();
    truck.assignedLoadId = null;
    await user.save();

    // 5. Auto-generate BOL (non-blocking)
    try {
      const shipper = await User.findById(load.postedBy).select('name email companyName');
      const bolPath = await generateBOL(load, user, shipper);
      await Load.findByIdAndUpdate(load._id, { 'documents.bol': bolPath });
      const io = getIO();
      if (io) {
        io.to(`user_${load.acceptedBy}`).emit('doc:generated', { loadId: load._id, type: 'bol', path: bolPath });
        io.to(`user_${load.postedBy}`).emit('doc:generated', { loadId: load._id, type: 'bol', path: bolPath });
      }
    } catch (bolErr) {
      console.error('BOL auto-generate failed (non-fatal):', bolErr.message);
    }

    // 6. Notify shipper of delivery
    notifyUserSafe(load.postedBy?.toString(), {
      type: 'load:status',
      title: 'Your load has been delivered!',
      body: `"${load.title}" — ${load.origin} → ${load.destination}`,
      link: '/dashboard/shipper/loads',
      metadata: { loadId: load._id, status: 'delivered' },
    });

    // 7. Post system message to load thread and lock it after 7 days
    try {
      const Message = require("../../models/Message");
      const channelId = `load_${load._id}`;
      const channel = await Channel.findOne({ channelId });
      if (channel) {
        const archiveAfter = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
        await Channel.findOneAndUpdate(
          { channelId },
          { archiveAfter, lastMessageAt: new Date(), lastMessagePreview: "Load delivered" }
        );
        await Message.create({
          channelType: "load_thread",
          channelId,
          sender: null,
          content: `✓ Load delivered at ${new Date().toLocaleString()}. This chat will lock in 7 days.`,
          messageType: "system",
          readBy: [],
        });
        const io = getIO();
        if (io) io.to(channelId).emit("newMessage", {
          channelId,
          content: `✓ Load delivered at ${new Date().toLocaleString()}.`,
          messageType: "system",
          createdAt: new Date(),
        });
      }
    } catch (chatErr) {
      console.error("Failed to post delivery system message (non-fatal):", chatErr);
    }

    // 8. Enrich the updated fleet with assigned load details
    const updatedUser = await User.findById(req.user.companyOwnerId || req.user.userId);
    const fleetWithAssignedLoads = await Promise.all(
      updatedUser.fleet.map(async (t) => {
        let assignedLoad = null;
        if (t.assignedLoadId) {
          assignedLoad = await Load.findById(t.assignedLoadId)
            .select('title origin destination status equipmentType rate');
        }
        return {
          ...t.toObject(),
          assignedLoad,
        };
      })
    );

    // 7. Start the window after which the shipper's card is charged and the carrier paid (same as every delivery path).
    await require('../../services/freightPayment').startHoldWindow(load._id);

    // 8. Emit live update (socket.io)
    const io = getIO();
    if (io) io.emit("fleetUpdated", { userId: user._id });

    res.json({
      message: "Load marked as delivered.",
      fleet: fleetWithAssignedLoads,
      truck: {
        truckId: truck.truckId,
        driverName: truck.driverName,
        status: truck.status,
        available: truck.available,
        lastStatusUpdate: truck.lastStatusUpdate,
        assignedLoadId: truck.assignedLoadId,
        assignedLoad: null,
      },
      load: {
        _id: load._id,
        title: load.title,
        status: load.status,
        deliveredAt: load.deliveredAt,
        completedBy: load.completedBy,
      }
    });
  } catch (err) {
    console.error("Error marking load as delivered:", err);
    res.status(500).json({ error: "Server error delivering load." });
  }
});

module.exports = router;

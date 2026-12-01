// A carrier's trucks: list, add, edit, remove, position and availability.
const express = require("express");
const { body } = require("express-validator");
const User = require("../../models/User");
const auth = require("../../middlewares/authMiddleware");
const validate = require("../../middlewares/validate");
const { managerOnly } = require("../../middlewares/companyRoles");
const { getIO } = require('../../utils/socket');

const router = express.Router();

//Get Fleet (all trucks for logged-in carrier)
router.get('/fleet', auth, async (req, res) => {
  try {
    if (req.user.role !== "carrier") {
      return res.status(403).json({ error: "Only carriers have fleets" });
    }
    // The fleet lives on the company owner; a dispatcher/driver sees the company fleet.
    const user = await User.findById(req.user.companyOwnerId || req.user.userId).select("fleet");
    if (!user) {
      return res.status(404).json({ error: "Carrier not found" });
    }
    res.json({ fleet: user.fleet });
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch fleet" });
  }
});

// Bulk-add trucks (owner/dispatcher only). All-or-nothing; ?dryRun=true validates only.
router.post('/fleet/bulk', auth, managerOnly,
  [body('trucks').isArray({ min: 1 }).withMessage('trucks must be a non-empty array')], validate,
  (req, res) => require('../../utils/bulkImport').bulkImport(req, res, {
    arrayName: 'fleet',
    bodyKey: 'trucks',
    idField: 'truckId',
    parseRow: (raw, r) => ({
      truckId: r.get('truckId', { required: true, max: 50 }),
      driverName: r.get('driverName') || '',
      status: r.oneOf('status', ['Available', 'Assigned', 'At Pickup', 'Loading', 'In Transit', 'At Delivery', 'Delivered', 'Maintenance', 'Offline', 'Unavailable'], 'Available'),
      location: {},
      assignedLoadId: null,
    }),
  }));

// Add a Truck to Fleet (owner/dispatcher only)
router.post('/fleet', auth, managerOnly, async (req, res) => {
  try {
    if (req.user.role !== "carrier") {
      return res.status(403).json({ error: "Only carriers can add trucks" });
    }
    const { truckId, driverName, status } = req.body;
    if (!truckId) return res.status(400).json({ error: "Truck ID is required" });

    const user = await User.findById(req.user.companyOwnerId || req.user.userId);
    if (!user) return res.status(404).json({ error: "Carrier not found" });

    // Prevent duplicate truck IDs in the fleet
    if (user.fleet.some(t => t.truckId === truckId)) {
      return res.status(409).json({ error: "Truck ID already exists in your fleet." });
    }

    const newTruck = {
      truckId,
      driverName: driverName || "",
      status: status || "Available",
      location: {},
      assignedLoadId: null
    };

    user.fleet.push(newTruck);
    await user.save();

    res.status(201).json({ message: "Truck added", fleet: user.fleet });
  } catch (err) {
    console.error("Error adding truck:", err);
    res.status(500).json({ error: "Failed to add truck" });
  }
});

//Update a Truck (by truckId) — owner/dispatcher only
router.put('/fleet/:truckId', auth, managerOnly, async (req, res) => {
  try {
    if (req.user.role !== "carrier") {
      return res.status(403).json({ error: "Only carriers can update trucks" });
    }
    const { truckId } = req.params;
    const { driverName, status, location, currentLoadId } = req.body;

    const user = await User.findById(req.user.companyOwnerId || req.user.userId);
    if (!user) return res.status(404).json({ error: "Carrier not found" });

    const truck = user.fleet.find(t => t.truckId === truckId);
    if (!truck) return res.status(404).json({ error: "Truck not found" });

    if (driverName !== undefined) truck.driverName = driverName;
    if (status !== undefined) truck.status = status;
    if (location !== undefined) truck.location = location;
    if (currentLoadId !== undefined) truck.currentLoadId = currentLoadId;

    await user.save();

    res.json({ message: "Truck updated", fleet: user.fleet });
  } catch (err) {
    res.status(500).json({ error: "Failed to update truck" });
  }
});

//Remove a Truck from Fleet — owner/dispatcher only
router.delete('/fleet/:truckId', auth, managerOnly, async (req, res) => {
  try {
    if (req.user.role !== "carrier") {
      return res.status(403).json({ error: "Only carriers can remove trucks" });
    }
    const { truckId } = req.params;
    const user = await User.findById(req.user.companyOwnerId || req.user.userId);
    if (!user) return res.status(404).json({ error: "Carrier not found" });

    user.fleet = user.fleet.filter(t => t.truckId !== truckId);
    await user.save();

    res.json({ message: "Truck removed", fleet: user.fleet });
  } catch (err) {
    res.status(500).json({ error: "Failed to remove truck" });
  }
});

// PUT /api/users/fleet/:truckId/location
router.put('/fleet/:truckId/location', auth, async (req, res) => {
  try {
    const { truckId } = req.params;
    const { latitude, longitude } = req.body;
    const user = await User.findById(req.user.companyOwnerId || req.user.userId);
    if (!user || user.role !== "carrier") return res.status(403).json({ error: "Only carriers can update location." });
    const truck = user.fleet.find(t => t.truckId === truckId);
    if (!truck) return res.status(404).json({ error: "Truck not found." });
    truck.location = { latitude, longitude, updatedAt: new Date() };
    await user.save();
    res.json({ message: "Location updated", truck });
  } catch (err) {
    res.status(500).json({ error: "Error updating location." });
  }
});

//Update Truck Location (for real-time tracking)
router.put('/update-location', auth, async (req, res) => {
  try {
    const { truckId, latitude, longitude } = req.body;
    const user = await User.findById(req.user.companyOwnerId || req.user.userId);
    if (!user || user.role !== "carrier") {
      return res.status(403).json({ error: "Only carriers can update location." });
    }
    const truck = user.fleet.find(t => t.truckId === truckId);
    if (!truck) return res.status(404).json({ error: "Truck not found." });

    truck.location = { latitude, longitude };
    await user.save();

    // Socket update (if using req.io, or global io)
    const io = getIO(); // Always get io
    if (io) io.emit("fleetUpdated", { userId: user._id });

    res.json({ message: "Location updated", truck });
  } catch (err) {
    console.error("Error updating truck location:", err);
    res.status(500).json({ error: "Server error updating location." });
  }
});

// PUT /api/users/fleet/:truckId/availability
router.put("/fleet/:truckId/availability", auth, async (req, res) => {
  try {
    const { available } = req.body;
    // Trucks are embedded in the company owner's User.fleet[] (no Truck collection).
    const user = await User.findById(req.user.companyOwnerId || req.user.userId);
    if (!user || user.role !== "carrier") {
      return res.status(403).json({ error: "Only carriers can update truck availability" });
    }
    const truck = user.fleet.find(t => t.truckId === req.params.truckId);
    if (!truck) return res.status(404).json({ error: "Truck not found" });

    truck.available = !!available;
    truck.status = available ? "Available" : "Unavailable";
    truck.lastStatusUpdate = new Date();
    await user.save();
    res.json(truck);
  } catch (err) {
    console.error("Fleet availability error:", err.message);
    res.status(500).json({ error: "Failed to update truck availability" });
  }
});

module.exports = router;

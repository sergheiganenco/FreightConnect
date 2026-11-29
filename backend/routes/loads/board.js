// Lists of loads: the board a carrier browses and each company's own loads.
const auth = require('../../middlewares/authMiddleware');
const Load = require('../../models/Load');
const User = require('../../models/User');
const { carrierOpenVisibleConditions } = require('../../services/loadVisibility');
const { haversineMiles, boundingBox, round } = require('../../utils/geo');

module.exports = (router, shared) => {
  const { annotateTrip } = shared;

  router.get("/", auth, async (req, res) => {
    try {
      const { status, equipmentType, minRate, maxRate, pickupStart, pickupEnd, sortBy, sortOrder } = req.query;

      // Scope by the COMPANY (owner id), so a dispatcher/driver sub-account sees the
      // company's loads. For an owner this equals their own id (behavior unchanged).
      const companyId = req.user.companyOwnerId || req.user.userId;

      let filter = {};
      // The set of open-load conditions that respect preferred-visibility gating.
      // Reused below so a `?status=` filter can't accidentally leak preferred loads.
      let carrierOpenVisible = null;

      // ---- Carrier: open loads and loads accepted by this carrier
      // Preferred-visibility loads are hidden from non-preferred carriers during firstLook window
      if (req.user.role === "carrier") {
        carrierOpenVisible = await carrierOpenVisibleConditions(companyId);

        filter = {
          $or: [
            ...carrierOpenVisible,
            // Loads accepted by this company
            { acceptedBy: companyId },
          ],
        };
      }

      // ---- Shipper: loads posted by this company
      else if (req.user.role === "shipper") {
        filter = { postedBy: companyId };
      }

      // ---- Admin: see ALL loads (no filter = all docs)
      // You can apply more admin-specific filtering if needed

      // --- Shared filters ---
      if (status && status !== "all") {
        if (req.user.role === "carrier") {
          if (status === "open") {
            // Only open loads — but keep the preferred-visibility gating intact.
            filter = { $or: carrierOpenVisible };
          } else {
            // The company's own loads in this status (do not surface others' loads).
            filter = { status, acceptedBy: companyId };
          }
        } else {
          filter.status = status;
        }
      }
      if (equipmentType) filter.equipmentType = equipmentType;
      if (minRate || maxRate) {
        filter.rate = {};
        if (minRate) filter.rate.$gte = Number(minRate);
        if (maxRate) filter.rate.$lte = Number(maxRate);
      }
      if (pickupStart || pickupEnd) {
        filter["pickupTimeWindow.start"] = {};
        if (pickupStart) filter["pickupTimeWindow.start"].$gte = new Date(pickupStart);
        if (pickupEnd) filter["pickupTimeWindow.start"].$lte = new Date(pickupEnd);
      }

      // --- Lane / deadhead geo search ---
      // originLat/originLng + originRadius (mi): loads picking up near a point.
      // destLat/destLng + destRadius (mi): loads delivering near a point.
      // A cheap bounding box pre-filters in Mongo; the exact circle is enforced in
      // JS below. origin is also the reference for the deadhead distance.
      const oLat = parseFloat(req.query.originLat);
      const oLng = parseFloat(req.query.originLng);
      const oRadius = Math.min(1000, Math.max(1, parseFloat(req.query.originRadius) || 50));
      const hasOriginSearch = Number.isFinite(oLat) && Number.isFinite(oLng) && req.query.originRadius != null;

      const dLat = parseFloat(req.query.destLat);
      const dLng = parseFloat(req.query.destLng);
      const dRadius = Math.min(1000, Math.max(1, parseFloat(req.query.destRadius) || 50));
      const hasDestSearch = Number.isFinite(dLat) && Number.isFinite(dLng) && req.query.destRadius != null;

      if (hasOriginSearch) {
        const b = boundingBox(oLat, oLng, oRadius);
        filter.originLat = { $gte: b.latMin, $lte: b.latMax };
        filter.originLng = { $gte: b.lngMin, $lte: b.lngMax };
      }
      if (hasDestSearch) {
        const b = boundingBox(dLat, dLng, dRadius);
        filter.destinationLat = { $gte: b.latMin, $lte: b.latMax };
        filter.destinationLng = { $gte: b.lngMin, $lte: b.lngMax };
      }

      // --- Sorting ---
      const sortCriteria = {};
      if (sortBy) sortCriteria[sortBy] = sortOrder === "desc" ? -1 : 1;
      else sortCriteria.createdAt = -1;

      let loads = await Load.find(filter).sort(sortCriteria).lean();

      // Profit estimate: carrier managers only (drivers never see company margin), and the
      // COMPANY OWNER's cost-per-mile, loaded once per request.
      let costPerMileCents = null;
      const wantsEconomics = req.user.role === "carrier" && req.user.companyRole !== "driver";
      if (wantsEconomics) {
        const owner = await User.findById(companyId).select("preferences.costPerMileCents").lean();
        costPerMileCents = owner?.preferences?.costPerMileCents ?? null;
      }

      // Refine the bounding box to the true radius and annotate each load with
      // trip miles, rate-per-mile, and (when an origin is given) deadhead miles.
      loads = loads
        .map((l) => {
          const hasO = Number.isFinite(l.originLat) && Number.isFinite(l.originLng);

          let deadheadMiles = null;
          if (hasOriginSearch && hasO) {
            deadheadMiles = round(haversineMiles(oLat, oLng, l.originLat, l.originLng), 0);
          }
          return annotateTrip(l, deadheadMiles, wantsEconomics, costPerMileCents);
        })
        // Enforce the exact circle (bounding box is a superset).
        .filter((l) => {
          if (hasOriginSearch) {
            if (l.deadheadMiles == null || l.deadheadMiles > oRadius) return false;
          }
          if (hasDestSearch) {
            if (!Number.isFinite(l.destinationLat) || !Number.isFinite(l.destinationLng)) return false;
            if (haversineMiles(dLat, dLng, l.destinationLat, l.destinationLng) > dRadius) return false;
          }
          return true;
        });

      // When searching by origin, closest deadhead first is the most useful order.
      if (hasOriginSearch) {
        loads.sort((a, b) => (a.deadheadMiles ?? Infinity) - (b.deadheadMiles ?? Infinity));
      }

      res.json(loads);
    } catch (err) {
      console.error("Error fetching loads:", err);
      res.status(500).json({ error: "Server error fetching loads" });
    }
  });
  

  // GET /api/loads/open - All open loads (not yet assigned)
  router.get("/open", auth, async (req, res) => {
    try {
      // Only show open, unassigned loads
      const companyId = req.user.companyOwnerId || req.user.userId;
      let openFilter;
      if (req.user.role === "carrier") openFilter = { $or: await carrierOpenVisibleConditions(companyId) };
      else if (req.user.role === "admin") openFilter = { status: "open" };
      else openFilter = { status: "open", postedBy: companyId }; // shippers: only their own postings
      const openLoads = await Load.find(openFilter).where({ assignedTruckId: null });
      res.json(openLoads);
    } catch (err) {
      console.error("Error fetching open loads:", err);
      res.status(500).json({ error: "Server error fetching open loads" });
    }
  });


  // ----------------------------------------
  // GET /api/loads/accepted (Paginated)
  // ----------------------------------------
  router.get("/accepted", auth, async (req, res) => {
    try {
      if (req.user.role !== "carrier") {
        return res
          .status(403)
          .json({ error: "Only carriers can view accepted loads" });
      }

      const { page = 1, limit = 10 } = req.query;
      const skip = (parseInt(page) - 1) * parseInt(limit);

      const scopeId = req.user.companyOwnerId || req.user.userId;
      const acceptedLoads = await Load.find({ acceptedBy: scopeId })
        .skip(skip)
        .limit(parseInt(limit));

      const totalCount = await Load.countDocuments({
        acceptedBy: scopeId,
      });

      res.json({
        loads: acceptedLoads,
        totalPages: Math.ceil(totalCount / limit),
        currentPage: parseInt(page),
      });
    } catch (err) {
      console.error("Error fetching accepted loads:", err);
      res.status(500).json({ error: "Server error" });
    }
  });

  // ----------------------------------------
  // GET /api/loads/posted - For Shippers
  // ----------------------------------------
  router.get("/posted", auth, async (req, res) => {
    try {
      if (req.user.role !== "shipper") {
        return res
          .status(403)
          .json({ error: "Only shippers can view their posted loads" });
      }

      const { status, sortBy, sortOrder } = req.query;

      // Company-scoped: shipper sub-accounts see the company's posted loads.
      let filters = { postedBy: req.user.companyOwnerId || req.user.userId };
      if (status) filters.status = status;

      const sortOptions = {};
      if (sortBy) sortOptions[sortBy] = sortOrder === "desc" ? -1 : 1;

      const loads = await Load.find(filters).sort(sortOptions);
      res.json(loads);
    } catch (err) {
      console.error("Error fetching posted loads:", err);
      res.status(500).json({ error: "Server error" });
    }
  });

  // ----------------------------------------
  // GET /api/loads/recommended — ranked open loads for the requesting carrier
  // ----------------------------------------
  router.get('/recommended', auth, async (req, res) => {
    try {
      if (req.user.role !== 'carrier') {
        return res.status(403).json({ error: 'Only carriers can view recommended loads' });
      }
      const { findMatchesForCarrier } = require('../../services/matchingService');
      const limit = Math.min(parseInt(req.query.limit) || 20, 50);
      // Match against the company's preferences (which live on the owner account).
      const matches = await findMatchesForCarrier(req.user.companyOwnerId || req.user.userId, limit);
      res.json(matches); // [{load, score}]
    } catch (err) {
      console.error('Error fetching recommended loads:', err);
      res.status(500).json({ error: 'Server error' });
    }
  });

  // ----------------------------------------
  // GET /api/loads/my-loads - All loads accepted by this carrier
  // ----------------------------------------
  router.get("/my-loads", auth, async (req, res) => {
    try {
      if (req.user.role !== "carrier") {
        return res
          .status(403)
          .json({ error: "Only carriers can view this data" });
      }

      // Company-scoped: a dispatcher/driver sub-account sees the company's loads.
      const companyId = req.user.companyOwnerId || req.user.userId;
      const filter = { acceptedBy: companyId };
      // A driver login sees the loads assigned to it, plus loads nobody has been assigned to yet
      // (a small company that never assigns drivers keeps working). A driver that is not on the
      // roster sees the company's loads, as before.
      if (req.user.companyRole === 'driver') {
        const owner = await User.findById(companyId).select('drivers').lean();
        const me = await require('../../services/driverLink').rosterDriverForLogin(owner, req.user.userId);
        if (me) filter.assignedDriverId = { $in: [me.driverId, null] };
      }
      const loads = await Load.find(filter);
      res.json(loads);
    } catch (err) {
      console.error("Error fetching carrier loads:", err);
      res.status(500).json({ error: "Server error" });
    }
  });

  // For shippers to view their own loads
  router.get("/shipper-my-loads", auth, async (req, res) => {
    try {
      if (req.user.role !== "shipper") {
        return res
          .status(403)
          .json({ error: "Only shippers can view this data" });
      }

      // If your Load model stores a reference to shipper by userId:
      // Load has no `shipperId` field — the owner is `postedBy`. Company-scoped so a
      // shipper sub-account sees the company's loads. (This endpoint backs the
      // shipper Documents page, which was permanently empty due to the bad field.)
      const loads = await Load.find({ postedBy: req.user.companyOwnerId || req.user.userId });
      res.json(loads);
    } catch (err) {
      console.error("Error fetching shipper loads:", err);
      res.status(500).json({ error: "Server error" });
    }
  });
};

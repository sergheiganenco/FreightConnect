// One load: its details, live tracking and route.
const auth = require('../../middlewares/authMiddleware');
const Load = require('../../models/Load');
const axios = require('axios');
const User = require('../../models/User');
const { fetchOrsRoute, plausibleMiles } = require('../../services/routingService');

module.exports = (router, shared) => {
  const { isLoadParty, browseDenial, annotateTrip } = shared;

  router.get("/:id", auth, async (req, res) => {
    try {
      const load = await Load.findById(req.params.id);
      if (!load) return res.status(404).json({ error: "Load not found" });
      // A party can always see their load; carriers can browse OPEN loads. Non-open
      // loads you aren't party to (private/accepted/in-transit) are not readable.
      const denied = await browseDenial(load, req);
      if (denied) return res.status(denied.status).json({ error: denied.error });
      if (req.user.role === "carrier") {
        // Same annotations as the board list (optional ?deadheadMiles= from the caller's context).
        const dh = req.query.deadheadMiles === undefined ? NaN : Number(req.query.deadheadMiles);
        const wantsEconomics = req.user.companyRole !== "driver";
        const owner = wantsEconomics
          ? await User.findById(req.user.companyOwnerId || req.user.userId).select("preferences.costPerMileCents").lean()
          : null;
        return res.json(annotateTrip(load.toObject(), Number.isFinite(dh) && dh >= 0 ? dh : null, wantsEconomics, owner?.preferences?.costPerMileCents ?? null));
      }
      res.json(load);
    } catch (err) {
      res.status(500).json({ error: "Server error fetching load by ID" });
    }
  });
  // ----------------------------------------
  // GET /api/loads/:id/tracking

  router.get("/:id/tracking", auth, async (req, res) => {
    try {
      const load = await Load.findById(req.params.id);
      if (!load) {
        console.error("Load not found");
        return res.status(404).json({ error: "Load not found" });
      }

      // Live position is sensitive — only the shipper, the accepting carrier, or an admin.
      if (!isLoadParty(load, req)) return res.status(403).json({ error: "Forbidden" });

      if (!load.acceptedBy) {
        console.error("Load not accepted by a carrier");
        return res.status(400).json({ error: "Load not accepted yet" });
      }
  
      // Find the carrier
      const carrier = await User.findById(load.acceptedBy);
      if (!carrier || !carrier.location) {
        console.error("Carrier location not found in DB");
        return res.status(404).json({ error: "Carrier location not available" });
      }
  
      // Check destination coords
      if (!load.destinationLat || !load.destinationLng) {
        console.error("Load missing destination coords");
        return res.status(400).json({ error: "Load destination coords not set" });
      }
  
      // Build ORS request
      const url = `https://api.openrouteservice.org/v2/directions/driving-hgv?api_key=${process.env.ORS_API_KEY}&start=${carrier.location.longitude},${carrier.location.latitude}&end=${load.destinationLng},${load.destinationLat}`;

  
      const orsResponse = await axios.get(url);
      if (!orsResponse.data || !orsResponse.data.features) {
        return res.status(400).json({ error: "No valid route found" });
      }
  
      // Transform [lng, lat] => [lat, lng]
      const routeCoords = orsResponse.data.features[0].geometry.coordinates;
      const leafletCoords = routeCoords.map(([lng, lat]) => [lat, lng]);
  
      res.json({
        carrierLocation: carrier.location,  // e.g. { latitude, longitude }
        route: leafletCoords,
      });
    } catch (err) {
      console.error("Error fetching tracking data:", err);
      res.status(500).json({ error: "Failed to fetch tracking data" });
    }
  });
  

  

  // ----------------------------------------
  // GET /api/loads/:id/route
  // (Origin->Destination route from the load's lat/lng)
  // ----------------------------------------
  router.get("/:id/route", auth, async (req, res) => {
    try {
      const load = await Load.findById(req.params.id);
      if (!load) return res.status(404).json({ error: "Load not found." });
      const denied = await browseDenial(load, req);
      if (denied) return res.status(denied.status).json({ error: denied.error });

      if (!load.originLat || !load.originLng || !load.destinationLat || !load.destinationLng) {
        return res.status(400).json({
          error: "Load is missing required location coordinates.",
        });
      }

      if (!process.env.ORS_API_KEY) {
        return res
          .status(500)
          .json({ error: "ORS_API_KEY is not set on the server" });
      }

      const r = await fetchOrsRoute(load.originLat, load.originLng, load.destinationLat, load.destinationLng);
      if (!r) return res.status(400).json({ error: "No valid route found." });

      const stored = plausibleMiles(r.meters, load.originLat, load.originLng, load.destinationLat, load.destinationLng);
      // Heal old loads: persist the road miles (not for multi-stop: route ignores stops).
      if (load.distanceMiles == null && stored != null && !(load.stops && load.stops.length)) {
        await Load.updateOne({ _id: load._id, distanceMiles: null }, { $set: { distanceMiles: stored, distanceSource: 'ors' } });
      }

      res.json({
        route: r.coordinates,
        // Prefer the stored figure so card and modal agree.
        distance: (load.distanceMiles ?? (stored ?? r.meters / 1609.344)).toFixed(2),
        estimatedTime: (r.seconds / 3600).toFixed(2),
      });
    } catch (err) {
      console.error("❌ Error fetching route:", err);
      res.status(500).json({ error: "Failed to fetch route." });
    }
  });
};

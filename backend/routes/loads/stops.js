// Extra stops on a multi-stop load.
const fetch = require('node-fetch');
const auth = require('../../middlewares/authMiddleware');
const Load = require('../../models/Load');
const { loadDistanceFields } = require('../../services/routingService');
const { voidBidsAfterChange } = require('../../services/loadPostingService');
const { versionIs } = require('../../services/bookingGuard');

module.exports = (router, shared) => {
  const { io, browseDenial } = shared;

  // ── Multi-Stop Endpoints ────────────────────────────────────────────────────

  // GET /api/loads/:id/stops
  router.get('/:id/stops', auth, async (req, res) => {
    try {
      const load = await Load.findById(req.params.id).select('stops origin destination status postedBy acceptedBy loadVisibility tender createdAt');
      if (!load) return res.status(404).json({ error: 'Load not found' });
      // Stops carry facility contact details — gate the same way as the load itself.
      const denied = await browseDenial(load, req);
      if (denied) return res.status(denied.status).json({ error: denied.error });
      // postedBy / acceptedBy travel with the stops so the dock-detail filter (middlewares/redactLoadSecrets) can tell a party from a browser.
      res.json({ stops: load.stops || [], origin: load.origin, destination: load.destination, postedBy: load.postedBy, acceptedBy: load.acceptedBy });
    } catch (err) {
      res.status(500).json({ error: 'Server error fetching stops' });
    }
  });

  // PUT /api/loads/:id/stops — shipper replaces stops array (only allowed before accepted)
  router.put('/:id/stops', auth, async (req, res) => {
    try {
      if (req.user.role !== 'shipper') {
        return res.status(403).json({ error: 'Only shippers can update stops' });
      }
      const load = await Load.findById(req.params.id);
      if (!load) return res.status(404).json({ error: 'Load not found' });
      if (String(load.postedBy) !== (req.user.companyOwnerId || req.user.userId)) {
        return res.status(403).json({ error: 'Not your load' });
      }
      if (load.status !== 'open') {
        return res.status(400).json({ error: 'Stops can only be edited while the load is open' });
      }

      const { stops } = req.body;
      if (!Array.isArray(stops)) return res.status(400).json({ error: 'stops must be an array' });

      // Geocode any stops missing coordinates
      const fetchCoords = async (addr) => {
        try {
          const resp = await fetch(`https://nominatim.openstreetmap.org/search?format=json&q=${encodeURIComponent(addr)}`);
          const data = await resp.json();
          if (data.length) return { lat: parseFloat(data[0].lat), lng: parseFloat(data[0].lon) };
        } catch (_) {}
        return { lat: null, lng: null };
      };

      const enriched = await Promise.all(stops.map(async (s, i) => {
        const coords = (s.lat && s.lng) ? { lat: s.lat, lng: s.lng } : await fetchCoords(s.address);
        return {
          sequence: s.sequence ?? i + 1,
          type: s.type,
          address: s.address,
          lat: coords.lat,
          lng: coords.lng,
          timeWindow: s.timeWindow || {},
          contactName: s.contactName || undefined,
          contactPhone: s.contactPhone || undefined,
          notes: s.notes || undefined,
          status: 'pending',
        };
      }));

      load.stops = enriched;
      // Stored O->D road miles would silently exclude stops.
      const dist = enriched.length ? { distanceMiles: null, distanceSource: null } : await loadDistanceFields(load);
      // Conditional write (still open, still the terms we read); new stops are new terms: version bump + open bids withdrawn.
      const saved = await Load.findOneAndUpdate(
        { _id: load._id, postedBy: load.postedBy, status: 'open', termsVersion: versionIs(load.termsVersion || 1) },
        { $set: { stops: enriched, ...dist, termsVersion: (load.termsVersion || 1) + 1 } },
        { new: true, runValidators: true }
      );
      if (!saved) return res.status(409).json({ error: 'This load was just changed or booked. Reload it and try again.' });
      await voidBidsAfterChange(saved);
      res.json({ stops: saved.stops });
    } catch (err) {
      console.error('Error updating stops:', err);
      res.status(500).json({ error: 'Server error updating stops' });
    }
  });

  // PUT /api/loads/:id/stops/:stopIndex/status — carrier updates a stop status
  router.put('/:id/stops/:stopIndex/status', auth, async (req, res) => {
    try {
      if (req.user.role !== 'carrier') {
        return res.status(403).json({ error: 'Only carriers can update stop status' });
      }
      const load = await Load.findById(req.params.id);
      if (!load) return res.status(404).json({ error: 'Load not found' });
      if (String(load.acceptedBy) !== (req.user.companyOwnerId || req.user.userId)) {
        return res.status(403).json({ error: 'Not your load' });
      }

      const idx = parseInt(req.params.stopIndex, 10);
      if (isNaN(idx) || idx < 0 || idx >= load.stops.length) {
        return res.status(400).json({ error: 'Invalid stop index' });
      }

      const { status } = req.body;
      const allowed = ['arrived', 'departed', 'skipped'];
      if (!allowed.includes(status)) {
        return res.status(400).json({ error: `Status must be one of: ${allowed.join(', ')}` });
      }

      const stop = load.stops[idx];
      stop.status = status;
      if (status === 'arrived') stop.arrivedAt = new Date();
      if (status === 'departed') stop.departedAt = new Date();
      load.markModified('stops');
      await load.save();

      // Emit real-time update
      try {
        io.to(`user_${load.postedBy}`).emit('stop:statusUpdated', {
          loadId: load._id,
          stopIndex: idx,
          status,
          address: stop.address,
        });
      } catch (_) {}

      res.json({ stop: load.stops[idx] });
    } catch (err) {
      console.error('Error updating stop status:', err);
      res.status(500).json({ error: 'Server error updating stop status' });
    }
  });
};

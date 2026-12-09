// A shipper posts a load and edits it while it is still open.
const { body, param } = require('express-validator');
const auth = require('../../middlewares/authMiddleware');
const validate = require('../../middlewares/validate');
const { createPostedLoad, updatePostedLoad } = require('../../services/loadPostingService');

module.exports = (router, shared) => {
  const { io, companyOf } = shared;

  // POST /api/loads - Create a New Load
  // ----------------------------------------
  const createLoadValidation = [
    // isString() first: trim() would otherwise turn an object into "[object Object]" and let an array through.
    body("title").isString().withMessage("Title must be text").trim().notEmpty().withMessage("Title is required"),
    body("origin").isString().withMessage("Origin must be text").trim().notEmpty().withMessage("Origin is required"),
    body("destination").isString().withMessage("Destination must be text").trim().notEmpty().withMessage("Destination is required"),
    body("rate")
      .isFloat({ gt: 0 })
      .withMessage("Rate must be a positive number"),
    body("equipmentType")
      .isString().withMessage("Equipment type must be text")
      .trim()
      .notEmpty()
      .withMessage("Equipment type is required"),
    body("requirePickupVerification").optional().isBoolean().withMessage("requirePickupVerification must be a boolean"),
    body("requirePickupPhotos").optional().isBoolean().withMessage("requirePickupPhotos must be a boolean"),
    body("requireDeliveryPhotos").optional().isBoolean().withMessage("requireDeliveryPhotos must be a boolean"),
  ];

  router.post('/', auth, createLoadValidation, validate, async (req, res) => {
    try {
      // Verification lives on the company owner, so a shipper sub-account is checked against the company.
      const companyId = req.user.companyOwnerId || req.user.userId;
      if (req.user.role !== 'shipper') {
        return res.status(403).json({ error: 'Only shippers can post loads.' });
      }

      const {
        title,
        origin,
        destination,
        rate,
        equipmentType,

        // Time windows from the front-end form
        pickupWindowStart,
        pickupWindowEnd,
        deliveryWindowStart,
        deliveryWindowEnd,

        // Additional form fields
        commodityType,
        commodityCategory,
        weight,

        // Reefer / temperature control
        temperatureMin,
        temperatureMax,
        temperatureUnit,
        reeferNotes,

        // Hazmat details
        hazmatClass,
        hazmatPackingGroup,
        dangerousGoodsUN,
        hazardousMaterial,

        // Enterprise / extended fields
        specialHandling,
        accessorials,
        insuranceRequired,
        cargoValue,
        paymentTerms,
        currency,
        loadVisibility,
        allowCarrierBidding,
        expirationDateTime,
        notes,
        specialInstructions,
        carrierInstructions,
        documentsRequired,

        // Load dimensions
        loadLength,
        loadWidth,
        loadHeight,

        // Reference numbers
        poNumber,
        shipperReferenceNumber,
        consigneeReference,

        // Facility details
        pickupFacilityName,
        pickupAddress,
        pickupContactName,
        pickupContactPhone,
        deliveryFacilityName,
        deliveryAddress,
        deliveryContactName,
        deliveryContactPhone,

        // Overweight acknowledgment
        overweightAcknowledged,
        overweightPermitNumber,

        // Multi-stop
        stops: rawStops,

        // Pickup handshake (anti-impersonation) — optional opt-in
        requirePickupVerification,
        requirePickupPhotos,
        requireDeliveryPhotos,
      } = req.body;

      // ---------- build & save ---------
      // Structured fields (stops, option lists) arrive as JSON strings when the form is sent as multipart FormData.
      // Parse them here; malformed JSON is a 400, not a silently dropped field.
      const parseArr = (v, name) => {
        if (Array.isArray(v)) return v;
        if (typeof v === 'string' && v.startsWith('[')) {
          try { return JSON.parse(v); } catch { throw Object.assign(new Error(`${name} is not valid JSON.`), { badRequest: true }); }
        }
        return undefined;
      };
      let stopsList, specialHandlingList, accessorialsList, documentsRequiredList;
      try {
        stopsList = parseArr(rawStops, 'stops');
        specialHandlingList = parseArr(specialHandling, 'specialHandling');
        accessorialsList = parseArr(accessorials, 'accessorials');
        documentsRequiredList = parseArr(documentsRequired, 'documentsRequired');
      } catch (e) {
        if (e.badRequest) return res.status(400).json({ error: e.message });
        throw e;
      }

      const text = (v) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
      const isHazmat = hazardousMaterial === true || hazardousMaterial === 'true';
      // A hazmat shipping paper is not legal without the proper shipping name and a 24-hour emergency number,
      // and the bill of lading is printed from this load. Asked for here, at posting, not at the dock.
      if (isHazmat && (!text(req.body.hazmatShippingName) || !text(req.body.hazmatEmergencyPhone) || !text(dangerousGoodsUN) || !text(hazmatClass))) {
        return res.status(400).json({ error: 'A hazardous load needs its UN number, hazard class, proper shipping name and a 24-hour emergency phone number.' });
      }
      let requiredEndorsementsList;
      try { requiredEndorsementsList = parseArr(req.body.requiredEndorsements, 'requiredEndorsements'); } catch (e) {
        if (e.badRequest) return res.status(400).json({ error: e.message });
        throw e;
      }

      const fields = {
        title,
        origin,
        originLat: req.body.originLat,
        originLng: req.body.originLng,
        destination,
        destinationLat: req.body.destinationLat,
        destinationLng: req.body.destinationLng,
        rate,
        equipmentType,
        commodityType: commodityType || undefined,
        commodityCategory: commodityCategory || undefined,
        loadWeight: weight ? Number(weight) : undefined,
        specialInstructions: specialInstructions || undefined,

        // Time windows (the form sends datetime-local, so no zone is required; parsed by the posting service)
        pickupTimeWindow: pickupWindowStart ? { start: pickupWindowStart, end: pickupWindowEnd } : undefined,
        deliveryTimeWindow: deliveryWindowStart ? { start: deliveryWindowStart, end: deliveryWindowEnd } : undefined,

        // Dimensions
        loadDimensions: (loadLength || loadWidth || loadHeight) ? {
          length: loadLength ? Number(loadLength) : undefined,
          width: loadWidth ? Number(loadWidth) : undefined,
          height: loadHeight ? Number(loadHeight) : undefined,
        } : undefined,

        // Hazmat
        hazardousMaterial: hazardousMaterial === true || hazardousMaterial === 'true',
        hazmatClass: (hazardousMaterial === true || hazardousMaterial === 'true') ? hazmatClass : undefined,
        hazmatPackingGroup: (hazardousMaterial === true || hazardousMaterial === 'true') ? hazmatPackingGroup : undefined,
        dangerousGoodsUN: (hazardousMaterial === true || hazardousMaterial === 'true') ? dangerousGoodsUN : undefined,
        hazmatShippingName: isHazmat ? text(req.body.hazmatShippingName) : undefined,
        hazmatEmergencyPhone: isHazmat ? text(req.body.hazmatEmergencyPhone) : undefined,

        // What is handed over, and the dock details the driver needs
        pieceCount: req.body.pieceCount !== undefined && req.body.pieceCount !== '' ? Number(req.body.pieceCount) : undefined,
        packageType: text(req.body.packageType),
        pickupNumber: text(req.body.pickupNumber),
        pickupHours: text(req.body.pickupHours),
        deliveryHours: text(req.body.deliveryHours),
        deliveryContactEmail: text(req.body.deliveryContactEmail),
        equipmentSubtype: text(req.body.equipmentSubtype),
        requiredEndorsements: requiredEndorsementsList,
        termsAcceptedAt: req.body.termsAccepted === true || req.body.termsAccepted === 'true' ? new Date() : undefined,

        // Enterprise fields
        specialHandling: specialHandlingList,
        accessorials: accessorialsList,
        insuranceRequired: insuranceRequired ? Number(insuranceRequired) : undefined,
        cargoValue: cargoValue ? Number(cargoValue) : undefined,
        paymentTerms: paymentTerms || undefined,
        currency: currency || 'USD',
        loadVisibility: loadVisibility || 'public',
        allowCarrierBidding: allowCarrierBidding !== false && allowCarrierBidding !== 'false',
        expirationDateTime: expirationDateTime ? new Date(expirationDateTime) : undefined,
        notes: notes || undefined,
        carrierInstructions: carrierInstructions || undefined,
        documentsRequired: documentsRequiredList,

        // Reference numbers
        poNumber: poNumber || undefined,
        shipperReferenceNumber: shipperReferenceNumber || undefined,
        consigneeReference: consigneeReference || undefined,

        // Facility details
        pickupFacilityName: pickupFacilityName || undefined,
        pickupAddress: pickupAddress || undefined,
        pickupContactName: pickupContactName || undefined,
        pickupContactPhone: pickupContactPhone || undefined,
        deliveryFacilityName: deliveryFacilityName || undefined,
        deliveryAddress: deliveryAddress || undefined,
        deliveryContactName: deliveryContactName || undefined,
        deliveryContactPhone: deliveryContactPhone || undefined,

        // Overweight acknowledgment
        overweightAcknowledged: overweightAcknowledged === true || overweightAcknowledged === 'true',
        overweightPermitNumber: overweightPermitNumber || undefined,

        pickupVerification: { required: requirePickupVerification === true || requirePickupVerification === 'true' },
        evidenceRequired: {
          pickup: requirePickupPhotos === true || requirePickupPhotos === 'true',
          delivery: requireDeliveryPhotos === true || requireDeliveryPhotos === 'true',
        },

        // Reefer settings (convert F→C if needed)
        reefer: equipmentType === 'Reefer'
          ? {
              enabled: true,
              targetMinC: temperatureMin !== '' && temperatureMin != null && !isNaN(parseFloat(temperatureMin))
                ? (temperatureUnit === 'F' ? Math.round((parseFloat(temperatureMin) - 32) * 5 / 9 * 10) / 10 : parseFloat(temperatureMin))
                : undefined,
              targetMaxC: temperatureMax !== '' && temperatureMax != null && !isNaN(parseFloat(temperatureMax))
                ? (temperatureUnit === 'F' ? Math.round((parseFloat(temperatureMax) - 32) * 5 / 9 * 10) / 10 : parseFloat(temperatureMax))
                : undefined,
              alertOnDeviation: true,
              notes: reeferNotes || undefined,
            }
          : undefined,
      };

      if (Array.isArray(stopsList) && stopsList.length > 0) {
        // slice: one past the service's 20-stop cap is enough for it to refuse an oversized list; null entries become empty stops.
        fields.stops = stopsList.slice(0, 21).map((s, i) => (s = s || {}, {
          sequence: s.sequence ?? i + 1,
          type: s.type || 'delivery',
          address: s.address,
          timeWindow: s.timeWindow || {},
          contactName: s.contactName || undefined,
          contactPhone: s.contactPhone || undefined,
          notes: s.notes || undefined,
          status: 'pending',
        }));
      }

      // gate -> validation -> geocode -> distance -> create -> notifications: shared with EDI, bulk and email import
      // tender: offer the load to the shipper's network one carrier at a time (services/tenderService) instead of posting it.
      const r = await createPostedLoad({ shipperCompanyId: companyId, fields, io, options: req.body.tender != null ? { tender: req.body.tender } : {} });
      if (!r.load) return res.status(r.status).json({ error: r.error, ...r.extra });
      res.status(201).json(r.needsLocation ? { ...r.load.toObject(), needsLocation: true } : r.load);
    } catch (err) {
      console.error('Error saving load:', err);
      res.status(500).json({ error: 'Failed to post load.' });
    }
  });

  // ----------------------------------------
  // PUT /api/loads/:id — the posting shipper company edits its OPEN load (JSON body, partial: only the fields sent change).
  // Same gate/bounds/windows/geocode as posting; a material change bumps termsVersion and voids open bids (see updatePostedLoad).
  // ----------------------------------------
  router.put('/:id', auth, param('id').isMongoId(), validate, async (req, res) => {
    try {
      if (req.user.role !== 'shipper') return res.status(403).json({ error: 'Only shippers can edit loads.' });
      const r = await updatePostedLoad({ loadId: req.params.id, shipperCompanyId: companyOf(req), fields: req.body, io, actor: req.user });
      if (!r.load) return res.status(r.status).json({ error: r.error, ...r.extra });
      const { load, ...flags } = r;
      res.json({ ...load.toObject(), needsLocation: flags.needsLocation || undefined, materialChange: flags.materialChange, voidedBids: flags.voidedBids });
    } catch (err) {
      console.error('[PUT /loads/:id] failed:', err.message);
      res.status(500).json({ error: 'Server error' });
    }
  });
};

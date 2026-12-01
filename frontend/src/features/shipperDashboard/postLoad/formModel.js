// The post-a-load form: its empty state, its limits, and the conversion to and from the saved load.
import { INSURANCE_LEVELS } from '../../../data/freightOptions';

export const initialLoad = {
  // Core required
  title: "",
  commodityType: "",
  commodityCategory: "",
  weight: "",
  equipmentType: "",
  equipmentSubtype: "",
  requiredEndorsements: [],
  origin: "",
  pickupWindowStart: "",
  pickupWindowEnd: "",
  destination: "",
  deliveryFacilityName: "",
  deliveryAddress: "",
  deliveryContactName: "",
  deliveryContactPhone: "",
  deliveryWindowStart: "",
  deliveryWindowEnd: "",
  rate: "",
  currency: "USD",
  paymentTerms: "",
  termsAccepted: false,
  // Core optional
  specialInstructions: "",
  notes: "",
  loadVisibility: "public",
  expirationDateTime: "",
  allowCarrierBidding: true,
  // Attachments
  cargoPhotos: [],
  rateConfirmationUpload: [],
  customsDocsUpload: [],
  // Advanced / enterprise (optional)
  pickupFacilityName: "",
  pickupAddress: "",
  pickupContactName: "",
  pickupContactPhone: "",
  poNumber: "",
  shipperReferenceNumber: "",
  consigneeReference: "",
  cargoValue: "",
  insuranceRequired: "",
  customInsuranceAmount: "",
  hazardousMaterial: false,
  hazmatClass: "",
  hazmatPackingGroup: "",
  dangerousGoodsUN: "",
  hazmatShippingName: "",
  hazmatEmergencyPhone: "",
  // Printed on the bill of lading / needed at the dock
  pieceCount: "",
  packageType: "",
  pickupNumber: "",
  pickupHours: "",
  deliveryHours: "",
  deliveryContactEmail: "",
  temperatureMin: "",
  temperatureMax: "",
  temperatureUnit: "F",
  specialHandling: [],
  accessorials: [],
  carrierInstructions: "",
  documentsRequired: [],
  // Load dimensions
  loadLength: "",
  loadWidth: "",
  loadHeight: "",
  // Overweight acknowledgment
  overweightAcknowledged: false,
  overweightPermitNumber: "",
  // Pickup handshake: dock must verify the driver's code before pickup
  requirePickupVerification: false,
  // Photo evidence the driver must add before pickup / delivery can be completed
  requirePickupPhotos: false,
  requireDeliveryPhotos: false,
};

// ── Edit mode helpers ──────────────────────────────────────────────────────
const pad2 = (n) => String(n).padStart(2, '0');
const toLocalInput = (iso) => {
  const d = iso ? new Date(iso) : null;
  if (!d || Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
};
const str = (v) => (v == null ? '' : String(v));
const INSURANCE_VALUES = INSURANCE_LEVELS.map((i) => i.value).filter((v) => v && v !== 'custom');

// A stored load -> the form's state (the inverse of formToApi).
export function loadToForm(l) {
  const ins = l.insuranceRequired == null ? '' : String(l.insuranceRequired);
  const customIns = ins && !INSURANCE_VALUES.includes(ins);
  const reefer = l.reefer || {};
  const d = l.loadDimensions || {};
  const form = {
    ...initialLoad,
    title: str(l.title), commodityType: str(l.commodityType), commodityCategory: str(l.commodityCategory),
    weight: str(l.loadWeight), equipmentType: str(l.equipmentType),
    origin: str(l.origin), destination: str(l.destination),
    pickupWindowStart: toLocalInput(l.pickupTimeWindow?.start), pickupWindowEnd: toLocalInput(l.pickupTimeWindow?.end),
    deliveryWindowStart: toLocalInput(l.deliveryTimeWindow?.start), deliveryWindowEnd: toLocalInput(l.deliveryTimeWindow?.end),
    deliveryFacilityName: str(l.deliveryFacilityName), deliveryAddress: str(l.deliveryAddress),
    deliveryContactName: str(l.deliveryContactName), deliveryContactPhone: str(l.deliveryContactPhone),
    pickupFacilityName: str(l.pickupFacilityName), pickupAddress: str(l.pickupAddress),
    pickupContactName: str(l.pickupContactName), pickupContactPhone: str(l.pickupContactPhone),
    rate: str(l.rate), currency: l.currency || 'USD', paymentTerms: str(l.paymentTerms),
    termsAccepted: true, // agreed when the load was posted
    specialInstructions: str(l.specialInstructions), notes: str(l.notes), carrierInstructions: str(l.carrierInstructions),
    loadVisibility: l.loadVisibility || 'public', expirationDateTime: toLocalInput(l.expirationDateTime),
    allowCarrierBidding: l.allowCarrierBidding !== false,
    poNumber: str(l.poNumber), shipperReferenceNumber: str(l.shipperReferenceNumber), consigneeReference: str(l.consigneeReference),
    cargoValue: str(l.cargoValue),
    insuranceRequired: customIns ? 'custom' : ins, customInsuranceAmount: customIns ? ins : '',
    hazardousMaterial: l.hazardousMaterial === true,
    hazmatClass: str(l.hazmatClass), hazmatPackingGroup: str(l.hazmatPackingGroup), dangerousGoodsUN: str(l.dangerousGoodsUN),
    hazmatShippingName: str(l.hazmatShippingName), hazmatEmergencyPhone: str(l.hazmatEmergencyPhone),
    pieceCount: str(l.pieceCount), packageType: str(l.packageType), pickupNumber: str(l.pickupNumber),
    pickupHours: str(l.pickupHours), deliveryHours: str(l.deliveryHours), deliveryContactEmail: str(l.deliveryContactEmail),
    equipmentSubtype: str(l.equipmentSubtype), requiredEndorsements: l.requiredEndorsements || [],
    temperatureMin: str(reefer.targetMinC), temperatureMax: str(reefer.targetMaxC), temperatureUnit: 'C', // stored in Celsius
    specialHandling: l.specialHandling || [], accessorials: l.accessorials || [], documentsRequired: l.documentsRequired || [],
    loadLength: str(d.length), loadWidth: str(d.width), loadHeight: str(d.height),
    overweightAcknowledged: l.overweightAcknowledged === true, overweightPermitNumber: str(l.overweightPermitNumber),
    requirePickupVerification: l.pickupVerification?.required === true,
    requirePickupPhotos: l.evidenceRequired?.pickup === true, requireDeliveryPhotos: l.evidenceRequired?.delivery === true,
  };
  const stops = (l.stops || []).map((s, i) => ({
    sequence: s.sequence ?? i + 1, type: s.type || 'delivery', address: str(s.address),
    timeWindowStart: toLocalInput(s.timeWindow?.start), timeWindowEnd: toLocalInput(s.timeWindow?.end),
    contactName: str(s.contactName), contactPhone: str(s.contactPhone), notes: str(s.notes),
  }));
  return { form, stops };
}

// The form's state -> the body PUT /loads/:id takes (schema field names; '' / null clear an optional field).
export function formToApi(f, stops, reeferBase) {
  const num = (v) => (v === '' || v == null ? null : Number(v));
  const txt = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const iso = (v) => { const d = new Date(v); return Number.isNaN(d.getTime()) ? null : d.toISOString(); };
  const win = (s, e) => (s ? { start: iso(s), end: e ? iso(e) : undefined } : null);
  const toC = (v) => {
    if (v === '' || v == null || Number.isNaN(parseFloat(v))) return undefined;
    return f.temperatureUnit === 'F' ? Math.round(((parseFloat(v) - 32) * 5) / 9 * 10) / 10 : parseFloat(v);
  };
  const hazmat = f.hazardousMaterial === true;
  const insurance = f.insuranceRequired === 'custom' ? f.customInsuranceAmount : f.insuranceRequired;
  const dims = { length: num(f.loadLength), width: num(f.loadWidth), height: num(f.loadHeight) };
  return {
    title: txt(f.title), origin: txt(f.origin), destination: txt(f.destination), rate: num(f.rate), equipmentType: txt(f.equipmentType),
    commodityType: txt(f.commodityType), commodityCategory: txt(f.commodityCategory), loadWeight: num(f.weight),
    loadDimensions: dims.length == null && dims.width == null && dims.height == null ? null : dims,
    pickupTimeWindow: win(f.pickupWindowStart, f.pickupWindowEnd), deliveryTimeWindow: win(f.deliveryWindowStart, f.deliveryWindowEnd),
    hazardousMaterial: hazmat,
    hazmatClass: hazmat ? txt(f.hazmatClass) : null, hazmatPackingGroup: hazmat ? txt(f.hazmatPackingGroup) : null,
    dangerousGoodsUN: hazmat ? txt(f.dangerousGoodsUN) : null,
    hazmatShippingName: hazmat ? txt(f.hazmatShippingName) : null, hazmatEmergencyPhone: hazmat ? txt(f.hazmatEmergencyPhone) : null,
    pieceCount: num(f.pieceCount), packageType: txt(f.packageType), pickupNumber: txt(f.pickupNumber),
    pickupHours: txt(f.pickupHours), deliveryHours: txt(f.deliveryHours), deliveryContactEmail: txt(f.deliveryContactEmail),
    equipmentSubtype: txt(f.equipmentSubtype), requiredEndorsements: f.requiredEndorsements,
    reefer: f.equipmentType === 'Reefer' ? { ...reeferBase, enabled: true, targetMinC: toC(f.temperatureMin), targetMaxC: toC(f.temperatureMax), alertOnDeviation: true } : null,
    stops: stops.map((s, i) => ({
      sequence: i + 1, type: s.type, address: s.address,
      timeWindow: s.timeWindowStart ? { start: iso(s.timeWindowStart), end: s.timeWindowEnd ? iso(s.timeWindowEnd) : undefined } : undefined,
      contactName: txt(s.contactName) || undefined, contactPhone: txt(s.contactPhone) || undefined, notes: txt(s.notes) || undefined,
    })),
    specialInstructions: txt(f.specialInstructions), specialHandling: f.specialHandling, accessorials: f.accessorials,
    insuranceRequired: num(insurance), cargoValue: num(f.cargoValue), paymentTerms: txt(f.paymentTerms), currency: txt(f.currency),
    loadVisibility: f.loadVisibility, allowCarrierBidding: f.allowCarrierBidding === true,
    expirationDateTime: f.expirationDateTime ? iso(f.expirationDateTime) : null,
    notes: txt(f.notes), carrierInstructions: txt(f.carrierInstructions), documentsRequired: f.documentsRequired,
    poNumber: txt(f.poNumber), shipperReferenceNumber: txt(f.shipperReferenceNumber), consigneeReference: txt(f.consigneeReference),
    pickupFacilityName: txt(f.pickupFacilityName), pickupAddress: txt(f.pickupAddress), pickupContactName: txt(f.pickupContactName), pickupContactPhone: txt(f.pickupContactPhone),
    deliveryFacilityName: txt(f.deliveryFacilityName), deliveryAddress: txt(f.deliveryAddress), deliveryContactName: txt(f.deliveryContactName), deliveryContactPhone: txt(f.deliveryContactPhone),
    overweightAcknowledged: f.overweightAcknowledged === true, overweightPermitNumber: txt(f.overweightPermitNumber),
    pickupVerification: { required: f.requirePickupVerification === true },
    evidenceRequired: { pickup: f.requirePickupPhotos === true, delivery: f.requireDeliveryPhotos === true },
  };
}

// Only what the shipper changed is sent, so untouched fields (and their exact stored values) are never rewritten.
export const diffApi = (next, prev) => Object.fromEntries(Object.entries(next).filter(([k, v]) => JSON.stringify(v) !== JSON.stringify(prev[k])));

// Required to save an existing load: what the server requires (loads from EDI/import may lack the rest).
export const EDIT_REQUIRED = ['title', 'equipmentType', 'origin', 'destination', 'rate'];
export const REQUIRED_MSG = 'This field is required.';
export const OVERWEIGHT_MSG = 'Acknowledge the overweight permit requirement.';
export const FIELD_LABELS = {
  title: 'Title', commodityCategory: 'Commodity category', commodityType: 'Commodity type', weight: 'Weight',
  equipmentType: 'Equipment type', origin: 'Pickup city', pickupWindowStart: 'Pickup time', pickupWindowEnd: 'Pickup end',
  destination: 'Delivery city', deliveryWindowStart: 'Delivery time', deliveryWindowEnd: 'Delivery end', rate: 'Rate',
  currency: 'Currency', paymentTerms: 'Payment terms', termsAccepted: 'Terms', overweightAcknowledged: 'Overweight acknowledgement',
  hazmatClass: 'Hazard class', dangerousGoodsUN: 'UN number', hazmatShippingName: 'Proper shipping name',
  hazmatEmergencyPhone: 'Emergency phone', pieceCount: 'Pieces', deliveryContactEmail: 'Receiver email',
};
export const PACKAGE_TYPES = ['Pallets', 'Cartons', 'Crates', 'Drums', 'Bags', 'Bundles', 'Rolls', 'Totes', 'Pieces'];
export const HAZMAT_REQUIRED = ['hazmatClass', 'dangerousGoodsUN', 'hazmatShippingName', 'hazmatEmergencyPhone'];

export const EQUIPMENT_SUBTYPES = {
  Reefer:    [{ value: 'multi_temp', label: 'Multi-Temp' }, { value: 'frozen', label: 'Frozen' }, { value: 'produce', label: 'Produce' }],
  Flatbed:   [{ value: 'tarp', label: 'Tarp' }, { value: 'chains', label: 'Chains' }, { value: 'conestoga', label: 'Conestoga' }, { value: 'step_deck', label: 'Step Deck' }, { value: 'oversize', label: 'Oversize' }],
  'Dry Van': [{ value: 'power_only', label: 'Power Only' }, { value: 'drop_hook', label: 'Drop & Hook' }],
};
export const GENERIC_SUBTYPES = [{ value: 'standard', label: 'Standard' }, { value: 'expedited', label: 'Expedited' }, { value: 'team', label: 'Team' }];

export const REQUIRED_ENDORSEMENT_OPTIONS = [
  { value: 'hazmat',          label: 'Hazmat' },
  { value: 'tanker',          label: 'Tanker' },
  { value: 'doubles_triples', label: 'Doubles/Triples' },
];

// The longest value each field accepts.
export const LIMITS = {
  title: 100,
  weight: 8,
  specialInstructions: 300,
  notes: 500,
  pickupFacilityName: 80,
  pickupAddress: 100,
  pickupContactName: 60,
  pickupContactPhone: 30,
  deliveryFacilityName: 80,
  deliveryAddress: 100,
  deliveryContactName: 60,
  deliveryContactPhone: 30,
  poNumber: 40,
  shipperReferenceNumber: 40,
  consigneeReference: 40,
  cargoValue: 12,
  customInsuranceAmount: 12,
  dangerousGoodsUN: 20,
  hazmatShippingName: 120,
  hazmatEmergencyPhone: 30,
  pieceCount: 6,
  pickupNumber: 60,
  pickupHours: 120,
  deliveryHours: 120,
  deliveryContactEmail: 120,
  temperatureMin: 8,
  temperatureMax: 8,
  carrierInstructions: 300,
  loadLength: 6,
  loadWidth: 6,
  loadHeight: 6,
};

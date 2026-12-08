const GRAPHITE_FAMILY_SUV_IMAGE = '/demo/vehicles/graphite-family-suv.png';
const ELECTRIC_COUPE_SUV_IMAGE = '/demo/vehicles/electric-coupe-suv.png';
const COMPACT_HATCHBACK_IMAGE = '/demo/vehicles/compact-hatchback.jpg';

const accessoryCategoryImages: Record<string, string> = {
  EXTERIOR: '/demo/accessories/exterior.svg',
  INTERIOR: '/demo/accessories/interior.svg',
  ELECTRICAL: '/demo/accessories/electrical.svg',
  CAR_CARE: '/demo/accessories/car-care.svg',
  SAFETY_UTILITY: '/demo/accessories/safety-utility.svg',
};

/**
 * Local vehicle artwork used when a stock unit / catalog model has no uploaded photo.
 * Real, signed object-storage images always take precedence at the call site.
 */
export function fallbackVehicleImage(modelName: string) {
  const model = modelName.toLowerCase();
  if (
    model.includes('harrier') ||
    model.includes('safari') ||
    model.includes('demo suv') ||
    model.includes('scorpio') ||
    model.includes('fortuner') ||
    model.includes('creta') ||
    model.includes('xuv') ||
    model.includes('seltos')
  ) {
    return GRAPHITE_FAMILY_SUV_IMAGE;
  }
  if (
    model.includes('altroz') ||
    model.includes('tiago') ||
    model.includes('punch') ||
    model.includes('swift') ||
    model.includes('baleno') ||
    model.includes('i20') ||
    model.includes('glanza') ||
    model.includes('hatch')
  ) {
    return COMPACT_HATCHBACK_IMAGE;
  }

  return ELECTRIC_COUPE_SUV_IMAGE;
}

/** Studio category artwork used when an accessory item has no uploaded photo yet. */
export function fallbackAccessoryImage(category: string) {
  return accessoryCategoryImages[category.toUpperCase()] ?? '/demo/accessories/exterior.svg';
}

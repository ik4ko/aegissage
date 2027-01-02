import { LocationLandingPage } from '@/components/marketing/location-landing';
import { getLocationLanding } from '@/lib/locations';
import { gatedLocationMetadata } from '@/lib/seo-gate-pages';

const location = getLocationLanding('north-bergen')!;

export const metadata = gatedLocationMetadata('north-bergen');

export default function MedicareNorthBergenPage() {
  return <LocationLandingPage location={location} />;
}

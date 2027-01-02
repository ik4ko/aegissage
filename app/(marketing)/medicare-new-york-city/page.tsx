import { LocationLandingPage } from '@/components/marketing/location-landing';
import { getLocationLanding } from '@/lib/locations';
import { gatedLocationMetadata } from '@/lib/seo-gate-pages';

const location = getLocationLanding('new-york-city')!;

export const metadata = gatedLocationMetadata('new-york-city');

export default function MedicareNewYorkCityPage() {
  return <LocationLandingPage location={location} />;
}

import { LocationLandingPage } from '@/components/marketing/location-landing';
import { getLocationLanding } from '@/lib/locations';
import { gatedLocationMetadata } from '@/lib/seo-gate-pages';

const location = getLocationLanding('jersey-city')!;

export const metadata = gatedLocationMetadata('jersey-city');

export default function MedicareJerseyCityPage() {
  return <LocationLandingPage location={location} />;
}

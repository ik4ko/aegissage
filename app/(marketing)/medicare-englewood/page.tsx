import { LocationLandingPage } from '@/components/marketing/location-landing';
import { getLocationLanding } from '@/lib/locations';
import { gatedLocationMetadata } from '@/lib/seo-gate-pages';

const location = getLocationLanding('englewood')!;

export const metadata = gatedLocationMetadata('englewood');

export default function MedicareEnglewoodPage() {
  return <LocationLandingPage location={location} />;
}

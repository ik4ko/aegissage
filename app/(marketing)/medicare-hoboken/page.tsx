import { LocationLandingPage } from '@/components/marketing/location-landing';
import { getLocationLanding } from '@/lib/locations';
import { gatedLocationMetadata } from '@/lib/seo-gate-pages';

const location = getLocationLanding('hoboken')!;

export const metadata = gatedLocationMetadata('hoboken');

export default function MedicareHobokenPage() {
  return <LocationLandingPage location={location} />;
}

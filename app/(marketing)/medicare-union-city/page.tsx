import { LocationLandingPage } from '@/components/marketing/location-landing';
import { getLocationLanding } from '@/lib/locations';
import { gatedLocationMetadata } from '@/lib/seo-gate-pages';

const location = getLocationLanding('union-city')!;

export const metadata = gatedLocationMetadata('union-city');

export default function MedicareUnionCityPage() {
  return <LocationLandingPage location={location} />;
}

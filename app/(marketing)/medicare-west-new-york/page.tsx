import { LocationLandingPage } from '@/components/marketing/location-landing';
import { getLocationLanding } from '@/lib/locations';
import { gatedLocationMetadata } from '@/lib/seo-gate-pages';

const location = getLocationLanding('west-new-york')!;

export const metadata = gatedLocationMetadata('west-new-york');

export default function MedicareWestNewYorkPage() {
  return <LocationLandingPage location={location} />;
}
